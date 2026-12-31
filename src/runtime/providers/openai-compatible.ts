/**
 * OpenAI-compatible chat completions adapter. Covers local servers such as
 * llama.cpp, Ollama, LM Studio and vLLM, and hosted endpoints that implement the
 * same protocol. Servers differ in what they support, so capabilities that vary
 * are reported as "unknown" rather than promised.
 */
import { endpoint, fetchError, providerBaseUrl, redact, RequestLifetime, responseError } from "./http.js"
import { runtimeInput } from "./runtime-input.js"
import { parseSse, SseOverflow } from "./sse.js"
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
  type ToolCall,
  type Usage,
} from "./types.js"

export interface OpenAICompatibleOptions {
  base_url: string
  /** Resolved secret, or null when the server needs none. */
  api_key: string | null
  headers?: Record<string, string>
  /** Abort a request when no bytes arrive for this long. */
  idle_timeout_ms?: number
  fetch?: typeof fetch
}

interface WireToolCallDelta {
  index?: number
  id?: string
  function?: { name?: string; arguments?: string }
}

interface WireChunk {
  choices?: Array<{
    delta?: { content?: string | null; reasoning_content?: string | null; tool_calls?: WireToolCallDelta[] }
    finish_reason?: string | null
  }>
  usage?: {
    prompt_tokens?: number
    completion_tokens?: number
    prompt_tokens_details?: { cached_tokens?: number }
    completion_tokens_details?: { reasoning_tokens?: number }
  } | null
  error?: { message?: string } | string
}

/** A lookup or a stream whose own lifetime ended (idle expiry, or the caller aborted) delivers nothing more, whatever the transport did. */
function expired(life: RequestLifetime, caller: AbortSignal | undefined): void {
  if (caller?.aborted) throw new ProviderError("cancelled", "The request was cancelled.")
  if (life.timedOut) throw new ProviderError("timeout", "The provider stopped responding before the time limit.")
  if (life.controller.signal.aborted) throw new ProviderError("cancelled", "The request was cancelled.")
}

const count = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null

function stopReason(reason: string | null | undefined, hasToolCalls: boolean): StopReason {
  if (hasToolCalls && (reason === "tool_calls" || reason === "function_call" || reason === "stop" || !reason))
    return "tool_use"
  if (reason === "stop") return "end_turn"
  if (reason === "length") return "max_tokens"
  if (reason === "content_filter") return "content_filter"
  if (reason === "tool_calls" || reason === "function_call") return "tool_use"
  return "other"
}

export function toWireMessages(system: string | undefined, messages: ChatMessage[]): unknown[] {
  const wire: unknown[] = []
  if (system) wire.push({ role: "system", content: system })
  for (const message of messages) {
    if (message.role === "user") wire.push({ role: "user", content: message.content })
    else if (message.role === "assistant")
      wire.push(
        message.tool_calls?.length
          ? {
              role: "assistant",
              content: message.content,
              tool_calls: message.tool_calls.map((call) => ({
                id: call.id,
                type: "function",
                function: { name: call.name, arguments: call.arguments },
              })),
            }
          : { role: "assistant", content: message.content },
      )
    else wire.push({ role: "tool", tool_call_id: message.tool_call_id, content: message.content })
  }
  return wire
}

export class OpenAICompatibleAdapter implements ProviderAdapter {
  readonly kind = "openai-compatible"
  private readonly base: URL
  private readonly fetchImpl: typeof fetch
  private readonly idleMs: number

  constructor(private readonly options: OpenAICompatibleOptions) {
    this.base = providerBaseUrl(options.base_url, !!options.api_key)
    for (const [name, value] of Object.entries(options.headers ?? {}))
      if (/^(authorization|proxy-authorization|cookie|x-api-key)$/i.test(name) || redact(value) !== value)
        throw new ProviderError("invalid_request", `Header ${name} looks like a credential. Use the credential store.`)
    this.fetchImpl = options.fetch ?? fetch
    this.idleMs = options.idle_timeout_ms ?? 120_000
  }

