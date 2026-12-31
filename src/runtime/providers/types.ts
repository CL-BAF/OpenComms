/**
 * Provider-agnostic inference contract for native agents.
 *
 * Adapters translate one provider's wire protocol into these types. They never
 * simulate a capability the provider lacks: capabilities() reports it as
 * "unsupported" or "unknown", and callers decide what to do.
 */

export type Support = "supported" | "unsupported" | "unknown"

export interface ProviderCapabilities {
  streaming: Support
  tool_calls: Support
  /** JSON-schema constrained output. */
  structured_output: Support
  reasoning_effort: Support
  /** Token usage reported with responses. */
  usage: Support
  model_listing: Support
  /** Aborting an in-flight request stops generation on the provider side. */
  cancellation: Support
  /** The provider reports a model's context window. */
  context_length: Support
}

export interface ModelInfo {
  id: string
  /** Context window in tokens when the provider reports it, otherwise null. */
  context_length: number | null
  owned_by?: string
}

/** A tool call requested by the model. Arguments stay as the model's JSON text
 * until the tool registry validates them. */
export interface ToolCall {
  id: string
  name: string
  arguments: string
}

/** A provider's own representation of an assistant turn (for example signed
 * thinking blocks). Replayed unchanged to the same kind of adapter, ignored by others. */
export interface ProviderContent {
  kind: string
  content: unknown
  /** Local replay evidence for native blocks. Never sent as provider fields. */
  replay?: { digest: string; context?: string }
}

export type ChatMessage =
  | { role: "user"; content: string }
  | { role: "assistant"; content: string; tool_calls?: ToolCall[]; provider_content?: ProviderContent }
  | { role: "tool"; tool_call_id: string; name: string; content: string; is_error?: boolean }

export interface ToolSpec {
  name: string
  description: string
  /** JSON Schema for the arguments object. */
  parameters: Record<string, unknown>
}

export type ReasoningEffort = "low" | "medium" | "high"

/**
 * Thrown by a driver when the runtime refused to let a request (or a metadata lookup) leave. It is never a provider failure: nothing was
 * sent for it, nothing is counted and nothing falls back. The reason is a short internal word, never provider text.
 */
export class DispatchDenied extends Error {
  constructor(readonly reason: string) {
    super("The request was not sent.")
    this.name = "DispatchDenied"
  }
}

export interface InferenceRequest {
  model: string
  /** System instructions, kept separate because providers place them differently. */
  system?: string
  /** Framed, changing observations. Keep these out of the instruction channel. */
  runtime_context?: string
  messages: ChatMessage[]
  tools?: ToolSpec[]
  max_output_tokens?: number
  temperature?: number
  reasoning_effort?: ReasoningEffort
  signal?: AbortSignal
  /**
   * Request-local hooks, set only for a driver that declares `reportsPhases`. They are plain functions: a driver never puts them in a
   * body, a header, an error, an event or a log.
   * `admit` is the one-use grant for the inference itself. A driver calls it synchronously, immediately before the call that may
   * send the request, and sends only if it returns null (a string is a denial reason). A second call is a denial.
   */
  admit?: () => string | null
  /** A reusable guard for a metadata lookup made for this request (a model listing and each of its pages). It never uses the grant. */
  metadata?: () => string | null
  /** "metadata" before such a lookup, "dispatch" at the moment the inference call may send bytes. A dispatch is not a receipt. */
  phase?: (phase: "metadata" | "dispatch") => void
  /** A cumulative usage snapshot seen mid-stream. Each valid field replaces the earlier one and is never added to it. */
  observe?: (usage: Usage) => void
}

export interface Usage {
  input_tokens: number | null
  output_tokens: number | null
  cached_input_tokens?: number | null
  reasoning_tokens?: number | null
}

export type StopReason = "end_turn" | "tool_use" | "max_tokens" | "content_filter" | "cancelled" | "other"

export type StreamEvent =
  | { type: "text"; delta: string }
  | { type: "reasoning"; delta: string }
  /** Emitted once per call, after its arguments are complete. */
  | { type: "tool_call"; call: ToolCall }
  | { type: "usage"; usage: Usage }
  /** Always the last event of a successful stream. */
  | { type: "done"; stop_reason: StopReason; provider_content?: ProviderContent; detail?: string }

export type ProviderErrorKind =
  | "authentication"
  | "permission"
  | "rate_limited"
  | "unavailable"
  | "invalid_request"
  | "context_length"
  | "not_found"
  | "cancelled"
  | "timeout"
  | "network"
  | "protocol"

const RETRYABLE: ReadonlySet<ProviderErrorKind> = new Set(["rate_limited", "unavailable", "timeout", "network"])

export class ProviderError extends Error {
  readonly retryable: boolean
  constructor(
    readonly kind: ProviderErrorKind,
    message: string,
    readonly status?: number,
    /** Server-requested delay before a retry, when it sent one. */
    readonly retry_after_ms?: number,
  ) {
    super(message)
    this.name = "ProviderError"
    this.retryable = RETRYABLE.has(kind)
  }
}

/** Local endpoint validation during adapter construction, before any request.
 * Keep the wire error kind stable without guessing the origin from message text. */
export class ProviderAddressError extends ProviderError {
  constructor(reason: string) {
    super("invalid_request", reason)
  }
}

export interface ProviderAdapter {
  /** Adapter protocol, for example "openai-compatible". */
  readonly kind: string
  /** True when the driver honours the request hooks and reports metadata and dispatch phases. */
  readonly reportsPhases?: boolean
  capabilities(): ProviderCapabilities
  /** `guard` is consulted before each request of the listing (each page); a string is a denial and the rest is not fetched. */
  listModels(signal?: AbortSignal, guard?: () => string | null): Promise<ModelInfo[]>
  /** One model turn. Throws ProviderError; never yields after "done". */
  stream(request: InferenceRequest): AsyncIterable<StreamEvent>
}

/** Where an adapter gets its secret. The secret itself is never stored in a
 * project or provider document. */
export type CredentialRef = { source: "none" } | { source: "env"; name: string } | { source: "store"; name: string }

export interface ModelPrice {
  /** Price per million input tokens, in the operator's chosen currency. */
  input_per_mtok: number
  output_per_mtok: number
}

/**
 * What an operator entered for a model. A side that was left out is UNKNOWN, never zero: only a pair with both sides present is a
 * price (a ModelPrice), and an explicit 0 and 0 is a free model. Settings keep an entry exactly as entered, so a round trip cannot
 * turn an unknown side into a number.
 */
export interface PricingEntry {
  input_per_mtok?: number
  output_per_mtok?: number
}

export interface ProviderConfig {
  /** Stable slug chosen by the operator, for example "local" or "anthropic". */
  id: string
  kind: "openai-compatible" | "anthropic"
  base_url: string
  credential: CredentialRef
  default_model?: string
  /** Non-secret extra headers. Values that look like credentials are refused. */
  headers?: Record<string, string>
  timeout_ms?: number
  max_retries?: number
  /** Operator-entered prices. Without a complete pair for the model, cost is reported as unavailable. */
  pricing?: Record<string, PricingEntry>
}
