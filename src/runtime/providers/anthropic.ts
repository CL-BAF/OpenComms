/**
 * Anthropic Messages API adapter, using the official SDK. Streams text,
 * thinking and tool use; replays an assistant turn's own content blocks
 * (including signed thinking) unchanged; maps SDK errors to ProviderError.
 * The SDK's own retries are disabled because streamWithRetry owns that policy.
 */
import Anthropic from "@anthropic-ai/sdk"
import { createHash } from "node:crypto"
import { runtimeInput } from "./runtime-input.js"
import { providerBaseUrl, redact, retryAfterMs, RequestLifetime } from "./http.js"
import {
  DispatchDenied,
  ProviderError,
  type ChatMessage,
  type InferenceRequest,
  type ModelInfo,
  type ProviderAdapter,
  type ProviderCapabilities,
  type StopReason,
  type StreamEvent,
} from "./types.js"

export interface AnthropicOptions {
  base_url: string
  api_key: string | null
  headers?: Record<string, string>
  idle_timeout_ms?: number
  /** The transport the SDK sends through. Production leaves it unset. A test injects a fake one. */
  fetch?: typeof fetch
}

const KIND = "anthropic"
/** Default output budget for a streamed turn, capped by the model's own limit. */
const DEFAULT_MAX_OUTPUT = 64_000

export function toAnthropicMessages(messages: ChatMessage[]): Anthropic.MessageParam[] {
  const out: Anthropic.MessageParam[] = []
  let results: Anthropic.ToolResultBlockParam[] = []
  const flush = () => {
    // All results of one assistant turn go back in a single user message.
    if (results.length) out.push({ role: "user", content: results })
    results = []
  }
  for (const message of messages) {
    if (message.role === "tool") {
      results.push({
        type: "tool_result",
        tool_use_id: message.tool_call_id,
        content: message.content || "(empty)",
        ...(message.is_error ? { is_error: true } : {}),
      })
      continue
    }
    flush()
    if (message.role === "user") {
      out.push({ role: "user", content: message.content || "(empty)" })
      continue
    }
    if (message.provider_content?.kind === KIND && Array.isArray(message.provider_content.content)) {
      out.push({ role: "assistant", content: message.provider_content.content as Anthropic.ContentBlockParam[] })
      continue
    }
    const blocks: Anthropic.ContentBlockParam[] = []
    if (message.content.trim()) blocks.push({ type: "text", text: message.content })
    for (const call of message.tool_calls ?? []) {
      let input: unknown = {}
      try {
        input = JSON.parse(call.arguments || "{}")
      } catch {
        input = {}
      }
      blocks.push({ type: "tool_use", id: call.id, name: call.name, input: input as Record<string, unknown> })
    }
    if (!blocks.length) blocks.push({ type: "text", text: "(no output)" })
    out.push({ role: "assistant", content: blocks })
  }
  flush()
  return out
}

/** Compare the actual wire prefix, including native blocks and grouped tool
 * results. This is a local change detector, not a provider signature check.
 * Rebuild only the public text and calls when an older prefix cannot be
 * established. Do not send stale blocks or retry a billed request. */
function bindHistory(request: InferenceRequest, tools: Anthropic.Tool[]) {
  const input = runtimeInput(request.messages, request.runtime_context, KIND)
  const messages = toAnthropicMessages(input.messages)
  const replies = input.messages.filter((m) => m.role === "assistant")
  const prefix = createHash("sha256").update(JSON.stringify([1, request.system || null, tools]))
  const digest = (content: unknown) => prefix.copy().update(JSON.stringify(content)).digest("hex")
  let index = 0
  for (const message of messages) {
    if (message.role === "assistant") {
      const reply = replies[index++]!
      const native = reply.provider_content
      if (native?.kind === KIND && native.replay?.digest !== digest(message.content)) {
        const { provider_content: _omit, ...plain } = reply
        message.content = toAnthropicMessages([plain])[0]!.content
      }
    }
    prefix.update(JSON.stringify(message))
  }
  const replay = (content: unknown) => ({
    digest: digest(content),
    ...(input.appended ? { context: input.appended } : {}),
  })
  return { messages, replay }
}

