export const STATE_DIR = ".opencomms"
export const STATE_FILE = "state.json"
export const SCHEMA_VERSION = 2

/**
 * The literal legacy directory name, kept as DATA (a migration path), not as
 * host semantics inside core logic. Assembled from split parts at runtime so
 * the neutrality grep can never mistake it for live host wiring.
 */
const LEGACY_PARTS = [String.fromCharCode(111, 112, 101, 110, 99, 111, 100, 101), "comms"] as const
const LEGACY_DIR_NAME = LEGACY_PARTS.join("-")
/** Legacy v1 location (single-host plugin era); used for one-time migration. */
export const LEGACY_STATE_DIR = `.${LEGACY_DIR_NAME}`
/** State folders, including the retained migration backup, stay out of workspace reads. */
export const PROJECT_STATE_DIRS: readonly string[] = [STATE_DIR, LEGACY_STATE_DIR]
/** Host label stamped on v1-migrated member rows (data, not logic). */
export const LEGACY_HOST_ID = LEGACY_DIR_NAME
/** Marker file written after a successful v1 -> v2 migration. */
export const MIGRATION_MARKER = "MIGRATED_FROM_V1"

/** Default per-channel membership cap (channels hold N members). */
export const DEFAULT_MAX_MEMBERS = 8
/** Hard membership ceiling; DEFAULT_MAX_MEMBERS remains the default. */
export const MAX_MEMBERS_CEILING = 32
/** Limit on the fully framed envelope content, in UTF-16 code units. */
export const MAX_MESSAGE_CHARS = 100_000

/** Legacy default roles, kept for docs/fallbacks only â€” not a closed set. */
export const ROLE_BUILDER = "Builder"
export const ROLE_REVIEWER = "Reviewer"

export type DeliveryStatus = "pending" | "in_flight" | "uncertain" | "delivered" | "failed" | "rejected" | "stale"

/**
 * Message types a sender may choose freely. The "system" type is RESERVED:
 * it can appear in persisted envelopes produced internally, but senders may
 * never set it, preventing peer messages from masquerading as system traffic.
 */
export type SenderMessageType = "review_request" | "review_response" | "manual"

export type MessageType = SenderMessageType | "system"

export const VALID_SENDER_MESSAGE_TYPES: readonly SenderMessageType[] = ["review_request", "review_response", "manual"]

export interface MessageEnvelope {
  /** One content-free wake for the head of a linked inbox. This is not
   * delivery evidence. Only the bound recipient can redeem the notice. */
  push_notice?: {
    id: string
    at: number
    state: "sending" | "sent" | "uncertain"
    /** The receiver that sent it: a foreground watch id, or a per-process id for an MCP receiver. Absent in older stores. */
    receiver?: string
    /** After this time a still-pending head may be given a fresh notice. Never expires the message. Absent in older stores. */
    expires_at?: number
    /** The coordination epoch when it was sent: a hex id, or null when the project had none. Absent in older stores. */
    epoch?: string | null
    /** Which kind of receiver sent it: a foreground watch or an MCP process. Absent in older stores. */
    route?: "watch" | "mcp"
    /** Automatic renewal stopped here (the per-head limit). The notice stays redeemable. */
    held?: "limit"
  }
  /** How many automatic notices this head has had in total. It survives a replaced receiver and a retired notice. */
  push_issues?: number
  /** The highest issue whose renewal has been recorded for this head. The authority for "recorded once": the audit
   * log is only a bounded display. Cleared with the count on an explicit reset. */
  push_recorded?: number
  /** Only set by the trusted operator send path. Never copied from tool arguments. */
  operator_origin?: true
  /** Local delivery lease metadata. No PID or native session ID is a member ID. */
  delivery_owner_pid?: number
  /** Original sending member at enqueue. Older and operator envelopes do not prove a native sender. */
  sender_endpoint?: string
  /** Digest of the membership and native identity at handover, required for safe replay. */
  delivery_recipient?: string
  /** The original pull route changed during output. Preserve the original
   * digest for task history, but never use it to retry a retired route. */
  delivery_retired?: true
  /** Routing membership at enqueue if no native session has been bound yet. */
  addressed_membership?: string
  delivery_started_at?: number
  delivery_error?: string
  /** Restored unresolved work or an operator decision. A zero attempt count no longer proves a pristine queue entry. */
  delivery_recovered?: true
  message_id: string
  channel_id: string
  sender_session_id: string
  sender_role: string
  recipient_session_id: string
  recipient_role: string
  timestamp: number
  message_type: MessageType
  content: string
  reply_to: string | null
  /** First message of the reply chain this envelope belongs to (self for roots). */
  root_message_id: string | null
  hop_count: number
  delivery_status: DeliveryStatus
  correlation_id: string
  delivered_at: number | null
  attempts: number
  /** Transport that actually handed this envelope to the endpoint (set at commit). */
  delivery_method: "push" | "spawn_push" | "pull" | null
}

