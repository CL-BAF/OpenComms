import { isAssignment, retireAssignments } from "./task-receipts.js"
import { safeKey, validMemberId } from "./identity.js"
import { matchesLiveWorktree } from "./project-path.js"
import { boundedPage, formatUntrustedMessage, liveMessageView, UNTRUSTED_NOTE } from "./message-view.js"
export { formatUntrustedMessage } from "./message-view.js"
import { createHash, randomUUID } from "node:crypto"
import {
  DEFAULT_MAX_MEMBERS,
  MAX_MEMBERS_CEILING,
  MAX_MESSAGE_CHARS,
  VALID_SENDER_MESSAGE_TYPES,
  type Channel,
  type ChannelSummary,
  type ChannelTimer,
  type CreateInput,
  type DeliveryMode,
  type DeliveryStatus,
  type DisconnectInput,
  type EndpointCapabilities,
  type HistoryInput,
  type HostSurface,
  type InboxInput,
  type JoinInput,
  type KickInput,
  type Member,
  type MessageEnvelope,
  type MessageType,
  type PauseInput,
  type ResumeInput,
  type SendInput,
  type State,
  type StatusInput,
  type StatusReport,
  type StalePolicy,
  type TimerInput,
  type ToolResult,
  type UpdateRoleInput,
} from "./types.js"

export const DEFAULT_MAX_HOPS = 4
export const DEFAULT_RATE_LIMIT = 20
export const DEFAULT_DELIVERY_COOLDOWN_MS = 1_000
export const DEFAULT_STALE_EVENT_MS = 5 * 60_000
/** Hard retention cap on persisted envelopes; older ones are pruned. */
export const MAX_PERSISTED_MESSAGES = 2_000
/** Per-message description cap (one short sentence). */
export const MAX_SESSION_DESCRIPTION = 140
/**
 * How many NEW active sessions a single archive may spawn (rename ladder
 * name, name-r2, name-r3...). Bounds resume-name flooding.
 */
export const MAX_RESUME_LADDER = 8

export function lifecycleRefusal(channel: Channel, op: string): string | null {
  if (channel.lifecycle === "active") return null
  const hint =
    channel.lifecycle === "saved"
      ? `The session is SAVED (archived). Resume it first: opencomms session resume ${channel.name} (creates a new active session with the archived context).`
      : "The session was DELETED and gives no future context."
  return `Cannot ${op} on a ${channel.lifecycle} session. ${hint}`
}

/**
 * Structured rejection reason for invalid message types. The plugin layer
 * branches on this instead of string-matching error text (which would
 * silently break whenever the message wording changes).
 */
export const REJECT_REASON_INVALID_MESSAGE_TYPE = "invalid_message_type"

/** Channel names are lowercase slugs: start alnum, then alnum/-/_ . */
const CHANNEL_NAME_PATTERN = /^[a-z0-9][a-z0-9-_]*$/
/** Roles: 1-32 chars, letter first, then letters/digits/spaces/-/_ . */
const ROLE_PATTERN = /^[A-Za-z][A-Za-z0-9 _-]{0,31}$/

/**
 * Normalize an open-vocabulary role label. Returns the trimmed label or null
 * when it does not satisfy the structural pattern.
 */
export function normalizeRole(role: string): string | null {
  if (typeof role !== "string") return null
  const trimmed = role.trim().replace(/\s+/g, " ")
  if (!ROLE_PATTERN.test(trimmed)) return null
  return trimmed
}

export function normalizeChannelName(name: string): string {
  return typeof name === "string" ? name.trim().toLowerCase() : ""
}

/**
 * Pure check for the generic invariant: only verifiable, non-child sessions
 * may be linked. Host adapters supply the host-specific parent id; null/undefined means "root" for that host. The
 * ADAPTER decides whether the host concept applies at all — core stays
 * host-neutral and only sees an opaque parent id.
 */
export function assertNotChildSession(parentSessionId: string | undefined | null, sessionId: string): string | null {
  if (parentSessionId && parentSessionId.length > 0) {
    return `Session ${sessionId} is a child session (parent ${parentSessionId}). OpenComms only links root sessions; use a root session to create or join a channel.`
  }
  return null
}

export function contentHash(content: string): string {
  return createHash("sha256").update(content).digest("hex").slice(0, 32)
}

/** Dedup key scopes repeated-content detection per sender. */
function dedupKey(senderSessionId: string, hash: string): string {
  return `${senderSessionId}:${hash}`
}

export function newMessageId(): string {
  return `ocm_${randomUUID().replace(/-/g, "")}`
}

export function newChannelId(): string {
  return `chn_${randomUUID().replace(/-/g, "")}`
}

export function newCorrelationId(): string {
  return `cor_${randomUUID().replace(/-/g, "")}`
}

export function defaultTimer(): ChannelTimer {
  return {
    active_member_id: null,
    segment_started_at: null,
    elapsed_ms: {},
    limit_ms: null,
    limit_member_id: null,
  }
}

/** Default member profile: CLI-style PUSH member with window staleness. */
export function defaultStalePolicy(): StalePolicy {
  return { mode: "window", window_ms: DEFAULT_STALE_EVENT_MS }
}

/**
 * Effective per-member endpoint capabilities: mode-derived defaults
 * overridden by the member's explicit endpoint_capabilities row. Providers
 * are endpoints only — this is the routing-facing view of what a member's
 * native session can do, independent of provider identity.
 */
export function effectiveEndpointCapabilities(member: {
  delivery_mode: DeliveryMode
  endpoint_capabilities?: Partial<EndpointCapabilities>
}): EndpointCapabilities {
  const derived: Record<DeliveryMode, EndpointCapabilities> = {
    push: { push: true, pull: true, resume: false, queue_while_busy: true, interrupt: false },
    spawn_push: { push: true, pull: true, resume: true, queue_while_busy: false, interrupt: false },
    pull: { push: false, pull: true, resume: false, queue_while_busy: true, interrupt: false },
    poll: { push: false, pull: true, resume: false, queue_while_busy: true, interrupt: false },
    managed_thread: { push: true, pull: true, resume: true, queue_while_busy: true, interrupt: false },
    unsupported: { push: false, pull: false, resume: false, queue_while_busy: false, interrupt: false },
  }
  const base = derived[member.delivery_mode] ?? derived["unsupported"]!
  return { ...base, ...(member.endpoint_capabilities ?? {}) }
}

/**
 * Fill the schema-v2 member model for a joining session. Adapters pass
 * host/surface/delivery_mode; Core fills conservative defaults so legacy
 * callers keep working unchanged (push delivery, window staleness). The
 * host field is an open-vocabulary label supplied by the adapter.
 */
export function makeMember(
  input: {
    session_id: string
    role: string
    role_prompt: string
    host?: string | undefined
    surface?: HostSurface | undefined
    delivery_mode?: DeliveryMode | undefined
    host_session_id?: string | null | undefined
    stale_policy?: StalePolicy | undefined
    endpoint_capabilities?: Partial<EndpointCapabilities> | undefined
  },
  now: number,
): Member {
  const deliveryMode = input.delivery_mode ?? "push"
  return {
    session_id: input.session_id,
    role: input.role,
    role_prompt: input.role_prompt,
    joined_at: now,
    membership_id: randomUUID().replaceAll("-", ""),
    stale: false,
    stale_at: null,
    host: input.host ?? "generic",
    surface: input.surface ?? "cli",
    delivery_mode: deliveryMode,
    host_session_id: input.host_session_id ?? null,
    stale_policy: input.stale_policy ?? { mode: "window", window_ms: DEFAULT_STALE_EVENT_MS },
    endpoint_capabilities: {
      ...effectiveEndpointCapabilities({ delivery_mode: deliveryMode }),
      ...(input.endpoint_capabilities ?? {}),
    },
  }
}

/** Compute cumulative ms for a member, including the in-progress segment. */
export function timerElapsed(timer: ChannelTimer, memberId: string, now: number = Date.now()): number {
  const base = timer.elapsed_ms[memberId] ?? 0
  if (timer.active_member_id === memberId && timer.segment_started_at !== null) {
    return base + (now - timer.segment_started_at)
  }
  return base
}

/** Per-member elapsed snapshot including any running segment. */
export function timerElapsedAll(timer: ChannelTimer, now: number = Date.now()): Record<string, number> {
  const out: Record<string, number> = {}
  for (const key of Object.keys(timer.elapsed_ms)) out[key] = timer.elapsed_ms[key] ?? 0
  if (timer.active_member_id !== null && timer.segment_started_at !== null) {
    // The active member's total MUST include the in-progress segment —
    // otherwise status/total/limit checks report 0 while the clock runs.
    out[timer.active_member_id] = timerElapsed(timer, timer.active_member_id, now)
  }
  return out
}

/** Total elapsed across all members, including the in-progress segment. */
export function timerTotal(timer: ChannelTimer, now: number = Date.now()): number {
  let sum = 0
  for (const value of Object.values(timerElapsedAll(timer, now))) sum += value
  return sum
}

/** Fold the running segment into elapsed_ms without changing who is active. */
function foldRunningSegment(timer: ChannelTimer, now: number): void {
  if (timer.active_member_id === null || timer.segment_started_at === null) return
  const id = timer.active_member_id
  const current = timer.elapsed_ms[id] ?? 0
  timer.elapsed_ms[id] = current + (now - timer.segment_started_at)
}

/** Returns true when the configured limit is reached or exceeded. */
export function timerLimitReached(timer: ChannelTimer, now: number = Date.now()): boolean {
  if (timer.limit_ms === null || timer.limit_ms <= 0) return false
  if (timer.limit_member_id !== null) {
    return timerElapsed(timer, timer.limit_member_id, now) >= timer.limit_ms
  }
  return timerTotal(timer, now) >= timer.limit_ms
}

function ok(message: string, data?: unknown): ToolResult {
  return { ok: true, message, data }
}

function fail(message: string): ToolResult {
  return { ok: false, message }
}

function findChannel(state: State, name: string): Channel | undefined {
  const key = normalizeChannelName(name)
  return Object.hasOwn(state.channels, key) ? state.channels[key] : undefined
}

function memberOf(channel: Channel, sessionId: string): Member | undefined {
  return channel.members.find((m) => m.session_id === sessionId)
}

export function isMember(state: State, sessionId: string): boolean {
  return Object.values(state.channels).some((c) => c.members.some((m) => m.session_id === sessionId))
}

/** Member IDs are opaque. Roles are human labels. Never silently pick
 * between a role and another member's ID. */
export function uniqueTarget(members: Member[], input: string): Member | undefined {
  const wanted = input.trim()
  const matches = members.filter((m) => m.session_id === wanted || m.role.toLowerCase() === wanted.toLowerCase())
  return matches.length === 1 ? matches[0] : undefined
}

interface RecipientResolution {
  result?: ToolResult
  recipients?: Member[]
}

/**
 * Resolve the intended recipients for an outgoing message:
 *  - explicit `to`: another member's session id or unique role label;
 *  - `broadcast`: every other member;
 *  - otherwise: on a two-member channel, the single peer; on larger channels,
 *    an error asking the sender to disambiguate (never silently guessed).
 */