/** An operation whose own lifetime ended (idle expiry, or the caller aborted) delivers nothing more, whatever the transport did. */
function expired(life: RequestLifetime, caller: AbortSignal | undefined): void {
  if (caller?.aborted) throw new ProviderError("cancelled", "The request was cancelled.")
  if (life.timedOut) throw new ProviderError("timeout", "The provider stopped responding before the time limit.")
  if (life.controller.signal.aborted) throw new ProviderError("cancelled", "The request was cancelled.")
}

/** A usage component that is a non-negative safe integer, or null. */
const validCount = (value: unknown): number | null =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null

/**
 * The sum of usage components, or null. An absent optional component is zero. A component that is present and not a non-negative safe
 * integer, or a sum that is not one, makes the whole total unknown, so a bad component can never cancel into a valid-looking number.
 */
function sumUsage(first: unknown, ...rest: unknown[]): number | null {
  let sum = validCount(first)
  if (sum === null) return null
  for (const part of rest) {
    if (part === null || part === undefined) continue
    const value = validCount(part)
    if (value === null) return null
    sum += value
    if (!Number.isSafeInteger(sum)) return null
  }
  return sum
}

function stopReason(reason: string | null | undefined): StopReason {
  switch (reason) {
    case "end_turn":
    case "stop_sequence":
      return "end_turn"
    case "tool_use":
      return "tool_use"
    case "max_tokens":
      return "max_tokens"
    case "refusal":
      return "content_filter"
    default:
      return "other"
  }
}

function headerValue(headers: unknown, name: string): string | null {
  if (!headers) return null
  if (typeof (headers as Headers).get === "function") return (headers as Headers).get(name)
  const value = (headers as Record<string, unknown>)[name]
  return typeof value === "string" ? value : null
}

/** Map an SDK error, most specific class first. */
export function mapAnthropicError(
  error: unknown,
  secret: string | null,
  caller: AbortSignal | undefined,
  timedOut: boolean,
): ProviderError {
  if (error instanceof ProviderError) return error
  if (error instanceof Anthropic.APIUserAbortError || caller?.aborted)
    return timedOut && !caller?.aborted
      ? new ProviderError("timeout", "The provider stopped responding before the time limit.")
      : new ProviderError("cancelled", "The request was cancelled.")
  if (timedOut) return new ProviderError("timeout", "The provider stopped responding before the time limit.")
  if (error instanceof Anthropic.APIConnectionTimeoutError)
    return new ProviderError("timeout", "The provider did not respond in time.")
  if (error instanceof Anthropic.APIConnectionError)
    return new ProviderError("network", "Could not reach the provider. Check the URL and your connection.")
  if (error instanceof Anthropic.APIError) {
    const status = typeof error.status === "number" ? error.status : undefined
    const detail = redact(String(error.message ?? "").replace(/\s+/g, " "), [secret]).slice(0, 500)
    const message = `Provider returned HTTP ${status ?? "error"}${detail ? ": " + detail : "."}`
    const headers = (error as { headers?: unknown }).headers
    const retryAfter = () => {
      const h = new Headers()
      for (const name of ["retry-after", "retry-after-ms"]) {
        const v = headerValue(headers, name)
        if (v) h.set(name, v)
      }
      return retryAfterMs(h)
    }
    if (error instanceof Anthropic.AuthenticationError) return new ProviderError("authentication", message, status)
    if (error instanceof Anthropic.PermissionDeniedError) return new ProviderError("permission", message, status)
    if (error instanceof Anthropic.NotFoundError) return new ProviderError("not_found", message, status)
    if (error instanceof Anthropic.RateLimitError)
      return new ProviderError("rate_limited", message, status, retryAfter())
    if (status === 529 || error instanceof Anthropic.InternalServerError)
      return new ProviderError("unavailable", message, status, retryAfter())
    if (
      error instanceof Anthropic.BadRequestError ||
      error instanceof Anthropic.UnprocessableEntityError ||
      status === 413
    )
      return new ProviderError(
        /prompt is too long|context|too many tokens/i.test(detail) ? "context_length" : "invalid_request",
        message,
        status,
      )
    if (status === 408) return new ProviderError("timeout", message, status)
    return new ProviderError(status && status >= 500 ? "unavailable" : "invalid_request", message, status)
  }
  // With eager input streaming, a tool input the SDK cannot parse rejects the
  // stream with a non-API error. That is an invalid model response.
  if (error instanceof SyntaxError || (error instanceof Error && /json/i.test(error.message)))
    return new ProviderError("protocol", "The model produced a tool input that could not be parsed.")
  return new ProviderError("network", "The connection to the provider failed.")
}