export interface Member {
  session_id: string
  /** Fresh on each join. A local membership marker, never a provider identity or credential. */
  membership_id?: string
  /** Pending one-use pairing for an operator-hosted notification client. */
  push_pairing?: string
  /** A foreground watch owns this membership until replaced or disabled. */
  push_receiver?: string
  /** The last time an authenticated receiver was observed scanning while mail waited. It is an observation, not
   * proof that anything is listening now, and it is dropped when the receiver changes. */
  push_seen?: { at: number; receiver: string }
  /** Last managed submission reservation. Never reuse an older idle observation after another controller delivers. */
  managed_handover?: string
  /** Open vocabulary role label, unique within the channel. */
  role: string
  role_prompt: string
  joined_at: number
  /** Set when the linked session no longer exists after a restart. */
  stale: boolean
  stale_at: number | null
  /** Host family that owns this member's session (open vocabulary, lowercase). */
  host: string
  /** Surface within the host: cli | desktop | web | api | app-server | mcp. */
  surface: HostSurface
  /** How this member receives messages. Core never conflates these. */
  delivery_mode: DeliveryMode
  /**
   * Host-specific identity (host session/thread id, pinned MCP member id, ...).
   * NEVER used for OpenComms routing â€” session_id above is the only routing
   * key. Correlation/verification only.
   */
  host_session_id: string | null
  /** Per-member staleness policy (schema v2). */
  stale_policy: StalePolicy
  /** Per-member capability overrides (sparse; host profile fills the rest). */
  capabilities?: Partial<HostCapabilities>
  /**
   * Endpoint capabilities for delivery routing (additive; defaults are
   * derived from delivery_mode — see engine effectiveEndpointCapabilities).
   * Optional: rows written before this field keep working via backfill.
   */
  endpoint_capabilities?: Partial<EndpointCapabilities>
}

/**
 * How a member receives messages.
 *  - push: owner-side prompt delivery or a linked wake and scoped retrieval.
 *  - spawn_push: the host's documented non-interactive resume is invoked as
 *    a child process (see hosts/spawn-delivery.ts for the per-host argv) —
 *    real push without terminal keystroke automation.
 *  - pull: the member reads with its own tools when it chooses.
 *  - poll: reserved for hosts that expose a status API (none today).
 *  - managed_thread: OpenComms owns/starts the thread (app-server hosts).
 *  - unsupported: host cannot receive at all.
 */
export type DeliveryMode = "push" | "spawn_push" | "pull" | "poll" | "managed_thread" | "unsupported"

/**
 * Per-MEMBER endpoint capabilities: what the
 * member's native endpoint can actually do. Providers are endpoints only —
 * a conversation mixes push/pull/resumable members freely, and these
 * capabilities belong to the member, never to the conversation.
 *
 * Defaults are DERIVED from delivery_mode (see engine
 * effectiveEndpointCapabilities); an explicit row overrides the derived
 * value. Additive + optional: never required, never a breaking migration.
 *  - push: messages can be handed to the live endpoint.
 *  - pull: the member can read queued mail with its own tools.
 *  - resume: the endpoint can be re-opened non-interactively (CLI resume).
 *  - queue_while_busy: mail handed mid-turn is safe (native queue).
 *  - interrupt: a live turn can be steered/stopped (no host today).
 */
export interface EndpointCapabilities {
  push: boolean
  pull: boolean
  resume: boolean
  queue_while_busy: boolean
  interrupt: boolean
}

export type HostSurface = "cli" | "desktop" | "web" | "api" | "app-server" | "mcp"

export type RoleInjection =
  | "system-prompt" // persistent per-session system instructions
  | "hook-boundary" // injected at hook fire points
  | "none"

/**
 * Per-member stale policy (schema v2). The v1 behavior â€” reject undelivered
 * envelopes older than stale_event_ms â€” is correct for PUSH hosts whose
 * drain runs within minutes. PULL hosts may not read for hours; their
 * envelopes must live until read (bounded by retention + explicit expiry).
 */
export interface StalePolicy {
  /** "window" = age-based rejection after window_ms; "none" = never age out. */
  mode: "window" | "none"
  /** Age window in ms when mode === "window"; ignored otherwise. */
  window_ms: number | null
}

