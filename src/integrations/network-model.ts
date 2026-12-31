/**
 * Optional model for the network handoff. Covers Ollama, llama.cpp, vLLM and other servers with an OpenAI-compatible chat endpoint.
 * Provider code is loaded only when an approved request starts. The key is read for that request and is not kept.
 */
import { MAX_TEXT, record, requireThat, safeText } from "../network/contract.js"
import { ModelError, type HandoffModel } from "./network-adapter.js"
import { untilAbort } from "../network/cancellation.js"

export interface CompatibleModelOptions {
  /** For example http://127.0.0.1:11434/v1 for Ollama. Never put a key in the address, because the address is displayed. */
  base_url: string
  model: string
  /** Allow a server on another computer. It must use https. */
  allow_remote?: boolean
  /** Called for each approved request. Read the key from a protected place and do not write it in this configuration. */
  key?: () => string | Promise<string>
  /** Limit for the whole request, including time before the first word. Defaults to five minutes. */
  deadline_ms?: number
}

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"])
const REASONS: Record<string, ConstructorParameters<typeof ModelError>[0]> = {
  authentication: "refused",
  permission: "refused",
  not_found: "refused",
  invalid_request: "refused",
  context_length: "too_long",
  rate_limited: "busy",
  unavailable: "busy",
  timeout: "timeout",
  network: "unreachable",
}

function address(value: unknown, remote: boolean) {
  const url = typeof value === "string" && URL.canParse(value) ? new URL(value) : null
  requireThat(
    url && (url.protocol === "http:" || url.protocol === "https:"),
    "invalid",
    "Use a complete http or https address for the model.",
  )
  requireThat(
    !url.username && !url.password && !url.search && !url.hash,
    "invalid",
    "The model address cannot contain a user name, password, query or fragment.",
  )
  if (!LOOPBACK.has(url.hostname)) {
    requireThat(remote, "denied", "This model is on another computer. Set allow_remote to true to permit it.")
    requireThat(url.protocol === "https:", "denied", "Use https for a model on another computer.")
  }
  return url.toString()
}

export function openAiCompatibleModel(options: CompatibleModelOptions): HandoffModel {
  requireThat(record(options), "invalid", "Provide the model settings.")
  const { model, key, deadline_ms = 300_000 } = options
  const destination = address(options.base_url, options.allow_remote === true)
  requireThat(safeText(model, 256) && !/[\t\n]/.test(model), "invalid", "Choose a model name.")
  requireThat(key === undefined || typeof key === "function", "invalid", "Provide the key as a function.")
  requireThat(
    Number.isSafeInteger(deadline_ms) && deadline_ms >= 100 && deadline_ms <= 3_600_000,
    "invalid",
    "Choose a deadline between 100 milliseconds and one hour.",
  )

  async function secret() {
    if (!key) return null
    try {
      const value = await key()
      if (typeof value === "string" && /^[\x21-\x7e]+$/.test(value)) return value
    } catch {
      // The reason could contain the key.
    }
    throw new ModelError("key")
  }

  return Object.freeze({
    destination,
    model,
    async generate(input: string, signal: AbortSignal) {
      const deadline = new AbortController()
      const active = AbortSignal.any([signal, deadline.signal])
      const timer = setTimeout(() => deadline.abort(), deadline_ms)
      let text = ""
      try {
        const api_key = await untilAbort(secret, active)
        const { OpenAICompatibleAdapter } = await untilAbort(
          () => import("../runtime/providers/openai-compatible.js"),
          active,
        )
        active.throwIfAborted()
        const provider = new OpenAICompatibleAdapter({
          base_url: destination,
          api_key,
          idle_timeout_ms: deadline_ms,
        })
        const events = provider.stream({
          model,
          messages: [{ role: "user", content: input }],
          signal: active,
        })
        for await (const event of events) {
          active.throwIfAborted()
          if (event.type === "text") {
            text += event.delta
            // Refuse a long reply here. A shortened one could look complete.
            if (Buffer.byteLength(text) > MAX_TEXT) throw new ModelError("reply_size")
          } else if (event.type === "tool_call") throw new ModelError("tool_call")
          else if (event.type === "done") {
            if (event.stop_reason === "end_turn") return text
            throw new ModelError(event.stop_reason === "tool_use" ? "tool_call" : "incomplete")
          }
        }
      } catch (e) {
        if (e instanceof ModelError) throw e
        if (deadline.signal.aborted) throw new ModelError("timeout")
        // Provider errors can quote the server, so only their kind is used.
        const kind = e instanceof Error ? (e as { kind?: unknown }).kind : undefined
        throw new ModelError(typeof kind === "string" && Object.hasOwn(REASONS, kind) ? REASONS[kind]! : "failed")
      } finally {
        clearTimeout(timer)
      }
      throw new ModelError("incomplete")
    },
  })
}
