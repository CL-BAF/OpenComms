/** HTTP plumbing shared by provider adapters: endpoint checks, error mapping,
 * secret redaction and an idle timeout for streamed bodies. */
import { ProviderAddressError, ProviderError, type ProviderErrorKind } from "./types.js"

const MAX_ERROR_BODY = 16 * 1024

/** Also embedded in the operator console so a draft with embedded credentials never reaches a comparison dialog.
 * Keep independent of the provider runtime. Errors never quote the supplied address. */
export function providerAddress(raw: string, hasCredential = false): URL | string {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    return "The provider URL is not a valid absolute URL."
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return "The provider URL must use http or https."
  if (url.username || url.password) return "Put credentials in the credential store, not in the provider URL."
  if (url.search || url.hash) return "The provider URL cannot have a query or fragment."
  if (hasCredential && url.protocol === "http:" && !["localhost", "127.0.0.1", "[::1]", "::1"].includes(url.hostname))
    return "Use https to send a credential to a provider on another host."
  return url
}

/** Validate a provider base URL. A credential is never sent in clear text to a
 * host other than this machine. */
export function providerBaseUrl(raw: string, hasCredential: boolean): URL {
  const url = providerAddress(raw, hasCredential)
  if (typeof url === "string") throw new ProviderAddressError(url)
  if (!url.pathname.endsWith("/")) url.pathname += "/"
  return url
}

export function endpoint(base: URL, path: string): string {
  return new URL(path.replace(/^\//, ""), base).toString()
}

/** Remove a known secret and common credential shapes from provider text. */
export function redact(text: string, secrets: Array<string | null | undefined> = []): string {
  let result = text
  for (const secret of secrets) if (secret && secret.length >= 4) result = result.split(secret).join("[REDACTED]")
  return result
    .replace(/(Bearer|Basic)\s+[A-Za-z0-9+/=._~-]+/gi, "$1 [REDACTED]")
    .replace(/\b(sk|pk|rk)-[A-Za-z0-9_-]{8,}/g, "[REDACTED]")
    .replace(/((?:password|token|api[_-]?key|secret|x-api-key)["']?\s*[=:]\s*["']?)[^\s"',;]+/gi, "$1[REDACTED]")
}

/** Seconds or an HTTP date, per RFC 9110; also the non-standard retry-after-ms. */
export function retryAfterMs(headers: Headers, now = Date.now()): number | undefined {
  const ms = headers.get("retry-after-ms")
  if (ms && /^\d+(\.\d+)?$/.test(ms.trim())) return Math.min(Math.round(Number(ms)), 600_000)
  const value = headers.get("retry-after")?.trim()
  if (!value) return undefined
  if (/^\d+$/.test(value)) return Math.min(Number(value) * 1000, 600_000)
  const date = Date.parse(value)
  return Number.isNaN(date) ? undefined : Math.max(0, Math.min(date - now, 600_000))
}

function kindForStatus(status: number, message: string): ProviderErrorKind {
  if (status === 401) return "authentication"
  if (status === 403) return "permission"
  if (status === 404) return "not_found"
  if (status === 408) return "timeout"
  if (status === 429) return "rate_limited"
  if (status === 400 || status === 413 || status === 422)
    return /context|too long|too many tokens|maximum.*tokens|n_ctx|prompt is too long/i.test(message)
      ? "context_length"
      : "invalid_request"
  if (status >= 500) return "unavailable"
  return "invalid_request"
}

/** Turn a non-2xx response into a ProviderError with a short, redacted message. */
export async function responseError(
  response: Response,
  secrets: Array<string | null | undefined>,
): Promise<ProviderError> {
  let detail = ""
  try {
    const text = (await readLimited(response, MAX_ERROR_BODY)).trim()
    try {
      const parsed = JSON.parse(text) as { error?: { message?: unknown } | string; message?: unknown }
      const error = parsed.error
      detail =
        typeof error === "string"
          ? error
          : typeof error?.message === "string"
            ? error.message
            : typeof parsed.message === "string"
              ? parsed.message
              : text
    } catch {
      detail = text
    }
  } catch {
    detail = ""
  }
  detail = redact(detail.replace(/\s+/g, " "), secrets).slice(0, 500)
  const kind = kindForStatus(response.status, detail)
  const message = `Provider returned HTTP ${response.status}${detail ? ": " + detail : "."}`
  return new ProviderError(
    kind,
    message,
    response.status,
    kind === "rate_limited" || kind === "unavailable" ? retryAfterMs(response.headers) : undefined,
  )
}

async function readLimited(response: Response, limit: number): Promise<string> {
  if (!response.body) return ""
  const decoder = new TextDecoder()
  let text = ""
  for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
    text += decoder.decode(chunk, { stream: true })
    if (text.length >= limit) break
  }
  return text.slice(0, limit)
}

/** Map a fetch rejection. The caller's own abort is a cancellation; our timeout is a timeout. */
export function fetchError(error: unknown, caller: AbortSignal | undefined, timedOut: boolean): ProviderError {
  if (error instanceof ProviderError) return error
  if (caller?.aborted) return new ProviderError("cancelled", "The request was cancelled.")
  if (timedOut) return new ProviderError("timeout", "The provider stopped responding before the time limit.")
  return new ProviderError("network", "Could not reach the provider. Check the URL and that it is running.")
}

/**
 * An abort controller tied to the caller's signal, with an idle timer that the
 * reader resets whenever bytes arrive. A long generation is fine; silence is not.
 */
export class RequestLifetime {
  readonly controller = new AbortController()
  timedOut = false
  private timer: ReturnType<typeof setTimeout> | null = null
  private readonly onAbort = () => this.controller.abort()

  constructor(
    private readonly caller: AbortSignal | undefined,
    private readonly idleMs: number,
  ) {
    if (caller?.aborted) this.controller.abort()
    else caller?.addEventListener("abort", this.onAbort, { once: true })
    this.touch()
  }

  touch(): void {
    if (this.timer) clearTimeout(this.timer)
    this.timer = setTimeout(() => {
      this.timedOut = true
      this.controller.abort()
    }, this.idleMs)
    this.timer.unref?.()
  }

  async *watch(body: AsyncIterable<Uint8Array>): AsyncGenerator<Uint8Array> {
    for await (const chunk of body) {
      this.touch()
      yield chunk
    }
  }

  /** Also aborts the request, so a consumer that stops reading early releases the connection. */
  close(): void {
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
    this.caller?.removeEventListener("abort", this.onAbort)
    this.controller.abort()
  }
}