function resolveRecipients(
  channel: Channel,
  senderSessionId: string,
  to?: string | null,
  broadcast?: boolean,
): RecipientResolution {
  const others = channel.members.filter((m) => m.session_id !== senderSessionId)

  if (broadcast) {
    if (others.length === 0) {
      return { result: fail(`Channel "${channel.name}" has no other member to receive.`) }
    }
    return { recipients: others.filter((m) => !m.stale) }
  }

  if (to && to.trim()) {
    const wanted = to.trim()
    const target = uniqueTarget(others, wanted)
    if (!target) {
      const roster = others.map((m) => `${m.role} (${m.session_id})`).join(", ")
      return {
        result: fail(`No other member matches "${wanted}" on channel "${channel.name}". Members: ${roster}.`),
      }
    }
    if (target.stale) {
      return {
        result: fail(
          `Target member ${target.role} (${target.session_id}) is marked stale — it no longer exists. Rejoin or repair the channel first.`,
        ),
      }
    }
    return { recipients: [target] }
  }

  if (others.length === 0) {
    return { result: fail(`Channel "${channel.name}" has no other member to receive.`) }
  }
  if (others.some((m) => m.stale) && others.length === 1) {
    const stale = others[0]!
    return {
      result: fail(
        `The only other member (${stale.role}, ${stale.session_id}) is marked stale — it no longer exists. Rejoin or repair the channel first.`,
      ),
    }
  }
  if (others.length > 1) {
    return {
      result: fail(
        `Channel "${channel.name}" has ${others.length} other members. Specify to=<session_id|role> or broadcast=true.`,
      ),
    }
  }
  return { recipients: [others[0]!] }
}

const outstandingHandover = (status: DeliveryStatus) => status === "in_flight" || status === "uncertain"
function holdsSession(m: MessageEnvelope): boolean {
  return outstandingHandover(m.delivery_status) || (m.delivery_status === "pending" && isAssignment(m))
}
function hasOutstandingHandovers(state: State, channelId: string) {
  return Object.values(state.messages).some((m) => m.channel_id === channelId && holdsSession(m))
}
const protectedStatus = (status: DeliveryStatus) => status === "pending" || outstandingHandover(status)

/** Select only terminal history, keeping insertion order for equal timestamps.
 * A single eviction is the common case once the store is full. */
function oldestTerminal(state: State, ids: string[], count: number): string[] {
  if (count === 1) {
    let oldest: MessageEnvelope | undefined
    for (const id of ids) {
      const msg = state.messages[id]!
      if (!protectedStatus(msg.delivery_status) && (!oldest || msg.timestamp < oldest.timestamp)) oldest = msg
    }
    return oldest ? [oldest.message_id] : []
  }
  return ids
    .filter((id) => !protectedStatus(state.messages[id]!.delivery_status))
    .sort((a, b) => state.messages[a]!.timestamp - state.messages[b]!.timestamp)
    .slice(0, count)
}

/** Plan a whole send without touching history. The caller must complete all
 * other checks before applying these evictions in the same synchronous call. */
function retentionForSend(state: State, count: number): string[] | null {
  const ids = Object.keys(state.messages)
  const excess = ids.length + count - MAX_PERSISTED_MESSAGES
  if (excess <= 0) return []
  const removable = oldestTerminal(state, ids, excess)
  return removable.length === excess ? removable : null
}

function evictHistory(state: State, removable: string[]): void {
  retireAssignments(state, removable)
  for (const id of removable) {
    delete state.messages[id]
    delete state.delivered_to[id]
  }
  for (const [recipient, queue] of Object.entries(state.queues)) {
    state.queues[recipient] = queue.filter((id) => Object.hasOwn(state.messages, id))
  }
}

/** Evict oldest terminal history only. Never silently discard pending work. */
export function pruneMessages(state: State): void {
  const ids = Object.keys(state.messages)
  const excess = ids.length - MAX_PERSISTED_MESSAGES
  if (excess > 0) evictHistory(state, oldestTerminal(state, ids, excess))
}

/** Sweep expired seen_content entries (TTL = stale window). */
function sweepSeenContent(channel: Channel, now: number): void {
  for (const key of Object.keys(channel.seen_content)) {
    const ts = channel.seen_content[key]
    if (ts !== undefined && now - ts >= channel.stale_event_ms) {
      delete channel.seen_content[key]
    }
  }
}

function clampOptionalInt(value: number | undefined | null, min: number, max: number, fallback: number): number {
  if (value === undefined || value === null || !Number.isFinite(value)) return fallback
  return Math.max(min, Math.min(max, Math.floor(value)))
}

function clampOptionalPositive(value: number | undefined | null, min: number, max: number): number | null {
  if (value === undefined || value === null || !Number.isFinite(value)) return null
  return Math.max(min, Math.min(max, Math.floor(value)))
}

/** Conversation budget guard shared by sends and every handover attempt. */
function budgetRefusal(channel: Channel, now: number): string | null {
  const budgets = channel.budgets
  if (!budgets) return null
  if (budgets.max_runtime_ms !== null && now - channel.created_at > budgets.max_runtime_ms) {
    return `Conversation "${channel.name}" has exhausted its runtime budget (${Math.round(budgets.max_runtime_ms / 60_000)} min). Pause, extend, or start a new conversation.`
  }
  if (budgets.max_delivered_messages !== null && channel.delivered_total >= budgets.max_delivered_messages) {
    return `Conversation "${channel.name}" has exhausted its message budget (${budgets.max_delivered_messages} delivered). Pause, raise the budget, or start a new conversation.`
  }
  return null
}

/**
 * OPERATOR session creation (GUI [+ New Session] / CLI backend): creates an
 * ACTIVE session with ZERO members — agents join it with their real host
 * sessions afterwards. Same validation + budgets as createChannel.
 */
export function createSessionAsOperator(
  state: State,
  input: {
    channel: string
    project_id: string
    worktree: string
    max_members?: number
    rate_limit?: number
    max_hops?: number
    budgets?: { max_runtime_ms?: number | null; max_delivered_messages?: number | null }
  },
): ToolResult {
  const name = normalizeChannelName(input.channel)
  if (!name) return fail("Session name is required.")
  if (name.length > 64) return fail("Session name must be 64 characters or fewer.")
  if (!safeKey(name) || !CHANNEL_NAME_PATTERN.test(name)) {
    return fail(
      'Session names may only contain lowercase letters, digits, "-" and "_", starting with a letter or digit.',
    )
  }
  if (!input.project_id) return fail("Project id is required.")
  if (!input.worktree) return fail("Worktree is required.")
  if (findChannel(state, name)) {
    return fail(`Session "${input.channel}" already exists.`)
  }
  const maxMembers = clampOptionalInt(input.max_members, 2, MAX_MEMBERS_CEILING, DEFAULT_MAX_MEMBERS)
  const channel: Channel = {
    id: newChannelId(),
    name,
    project_id: input.project_id,
    worktree: input.worktree,
    created_at: Date.now(),
    paused: false,
    paused_at: null,
    lifecycle: "active",
    description: null,
    parent_channel_id: null,
    members: [],
    max_members: maxMembers,
    rate: { window_start: Date.now(), count: 0 },
    cooldown_until: {},
    seen_content: {},
    processed_correlations: [],
    max_hops: clampOptionalInt(input.max_hops, 1, 50, DEFAULT_MAX_HOPS),
    rate_limit: clampOptionalInt(input.rate_limit, 1, 1000, DEFAULT_RATE_LIMIT),
    delivery_cooldown_ms: DEFAULT_DELIVERY_COOLDOWN_MS,
    stale_event_ms: DEFAULT_STALE_EVENT_MS,
    timer: defaultTimer(),
    budgets: {
      max_runtime_ms: clampOptionalPositive(input.budgets?.max_runtime_ms, 60_000, 30 * 24 * 60 * 60_000),
      max_delivered_messages: clampOptionalPositive(input.budgets?.max_delivered_messages, 1, 1_000_000),
    },
    delivered_total: 0,
  }
  state.channels[name] = channel
  return ok(`Session "${input.channel}" created (empty — share the join command with agents).`, {
    channel_id: channel.id,
    name,
  })
}

/**
 * Sentinel project ids — labels meaning "some local project" (the GUI/CLI/
 * MCP operator surfaces each minted their own; see joinChannel: a sentinel
 * on either side cannot mismatch a real project identity, while the
 * worktree path stays the strict isolation anchor).
 */
const SENTINEL_PROJECT_IDS = new Set(["local-project", "gui-local-project", "cli-local-project"])

export function isSentinelProjectId(projectId: string): boolean {
  return SENTINEL_PROJECT_IDS.has(projectId)
}

function registrationError(state: State, input: JoinInput): string | null {
  if (!validMemberId(input.session_id)) return "A valid, non-reserved session id is required."
  if (!input.project_id || !input.worktree) return "Project id and worktree are required."
  if (!input.role_prompt?.trim() || input.role_prompt.length > 32_000)
    return "A role prompt is required (at most 32,000 characters)."
  if (
    (input.host !== undefined && !safeKey(input.host)) ||
    (input.host_session_id != null && !safeKey(input.host_session_id))
  )
    return "Invalid host identity."
  const host = input.host ?? "generic"
  for (const channel of Object.values(state.channels)) {
    for (const m of channel.members) {
      if (m.session_id === input.session_id) {
        if (
          !matchesLiveWorktree(input.worktree, channel.worktree) ||
          m.host !== host ||
          m.surface !== (input.surface ?? "cli") ||
          // A native-bound MCP inbox can opt in to wakeups per channel.
          // Process-based and managed transports remain separate endpoints.
          (m.delivery_mode !== (input.delivery_mode ?? "push") &&
            !(
              m.surface === "mcp" &&
              m.host_session_id &&
              (m.delivery_mode === "pull" || m.delivery_mode === "push") &&
              (input.delivery_mode === "push" || input.delivery_mode === "pull")
            )) ||
          m.host_session_id !== (input.host_session_id ?? null)
        )
          return "This member id belongs to a different endpoint. Verify its host session, delivery mode and worktree."
      } else if (input.host_session_id && m.host === host && m.host_session_id === input.host_session_id) {
        return "This native session is already bound to a different OpenComms member. Reuse its existing member id."
      }
    }
  }
  return null
}