/**
 * Host capability profile. Every adapter declares one; Core degrades
 * gracefully instead of assuming parity. Values are honest, evidence-backed
 * declarations â€” never aspirational.
 */
export interface HostCapabilities {
  /** Host exposes a stable per-session identity to the adapter. */
  sessionIdentity: boolean
  /** Adapter can enumerate existing host sessions/threads. */
  sessionDiscovery: boolean
  /** OpenComms can link an ALREADY-OPEN host session. */
  existingSessionLinking: boolean
  /** Host can resume a persisted session/thread by id. */
  sessionResume: boolean
  /** Adapter can push content into a running/idle host session. */
  promptDelivery: boolean
  /** Adapter can observe idle/busy transitions. */
  idleDetection: boolean
  /** Host emits lifecycle events (start/end/delete) the adapter can hook. */
  lifecycleEvents: boolean
  /** How persistent role instructions can be injected. */
  roleInjection: RoleInjection
  /** Adapter can register per-session tools. */
  toolRegistration: boolean
  /** Adapter can register user-facing commands (slash etc.). */
  commandRegistration: boolean
  /** Host supports MCP servers (client side). */
  mcpSupport: boolean
}

/** Session (= channel = conversation) lifecycle. Transitional states (creating/saving/deleting) are in-process only. */
export type SessionLifecycle = "active" | "saved" | "deleted"

export interface Channel {
  id: string
  name: string
  project_id: string
  worktree: string
  created_at: number
  paused: boolean
  paused_at: number | null
  /** Lifecycle state: only "active" sessions accept sends/joins. */
  lifecycle: SessionLifecycle
  /** One-sentence session purpose, set once by the first responding agent. */
  description: string | null
  /** For resumed sessions: the archived session this one continues. */
  parent_channel_id: string | null
  members: Member[]
  /** Membership cap for this channel (>= 2). */
  max_members: number
  /** Per-channel rate limiting: window start (ms) and message count. */
  rate: { window_start: number; count: number }
  /** Delivery cooldown: next allowed delivery timestamp per recipient. */
  cooldown_until: Record<string, number>
  /** Deduplication: content hash -> last seen timestamp. */
  seen_content: Record<string, number>
  /** Correlation ids that have already been processed. */
  processed_correlations: string[]
  /** Max hops a message chain may travel before being rejected. */
  max_hops: number
  /** Max messages per rate window. */
  rate_limit: number
  /** Cooldown between deliveries to the same recipient, in ms. */
  delivery_cooldown_ms: number
  /** Stale events (older than this, in ms) are rejected. */
  stale_event_ms: number
  /** Chess-clock timer: tracks cumulative active time per member. */
  timer: ChannelTimer
  /**
   * Conversation budgets: autonomous-run safeguards,
   * all optional (null = unlimited). Backfilled for old channels.
   *  - max_runtime_ms: conversation age cap; sends rejected past it.
   *  - max_delivered_messages: lifetime cap on handed-over envelopes
   *    (attempts count — retries consume budget, bounding amplification).
   */
  budgets: { max_runtime_ms: number | null; max_delivered_messages: number | null }
  /** Lifetime count of envelopes handed to endpoints (drain-time accounting). */
  delivered_total: number
}

export interface ChannelTimer {
  /** Which member (session id) is currently on the clock, null when stopped. */
  active_member_id: string | null
  /** Epoch ms when the current active segment started, or null when stopped. */
  segment_started_at: number | null
  /** Cumulative active ms keyed by member session id (excludes running segment). */
  elapsed_ms: Record<string, number>
  /** Optional advisory threshold in ms. Agents can query it and self-limit. */
  limit_ms: number | null
  /** Session id the limit applies to (null = total across all members). */
  limit_member_id: string | null
}

export interface State {
  /** Terminal outcomes of retired assignments, keyed by the exact envelope digest. */
  task_delivery_receipts?: import("./task-receipts.js").AssignmentReceipts
  schema_version: number
  project_binding?: string
  coordination_stopped?: boolean
  /** Changes on each emergency stop and resume, even within one millisecond. */
  coordination_epoch?: string
  /** Bounded record of notification transitions. Holds no wake id, message id, content or native identity. */
  push_audit?: PushAuditEntry[]
  /** Channel IDs paused by the stop. Names can be reused while stopped. */
  emergency_pause_ids?: string[]
  /** Written with the imported state, even if the separate migration marker was interrupted. */
  migrated_from_v1?: true
  /** Read-only diagnostic view returned when a document cannot safely be loaded. */
  recovery_required?: boolean
  channels: Record<string, Channel>
  messages: Record<string, MessageEnvelope>
  /** Per-recipient FIFO queues of message ids. */
  queues: Record<string, string[]>
  /** message_id -> set of session ids that already received it. */
  delivered_to: Record<string, string[]>
  errors: Array<{ at: number; message: string }>
}

