/** A scripted ProviderAdapter for deterministic runtime tests. Each model call
 * is answered by the script function. It is a test fixture, never presented
 * as a provider integration. */
import {
  ProviderError,
  type InferenceRequest,
  type ProviderAdapter,
  type StreamEvent,
  type ToolCall,
} from "../../../src/runtime/providers/types.js"

export type Reply = {
  text?: string
  calls?: Array<{ name: string; args: Record<string, unknown> }>
  hang?: boolean
  usage?: [number, number] | null
  stop?: "max_tokens" | "content_filter"
}
export type Script = (request: InferenceRequest, call: number) => Reply | Promise<Reply>

let callSeq = 0

export class ScriptedAdapter implements ProviderAdapter {
  readonly kind = "scripted"
  readonly requests: InferenceRequest[] = []
  constructor(private readonly script: Script) {}
  capabilities() {
    return {
      streaming: "supported",
      tool_calls: "supported",
      structured_output: "unsupported",
      reasoning_effort: "unsupported",
      usage: "supported",
      model_listing: "supported",
      cancellation: "supported",
      context_length: "unknown",
    } as const
  }
  async listModels() {
    return [{ id: "scripted-model", context_length: 100_000 }]
  }
  async *stream(request: InferenceRequest): AsyncGenerator<StreamEvent> {
    this.requests.push(request)
    const reply = await this.script(request, this.requests.length)
    if (reply.hang) {
      yield { type: "text", delta: "thinking…" }
      await new Promise<void>((_resolve, reject) => {
        if (request.signal?.aborted) reject(new ProviderError("cancelled", "cancelled"))
        request.signal?.addEventListener("abort", () => reject(new ProviderError("cancelled", "cancelled")), {
          once: true,
        })
      })
    }
    if (reply.text) yield { type: "text", delta: reply.text }
    const calls: ToolCall[] = (reply.calls ?? []).map((c) => ({
      id: `call_${++callSeq}`,
      name: c.name,
      arguments: JSON.stringify(c.args),
    }))
    for (const call of calls) yield { type: "tool_call", call }
    if (reply.usage !== null) {
      const [input, output] = reply.usage ?? [100, 20]
      yield { type: "usage", usage: { input_tokens: input, output_tokens: output } }
    }
    yield { type: "done", stop_reason: reply.stop ?? (calls.length ? "tool_use" : "end_turn") }
  }
}

/** The last tool result in a request, if any. */
export function lastToolResult(request: InferenceRequest): string {
  for (let i = request.messages.length - 1; i >= 0; i--) {
    const m = request.messages[i]!
    if (m.role === "tool") return m.content
    if (m.role === "user") return ""
  }
  return ""
}

export function lastUser(request: InferenceRequest): string {
  for (let i = request.messages.length - 1; i >= 0; i--) {
    const m = request.messages[i]!
    if (m.role === "user") return m.content
  }
  return ""
}

export const isMaster = (request: InferenceRequest) => (request.system ?? "").includes("acting as the master AI")