export function createChannel(state: State, input: CreateInput): ToolResult {
  const name = normalizeChannelName(input.channel)
  if (!name) return fail("Channel name is required.")
  if (name.length > 64) return fail("Channel name must be 64 characters or fewer.")
  if (!safeKey(name) || !CHANNEL_NAME_PATTERN.test(name)) {
    return fail(
      'Channel names may only contain lowercase letters, digits, "-" and "_", starting with a letter or digit.',
    )
  }
  const invalid = registrationError(state, input)
  if (invalid) return fail(invalid)
  const role = typeof input.role === "string" ? normalizeRole(input.role) : null
  if (!role) {
    return fail('Role must be 1-32 characters: letters first, then letters, digits, spaces, "-" or "_".')
  }

  const existing = findChannel(state, name)
  if (existing) {
    return fail(
      `Channel "${input.channel}" already exists. Use /OpenComms Join to join it, or /OpenComms Status to inspect it.`,
    )
  }

  const maxMembers = clampOptionalInt(input.max_members, 2, MAX_MEMBERS_CEILING, DEFAULT_MAX_MEMBERS)

  const rateLimit = clampOptionalInt(input.rate_limit, 1, 1000, DEFAULT_RATE_LIMIT)
  const maxHops = clampOptionalInt(input.max_hops, 1, 50, DEFAULT_MAX_HOPS)
  const maxRuntime = clampOptionalPositive(input.budgets?.max_runtime_ms, 60_000, 30 * 24 * 60 * 60_000)
  const maxDelivered = clampOptionalPositive(input.budgets?.max_delivered_messages, 1, 1_000_000)

  const channel: Channel = {
    id: newChannelId(),
    name,
    project_id: input.project_id,
    worktree: input.worktree,
    created_at: Date.now(),
    paused: false,
    paused_at: null,
    members: [
      makeMember(
        {
          session_id: input.session_id,
          role,
          role_prompt: input.role_prompt,
          host: input.host,
          surface: input.surface,
          delivery_mode: input.delivery_mode,
          host_session_id: input.host_session_id,
          stale_policy: input.stale_policy,
        },
        Date.now(),
      ),
    ],
    max_members: maxMembers,
    rate: { window_start: Date.now(), count: 0 },
    cooldown_until: {},
    seen_content: {},
    processed_correlations: [],
    max_hops: maxHops,
    rate_limit: rateLimit,
    delivery_cooldown_ms: DEFAULT_DELIVERY_COOLDOWN_MS,
    stale_event_ms: DEFAULT_STALE_EVENT_MS,
    timer: defaultTimer(),
    budgets: { max_runtime_ms: maxRuntime, max_delivered_messages: maxDelivered },
    delivered_total: 0,
    lifecycle: "active",
    description: null,
    parent_channel_id: null,
  }

  state.channels[name] = channel
  return ok(`Channel "${input.channel}" created. This session (${input.session_id}) is registered as ${role}.`, {
    channel_id: channel.id,
    role,
    session_id: input.session_id,
  })
}

export function joinChannel(state: State, input: JoinInput): ToolResult {
  // Normalize FIRST (like createChannel): the uniqueness check below must
  // compare canonical roles, or " reviewer " would slip past "Reviewer"
  // and produce two members whose roles collide case-insensitively —
  // silently corrupting role-based targeting.
  const role = normalizeRole(input.role)
  if (!role) {
    return fail('Role must be 1-32 characters: letters first, then letters, digits, spaces, "-" or "_".')
  }
  const name = normalizeChannelName(input.channel)
  const channel = findChannel(state, name)
  if (!channel) {
    return fail(
      `Channel "${input.channel}" does not exist in this project's OpenComms state. STOP: do not create a channel, replace a member, or disconnect anyone automatically. Report this error so the operator can verify the project/worktree or explicitly ask you to create a new channel.`,
    )
  }
  const lifecycle = lifecycleRefusal(channel, "join")
  if (lifecycle) return fail(lifecycle)

  // A host project ID may replace a local label only after all validation.
  // Even an empty channel remains bound to the worktree selected by the operator.
  const sentinelJoin = isSentinelProjectId(input.project_id)
  if (channel.project_id !== input.project_id && !isSentinelProjectId(channel.project_id) && !sentinelJoin) {
    return fail(
      `Channel "${input.channel}" belongs to a different project (${channel.project_id}). Sessions from incompatible projects cannot be linked.`,
    )
  }

  if (!matchesLiveWorktree(input.worktree, channel.worktree)) {
    return fail(
      `Channel "${input.channel}" belongs to a different worktree (${channel.worktree}). Sessions from incompatible worktrees cannot be linked.`,
    )
  }

  const existing = memberOf(channel, input.session_id)
  if (existing) {
    if (existing.role === role) {
      return fail(
        `This session is already registered on channel "${input.channel}" as ${role}. A session cannot join the same channel twice.`,
      )
    }
    return fail(
      `This session is already registered on channel "${input.channel}" as ${existing.role}. One session cannot hold two roles on the same channel.`,
    )
  }

  // Membership cap FIRST: full channels refuse joiners even when their role
  // label happens to be free — a silently-growing roster breaks targeting.
  if (channel.members.length >= channel.max_members) {
    return fail(
      `Channel "${input.channel}" is full (${channel.members.length}/${channel.max_members} members). Disconnect a member before joining.`,
    )
  }

  const roleTaken = channel.members.some((m) => m.role.toLowerCase() === role.toLowerCase())
  if (roleTaken) {
    const holder = channel.members.find((m) => m.role.toLowerCase() === role.toLowerCase())
    return fail(
      `Role ${role} on channel "${input.channel}" is already held by session ${holder?.session_id}. Replacing an existing channel member requires explicit confirmation; disconnect that member first.`,
    )
  }

  const invalid = registrationError(state, input)
  if (invalid) return fail(invalid)
  if (isSentinelProjectId(channel.project_id) && !sentinelJoin) channel.project_id = input.project_id

  channel.members.push(
    makeMember(
      {
        session_id: input.session_id,
        role,
        role_prompt: input.role_prompt,
        host: input.host,
        surface: input.surface,
        delivery_mode: input.delivery_mode,
        host_session_id: input.host_session_id,
        stale_policy: input.stale_policy,
      },
      Date.now(),
    ),
  )

  return ok(`Joined channel "${input.channel}" as ${role}. This session (${input.session_id}) is now linked.`, {
    channel_id: channel.id,
    role,
    session_id: input.session_id,
    parent_channel_id: channel.parent_channel_id,
  })
}

export function updateRole(state: State, input: UpdateRoleInput): ToolResult {
  const channel = findChannel(state, input.channel)
  if (!channel) return fail(`Channel "${input.channel}" does not exist.`)
  const lifecycle = lifecycleRefusal(channel, "update a role")
  if (lifecycle) return fail(lifecycle)
  const member = memberOf(channel, input.session_id)
  if (!member) {
    return fail(`This session is not a member of channel "${input.channel}".`)
  }
  if (typeof input.role_prompt !== "string" || !input.role_prompt.trim() || input.role_prompt.length > 32000)
    return fail("A role prompt of 1–32000 characters is required.")
  member.role_prompt = input.role_prompt
  return ok(`Role prompt updated for ${member.role} on channel "${input.channel}".`)
}

/** The operator can relabel a linked member, never its immutable routing
 * identifier or its native session. Managed roles are part of the runtime. */
export function editLinkedRole(
  state: State,
  input: { channel: string; member_id: string; role: string; role_prompt?: string },
): ToolResult {
  const channel = findChannel(state, input.channel)
  const member = channel && memberOf(channel, input.member_id)
  if (!channel || !member || channel.lifecycle !== "active") return fail("Select a current channel member.")
  if (member.surface === "api") return fail("Managed roles belong to the configured runtime. Select a linked member.")
  const role = typeof input.role === "string" ? normalizeRole(input.role) : null
  if (!role) return fail("Enter a role starting with a letter and up to 32 characters.")
  if (
    channel.members.some(
      (m) =>
        m !== member &&
        (m.role.toLowerCase() === role.toLowerCase() || m.session_id.toLowerCase() === role.toLowerCase()),
    )
  )
    return fail("The new role conflicts with another member or role.")
  if (
    Object.values(state.messages).some(
      (m) =>
        m.channel_id === channel.id &&
        m.recipient_session_id === member.session_id &&
        ["in_flight", "uncertain", "pending"].includes(m.delivery_status),
    )
  )
    return fail("Resolve or receive queued messages for the existing role before changing it.")
  if (input.role_prompt !== undefined) {
    const changed = updateRole(state, {
      channel: channel.name,
      session_id: member.session_id,
      role_prompt: input.role_prompt,
    })
    if (!changed.ok) return changed
  }
  member.role = role
  return ok("Linked role updated.", { channel: channel.name, member_id: member.session_id, role })
}

export function changeSessionLimits(state: State, channelName: string, args: Record<string, unknown>): ToolResult {
  const channel = findChannel(state, channelName)
  if (!channel || channel.lifecycle !== "active") return fail("Select an active session.")
  const limits = {
    rate_limit: [1, 1000],
    max_hops: [1, 50],
    max_runtime_ms: [60000, 30 * 24 * 60 * 60000],
    max_delivered_messages: [1, 1000000],
  } as const
  const keys = (Object.keys(limits) as (keyof typeof limits)[]).filter((k) => Object.hasOwn(args, k))
  if (!keys.length) return fail("Supply at least one channel limit.")
  for (const key of keys) {
    const value = args[key]
    const [lo, hi] = limits[key]
    if (value === null && (key === "max_runtime_ms" || key === "max_delivered_messages")) continue
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < lo || value > hi)
      return fail(key + " must be an integer from " + lo + " to " + hi + ".")
  }
  for (const k of keys) {
    if (k === "rate_limit" || k === "max_hops") channel[k] = args[k] as number
    else channel.budgets[k] = args[k] as number | null
  }
  return ok("Updated limits without resetting usage.", {
    rate_limit: channel.rate_limit,
    max_hops: channel.max_hops,
    budgets: channel.budgets,
  })
}

export function pauseChannel(state: State, input: PauseInput): ToolResult {
  const channel = findChannel(state, input.channel)
  if (!channel) return fail(`Channel "${input.channel}" does not exist.`)
  const lifecycle = lifecycleRefusal(channel, "pause")
  if (lifecycle) return fail(lifecycle)
  const member = memberOf(channel, input.session_id)
  if (!member) {
    return fail(`This session is not a member of channel "${input.channel}".`)
  }
  if (channel.paused) return ok(`Channel "${input.channel}" is already paused.`)
  channel.paused = true
  channel.paused_at = Date.now()
  return ok(`Channel "${input.channel}" paused. No messages will be delivered until it is resumed.`)
}

export function resumeChannel(state: State, input: ResumeInput): ToolResult {
  const channel = findChannel(state, input.channel)
  if (!channel) return fail(`Channel "${input.channel}" does not exist.`)
  const lifecycle = lifecycleRefusal(channel, "unpause")
  if (lifecycle) return fail(lifecycle)
  const member = memberOf(channel, input.session_id)
  if (!member) {
    return fail(`This session is not a member of channel "${input.channel}".`)
  }
  if (state.coordination_stopped) return fail("The operator has stopped coordination for this project.")
  if (!channel.paused) return ok(`Channel "${input.channel}" is not paused.`)
  channel.paused = false
  channel.paused_at = null
  return ok(`Channel "${input.channel}" resumed. Pending messages will be delivered.`)
}

/** Local GUI/CLI operator pause control; this does not impersonate a member. */
export function setSessionPausedAsOperator(state: State, input: { channel: string; paused: boolean }): ToolResult {
  const channel = findChannel(state, input.channel)
  if (!channel) return fail(`Channel "${input.channel}" does not exist.`)
  const lifecycle = lifecycleRefusal(channel, "change pause state")
  if (lifecycle) return fail(lifecycle)
  if (input.paused) {
    if (!channel.paused) {
      channel.paused = true
      channel.paused_at = Date.now()
    }
    return ok(`Session "${channel.name}" paused.`)
  }
  if (state.coordination_stopped) return fail("Resume project coordination before resuming the session.")
  channel.paused = false
  channel.paused_at = null
  return ok(`Session "${channel.name}" resumed.`)
}

/**
 * Shared member-removal cleanup: drop membership, purge the departing
 * session's queue (marking those envelopes rejected), and fold/stop their
 * timer segment if they were on the clock.
 * @internal Call only after authorizing the specific channel membership.
 */
