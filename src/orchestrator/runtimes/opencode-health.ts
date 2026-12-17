/** Protocol compatibility for explicitly selected OpenCode V1 loopback servers.
 * This check never starts a host or reads provider/session data. */
import { parseJsonDocument } from "../../core/json-document.js"

const MAX_HEALTH_BYTES = 4096
const MAX_HEALTH_MS = 5_000
const incompatible = "OpenCode must report healthy V1 >=1.18.0 and <2. Select a compatible V1 server and retry."

/** No session operation has been submitted when this error is raised. */
export class OpenCodeHealthError extends Error {}

export function openCodeOrigin(input: string): string {
  try {
    const url = new URL(input)
    if (
      url.protocol === "http:" &&
      url.port !== "0" &&
      ["127.0.0.1", "[::1]", "localhost"].includes(url.hostname) &&
      (input === url.origin ||
        input === url.origin + "/" ||
        (!url.port && (input === url.origin + ":80" || input === url.origin + ":80/")))
    )
      return url.origin
  } catch {
    // Never copy a URL containing credentials into an error.
  }
  throw new OpenCodeHealthError(
    "OpenCode requires an HTTP loopback origin without credentials, path, query or fragment.",
  )
}

function versionFrom(data: Uint8Array) {
  const { parsed } = parseJsonDocument(new TextDecoder("utf-8", { fatal: true }).decode(data), "OpenCode health")
  if (
    parsed.healthy !== true ||
    (parsed.ok !== undefined && parsed.ok !== true) ||
    (parsed.success !== undefined && parsed.success !== true) ||
    parsed.error != null ||
    parsed.data !== undefined ||
    typeof parsed.version !== "string" ||
    parsed.version.length > 128
  )
    throw new OpenCodeHealthError(incompatible)
  const version = /^1\.(0|[1-9][0-9]{0,14})\.(0|[1-9][0-9]{0,14})(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/.exec(
    parsed.version,
  )
  if (!version || Number(version[1]) < 18) throw new OpenCodeHealthError(incompatible)
  // Return only the public numeric release. Untrusted build metadata stays out of diagnostics.
  return "1." + version[1] + "." + version[2]
}

export interface HealthOptions {
  directory?: string
  signal?: AbortSignal
  timeoutMs?: number
  send?: typeof fetch
}

/** Bound both headers and body. Refuse redirects, invalid UTF-8 and ambiguous JSON. */
export async function checkOpenCodeV1(
  baseUrl: string,
  authorization: string,
  options: HealthOptions = {},
): Promise<string> {
  const url = new URL("/global/health", openCodeOrigin(baseUrl))
  if (options.directory) url.searchParams.set("directory", options.directory)
  if (!authorization) throw new OpenCodeHealthError("OpenCode requires a configured loopback credential.")
  const budget = options.timeoutMs ?? MAX_HEALTH_MS
  if (!Number.isFinite(budget) || budget <= 0) throw new OpenCodeHealthError("OpenCode V1 health check timed out.")
  const deadline = new AbortController()
  const timer = setTimeout(() => deadline.abort(), Math.min(Math.max(1, budget), MAX_HEALTH_MS))
  const signal = options.signal ? AbortSignal.any([options.signal, deadline.signal]) : deadline.signal
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined
  const cancel = () => {
    void reader?.cancel().catch(() => {})
  }
  let stop: () => void
  const aborted = new Promise<never>((_, reject) => {
    stop = () => {
      cancel()
      reject(
        new OpenCodeHealthError("OpenCode V1 health check timed out or was cancelled. Verify the selected server."),
      )
    }
    if (signal.aborted) stop()
    else signal.addEventListener("abort", stop, { once: true })
  })
  const check = async () => {
    signal.throwIfAborted()
    const response = await (options.send ?? fetch)(url, {
      method: "GET",
      headers: { Authorization: authorization, Accept: "application/json" },
      redirect: "error",
      signal,
    })
    if (
      signal.aborted ||
      response.status !== 200 ||
      response.redirected ||
      (response.url && response.url !== url.href) ||
      !response.body
    ) {
      void response.body?.cancel().catch(() => {})
      throw new OpenCodeHealthError(
        response.status === 401 || response.status === 403
          ? "OpenCode refused the health check. Verify server credentials."
          : "OpenCode did not confirm V1 health. Verify the selected server and port.",
      )
    }
    reader = response.body.getReader()
    const buffer = new Uint8Array(MAX_HEALTH_BYTES)
    let used = 0
    try {
      for (;;) {
        const { done, value } = await reader.read()
        signal.throwIfAborted()
        if (done) break
        if (used + value.byteLength > MAX_HEALTH_BYTES) throw new OpenCodeHealthError(incompatible)
        buffer.set(value, used)
        used += value.byteLength
      }
      return versionFrom(buffer.subarray(0, used))
    } catch {
      cancel()
      throw new OpenCodeHealthError(incompatible)
    } finally {
      reader.releaseLock()
      reader = undefined
    }
  }
  try {
    return await Promise.race([aborted, check()])
  } catch (error) {
    if (error instanceof OpenCodeHealthError) throw error
    throw new OpenCodeHealthError(
      "Cannot verify OpenCode V1 health. Check the authorised local server and credentials.",
    )
  } finally {
    clearTimeout(timer)
    signal.removeEventListener("abort", stop!)
  }
}