  capabilities(): ProviderCapabilities {
    return {
      streaming: "supported",
      tool_calls: "unknown",
      structured_output: "unknown",
      reasoning_effort: "unknown",
      usage: "unknown",
      model_listing: "supported",
      cancellation: "supported",
      context_length: "unknown",
    }
  }

  private headers(json: boolean): Record<string, string> {
    const headers: Record<string, string> = { accept: json ? "application/json" : "text/event-stream" }
    if (json) headers["content-type"] = "application/json"
    for (const [name, value] of Object.entries(this.options.headers ?? {})) headers[name] = value
    if (this.options.api_key) headers["authorization"] = "Bearer " + this.options.api_key
    return headers
  }

  readonly reportsPhases = true

  async listModels(signal?: AbortSignal, guard?: () => string | null): Promise<ModelInfo[]> {
    // The last check before the request, synchronous and with nothing between it and the call.
    const denial = guard?.()
    if (denial) throw new DispatchDenied(denial)
    const life = new RequestLifetime(signal, this.idleMs)
    try {
      // A caller that is already gone reaches no transport, even one that ignores the abort. A denial above keeps its precedence.
      expired(life, signal)
      const response = await this.fetchImpl(endpoint(this.base, "models"), {
        method: "GET",
        headers: this.headers(false),
        signal: life.controller.signal,
        // The approved destination is the configured one: a redirect is never followed to another place.
        redirect: "manual",
      })
      if (!response.ok) throw await responseError(response, [this.options.api_key])
      const body = (await response.json()) as { data?: unknown }
      if (!Array.isArray(body.data)) throw new ProviderError("protocol", "The model list has no data array.")
      // Metadata that arrives after the guard was withdrawn, the caller gave up or this lookup's own lifetime ran out (a transport
      // that ignored the abort) is not returned.
      expired(life, signal)
      const late = guard?.() ?? (signal?.aborted ? "stopped" : null)
      if (late) throw new DispatchDenied(late)
      return body.data
        .filter((row): row is Record<string, unknown> => !!row && typeof row === "object")
        .filter((row) => typeof row.id === "string" && row.id.length > 0 && row.id.length <= 256)
        .map((row) => ({
          id: row.id as string,
          context_length: count(row.context_length) ?? count(row.max_model_len) ?? count(row.context_window),
          ...(typeof row.owned_by === "string" ? { owned_by: row.owned_by } : {}),
        }))
    } catch (error) {
      // A denial survives as it is. One that appears while a page failed takes precedence over the failure, so a withdrawn
      // authority is never reported as a provider problem or reduced to an optional lookup failure.
      if (error instanceof DispatchDenied) throw error
      const late = guard?.()
      if (late) throw new DispatchDenied(late)
      throw fetchError(error, signal, life.timedOut)
    } finally {
      life.close()
    }
  }