export function removeMember(state: State, channel: Channel, sessionId: string): void {
  channel.members = channel.members.filter((m) => m.session_id !== sessionId)
  for (const message of Object.values(state.messages)) {
    if (
      message.recipient_session_id === sessionId &&
      message.channel_id === channel.id &&
      outstandingHandover(message.delivery_status)
    ) {
      if (isAssignment(message) && message.delivery_recipient) {
        // Preserve the immutable assignment identity for the operator's
        // eventual decision. The retired route can never receive a retry.
        markDeliveryUncertain(
          state,
          sessionId,
          [message.message_id],
          "Member removed during assignment delivery. Check the original host.",
        )
        message.delivery_retired = true
      } else delete message.delivery_recipient
    }
  }

  const remaining = (state.queues[sessionId] ?? []).filter((id) => {
    const msg = state.messages[id]
    if (msg?.channel_id !== channel.id) return !!msg
    if (msg.delivery_status === "pending") msg.delivery_status = "rejected"
    return false
  })
  if (remaining.length) state.queues[sessionId] = remaining
  else delete state.queues[sessionId]
  delete channel.cooldown_until[sessionId]

  // Fold + stop the running segment when the removed member held the clock;
  // otherwise leave attribution untouched (never reference a dead member id).
  if (channel.timer.active_member_id === sessionId && channel.timer.segment_started_at !== null) {
    foldRunningSegment(channel.timer, Date.now())
    channel.timer.active_member_id = null
    channel.timer.segment_started_at = null
  }
}

export function disconnectChannel(state: State, input: DisconnectInput): ToolResult {
  const channel = findChannel(state, input.channel)
  if (!channel) return fail(`Channel "${input.channel}" does not exist.`)
  const lifecycle = lifecycleRefusal(channel, "disconnect")
  if (lifecycle) return fail(lifecycle)
  const member = memberOf(channel, input.session_id)
  if (!member) {
    return fail(`This session is not a member of channel "${input.channel}".`)
  }

  removeMember(state, channel, input.session_id)

  if (channel.members.length === 0) {
    // Dropping the channel would hide these receipts from the operator
    // timeline. Membership still ends immediately and the old route retires.
    if (hasOutstandingHandovers(state, channel.id))
      return ok(
        `Disconnected from "${channel.name}". The empty channel is retained for outstanding handovers. Review delivery outcomes before saving or deleting it.`,
      )
    delete state.channels[channel.name]
    return ok(
      `Disconnected from channel "${input.channel}". The channel had no remaining members and was removed. No host sessions were deleted.`,
    )
  }

  return ok(
    `Disconnected from channel "${input.channel}". The channel remains active for the remaining ${channel.members.length} member(s). No host sessions were deleted.`,
  )
}

/**
 * Queue the kick/removal system notices for every remaining member (shared
 * by kickChannel and the operator path).
 */
function queueRemovalNotices(
  state: State,
  channel: Channel,
  callerSessionId: string,
  callerRole: string,
  kickedSessionId: string,
  kickedRole: string,
): void {
  const now = Date.now()
  const evictions = retentionForSend(state, channel.members.length)
  if (!evictions) {
    state.errors.push({
      at: now,
      message: "A member was removed. Notices could not be queued because message storage is full.",
    })
    state.errors = state.errors.slice(-200)
    pruneMessages(state)
    return
  }
  for (const remaining of channel.members) {
    const notice: MessageEnvelope = {
      message_id: newMessageId(),
      channel_id: channel.id,
      sender_session_id: callerSessionId,
      sender_role: callerRole,
      recipient_session_id: remaining.session_id,
      recipient_role: remaining.role,
      ...(remaining.host_session_id ? { delivery_recipient: handoverRecipient(remaining) } : {}),
      timestamp: now,
      message_type: "system",
      content: `${kickedRole} (${kickedSessionId}) was removed from the session by the ${callerSessionId === "operator" ? "operator" : "channel coordinator"}. Remaining members continue as before; rejoin is possible via Join.`,
      reply_to: null,
      root_message_id: null,
      hop_count: 0,
      delivery_status: "pending",
      correlation_id: newCorrelationId(),
      delivered_at: null,
      attempts: 0,
      delivery_method: null,
    }
    state.messages[notice.message_id] = notice
    const queue = state.queues[remaining.session_id] ?? []
    queue.push(notice.message_id)
    state.queues[remaining.session_id] = queue
  }
  if (evictions.length) evictHistory(state, evictions)
}

/**
 * OPERATOR member removal (GUI / CLI backend surface): removes a member
 * from a session WITHOUT provider authorization checks — the operator is
 * the trusted local user, not an agent. Removes the OpenComms LINK ONLY;
 * external provider processes are never touched (keep
 * "remove from OpenComms" separate from "terminate provider process").
 * Sender is recorded as "operator" in the system notices.
 */
export function removeMemberAsOperator(
  state: State,
  input: { channel: string; target_session_id?: string | null; target_role?: string | null },
): ToolResult {
  const channel = findChannel(state, input.channel)
  if (!channel) return fail(`Channel "${input.channel}" does not exist.`)
  const lifecycle = lifecycleRefusal(channel, "remove a member")
  if (lifecycle) return fail(lifecycle)
  const wantedId = input.target_session_id?.trim()
  const wantedRole = input.target_role?.trim().toLowerCase()
  if (!wantedId && !wantedRole) return fail("Specify target_session_id or target_role.")
  const target = channel.members.find(
    (m) => (!wantedId || m.session_id === wantedId) && (!wantedRole || m.role.toLowerCase() === wantedRole),
  )
  if (!target) {
    const roster = channel.members.map((m) => `${m.role} (${m.session_id})`).join(", ")
    return fail(`No member matches the given target on channel "${channel.name}". Members: ${roster}.`)
  }
  const kickedSessionId = target.session_id
  const kickedRole = target.role
  removeMember(state, channel, kickedSessionId)
  queueRemovalNotices(state, channel, "operator", "Operator", kickedSessionId, kickedRole)
  return ok(
    `Removed ${kickedRole} (${kickedSessionId}) from session "${channel.name}". Only the OpenComms link was severed — no provider processes were touched.`,
    {
      kicked_session_id: kickedSessionId,
      kicked_role: kickedRole,
      remaining_session_ids: channel.members.filter((m) => !m.stale).map((m) => m.session_id),
    },
  )
}

/**
 * Privileged removal of another member. Kicking only severs the channel
 * link — the kicked session keeps running; it just stops receiving
 * this channel's traffic and gets clean "not a member" errors afterward.
 */
export function kickChannel(state: State, input: KickInput): ToolResult {
  const channel = findChannel(state, input.channel)
  if (!channel) return fail(`Channel "${input.channel}" does not exist.`)
  const lifecycle = lifecycleRefusal(channel, "remove a member")
  if (lifecycle) return fail(lifecycle)

  const caller = memberOf(channel, input.session_id)
  if (!caller) {
    return fail(`This session is not a member of channel "${input.channel}".`)
  }

  // Permission follows channel membership order, not a role name. The first
  // current member is the coordinator; this lets users choose ANY role label
  // (Lead, Architect, Frontend, etc.) without gaining or losing privileges
  // because of the spelling they chose.
  const coordinator = channel.members[0]
  if (!coordinator || coordinator.session_id !== caller.session_id) {
    return fail(
      `Only the channel coordinator (${coordinator?.role ?? "first member"}) may remove members from channel "${input.channel}". Role names do not grant or remove this permission.`,
    )
  }

  if (
    (!input.target_session_id || !input.target_session_id.trim()) &&
    (!input.target_role || !input.target_role.trim())
  ) {
    return fail("Specify target_session_id or target_role.")
  }
  if (
    input.target_session_id === input.session_id ||
    (input.target_role !== undefined &&
      input.target_role !== null &&
      input.target_role.trim().toLowerCase() === caller.role.toLowerCase())
  ) {
    return fail(`Cannot kick yourself from channel "${input.channel}". Use Disconnect instead.`)
  }

  const wantedId = input.target_session_id?.trim()
  const wantedRole = input.target_role?.trim().toLowerCase()
  const target = channel.members.find(
    (m) => (!wantedId || m.session_id === wantedId) && (!wantedRole || m.role.toLowerCase() === wantedRole),
  )
  if (!target) {
    const roster = channel.members.map((m) => `${m.role} (${m.session_id})`).join(", ")
    return fail(`No member matches the given target on channel "${input.channel}". Members: ${roster}.`)
  }
  if (target.session_id === input.session_id) {
    return fail(`Cannot kick yourself from channel "${input.channel}". Use Disconnect instead.`)
  }

  const kickedSessionId = target.session_id
  const kickedRole = target.role
  removeMember(state, channel, kickedSessionId)

  // Inform every remaining member so silence is never mistaken for a stall:
  // one distinct system envelope per recipient, queued normally.
  queueRemovalNotices(state, channel, input.session_id, caller.role, kickedSessionId, kickedRole)

  const rosterNote =
    channel.members.length > 1
      ? `${channel.members.length} members remain.`
      : "The channel keeps running with one member and can be rejoined at any time."
  return ok(
    `Kicked ${kickedRole} (${kickedSessionId}) from channel "${input.channel}". The kicked session itself still exists — only its channel link is gone. ${rosterNote}`,
    {
      kicked_session_id: kickedSessionId,
      kicked_role: kickedRole,
      // Live members holding the queued system notices — the plugin layer
      // proactively drains these so the news does not wait for idle events.
      remaining_session_ids: channel.members.filter((m) => !m.stale).map((m) => m.session_id),
    },
  )
}

/** FIFO length for recent root correlations, also used during handoff recovery. */
export const MAX_PROCESSED_CORRELATIONS = 500

export function sendMessage(state: State, input: SendInput, senderSessionId: string): ToolResult {
  return enqueueMessage(state, input, senderSessionId, false)
}

/** Trusted local operator assignment. Never available to member-facing tools. */
export function sendMessageAsOperator(state: State, input: SendInput): ToolResult {
  if (!input.to || input.broadcast) return fail("Operator assignments require one explicit recipient.")
  return enqueueMessage(state, input, "operator", true)
}

/** Explicit, local operator broadcast or exact-member communication, never a peer tool. */
export function sendOperatorMessage(state: State, input: SendInput): ToolResult {
  if (input.broadcast === true && !input.to) return enqueueMessage(state, input, "operator", true)
  return sendMessageAsOperator(state, input)
}

/** Match the original join, even if another host has since claimed the same
 * member ID. Used both for timeline actions and again under the writer lease. */
export function operatorReplyMember(channel: Channel, parent: MessageEnvelope): string | null {
  if (
    channel.lifecycle !== "active" ||
    channel.id !== parent.channel_id ||
    parent.delivery_retired ||
    parent.message_type === "system"
  )
    return null
  const id = parent.operator_origin ? parent.recipient_session_id : parent.sender_session_id
  const target = memberOf(channel, id)
  if (!target || target.stale) return null
  const endpoint = parent.operator_origin ? parent.delivery_recipient : parent.sender_endpoint
  if (endpoint) return endpoint === handoverRecipient(target) ? id : null
  // A follow-up before a member-only inbox has been pulled can identify
  // that exact join. Do not infer a native binding or transport receipt.
  return parent.operator_origin &&
    parent.attempts === 0 &&
    parent.delivery_status === "pending" &&
    !target.host_session_id &&
    target.membership_id &&
    parent.addressed_membership === target.membership_id
    ? id
    : null
}