export class AnthropicAdapter implements ProviderAdapter {
  readonly kind = KIND
  private readonly client: Anthropic
  private readonly idleMs: number
  /** Output caps from the newest complete listing. A newer listing replaces them, an older one never overwrites them. */
  private outputCaps = new Map<string, number>()
  /** "listed": a listing completed and its caps were adopted. "failed": a lookup failed, the default cap is used, nothing was adopted. */
  private catalog: "none" | "listed" | "failed" = "none"
  /** A listing that stopped at the page bound is not a complete catalog: it says so and adopts only what it saw. */
  private catalogTruncated = false
  private listingSeq = 0
  private committedSeq = 0

  constructor(private readonly options: AnthropicOptions) {
    const base = providerBaseUrl(options.base_url, !!options.api_key)
    // The SDK appends /v1/...; accept a configured base that already ends in /v1.
    const root = base
      .toString()
      .replace(/\/v1\/?$/, "")
      .replace(/\/$/, "")
    for (const name of Object.keys(options.headers ?? {}))
      if (/^(authorization|proxy-authorization|cookie|x-api-key)$/i.test(name))
        throw new ProviderError("invalid_request", `Header ${name} looks like a credential. Use the credential store.`)
    this.idleMs = options.idle_timeout_ms ?? 120_000
    this.client = new Anthropic({
      apiKey: options.api_key ?? "",
      baseURL: root,
      maxRetries: 0,
      timeout: 30 * 60_000,
      ...(options.headers ? { defaultHeaders: options.headers } : {}),
      ...(options.fetch ? { fetch: options.fetch } : {}),
    })
  }

  readonly reportsPhases = true

  /** Whether a listing completed and was not cut at the page bound. A failed lookup, a withdrawn one or a truncated one is not a catalog. */
  get catalogComplete(): boolean {
    return this.catalog === "listed" && !this.catalogTruncated
  }