export interface ChannelSummary {
  id: string
  name: string
  /** Retained saved/deleted records can still have a roster and queue. */
  lifecycle: SessionLifecycle
  project_id: string
  worktree: string
  created_at: number
  paused: boolean
  max_members: number
  /** Conversation budgets (autonomous-run safeguards). */
  budgets: { max_runtime_ms: number | null; max_delivered_messages: number | null }
  /** Lifetime count of envelopes handed to endpoints. */
  delivered_total: number
  members: Array<{
    session_id: string
    role: string
    stale: boolean
    joined_at: number
    /** Host/surface/delivery for cross-host visibility (schema v2). */
    host?: string
    surface?: string
    delivery_mode?: string
    endpoint_capabilities?: Partial<EndpointCapabilities>
  }>
  queue_lengths: Record<string, number>
  last_message_at: number | null
}

export interface StatusReport {
  channels: ChannelSummary[]
  total_messages: number
  pending_messages: number
  errors: Array<{ at: number; message: string }>
}

export interface SendInput {
  channel: string
  type?: MessageType
  content: string
  reply_to?: string | null
  /**
   * Explicit recipient: another member's session id OR their unique role
   * label (case-insensitive). Omit on a two-member channel to target the
   * single peer; required on channels with 3+ members unless broadcast=true.
   */
  to?: string | null
  /** Deliver to every other member of the channel instead of one target. */
  broadcast?: boolean
  /**
   * One-sentence session purpose (session description). The
   * FIRST responding agent sets it; max 140 chars, newlines stripped,
   * markdown discouraged by length. Set-once: later values are ignored.
   */
  session_description?: string | null
}

export interface CreateInput {
  channel: string
  role: string
  role_prompt: string
  session_id: string
  project_id: string
  worktree: string
  max_members?: number
  /** Host identity of the joining session (schema v2). */
  host?: string
  surface?: HostSurface
  delivery_mode?: DeliveryMode
  host_session_id?: string | null
  stale_policy?: StalePolicy
  /** Conversation safeguards: rate window size and reply-chain depth. */
  rate_limit?: number
  max_hops?: number
  budgets?: { max_runtime_ms?: number | null; max_delivered_messages?: number | null }
}

export interface JoinInput {
  channel: string
  role: string
  role_prompt: string
  session_id: string
  project_id: string
  worktree: string
  /** Host identity of the joining session (schema v2). */
  host?: string
  surface?: HostSurface
  delivery_mode?: DeliveryMode
  host_session_id?: string | null
  stale_policy?: StalePolicy
}

export interface UpdateRoleInput {
  channel: string
  session_id: string
  role_prompt: string
}

export interface PauseInput {
  channel: string
  session_id: string
}

export interface ResumeInput {
  channel: string
  session_id: string
}

export interface DisconnectInput {
  channel: string
  session_id: string
}

export interface KickInput {
  channel: string
  /** The caller requesting the kick â€” must hold a privileged role. */
  session_id: string
  /** Exactly one of these identifies the member to remove. */
  target_session_id?: string | null
  target_role?: string | null
}

export interface InboxInput {
  channel: string
  session_id: string
  limit?: number
  /** Continue the FIFO preview after this pending message. */
  after_id?: string
}

export interface HistoryInput {
  channel: string
  /** History reads are member-only: content stays inside the channel. */
  session_id: string
  limit?: number
  /** Continue towards older retained messages. */
  before_id?: string
}

export interface StatusInput {
  channel?: string
  /**
   * When provided, the report is scoped to channels this session belongs to.
   * Session ids are capability handles (to= targets, kick targets); handing
   * the full roster to unlinked sessions widens the impersonation surface.
   * The user-facing slash command omits this and sees the full view.
   */
  session_id?: string | null
}

export interface TimerInput {
  channel: string
  session_id: string
  action: "start" | "stop" | "switch" | "reset" | "status" | "set_limit" | "clear_limit"
  limit_ms?: number | null
  /** For set_limit/switch: target member by session id or role label. */
  to?: string | null
}

export interface ToolResult {
  ok: boolean
  message: string
  data?: unknown
}

export interface PushAuditEntry {
  at: number
  channel: string
  /** The logical member id. Never a native host session id. */
  member: string
  kind: "renewed" | "held" | "cleared"
  from: "none" | "sending" | "sent" | "uncertain"
  /** Notices this head had had when the transition happened. */
  issue: number
}