function enqueueMessage(state: State, input: SendInput, senderSessionId: string, operator: boolean): ToolResult {
  const channel = findChannel(state, input.channel)
  if (!channel) return fail(`Channel "${input.channel}" does not exist.`)
  const senderMember = operator ? undefined : memberOf(channel, senderSessionId)
  const sender = operator ? { role: "Operator" } : senderMember
  if (!sender) {
    return fail(`This session is not a member of channel "${input.channel}".`)
  }
  if (!operator && (("stale" in sender && sender.stale) || !validMemberId(senderSessionId)))
    return fail("This member is stale or reserved. Verify its session before sending.")
  if (state.coordination_stopped || state.recovery_required)
    return fail("Project coordination is stopped. Contact the local operator.")
  const lifecycle = lifecycleRefusal(channel, "send")
  if (lifecycle) return fail(lifecycle)
  if (channel.paused) {
    return fail(`Channel "${input.channel}" is paused. Resume it before sending.`)
  }
  const now0 = Date.now()
  const budget = budgetRefusal(channel, now0)
  if (budget) return fail(budget)
  if (
    (input.to != null && (typeof input.to !== "string" || !input.to.trim())) ||
    (input.broadcast !== undefined && typeof input.broadcast !== "boolean") ||
    (input.session_description != null && typeof input.session_description !== "string") ||
    (input.reply_to != null && !safeKey(input.reply_to))
  )
    return fail("Invalid target, broadcast, description or reply identifier.")
  if (typeof input.content !== "string" || !input.content.trim()) return fail("Message content is required.")
  if (input.content.length > MAX_MESSAGE_CHARS) return fail("Message content is too large (max 100,000 characters).")

  // Message-type whitelist. "system" is a reserved internal marker and may
  // never be set by a sender; anything unrecognized is rejected outright
  // rather than coerced, so peers cannot masquerade as system traffic.
  const requestedType: MessageType = input.type ?? "manual"
  if (!(VALID_SENDER_MESSAGE_TYPES as readonly string[]).includes(requestedType)) {
    if (requestedType === "system") {
      return {
        ok: false,
        message: 'Message type "system" is reserved for internal OpenComms events and cannot be sent.',
        data: { reason: REJECT_REASON_INVALID_MESSAGE_TYPE },
      }
    }
    return {
      ok: false,
      message: `Unknown message type "${String(requestedType)}". Valid types: ${VALID_SENDER_MESSAGE_TYPES.join(", ")}.`,
      data: { reason: REJECT_REASON_INVALID_MESSAGE_TYPE },
    }
  }

  if (input.to && input.broadcast) return fail("Choose a target or broadcast, never both.")
  const exact = operator && input.to ? memberOf(channel, input.to) : undefined
  if (operator && input.to && (!exact || exact.stale)) return fail("No live member with that exact ID on this channel.")
  const resolution: RecipientResolution = exact
    ? { recipients: [exact] }
    : resolveRecipients(channel, senderSessionId, input.to, input.broadcast)
  if (resolution.result) return resolution.result
  const recipients = resolution.recipients!
  if (recipients.length === 0) {
    return fail(`No live recipient on channel "${input.channel}" (all other members are stale).`)
  }

  const evictions = retentionForSend(state, recipients.length)
  if (!evictions)
    return fail("Message storage is full of unresolved deliveries. Drain or reconcile existing mail before retrying.")
  const now = Date.now()

  // Rate limit: counted once per logical send (a broadcast fans out copies).
  if (now - channel.rate.window_start > 60_000) {
    channel.rate = { window_start: now, count: 0 }
  }
  if (channel.rate.count >= channel.rate_limit) {
    return fail(`Rate limit exceeded on channel "${input.channel}" (${channel.rate_limit} messages per minute).`)
  }

  sweepSeenContent(channel, now)

  // Repeated-content detection, scoped PER SENDER: two different members may
  // legitimately produce byte-identical replies. Only marked as seen AFTER
  // every other validation passes; otherwise a rejected hop-count or
  // rate-limit attempt would poison the dedup window.
  const hash = contentHash(input.content)
  const key = dedupKey(senderSessionId, contentHash(JSON.stringify([hash, recipients.map((m) => m.session_id).sort()])))
  const lastSeen = channel.seen_content[key] ?? channel.seen_content[dedupKey(senderSessionId, hash)]
  if (lastSeen !== undefined && now - lastSeen < channel.stale_event_ms) {
    return fail("Duplicate message content detected; refusing to send the same content twice within the stale window.")
  }

  // Hop counting: a reply inherits its parent correlation id and increments
  // the hop count. Chains longer than max_hops are rejected. The ROOT of a
  // chain is tracked for lineage (root_message_id) without duplicating the
  // hop cap: root = parent's root, or the parent itself for depth-1 replies.
  let correlationId = newCorrelationId()
  let hopCount = 0
  let rootMessageId: string | null = null
  if (input.reply_to) {
    const parent = state.messages[input.reply_to]
    if (!parent || parent.channel_id !== channel.id) return fail("The reply target does not exist on this channel.")
    if (parent.delivery_retired)
      return fail("The original delivery route changed. Verify the roster and start a new message.")
    if (operator) {
      const original = operatorReplyMember(channel, parent)
      if (
        parent.message_type === "system" ||
        input.broadcast ||
        recipients.length !== 1 ||
        (original && input.to !== original)
      )
        return fail("Reply only to the original member. Start a new message for a different recipient or broadcast.")
      if (!original)
        return fail(
          "The original member's host identity changed or is unknown. Verify the roster and start a new message.",
        )
    }
    {
      correlationId = parent.correlation_id
      hopCount = parent.hop_count + 1
      rootMessageId = parent.root_message_id ?? parent.message_id
    }
  }
  if (hopCount > channel.max_hops) {
    return fail(`Message chain exceeded the maximum hop count (${channel.max_hops}). The conversation loop is stopped.`)
  }
  if (!input.reply_to) {
    channel.processed_correlations.push(correlationId)
    if (channel.processed_correlations.length > MAX_PROCESSED_CORRELATIONS) {
      channel.processed_correlations = channel.processed_correlations.slice(-MAX_PROCESSED_CORRELATIONS)
    }
  }

  channel.rate.count += 1
  channel.seen_content[key] = now

  const envelopes: MessageEnvelope[] = []
  const origin = senderMember
    ? { sender_endpoint: handoverRecipient(senderMember) }
    : { operator_origin: true as const }
  for (const recipient of recipients) {
    const envelope: MessageEnvelope = {
      message_id: newMessageId(),
      channel_id: channel.id,
      sender_session_id: senderSessionId,
      ...origin,
      // Keep mail for a known native recipient bound even before the first attempt.
      ...(recipient.host_session_id
        ? { delivery_recipient: handoverRecipient(recipient) }
        : recipient.membership_id
          ? { addressed_membership: recipient.membership_id }
          : {}),
      sender_role: sender.role,
      recipient_session_id: recipient.session_id,
      recipient_role: recipient.role,
      timestamp: now,
      message_type: requestedType,
      content: input.content,
      reply_to: input.reply_to ?? null,
      root_message_id: rootMessageId,
      hop_count: hopCount,
      delivery_status: "pending",
      correlation_id: correlationId,
      delivered_at: null,
      attempts: 0,
      delivery_method: null,
    }
    state.messages[envelope.message_id] = envelope
    const queue = state.queues[recipient.session_id] ?? []
    queue.push(envelope.message_id)
    state.queues[recipient.session_id] = queue
    envelopes.push(envelope)
  }

  let descriptionRecorded = false
  if (!channel.description && input.session_description && input.session_description.trim()) {
    const candidate = input.session_description.replace(/\s+/g, " ").trim().slice(0, MAX_SESSION_DESCRIPTION)
    if (candidate) {
      channel.description = candidate
      descriptionRecorded = true
    }
  }

  // Chess-clock auto-switch: sending hands the clock to the primary
  // recipient (first for broadcasts). Attribute the folded segment to the
  // MEMBER (session id), not the role label.
  foldRunningSegment(channel.timer, now)
  channel.timer.active_member_id = recipients[0]!.session_id
  channel.timer.segment_started_at = now

  if (evictions.length) evictHistory(state, evictions)

  const targetDesc =
    recipients.length === 1
      ? `${recipients[0]!.role} (session ${recipients[0]!.session_id})`
      : `${recipients.length} member(s)`
  return ok(`Message queued for ${targetDesc} on channel "${input.channel}".`, {
    message_ids: envelopes.map((e) => e.message_id),
    recipients: envelopes.map((e) => e.recipient_session_id),
    correlation_id: correlationId,
    delivery_status: envelopes[0]!.delivery_status,
    session_description: descriptionRecorded ? channel.description : undefined,
  })
}

export interface DeliveryPair {
  message_id: string
  channel_name: string
}

/**
 * Distinct recipient session ids that currently hold deliverable queue
 * entries. Used by the fs-watch wake: each plugin instance scans for queues
 * that belong to sessions hosted on ITS server and delivers owner-side.
 * Read-only over the persisted state; the drain itself is locked.
 */
export function pendingRecipients(state: State): string[] {
  const out: string[] = []
  for (const [sessionId, queue] of Object.entries(state.queues)) {
    if (queue.some((id) => state.messages[id]?.delivery_status === "pending")) out.push(sessionId)
  }
  return out
}

/**
 * Drain a recipient's queue and annotate every delivered envelope with ITS
 * OWN channel's name (a session may sit in multiple channels; provenance in
 * the untrusted-message framing must never borrow another channel's label).
 */
export function drainForDelivery(state: State, recipientSessionId: string, channel?: string): DeliveryPair[] {
  const delivered = drainQueue(state, recipientSessionId, { channel })
  return delivered.map((envelope) => ({
    message_id: envelope.message_id,
    channel_name: Object.values(state.channels).find((c) => c.id === envelope.channel_id)?.name ?? "(unknown channel)",
  }))
}

/** Requeue only a positively rejected in-flight handover. An acknowledgement
 * for a different recipient, or one that already committed, cannot be undone. */
export function requeueFailedDelivery(
  state: State,
  sessionId: string,
  deliveredIds: string[],
  refusal?: { at: number; retryBaseMs: number },
): void {
  const retry = new Set<string>()
  for (const id of deliveredIds) {
    const msg = state.messages[id]
    if (!msg || msg.recipient_session_id !== sessionId || msg.delivery_status !== "in_flight") continue
    const channel = Object.values(state.channels).find((c) => c.id === msg.channel_id)
    msg.delivery_status =
      !channel || !memberOf(channel, sessionId)
        ? "rejected"
        : msg.attempts >= MAX_DELIVERY_ATTEMPTS
          ? "failed"
          : "pending"
    msg.delivered_at = null
    delete msg.delivery_owner_pid
    delete msg.delivery_started_at
    delete state.delivered_to[id]
    if (msg.delivery_status === "pending") {
      retry.add(id)
      // The original channel delay and the host refusal both apply. Keep
      // the later deadline on disk so another process cannot retry early.
      if (refusal && channel)
        channel.cooldown_until[sessionId] = Math.max(
          channel.cooldown_until[sessionId] ?? 0,
          refusal.at + refusal.retryBaseMs * 2 ** Math.min(Math.max(0, msg.attempts - 1), 4),
        )
    }
  }
  if (retry.size) restoreFifo(state, sessionId, retry)
}