  /**
   * A client for ONE operation (one stream, or one listing with every page of it). Its transport closes over that operation's own
   * hooks, so what is checked at the SDK's real transport boundary is tied to the operation by construction, whatever else is running
   * on this adapter at the same time. The SDK finishes its own asynchronous preparation before it calls this transport, and the
   * check is the last thing before the call that may send. A denial is recorded here before the SDK can wrap whatever is thrown.
   */
  private operationClient(
    check: (() => string | null) | undefined,
    dispatch: (() => void) | undefined,
    note: { denial: string | null },
  ): Anthropic {
    const base = this.options.fetch ?? fetch
    const guarded = (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
      // An operation that is already over (the caller aborted, or it expired while the SDK was preparing) sends nothing, takes no grant
      // and is no dispatch.
      if (init?.signal?.aborted) throw new DOMException("The operation was aborted.", "AbortError")
      const denial = check?.()
      if (denial) {
        note.denial = denial
        throw new DispatchDenied(denial)
      }
      dispatch?.()
      // The approved destination is the configured one: a redirect is never followed to another place.
      return base(input, { ...init, redirect: "manual" })
    }) as typeof fetch
    return this.client.withOptions({ fetch: guarded })
  }

  capabilities(): ProviderCapabilities {
    return {
      streaming: "supported",
      tool_calls: "supported",
      structured_output: "supported",
      reasoning_effort: "supported",
      usage: "supported",
      model_listing: "supported",
      cancellation: "supported",
      context_length: "supported",
    }
  }

  async listModels(signal?: AbortSignal, guard?: () => string | null): Promise<ModelInfo[]> {
    const life = new RequestLifetime(signal, this.idleMs)
    const note = { denial: null as string | null }
    const seq = ++this.listingSeq
    try {
      const models: ModelInfo[] = []
      let truncated = false
      // Caps are collected for this listing only and adopted when the whole listing succeeded and is still authorised, so a page that
      // fails, is denied or arrives after the authority was withdrawn can never leave a partial catalog behind.
      const caps = new Map<string, number>()
      const client = this.operationClient(guard, undefined, note)
      for await (const model of client.models.list({}, { signal: life.controller.signal })) {
        life.touch()
        const record = model as unknown as { id: string; max_input_tokens?: number | null; max_tokens?: number | null }
        if (typeof record.max_tokens === "number") caps.set(record.id, record.max_tokens)
        models.push({ id: record.id, context_length: record.max_input_tokens ?? null, owned_by: "anthropic" })
        if (models.length >= 500) {
          truncated = true
          break
        }
      }
      // The last page can arrive with no further fetch after the guard was withdrawn, the caller gave up, or this lookup's own lifetime
      // ran out under a transport that ignored the abort. It is checked again right before anything is adopted or returned, and a
      // denial found after the fetch is still a denial.
      expired(life, signal)
      const late = guard?.() ?? (signal?.aborted ? "stopped" : null)
      if (late) {
        note.denial = late
        throw new DispatchDenied(late)
      }
      // A slower, earlier listing never overwrites a newer one, and the caps of an older success are replaced, not merged.
      if (seq > this.committedSeq) {
        this.committedSeq = seq
        this.outputCaps = caps
        this.catalogTruncated = truncated
        this.catalog = "listed"
      }
      return models
    } catch (error) {
      if (note.denial) throw new DispatchDenied(note.denial)
      if (error instanceof DispatchDenied) throw error
      // A denial found while a page had failed takes precedence over the failure.
      const withdrawn = guard?.()
      if (withdrawn) throw new DispatchDenied(withdrawn)
      throw mapAnthropicError(error, this.options.api_key, signal, life.timedOut)
    } finally {
      life.close()
    }
  }

  private async outputCap(model: string, request: InferenceRequest): Promise<number> {
    if (this.catalog === "none") {
      request.phase?.("metadata")
      try {
        await this.listModels(request.signal, request.metadata)
      } catch (error) {
        // A denial and a cancellation are not a listing failure: nothing falls back on them and nothing is sent behind them.
        if (error instanceof DispatchDenied) throw error
        if (request.signal?.aborted || (error instanceof ProviderError && error.kind === "cancelled")) throw error
        // A genuine listing failure (an idle timeout included) keeps the default cap, as it always did, but only with fresh authority:
        // if the guard or the caller says otherwise by now, nothing falls back and nothing is sent. It is recorded as a failed lookup
        // and never as a catalog.
        const withdrawn = request.metadata?.()
        if (withdrawn) throw new DispatchDenied(withdrawn)
        if (request.signal?.aborted) throw new ProviderError("cancelled", "The request was cancelled.")
        if (this.catalog === "none") this.catalog = "failed"
      }
    }
    return Math.min(DEFAULT_MAX_OUTPUT, this.outputCaps.get(model) ?? DEFAULT_MAX_OUTPUT)
  }

  async *stream(request: InferenceRequest): AsyncGenerator<StreamEvent> {
    // A caller that is already gone sends nothing, looks nothing up and is no dispatch.
    if (request.signal?.aborted) throw new ProviderError("cancelled", "The request was cancelled.")
    const maxTokens = request.max_output_tokens ?? (await this.outputCap(request.model, request))
    const tools = (request.tools ?? []).map((tool): Anthropic.Tool => ({
      name: tool.name,
      description: tool.description,
      input_schema: tool.parameters as Anthropic.Tool.InputSchema,
      eager_input_streaming: true,
    }))
    const history = bindHistory(request, tools)
    const body: Anthropic.MessageStreamParams = {
      model: request.model,
      max_tokens: maxTokens,
      messages: history.messages,
      ...(request.system ? { system: request.system } : {}),
      ...(tools.length ? { tools } : {}),
      ...(request.reasoning_effort ? { output_config: { effort: request.reasoning_effort } } : {}),
      ...(request.temperature !== undefined ? { temperature: request.temperature } : {}),
    }
    const life = new RequestLifetime(request.signal, this.idleMs)
    const note = { denial: null as string | null }
    // Cumulative usage seen so far, merged field by field. A snapshot replaces, never adds, and a field that is invalid or absent in a
    // later one keeps the earlier valid value.
    const seen: { input: number | null; output: number | null } = { input: null, output: null }
    const observe = (input: unknown, output: unknown): void => {
      const nextInput = validCount(input)
      const nextOutput = validCount(output)
      if (nextInput === null && nextOutput === null) return
      // A cumulative count never goes down: a lower later value is contradictory and the larger is kept. A field that is invalid or
      // absent in a snapshot keeps its earlier valid value.
      if (nextInput !== null) seen.input = Math.max(seen.input ?? 0, nextInput)
      if (nextOutput !== null) seen.output = Math.max(seen.output ?? 0, nextOutput)
      request.observe?.({ input_tokens: seen.input, output_tokens: seen.output })
    }
    try {
      let message: Anthropic.Message
      try {
        const client = this.operationClient(
          request.admit,
          request.phase ? () => request.phase?.("dispatch") : undefined,
          note,
        )
        const stream = client.messages.stream(body, { signal: life.controller.signal })
        for await (const event of stream) {
          // A transport that ignored the abort and still delivers frames is not listened to once the lifetime has ended.
          expired(life, request.signal)
          life.touch()
          if (event.type === "message_start") {
            const usage = (event.message?.usage ?? {}) as {
              input_tokens?: number
              cache_creation_input_tokens?: number | null
              cache_read_input_tokens?: number | null
              output_tokens?: number
            }
            const input = sumUsage(usage.input_tokens, usage.cache_creation_input_tokens, usage.cache_read_input_tokens)
            observe(input, usage.output_tokens)
          } else if (event.type === "message_delta") {
            const usage = (event.usage ?? {}) as { output_tokens?: number }
            observe(null, usage.output_tokens)
          }
          if (event.type === "content_block_delta") {
            if (event.delta.type === "text_delta") yield { type: "text", delta: event.delta.text }
            else if (event.delta.type === "thinking_delta" && event.delta.thinking)
              yield { type: "reasoning", delta: event.delta.thinking }
          }
        }
        message = await stream.finalMessage()
        expired(life, request.signal)
      } catch (error) {
        // A denial made at the transport boundary is not a provider error, whatever the SDK wrapped it in.
        if (note.denial) throw new DispatchDenied(note.denial)
        throw mapAnthropicError(error, this.options.api_key, request.signal, life.timedOut)
      }
      for (const block of message.content)
        if (block.type === "tool_use")
          yield {
            type: "tool_call",
            call: { id: block.id, name: block.name, arguments: JSON.stringify(block.input ?? {}) },
          }
      const usage = message.usage
      // Each component is validated before it is used. One that is not valid leaves that total unknown (null), so the runtime keeps
      // the earlier valid snapshot or estimates it, and never takes a total that a bad component made look right.
      yield {
        type: "usage",
        usage: {
          input_tokens: sumUsage(usage.input_tokens, usage.cache_creation_input_tokens, usage.cache_read_input_tokens),
          output_tokens: validCount(usage.output_tokens),
          cached_input_tokens: validCount(usage.cache_read_input_tokens ?? 0),
          reasoning_tokens: null,
        },
      }
      const refusal =
        message.stop_reason === "refusal"
          ? (message as { stop_details?: { category?: string | null } }).stop_details
          : null
      yield {
        type: "done",
        stop_reason: stopReason(message.stop_reason),
        provider_content: { kind: KIND, content: message.content, replay: history.replay(message.content) },
        ...(refusal ? { detail: `refusal${refusal.category ? `: ${refusal.category}` : ""}` } : {}),
      }
    } finally {
      life.close()
    }
  }
}