  async *stream(request: InferenceRequest): AsyncGenerator<StreamEvent> {
    const body: Record<string, unknown> = {
      model: request.model,
      messages: toWireMessages(
        request.system,
        runtimeInput(request.messages, request.runtime_context, this.kind).messages,
      ),
      stream: true,
      stream_options: { include_usage: true },
    }
    if (request.tools?.length)
      body.tools = request.tools.map((tool) => ({
        type: "function",
        function: { name: tool.name, description: tool.description, parameters: tool.parameters },
      }))
    if (request.max_output_tokens !== undefined) body.max_tokens = request.max_output_tokens
    if (request.temperature !== undefined) body.temperature = request.temperature
    if (request.reasoning_effort !== undefined) body.reasoning_effort = request.reasoning_effort

    const life = new RequestLifetime(request.signal, this.idleMs)
    const calls = new Map<number, { id?: string; name: string; arguments: string }>()
    let finish: string | null | undefined
    let usage: Usage | null = null
    let finished = false
    try {
      let response: Response
      // Everything local is prepared first: if the URL, the headers or the body cannot be built, nothing is marked as dispatched.
      const target = endpoint(this.base, "chat/completions")
      const headers = this.headers(true)
      const payload = JSON.stringify(body)
      // A caller that is already gone, or an expiry before this point, sends nothing and is not a dispatch.
      expired(life, request.signal)
      // The one-use grant is taken here, synchronously, immediately before the call that may send. A denial sends nothing and is not a
      // provider failure. "dispatch" says the call may now send bytes, not that anyone received them.
      const denial = request.admit?.()
      if (denial) throw new DispatchDenied(denial)
      request.phase?.("dispatch")
      try {
        response = await this.fetchImpl(target, {
          method: "POST",
          headers,
          body: payload,
          signal: life.controller.signal,
          // The approved destination is the configured one: a redirect is never followed to another place.
          redirect: "manual",
        })
      } catch (error) {
        throw fetchError(error, request.signal, life.timedOut)
      }
      if (!response.ok) throw await responseError(response, [this.options.api_key])
      if (!response.body) throw new ProviderError("protocol", "The provider returned an empty stream.")
      try {
        for await (const event of parseSse(life.watch(response.body as unknown as AsyncIterable<Uint8Array>))) {
          // A transport that ignored the abort and still delivers frames is not listened to once the lifetime has ended.
          expired(life, request.signal)
          const data = event.data.trim()
          if (data === "[DONE]") {
            finished = true
            break
          }
          let chunk: WireChunk
          try {
            chunk = JSON.parse(data) as WireChunk
          } catch {
            throw new ProviderError("protocol", "The provider sent a malformed stream event.")
          }
          if (chunk.error) {
            const message = typeof chunk.error === "string" ? chunk.error : (chunk.error.message ?? "")
            throw new ProviderError(
              "unavailable",
              "The provider reported an error mid-stream: " +
                redact(String(message), [this.options.api_key]).slice(0, 500),
            )
          }
          if (chunk.usage) {
            usage = {
              input_tokens: count(chunk.usage.prompt_tokens),
              output_tokens: count(chunk.usage.completion_tokens),
              cached_input_tokens: count(chunk.usage.prompt_tokens_details?.cached_tokens),
              reasoning_tokens: count(chunk.usage.completion_tokens_details?.reasoning_tokens),
            }
            // A snapshot seen now counts even if the stream fails after it. It replaces an earlier one and is never added to it.
            request.observe?.(usage)
          }
          const choice = chunk.choices?.[0]
          if (!choice) continue
          const delta = choice.delta
          if (delta?.reasoning_content) yield { type: "reasoning", delta: delta.reasoning_content }
          if (delta?.content) yield { type: "text", delta: delta.content }
          for (const part of delta?.tool_calls ?? []) {
            const index = typeof part.index === "number" ? part.index : 0
            const entry = calls.get(index) ?? { name: "", arguments: "" }
            if (part.id && !entry.id) entry.id = part.id
            if (part.function?.name && !entry.name) entry.name = part.function.name
            if (typeof part.function?.arguments === "string") entry.arguments += part.function.arguments
            calls.set(index, entry)
          }
          if (choice.finish_reason) finish = choice.finish_reason
        }
      } catch (error) {
        if (error instanceof SseOverflow) throw new ProviderError("protocol", error.message)
        throw fetchError(error, request.signal, life.timedOut)
      }
      if (!finished && finish === undefined) {
        if (request.signal?.aborted) throw new ProviderError("cancelled", "The request was cancelled.")
        throw new ProviderError("network", "The provider stream ended before the response was complete.")
      }
      expired(life, request.signal)
      const ordered = [...calls.entries()].sort((a, b) => a[0] - b[0])
      for (const [index, entry] of ordered) {
        if (!entry.name) throw new ProviderError("protocol", "The provider sent a tool call without a name.")
        const call: ToolCall = { id: entry.id ?? `call_${index}`, name: entry.name, arguments: entry.arguments || "{}" }
        yield { type: "tool_call", call }
      }
      if (usage) yield { type: "usage", usage }
      yield { type: "done", stop_reason: stopReason(finish, calls.size > 0) }
    } finally {
      life.close()
    }
  }
}