function restoreFifo(state: State, sessionId: string, ids: Set<string>): void {
  for (const id of state.queues[sessionId] ?? []) ids.add(id)
  // Object insertion order breaks ties for messages within the same millisecond.
  state.queues[sessionId] = Object.values(state.messages)
    .filter((m) => ids.has(m.message_id) && m.recipient_session_id === sessionId && m.delivery_status === "pending")
    .sort((a, b) => a.timestamp - b.timestamp)
    .map((m) => m.message_id)
}

/** Record an ambiguous handover. Retrying is an explicit operator decision. */
export function markDeliveryUncertain(state: State, sessionId: string, ids: string[], reason: string): void {
  for (const id of ids) {
    const msg = state.messages[id]
    if (!msg || msg.recipient_session_id !== sessionId || msg.delivery_status !== "in_flight") continue
    msg.delivery_status = "uncertain"
    msg.delivery_error = reason.slice(0, 300)
    msg.delivered_at = null
    delete state.delivered_to[id]
    delete msg.delivery_owner_pid
  }
}

/** Retries before an envelope dead-letters as "failed" (bounds amplification). */
export const MAX_DELIVERY_ATTEMPTS = 5

/**
 * Mark a batch of in_flight envelopes as actually accepted by the host
 * session. The plugin calls this AFTER client.session.prompt resolved —
 * "delivered" therefore means "the host accepted the prompt", closing the
 * gap where a crash between drain and prompt silently lost messages.
 * `method` records the transport that actually handed the content over.
 */
export function commitDelivery(
  state: State,
  sessionId: string,
  messageIds: string[],
  method: "push" | "spawn_push" | "pull" = "push",
  acceptedAt = Date.now(),
): void {
  for (const id of messageIds) {
    const msg = state.messages[id]
    if (msg && msg.delivery_status === "in_flight" && msg.recipient_session_id === sessionId) {
      msg.delivery_status = "delivered"
      msg.delivered_at = acceptedAt
      msg.delivery_method = method
      state.delivered_to[id] = [sessionId]
      delete msg.delivery_owner_pid
      delete msg.delivery_error
    }
  }
}

/** The caller checks owner liveness. A missing legacy owner has unknown
 * outcome. Neither case authorises automatic replay. */
export function sweepInFlight(
  state: State,
  shouldRecover: (message: MessageEnvelope) => boolean = (m) => !m.delivery_owner_pid,
): string[] {
  const swept: string[] = []
  for (const msg of Object.values(state.messages)) {
    if (msg.delivery_status !== "in_flight" || !shouldRecover(msg)) continue
    markDeliveryUncertain(
      state,
      msg.recipient_session_id,
      [msg.message_id],
      "Delivery owner was lost. Inspect the host before replay.",
    )
    swept.push(msg.message_id)
  }
  return swept
}

/** Immutable endpoint evidence for an operator decision after uncertain delivery. */
export function handoverRecipient(member: Member): string {
  return createHash("sha256")
    .update(
      JSON.stringify([
        member.session_id,
        member.host,
        member.surface,
        member.host_session_id ?? null,
        member.joined_at,
        // v2 states without the marker retain their original digest.
        ...(member.membership_id ? [member.membership_id] : []),
      ]),
    )
    .digest("hex")
}

/** Optimistic guard for a reviewed roster. An ID alone can be re-used by a new
 * native session. Ignore message traffic while an operator is composing. */
export function rosterRevision(channel: Channel): string {
  return createHash("sha256")
    .update(
      JSON.stringify([
        channel.id,
        channel.members.map((m) => [handoverRecipient(m), m.role, m.role_prompt, m.delivery_mode, m.stale]),
      ]),
    )
    .digest("hex")
}

/** A null blocker only describes the current snapshot. It does not authorize
 * a retry. The original receipt and explicit decision are checked at write time. */
export function deliveryRetryBlocker(
  channel: Channel | undefined,
  msg: MessageEnvelope,
  stopped = false,
): string | null {
  if (msg.delivery_status !== "uncertain") return "Choose a delivery with an uncertain outcome."
  if (stopped)
    return "Project coordination is stopped. Check recovery and resume coordination before reviewing a retry."
  if (msg.delivery_retired)
    return "The original delivery route is retired. Check the receiving host and record acceptance or rejection."
  if (channel && channel.lifecycle !== "active")
    return "The original channel is no longer active. Verify the receiving host before recording its outcome."
  if (channel?.paused) return "The original channel is paused. Resume it before reviewing a retry."
  // Do not leak channel names, times or counters into the metadata-only view.
  if (channel && budgetRefusal(channel, Date.now()))
    return "The original channel exhausted its delivery budget. Review the limits before retrying."
  const member = channel?.id === msg.channel_id && memberOf(channel, msg.recipient_session_id)
  if (!member || member.stale) return "The original recipient is unavailable. Check the receiving host before deciding."
  if (member.role !== msg.recipient_role)
    return "The original recipient changed role. Verify the assignment with the receiving host."
  if (!msg.delivery_recipient || msg.delivery_recipient !== handoverRecipient(member))
    return "The original recipient's host identity changed or is unknown. Check the receiving host before deciding."
  if (msg.attempts >= MAX_DELIVERY_ATTEMPTS)
    return "The original delivery reached the retry cap. Verify the host outcome and record acceptance or rejection."
  return null
}

/** Available only on a local operator surface. The caller must first check
 * the actual receiving host, as even a timed out request may have executed. */
export function resolveUncertainDelivery(
  state: State,
  input: { message_id: string; decision: "accepted" | "retry" | "reject"; confirm: boolean },
  managedStopped = false,
): ToolResult {
  if (input.confirm !== true) return fail("Verify the host outcome and explicitly confirm this decision.")
  const msg = state.messages[input.message_id]
  if (!msg || msg.delivery_status !== "uncertain") return fail("Choose a delivery with an uncertain outcome.")
  if (input.decision === "retry") {
    const channel = Object.values(state.channels).find((c) => c.id === msg.channel_id)
    const blocker = deliveryRetryBlocker(
      channel,
      msg,
      managedStopped || state.coordination_stopped || state.recovery_required,
    )
    if (blocker) return fail(blocker)
    msg.delivery_status = "pending"
    delete msg.delivery_started_at
    restoreFifo(state, msg.recipient_session_id, new Set([msg.message_id]))
  } else if (input.decision === "accepted") {
    msg.delivery_status = "delivered"
    msg.delivered_at = Date.now()
    state.delivered_to[msg.message_id] = [msg.recipient_session_id]
  } else if (input.decision === "reject") msg.delivery_status = "rejected"
  else return fail("Select accepted, retry or reject.")
  delete msg.delivery_error
  msg.delivery_recovered = true
  state.errors.push({ at: Date.now(), message: `Operator resolved ${msg.message_id} as ${input.decision}.` })
  state.errors = state.errors.slice(-200)
  return ok("Delivery decision recorded.", { message_id: msg.message_id, delivery_status: msg.delivery_status })
}

/**
 * Attempt delivery of queued messages to a recipient session.
 *
 * Drain marks envelopes "in_flight" (persisted BEFORE the plugin prompts the
 * host) and removes them from the FIFO. The plugin must call commitDelivery
 * after the host accepted the prompt, or requeueFailedDelivery /
 * sweepInFlight on failure. An envelope only becomes "delivered" when the
 * host session actually accepted the prompt.
 *
 * `deliver` is called by the plugin layer when the recipient becomes idle.
 * It returns the list of envelopes that were actually drained so the
 * caller can prompt the session once per batch.
 */
export function drainQueue(
  state: State,
  recipientSessionId: string,
  opts: {
    now?: number
    channel?: string | undefined
    canDeliver?: (msg: MessageEnvelope) => boolean
    limit?: number
  } = {},
): MessageEnvelope[] {
  if (state.coordination_stopped || state.recovery_required || !validMemberId(recipientSessionId)) return []
  const now = opts.now ?? Date.now()
  const selected = opts.channel === undefined ? null : findChannel(state, opts.channel)
  if (selected === undefined) return []
  const queue = state.queues[recipientSessionId] ?? []
  if (queue.length === 0) {
    state.queues[recipientSessionId] = []
    return []
  }
  const channels = new Map(Object.values(state.channels).map((c) => [c.id, c]))
  const blocked = new Set<string>()
  const messageIds = Object.keys(state.messages)
  for (const id of messageIds) {
    const msg = state.messages[id]!
    if (msg.recipient_session_id === recipientSessionId && outstandingHandover(msg.delivery_status))
      blocked.add(msg.channel_id)
  }
  // This synchronous loop changes only delivery fields. An external predicate
  // may change membership or message count, so retain fresh checks around it.
  const endpoints = opts.canDeliver ? null : new Map<Member, string>()
  const begun = new Set<string>()
  const limit = clampOptionalInt(opts.limit, 1, 100, 100)
  let size = 0
  const drained: MessageEnvelope[] = []
  const remaining: string[] = []

  for (const id of queue) {
    const msg = state.messages[id]
    if (!msg || msg.delivery_status !== "pending" || msg.recipient_session_id !== recipientSessionId) continue
    if (selected && msg.channel_id !== selected.id) {
      remaining.push(id)
      continue
    }

    const channel = channels.get(msg.channel_id)
    if (!channel) {
      msg.delivery_status = "rejected"
      continue
    }
    if (channel.paused || channel.lifecycle !== "active" || blocked.has(channel.id) || drained.length >= limit) {
      remaining.push(id)
      continue
    }

    // Stale-event rejection — DELIVERY-MODE AWARE (schema v2): PUSH members
    // drain within minutes, so age-based rejection bounds retry loops. PULL
    // members may not read for hours; their envelopes must survive until
    // read (retention + explicit expiry bound the queue instead).
    const recipient = channel.members.find((m) => m.session_id === recipientSessionId)
    if (!recipient) {
      msg.delivery_status = "rejected"
      continue
    }
    if (recipient.stale) {
      remaining.push(id)
      continue
    }
    const endpoint = endpoints?.get(recipient) ?? handoverRecipient(recipient)
    endpoints?.set(recipient, endpoint)
    if (
      (msg.addressed_membership && msg.addressed_membership !== recipient.membership_id) ||
      (msg.delivery_recipient && msg.delivery_recipient !== endpoint)
    ) {
      if (msg.attempts === 0) {
        msg.delivery_status = "rejected"
        msg.delivery_error = "Recipient changed before first delivery. Verify membership and send a new message."
      } else {
        msg.delivery_status = "uncertain"
        msg.delivery_error = "Recipient changed before retry. Check the original handover."
        blocked.add(channel.id)
      }
      continue
    }
    if (msg.attempts >= MAX_DELIVERY_ATTEMPTS) {
      msg.delivery_status = "failed"
      continue
    }
    const staleMode = recipient.stale_policy?.mode ?? "window"
    if (staleMode === "window") {
      const windowMs = recipient?.stale_policy?.window_ms ?? channel.stale_event_ms
      if (now - msg.timestamp > windowMs) {
        msg.delivery_status = "stale"
        continue
      }
    }

    // Delivery cooldown per recipient: only the FIRST message in a batch
    // waits for the cooldown; the rest of the batch delivers immediately so
    // queued messages are not starved by a single cooldown.
    const cooldownUntil = channel.cooldown_until[recipientSessionId] ?? 0
    if (now < cooldownUntil && !begun.has(channel.id)) {
      remaining.push(id)
      continue
    }

    if (size + msg.content.length > 250_000 || (opts.canDeliver && !opts.canDeliver(msg))) {
      blocked.add(channel.id)
      remaining.push(id)
      continue
    }

    // Sending can queue many envelopes before the first handover. Recheck
    // for each attempt, including retries, so a batch cannot overrun its
    // lifetime cap or deliver work after its runtime budget has elapsed.
    // Keep the pending envelope visible for an explicit budget extension.
    if (budgetRefusal(channel, now)) {
      remaining.push(id)
      continue
    }

    delete msg.push_notice
    msg.delivery_status = "in_flight"
    msg.delivery_owner_pid = process.pid
    msg.delivery_recipient = endpoints ? endpoint : handoverRecipient(recipient)
    msg.delivery_started_at = now
    msg.attempts += 1
    size += msg.content.length
    begun.add(channel.id)
    // Budget accounting at handover: retries consume the lifetime budget,
    // bounding amplification loops (attempt-capped requeues stop earlier).
    channel.delivered_total += 1
    channel.cooldown_until[recipientSessionId] = now + channel.delivery_cooldown_ms
    delete state.delivered_to[msg.message_id]
    drained.push(msg)
  }

  state.queues[recipientSessionId] = remaining
  if (drained.length && (opts.canDeliver || messageIds.length > MAX_PERSISTED_MESSAGES)) pruneMessages(state)
  return drained
}

/**
 * Build the archive payload for a session (PURE — the caller persists via
 * ArchiveStore, then commits the purge). Saving is NOT deleting: everything
 * OpenComms received is preserved; only live autonomous activity ends.
 */
export function buildSessionArchive(
  state: State,
  input: { channel: string; session_id: string | null; summary?: string | null },
): ToolResult {
  const channel = findChannel(state, input.channel)
  if (!channel) return fail(`Channel "${input.channel}" does not exist.`)
  if (channel.lifecycle !== "active") {
    return fail(`Session "${channel.name}" is already ${channel.lifecycle}.`)
  }
  if (input.session_id) {
    const member = memberOf(channel, input.session_id)
    if (!member) return fail(`This session (${input.session_id}) is not a member of "${channel.name}".`)
  }
  const channelMessages = Object.values(state.messages).filter((m) => m.channel_id === channel.id)
  if (channelMessages.some((m) => m.delivery_status === "pending" && isAssignment(m)))
    return fail(
      "A task assignment is still queued. Inspect the task and complete or cancel its delivery before saving.",
    )
  if (channelMessages.some((m) => outstandingHandover(m.delivery_status)))
    return fail("Resolve in-flight and uncertain deliveries before saving this session.")
  return ok(`Session "${channel.name}" archive payload ready.`, {
    archive_inputs: {
      channel_id: channel.id,
      name: channel.name,
      parent_channel_id: channel.parent_channel_id,
      description: channel.description,
      summary: (input.summary ?? "").trim().slice(0, 2000) || null,
      members: channel.members,
      budgets: channel.budgets,
      created_at: channel.created_at,
      saved_by: input.session_id,
      saved_by_role: input.session_id ? (memberOf(channel, input.session_id)?.role ?? null) : null,
      messages: channelMessages,
    },
    message_count: channelMessages.length,
  })
}

/**
 * Live-state purge after the archive file is durably written: remove the
 * channel, its envelopes, queues, and delivered_to entries. The archive
 * owns everything now.
 */
export function commitSessionSave(state: State, channelId: string): void {
  // Check the exact envelope set before mutating any index. A stale save
  // decision must never erase evidence needed for a later receipt.
  const doomedMessages = new Set<string>()
  for (const m of Object.values(state.messages)) {
    if (m.channel_id !== channelId) continue
    if (holdsSession(m)) throw new Error(heldSessionReason)
    doomedMessages.add(m.message_id)
  }
  retireAssignments(state, doomedMessages)
  for (const id of doomedMessages) {
    delete state.messages[id]
    delete state.delivered_to[id]
  }
  for (const key of Object.keys(state.queues)) {
    const queue = state.queues[key] ?? []
    const filtered = queue.filter((id) => !doomedMessages.has(id))
    if (filtered.length !== queue.length) state.queues[key] = filtered
  }
  for (const name of Object.keys(state.channels)) {
    const ch = state.channels[name]
    if (ch && ch.id === channelId) delete state.channels[name]
  }
}

/**
 * Resume a saved session as a NEW active session (archive stays put).
 * The new channel starts with ZERO members — agents join with their real
 * host sessions and receive the COMPACT archived context in the join
 * result (never the full transcript). Name ladder: name, name-r2 ...
 * name-rN (bounded). Caller must have verified archive access.
 */
export function resumeSession(
  state: State,
  input: {
    archive: {
      channel_id: string
      name: string
      description: string | null
      summary: string
      budgets: { max_runtime_ms: number | null; max_delivered_messages: number | null } | null
    }
    new_name?: string | null
    max_members?: number
    rate_limit?: number
    max_hops?: number
    project_id: string
    worktree: string
  },
): ToolResult {
  const baseName = normalizeChannelName(input.new_name?.trim() || input.archive.name)
  if (
    !safeKey(baseName) ||
    baseName.length > 64 ||
    !CHANNEL_NAME_PATTERN.test(baseName) ||
    !input.worktree ||
    !input.project_id
  ) {
    return fail(`Invalid session name "${input.new_name ?? input.archive.name}".`)
  }
  let name = baseName
  for (let i = 2; i <= 1 + MAX_RESUME_LADDER; i++) {
    if (!findChannel(state, name)) break
    const suffix = `-r${i}`
    name = `${baseName.slice(0, 64 - suffix.length)}${suffix}`
  }
  if (state.channels[name]) {
    return fail(
      `Session name "${baseName}" is taken and the resume ladder is exhausted (${MAX_RESUME_LADDER}). Pick a new name.`,
    )
  }
  const maxMembers = clampOptionalInt(input.max_members, 2, MAX_MEMBERS_CEILING, DEFAULT_MAX_MEMBERS)
  const channel: Channel = {
    id: newChannelId(),
    name,
    project_id: input.project_id,
    worktree: input.worktree,
    created_at: Date.now(),
    paused: false,
    paused_at: null,
    lifecycle: "active",
    description: input.archive.description,
    parent_channel_id: input.archive.channel_id,
    members: [],
    max_members: maxMembers,
    rate: { window_start: Date.now(), count: 0 },
    cooldown_until: {},
    seen_content: {},
    processed_correlations: [],
    max_hops: clampOptionalInt(input.max_hops, 1, 50, DEFAULT_MAX_HOPS),
    rate_limit: clampOptionalInt(input.rate_limit, 1, 1000, DEFAULT_RATE_LIMIT),
    delivery_cooldown_ms: DEFAULT_DELIVERY_COOLDOWN_MS,
    stale_event_ms: DEFAULT_STALE_EVENT_MS,
    timer: defaultTimer(),
    budgets: {
      max_runtime_ms: input.archive.budgets?.max_runtime_ms ?? null,
      max_delivered_messages: input.archive.budgets?.max_delivered_messages ?? null,
    },
    delivered_total: 0,
  }
  state.channels[name] = channel
  return ok(
    `Resumed session "${input.archive.name}" as NEW active session "${name}". The archive remains untouched; agents join the new session.`,
    {
      channel_id: channel.id,
      name,
      parent_channel_id: channel.parent_channel_id,
      members: [],
      archive_name: input.archive.name,
    },
  )
}

const heldSessionReason =
  "Resolve outstanding handovers before deleting this channel. Review queued task assignments, wait for in-flight messages and verify uncertain delivery with the recipient."
const deleteConfirmation = "Deletion is destructive and permanent. Pass confirm=true (CLI: --confirm)."

/**
 * Authorize deletion of one live session or one saved archive. Live deletion
 * requires membership or the local operator. Only the operator manages saved
 * archives. The caller persists the decision under the same project lock.
 */
export function deleteSession(
  state: State,
  input: { channel: string; session_id?: string | null; confirm: boolean; operator?: boolean },
): ToolResult {
  if (input.confirm !== true) return fail(deleteConfirmation)
  const channel = findChannel(state, input.channel)
  if (channel) {
    const lifecycle = lifecycleRefusal(channel, "delete a live channel")
    if (lifecycle) return fail(lifecycle)
    if (input.operator !== true) {
      if (!input.session_id) return fail("Refusing to delete an ACTIVE session without a member session_id.")
      if (!memberOf(channel, input.session_id))
        return fail(`This session (${input.session_id}) is not a member of "${channel.name}".`)
    }
    if (hasOutstandingHandovers(state, channel.id)) return fail(heldSessionReason)
    return ok(`Session "${channel.name}" marked for deletion (live state).`, { channel_id: channel.id, phase: "live" })
  }
  return deleteSavedArchive(input)
}

/** The operator has selected an archive by ID under the project lock. A
 * live channel with that ID as its name is a separate resource. */
export function deleteSavedArchive(input: { channel: string; confirm: boolean; operator?: boolean }): ToolResult {
  if (input.confirm !== true) return fail(deleteConfirmation)
  if (input.operator !== true) return fail("Only the local operator may delete a saved archive.")
  // The operator may pass an archive id directly.
  return ok(`Archived session ${input.channel} marked for deletion (archive file).`, {
    channel_id: input.channel,
    phase: "archive",
  })
}

export function inbox(state: State, input: InboxInput): ToolResult {
  const channel = findChannel(state, input.channel)
  if (!channel) return fail(`Channel "${input.channel}" does not exist.`)
  const member = memberOf(channel, input.session_id)
  if (!member) {
    return fail(`This session is not a member of channel "${input.channel}".`)
  }
  const endpoint = handoverRecipient(member)
  const queue = (state.queues[input.session_id] ?? [])
    .map((id) => state.messages[id])
    .filter(
      (m): m is MessageEnvelope =>
        m?.channel_id === channel.id &&
        m.recipient_session_id === input.session_id &&
        m.delivery_status === "pending" &&
        (!m.addressed_membership || m.addressed_membership === member.membership_id) &&
        (!m.delivery_recipient || m.delivery_recipient === endpoint),
    )
  const page = boundedPage(
    queue,
    (m) => m.message_id,
    (m) => liveMessageView(m, channel.name),
    {
      limit: input.limit === undefined ? 20 : input.limit,
      cap: 100,
      cursor: input.after_id,
    },
  )
  if (!page.ok) return page
  return ok(`Inbox for ${member.role} on channel "${input.channel}".`, {
    pending: page.total,
    messages: page.items,
    next_after_id: page.next,
    untrusted_notice: UNTRUSTED_NOTE,
  })
}

export function history(state: State, input: HistoryInput): ToolResult {
  const channel = findChannel(state, input.channel)
  if (!channel) return fail(`Channel "${input.channel}" does not exist.`)
  // Reads are member-scoped: channel transcripts never leak to outsiders.
  const member = memberOf(channel, input.session_id)
  if (!member) {
    return fail(`This session is not a member of channel "${input.channel}".`)
  }
  const ordered = Object.values(state.messages)
    .filter((m) => m.channel_id === channel.id)
    .reverse()
    .sort((a, b) => b.timestamp - a.timestamp)
  const page = boundedPage(
    ordered,
    (m) => m.message_id,
    (m) => liveMessageView(m, channel.name),
    {
      limit: input.limit === undefined ? 20 : input.limit,
      cap: 100,
      cursor: input.before_id,
    },
  )
  if (!page.ok) return page
  return ok(`History for channel "${input.channel}".`, {
    total: page.total,
    messages: page.items,
    next_before_id: page.next,
    untrusted_notice: UNTRUSTED_NOTE,
  })
}

export function status(state: State, input: StatusInput): ToolResult {
  // Member-scoped reads: when a caller session is provided, only channels the
  // session belongs to are reported (session ids are capability handles — the
  // roster is not handed to unlinked sessions). The user-facing slash command
  // omits session_id and keeps the full project view.
  let names: string[]
  if (input.channel) {
    const name = normalizeChannelName(input.channel)
    // Even an explicit channel is hidden from sessions that are not members.
    if (input.session_id) {
      const channel = findChannel(state, name)
      names = channel?.members.some((m) => m.session_id === input.session_id) ? [name] : []
    } else {
      names = [name]
    }
  } else if (input.session_id) {
    names = Object.values(state.channels)
      .filter((c) => c.members.some((m) => m.session_id === input.session_id))
      .map((c) => c.name)
  } else {
    names = Object.keys(state.channels)
  }
  const summaries: ChannelSummary[] = []
  for (const name of names) {
    const channel = findChannel(state, name)
    if (!channel) continue
    const queueLengths: Record<string, number> = {}
    for (const member of channel.members) {
      queueLengths[member.session_id] = (state.queues[member.session_id] ?? []).filter(
        (id) => state.messages[id]?.channel_id === channel.id && state.messages[id]?.delivery_status === "pending",
      ).length
    }
    const lastMessage = Object.values(state.messages)
      .filter((m) => m.channel_id === channel.id)
      .sort((a, b) => b.timestamp - a.timestamp)[0]
    summaries.push({
      id: channel.id,
      name: channel.name,
      lifecycle: channel.lifecycle,
      project_id: channel.project_id,
      worktree: channel.worktree,
      created_at: channel.created_at,
      paused: channel.paused,
      max_members: channel.max_members,
      budgets: channel.budgets,
      delivered_total: channel.delivered_total,
      members: channel.members.map((m) => ({
        session_id: m.session_id,
        role: m.role,
        stale: m.stale,
        joined_at: m.joined_at,
        host: m.host,
        surface: m.surface,
        delivery_mode: m.delivery_mode,
        endpoint_capabilities: m.endpoint_capabilities,
      })),
      queue_lengths: queueLengths,
      last_message_at: lastMessage?.timestamp ?? null,
    })
  }
  const visible = new Set(summaries.map((c) => c.id))
  const messages = Object.values(state.messages).filter((m) => visible.has(m.channel_id))
  const report: StatusReport = {
    channels: summaries,
    total_messages: messages.length,
    pending_messages: messages.filter((m) => m.delivery_status === "pending").length,
    errors: input.session_id ? [] : state.errors,
  }
  return ok("OpenComms status.", report)
}

/**
 * Resolve ANY member (including the caller) by session id or role label.
 * Used by set_limit, where scoping the clock cap to yourself is legitimate.
 */
function resolveAnyMember(channel: Channel, to?: string | null): Member | undefined {
  if (!to || !to.trim()) return undefined
  return uniqueTarget(channel.members, to)
}

/**
 * Resolve a timer "switch" target. Mirrors sendMessage's never-guess policy:
 * an explicit `to` wins (other members only); on a single-peer channel the
 * peer is implied; with multiple other members an omitted `to` is an ERROR,
 * never an arbitrary pick.
 */
export function resolveSwitchTarget(
  channel: Channel,
  requesterId: string,
  to?: string | null,
): { result?: ToolResult; target?: Member } {
  const others = channel.members.filter((m) => m.session_id !== requesterId)
  if (to && to.trim()) {
    const target = uniqueTarget(others, to)
    if (!target) {
      return {
        result: fail(`No other member matches "${to}" on channel "${channel.name}".`),
      }
    }
    return { target }
  }
  if (others.length === 0) {
    return { result: fail(`No other member to switch to on channel "${channel.name}".`) }
  }
  if (others.length > 1) {
    const roster = others.map((m) => `${m.role} (${m.session_id})`).join(", ")
    return {
      result: fail(
        `Channel "${channel.name}" has ${others.length} other members; specify to=<session_id|role>. Members: ${roster}.`,
      ),
    }
  }
  return { target: others[0] }
}

export function timerAction(state: State, input: TimerInput): ToolResult {
  const channel = findChannel(state, input.channel)
  if (!channel) return fail(`Channel "${input.channel}" does not exist.`)
  const member = memberOf(channel, input.session_id)
  if (!member) {
    return fail(`This session is not a member of channel "${input.channel}".`)
  }
  const timer = channel.timer
  const now = Date.now()

  switch (input.action) {
    case "start": {
      if (timer.active_member_id !== null) {
        const holder = channel.members.find((m) => m.session_id === timer.active_member_id)
        return ok(`Timer already running for ${holder?.role ?? timer.active_member_id} on channel "${input.channel}".`)
      }
      timer.active_member_id = member.session_id
      timer.segment_started_at = now
      return ok(`Timer started for ${member.role} on channel "${input.channel}".`)
    }
    case "stop": {
      if (timer.active_member_id === null) {
        return ok(`Timer is already stopped on channel "${input.channel}".`)
      }
      foldRunningSegment(timer, now)
      timer.active_member_id = null
      timer.segment_started_at = null
      return ok(`Timer stopped on channel "${input.channel}".`)
    }
    case "switch": {
      const resolved = resolveSwitchTarget(channel, input.session_id, input.to)
      if (resolved.result) return resolved.result
      const target = resolved.target!
      if (target.stale) {
        return fail(`Cannot switch the timer to stale member ${target.role} (${target.session_id}).`)
      }
      foldRunningSegment(timer, now)
      timer.active_member_id = target.session_id
      timer.segment_started_at = now
      return ok(`Timer switched to ${target.role} on channel "${input.channel}".`)
    }
    case "reset": {
      timer.active_member_id = null
      timer.segment_started_at = null
      timer.elapsed_ms = {}
      return ok(`Timer reset on channel "${input.channel}".`)
    }
    case "status": {
      const elapsed = timerElapsedAll(timer, now)
      let totalMs = 0
      for (const value of Object.values(elapsed)) totalMs += value
      const breakdown: Record<string, unknown> = {}
      for (const m of channel.members) {
        breakdown[m.role] = elapsed[m.session_id] ?? 0
      }
      return ok(`Timer status for channel "${input.channel}".`, {
        active_member_id: timer.active_member_id,
        elapsed_ms_by_member: elapsed,
        elapsed_ms_by_role: breakdown,
        total_ms: totalMs,
        limit_ms: timer.limit_ms,
        limit_member_id: timer.limit_member_id,
        limit_reached: timerLimitReached(timer, now),
      })
    }
    case "set_limit": {
      if (
        input.limit_ms === null ||
        input.limit_ms === undefined ||
        !Number.isFinite(input.limit_ms) ||
        input.limit_ms <= 0
      ) {
        return fail("limit_ms must be a positive number of milliseconds.")
      }
      let limitMemberId: string | null = null
      if (input.to && input.to.trim()) {
        const candidate = resolveAnyMember(channel, input.to)
        if (!candidate) {
          return fail(`No member matches "${input.to}" on channel "${input.channel}".`)
        }
        limitMemberId = candidate.session_id
      }
      timer.limit_ms = input.limit_ms
      timer.limit_member_id = limitMemberId
      const scopeMember = channel.members.find((m) => m.session_id === limitMemberId)
      const scope = scopeMember ? scopeMember.role : "total (all members)"
      return ok(`Timer limit set to ${input.limit_ms} ms (${scope}) on channel "${input.channel}".`)
    }
    case "clear_limit": {
      timer.limit_ms = null
      timer.limit_member_id = null
      return ok(`Timer limit cleared on channel "${input.channel}".`)
    }
    default:
      return fail(`Unknown timer action. Supported: start, stop, switch, reset, status, set_limit, clear_limit.`)
  }
}

export function markStale(state: State, sessionId: string): void {
  for (const channel of Object.values(state.channels)) {
    const member = channel.members.find((m) => m.session_id === sessionId)
    if (member && !member.stale) {
      member.stale = true
      member.stale_at = Date.now()
    }
    if (channel.timer.active_member_id === sessionId && channel.timer.segment_started_at !== null) {
      foldRunningSegment(channel.timer, Date.now())
      channel.timer.active_member_id = null
      channel.timer.segment_started_at = null
    }
  }
}

export function clearStale(state: State, sessionId: string): void {
  for (const channel of Object.values(state.channels)) {
    const member = channel.members.find((m) => m.session_id === sessionId)
    if (member) {
      member.stale = false
      member.stale_at = null
    }
  }
}

export interface MemberInfo {
  role: string
  prompt: string
  /** Name of the channel this membership belongs to (prompt labeling). */
  channel_name: string
}

/** All channel memberships for a session — a session may sit in several. */
export function memberInfosFor(state: State, sessionId: string): MemberInfo[] {
  const out: MemberInfo[] = []
  for (const channel of Object.values(state.channels)) {
    const member = channel.members.find((m) => m.session_id === sessionId)
    if (member) out.push({ role: member.role, prompt: member.role_prompt, channel_name: channel.name })
  }
  return out
}

export function channelForSession(state: State, sessionId: string): Channel | undefined {
  return Object.values(state.channels).find((c) => c.members.some((m) => m.session_id === sessionId))
}

/**
 * Resolve an OpenComms member id from a HOST-side session/thread id
 * (member.host_session_id). Host adapters need this bridge: hosts expose
 * their own session ids at lifecycle boundaries while OpenComms routes by
 * its opaque member ids. Fail closed: returns null when nothing or MORE
 * THAN ONE member matches (ambiguous bindings must never be guessed).
 */
export function resolveMemberByHostSession(state: State, host: string, hostSessionId: string): string | null {
  let found: string | null = null
  for (const channel of Object.values(state.channels)) {
    for (const member of channel.members) {
      if (member.host === host && member.host_session_id === hostSessionId) {
        if (found !== null && found !== member.session_id) return null
        found = member.session_id
      }
    }
  }
  return found
}

export function deliveryStatusOf(state: State, messageId: string): DeliveryStatus | null {
  return state.messages[messageId]?.delivery_status ?? null
}

/** Compose one promptable text block for a delivery batch. */
export function formatDeliveryBatch(delivered: MessageEnvelope[], channelName: string): string {
  return delivered.map((m) => formatUntrustedMessage(m, channelName)).join("\n\n---\n\n")
}
