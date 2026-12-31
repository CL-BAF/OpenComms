/**
 * Project-local state uses atomic file replacement and bounded Windows retries.
 * Mutating read-modify-write operations must use the exclusive cross-process
 * lock to prevent lost updates; stale locks allow recovery after crashes.
 */

import { readFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import {
  checkPrivateDirectory,
  createPrivateFile,
  documentRevision,
  ensurePrivateDirectory,
  writePrivateFile,
} from "./atomic-file.js"
import { loadDocument, saveDocument, restoreDocument, rememberRevision, projectBinding } from "./document.js"
import { validAssignmentReceipts } from "./task-receipts.js"
import { safeKey } from "./identity.js"
import { assertLease, withProjectLockSync, withProjectLock, processIsGone } from "./project-lock.js"
export { LOCK_TIMEOUT_MS, LOCK_STALE_MS } from "./project-lock.js"
import {
  DEFAULT_MAX_MEMBERS,
  MAX_MEMBERS_CEILING,
  MAX_MESSAGE_CHARS,
  LEGACY_HOST_ID,
  LEGACY_STATE_DIR,
  MIGRATION_MARKER,
  SCHEMA_VERSION,
  STATE_DIR,
  STATE_FILE,
  type Channel,
  type MessageEnvelope,
  type State,
  type StalePolicy,
} from "./types.js"
import { sweepInFlight, defaultTimer, effectiveEndpointCapabilities, makeMember } from "./engine.js"

/** Classic PUSH-distribution stale window (v1 behavior). */
export const DEFAULT_STALE_POLICY: StalePolicy = { mode: "window", window_ms: 5 * 60_000 }
/** PULL members never age out; retention + explicit expiry bound the queue. */
export const PULL_STALE_POLICY: StalePolicy = { mode: "none", window_ms: null }

export function emptyState(): State {
  return {
    schema_version: SCHEMA_VERSION,
    channels: {},
    messages: {},
    queues: {},
    delivered_to: {},
    errors: [],
  }
}

const ROLE_PATTERN = /^[A-Za-z][A-Za-z0-9 _-]{0,31}$/

function hexId(value: unknown, length: 32 | 64): boolean {
  return typeof value === "string" && value.length === length && !/[^a-f0-9]/.test(value)
}

/** A record with no field outside the approved ones. */
function onlyKeys(value: Record<string, unknown>, allowed: readonly string[]): boolean {
  return Object.keys(value).every((key) => allowed.includes(key))
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

export function isValidMember(m: unknown, legacy = false): boolean {
  if (!isRecord(m)) return false
  return (
    safeKey(m["session_id"]) &&
    typeof m["role"] === "string" &&
    ROLE_PATTERN.test(m["role"]) &&
    typeof m["role_prompt"] === "string" &&
    Number.isFinite(m["joined_at"]) &&
    (m["membership_id"] === undefined || hexId(m["membership_id"], 32)) &&
    (m.push_pairing === undefined || hexId(m.push_pairing, 64)) &&
    (m.push_receiver === undefined || hexId(m.push_receiver, 32)) &&
    (m.push_seen === undefined ||
      (isRecord(m.push_seen) &&
        onlyKeys(m.push_seen, ["at", "receiver"]) &&
        Number.isSafeInteger(m.push_seen.at) &&
        Number(m.push_seen.at) >= 0 &&
        hexId(m.push_seen.receiver, 32))) &&
    (m.managed_handover === undefined || hexId(m.managed_handover, 32)) &&
    (m["stale"] === undefined || typeof m["stale"] === "boolean") &&
    (m["host_session_id"] == null || safeKey(m["host_session_id"])) &&
    (m["stale_policy"] === undefined ||
      (isRecord(m["stale_policy"]) &&
        (m["stale_policy"].mode === "none" ||
          (m["stale_policy"].mode === "window" &&
            (m["stale_policy"].window_ms === null || Number.isFinite(m["stale_policy"].window_ms)))))) &&
    // v2 rows must carry the full member model; v1 rows are migrated instead.
    (legacy ||
      (safeKey(m["host"]) &&
        typeof m["surface"] === "string" &&
        ["cli", "desktop", "web", "api", "app-server", "mcp"].includes(m["surface"]) &&
        typeof m["delivery_mode"] === "string" &&
        ["push", "spawn_push", "pull", "poll", "managed_thread", "unsupported"].includes(m["delivery_mode"])))
  )
}

function isValidChannel(ch: unknown, legacy = false): boolean {
  if (!isRecord(ch)) return false
  if (!safeKey(ch["id"]) || !safeKey(ch["name"]) || !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(ch["name"])) return false
  if (!Number.isFinite(ch["created_at"]) || (ch["paused"] !== undefined && typeof ch["paused"] !== "boolean"))
    return false
  for (const key of ["cooldown_until", "seen_content", "rate", "budgets", "timer"]) {
    if (ch[key] !== undefined && !isRecord(ch[key])) return false
  }
  for (const key of ["cooldown_until", "seen_content"]) {
    if (isRecord(ch[key]) && Object.values(ch[key]).some((v) => !Number.isFinite(v))) return false
  }
  if (isRecord(ch["rate"]) && !Number.isFinite(ch["rate"].count)) return false
  for (const key of ["max_hops", "rate_limit", "delivery_cooldown_ms", "stale_event_ms", "delivered_total"]) {
    if (ch[key] !== undefined && (!Number.isSafeInteger(ch[key]) || Number(ch[key]) < 0)) return false
  }
  if (typeof ch["project_id"] !== "string" || typeof ch["worktree"] !== "string") return false
  // Only legacy absence may default to active. An unknown explicit state
  // must never turn a retained channel into a live delivery target.
  if (ch.lifecycle !== undefined && ch.lifecycle !== "active" && ch.lifecycle !== "saved" && ch.lifecycle !== "deleted")
    return false
  if (!Array.isArray(ch["members"])) return false
  const members = ch["members"] as unknown[]
  // Empty ACTIVE sessions are legitimate: the GUI/operator creates a session
  // before any agent joins, and a resumed session starts empty. An empty
  // channel cannot route anything (no members = no senders/recipients), so
  // this is corruption-tolerant, not a spoofing surface.
  if (members.length === 0 && ch["lifecycle"] !== "active") return false
  if (members.length > MAX_MEMBERS_CEILING) return false
  if (!members.every((m) => isValidMember(m, legacy))) return false
  const roster = members as Channel["members"]
  return (
    new Set(roster.map((m) => m.role.trim().replace(/\s+/g, " ").toLowerCase())).size === members.length &&
    new Set(roster.map((m) => m.session_id)).size === members.length
  )
}

/**
 * Structural + integrity validation of untrusted on-disk state. Tampered or
 * stale files must be rejected outright rather than partially trusted: a
 * forged member row would let arbitrary text into the system prompt
 * (role_prompt injection), and a wrong schema_version would silently skip
 * guards this version assumes.
 *
 * `legacy` true relaxes member validation for v1 rows (which lack the v2
 * member fields; migration backfills them).
 */
const messageStatuses = new Set(["pending", "in_flight", "uncertain", "delivered", "failed", "rejected", "stale"])
export function isValidEnvelope(msg: unknown, id: string): boolean {
  if (!isRecord(msg)) return false
  return (
    safeKey(id) &&
    msg.message_id === id &&
    safeKey(msg.channel_id) &&
    safeKey(msg.sender_session_id) &&
    safeKey(msg.recipient_session_id) &&
    typeof msg.sender_role === "string" &&
    ROLE_PATTERN.test(msg.sender_role) &&
    typeof msg.recipient_role === "string" &&
    ROLE_PATTERN.test(msg.recipient_role) &&
    Number.isFinite(msg.timestamp) &&
    typeof msg.content === "string" &&
    msg.content.length <= MAX_MESSAGE_CHARS &&
    typeof msg.message_type === "string" &&
    ["manual", "review_request", "review_response", "system"].includes(msg.message_type) &&
    safeKey(msg.correlation_id) &&
    (msg.reply_to == null || safeKey(msg.reply_to)) &&
    Number.isSafeInteger(msg.hop_count) &&
    Number(msg.hop_count) >= 0 &&
    Number.isSafeInteger(msg.attempts) &&
    Number(msg.attempts) >= 0 &&
    typeof msg.delivery_status === "string" &&
    messageStatuses.has(msg.delivery_status) &&
    (msg.push_notice === undefined ||
      (isRecord(msg.push_notice) &&
        onlyKeys(msg.push_notice, ["id", "at", "state", "receiver", "expires_at", "epoch", "route", "held"]) &&
        hexId(msg.push_notice.id, 32) &&
        Number.isSafeInteger(msg.push_notice.at) &&
        Number(msg.push_notice.at) >= 0 &&
        (msg.push_notice.state === "sending" ||
          msg.push_notice.state === "sent" ||
          msg.push_notice.state === "uncertain") &&
        // Added later, so each is optional and a store without them stays valid. A deadline is a bounded
        // moment after the notice was made, never earlier than it.
        (msg.push_notice.receiver === undefined || hexId(msg.push_notice.receiver, 32)) &&
        (msg.push_notice.expires_at === undefined ||
          (Number.isSafeInteger(msg.push_notice.expires_at) &&
            Number(msg.push_notice.expires_at) >= Number(msg.push_notice.at) &&
            Number(msg.push_notice.expires_at) - Number(msg.push_notice.at) <= 24 * 3600_000)) &&
        (msg.push_notice.epoch === undefined || msg.push_notice.epoch === null || hexId(msg.push_notice.epoch, 32)) &&
        // A route says which receiver sent it, so it needs that receiver's id.
        (msg.push_notice.route === undefined ||
          ((msg.push_notice.route === "watch" || msg.push_notice.route === "mcp") &&
            msg.push_notice.receiver !== undefined)) &&
        // Held at the limit only for a sent notice on a head that has actually used all of its notices.
        (msg.push_notice.held === undefined ||
          (msg.push_notice.held === "limit" && msg.push_notice.state === "sent" && msg.push_issues === 4)))) &&
    (msg.push_recorded === undefined ||
      (Number.isSafeInteger(msg.push_recorded) &&
        Number(msg.push_recorded) >= 1 &&
        Number(msg.push_recorded) <= Number(msg.push_issues ?? 0))) &&
    (msg.push_issues === undefined ||
      (Number.isSafeInteger(msg.push_issues) &&
        Number(msg.push_issues) >= (msg.push_notice === undefined ? 0 : 1) &&
        Number(msg.push_issues) <= 4)) &&
    (msg.delivery_recovered === undefined || msg.delivery_recovered === true) &&
    (msg.delivery_retired === undefined ||
      (msg.delivery_retired === true &&
        (Number(msg.attempts) > 0 || msg.delivery_recovered === true) &&
        ["uncertain", "rejected", "delivered"].includes(msg.delivery_status))) &&
    (msg.sender_endpoint === undefined || (msg.operator_origin === undefined && hexId(msg.sender_endpoint, 64))) &&
    (msg.addressed_membership === undefined || hexId(msg.addressed_membership, 32)) &&
    (msg.delivery_recipient === undefined || hexId(msg.delivery_recipient, 64)) &&
    (msg.delivery_owner_pid === undefined ||
      (Number.isSafeInteger(msg.delivery_owner_pid) && Number(msg.delivery_owner_pid) > 0)) &&
    (msg.delivery_started_at === undefined || Number.isFinite(msg.delivery_started_at)) &&
    (msg.operator_origin === undefined ||
      (msg.operator_origin === true && msg.sender_session_id === "operator" && msg.sender_role === "Operator"))
  )
}

/** An earlier backup may predate native binding. Compare every enqueue
 * field and any recipient digest known on both sides. Never infer a route. */
function sameEnvelope(current: MessageEnvelope, restored: MessageEnvelope): boolean {
  return (
    current.message_id === restored.message_id &&
    current.channel_id === restored.channel_id &&
    current.sender_session_id === restored.sender_session_id &&
    current.recipient_session_id === restored.recipient_session_id &&
    current.sender_endpoint === restored.sender_endpoint &&
    current.operator_origin === restored.operator_origin &&
    current.sender_role === restored.sender_role &&
    current.recipient_role === restored.recipient_role &&
    current.addressed_membership === restored.addressed_membership &&
    (!current.delivery_recipient ||
      !restored.delivery_recipient ||
      current.delivery_recipient === restored.delivery_recipient) &&
    current.correlation_id === restored.correlation_id &&
    current.timestamp === restored.timestamp &&
    current.message_type === restored.message_type &&
    current.content === restored.content &&
    current.hop_count === restored.hop_count &&
    current.root_message_id === restored.root_message_id &&
    current.reply_to === restored.reply_to
  )
}

export function validateState(
  parsed: unknown,
  opts: { legacy?: boolean } = {},
): { ok: true; state: State } | { ok: false; reason: string } {
  if (!isRecord(parsed)) return { ok: false, reason: "state root is not an object" }
  if (parsed["schema_version"] !== (opts.legacy ? 1 : SCHEMA_VERSION)) {
    return {
      ok: false,
      reason: `schema_version mismatch: expected ${opts.legacy ? 1 : SCHEMA_VERSION}, got ${String(parsed["schema_version"])}`,
    }
  }
  if (
    parsed.recovery_required !== undefined ||
    (parsed.migrated_from_v1 !== undefined && parsed.migrated_from_v1 !== true) ||
    (parsed.emergency_pause_ids !== undefined &&
      (!Array.isArray(parsed.emergency_pause_ids) || !parsed.emergency_pause_ids.every(safeKey))) ||
    (parsed.coordination_epoch !== undefined && !hexId(parsed.coordination_epoch, 32)) ||
    (parsed.push_audit !== undefined &&
      (!Array.isArray(parsed.push_audit) ||
        parsed.push_audit.length > 100 ||
        !parsed.push_audit.every(
          (entry: unknown) =>
            // Closed and typed: no extra field (so no stray content), and nothing is coerced from another type.
            isRecord(entry) &&
            onlyKeys(entry, ["at", "channel", "member", "kind", "from", "issue"]) &&
            Number.isSafeInteger(entry.at) &&
            Number(entry.at) >= 0 &&
            safeKey(entry.channel) &&
            safeKey(entry.member) &&
            typeof entry.kind === "string" &&
            ["renewed", "held", "cleared"].includes(entry.kind) &&
            typeof entry.from === "string" &&
            ["none", "sending", "sent", "uncertain"].includes(entry.from) &&
            Number.isSafeInteger(entry.issue) &&
            Number(entry.issue) >= 0 &&
            Number(entry.issue) <= 4,
        ))) ||
    (parsed.coordination_stopped !== undefined && typeof parsed.coordination_stopped !== "boolean")
  )
    return { ok: false, reason: "invalid recovery or stop state" }
  const channels = parsed["channels"]
  const messages = parsed["messages"]
  const queues = parsed["queues"]
  const deliveredTo = parsed["delivered_to"]
  if (
    parsed.task_delivery_receipts !== undefined &&
    (opts.legacy || !validAssignmentReceipts(parsed.task_delivery_receipts))
  )
    return { ok: false, reason: "invalid retired task delivery receipts" }
  const errors = parsed["errors"]
  if (!isRecord(channels)) return { ok: false, reason: "channels is not an object" }
  const ids = new Set<string>()
  for (const key of Object.keys(channels)) {
    if (!isValidChannel((channels as Record<string, unknown>)[key], opts.legacy)) {
      return { ok: false, reason: `channel "${key}" has invalid shape or members` }
    }
    // Keys must equal the normalized channel name inside.
    const ch = (channels as Record<string, Channel>)[key]!
    if (ids.has(ch.id)) return { ok: false, reason: "duplicate channel id" }
    ids.add(ch.id)
    if (ch.name !== key) return { ok: false, reason: `channel key "${key}" does not match channel name "${ch.name}"` }
  }
  if (!isRecord(messages)) return { ok: false, reason: "messages is not an object" }
  const pending = new Set<string>()
  for (const id of Object.keys(messages)) {
    const msg = (messages as State["messages"])[id]!
    if (!isValidEnvelope(msg, id)) {
      return { ok: false, reason: `message "${id}" has invalid shape` }
    }
    if (msg.delivery_status === "pending") pending.add(id)
  }
  if (!isRecord(queues)) return { ok: false, reason: "queues is not an object" }
  for (const key of Object.keys(queues)) {
    const q = (queues as Record<string, unknown>)[key]!
    if (
      !safeKey(key) ||
      !Array.isArray(q) ||
      !q.every(safeKey) ||
      new Set(q).size !== q.length ||
      q.some((id) => isRecord(messages[id]) && messages[id].recipient_session_id !== key)
    ) {
      return { ok: false, reason: `queue "${key}" is not a string array` }
    }
    for (const id of q) pending.delete(id)
  }
  if (pending.size) return { ok: false, reason: "Pending message is missing from its recipient queue" }
  if (!isRecord(deliveredTo)) return { ok: false, reason: "delivered_to is not an object" }
  for (const key of Object.keys(deliveredTo)) {
    const d = (deliveredTo as Record<string, unknown>)[key]!
    if (!safeKey(key) || !Array.isArray(d) || !d.every(safeKey)) {
      return { ok: false, reason: `delivered_to["${key}"] is not a string array` }
    }
  }
  if (
    !Array.isArray(errors) ||
    errors.some((e) => !isRecord(e) || !Number.isFinite(e.at) || typeof e.message !== "string")
  )
    return { ok: false, reason: "errors is not an array" }

  const state = parsed as unknown as State
  return { ok: true, state }
}

/**
 * A GUI-created session is intentionally empty until an agent joins. During
 * an upgrade, that harmless placeholder must not strand a valid legacy v1
 * channel in the old directory. Only this fully inert shape is safe to merge
 * automatically: any v2 activity remains authoritative and untouched.
 */
export function isEmptyOperatorState(state: State): boolean {
  return (
    !state.coordination_stopped &&
    !state.coordination_epoch &&
    Object.keys(state.messages).length === 0 &&
    Object.values(state.queues).every((queue) => queue.length === 0) &&
    !Object.keys(state.task_delivery_receipts ?? {}).length &&
    Object.values(state.delivered_to).every((recipients) => recipients.length === 0) &&
    Object.values(state.channels).every(
      (channel) => channel.lifecycle === "active" && !channel.paused && channel.members.length === 0,
    )
  )
}

/** Backfill/migrate older persisted shapes into the current schema. */
function backfillState(state: State): void {
  for (const channel of Object.values(state.channels)) {
    for (const member of channel.members) {
      // Missing endpoint capabilities retain delivery-mode defaults without a schema bump.
      if (!member.endpoint_capabilities) {
        member.endpoint_capabilities = effectiveEndpointCapabilities(member)
      }
    }
    if (typeof channel.max_members !== "number" || Number.isNaN(channel.max_members)) {
      channel.max_members = DEFAULT_MAX_MEMBERS
    } else {
      // Clamp out-of-range (possibly tampered) caps into sane bounds.
      channel.max_members = Math.max(2, Math.min(MAX_MEMBERS_CEILING, Math.floor(channel.max_members)))
    }
    channel.rate_limit ??= 20
    channel.max_hops ??= 4
    channel.delivery_cooldown_ms ??= 1000
    channel.stale_event_ms ??= 300_000
    if (channel.paused === undefined) channel.paused = false
    if (channel.rate === undefined || typeof channel.rate.window_start !== "number") {
      channel.rate = { window_start: Date.now(), count: 0 }
    }
    if (!channel.cooldown_until) channel.cooldown_until = {}
    if (!channel.seen_content) channel.seen_content = {}
    if (!Array.isArray(channel.processed_correlations)) channel.processed_correlations = []
    if (!channel.budgets || typeof channel.budgets !== "object") {
      channel.budgets = { max_runtime_ms: null, max_delivered_messages: null }
    } else {
      if (channel.budgets.max_runtime_ms === undefined) channel.budgets.max_runtime_ms = null
      if (channel.budgets.max_delivered_messages === undefined) channel.budgets.max_delivered_messages = null
      if (!Number.isFinite(channel.budgets.max_runtime_ms)) channel.budgets.max_runtime_ms = null
      if (!Number.isFinite(channel.budgets.max_delivered_messages)) channel.budgets.max_delivered_messages = null
    }
    if (channel.lifecycle === undefined) channel.lifecycle = "active"
    if (channel.description === undefined) channel.description = null
    if (channel.parent_channel_id === undefined) channel.parent_channel_id = null
    if (typeof channel.delivered_total !== "number" || !Number.isFinite(channel.delivered_total)) {
      // First backfill of an old channel: count already-delivered envelopes
      // so lifetime budget accounting does not start from zero.
      channel.delivered_total = Object.values(state.messages).filter(
        (m) => m.channel_id === channel.id && (m.delivery_status === "delivered" || m.delivery_status === "in_flight"),
      ).length
    }
    // Timer migration: pre-multi-agent timers keyed roles as active_role;
    // current timers key members by session id.
    const legacyTimer = channel.timer as unknown as Record<string, unknown> | undefined
    if (!legacyTimer || typeof legacyTimer !== "object") {
      channel.timer = defaultTimer()
    } else if (
      (legacyTimer.active_member_id === undefined || legacyTimer.elapsed_ms === undefined) &&
      typeof legacyTimer.active_role === "string"
    ) {
      // Map role -> first matching live member where possible, and re-key
      // that role's accumulated time under the member session id.
      const byRole = channel.members.find((m) => m.role === legacyTimer.active_role)
      const rawElapsed =
        legacyTimer.elapsed_ms && isRecord(legacyTimer.elapsed_ms)
          ? (legacyTimer.elapsed_ms as Record<string, unknown>)
          : {}
      const elapsed: Record<string, number> = {}
      for (const [k, v] of Object.entries(rawElapsed)) {
        if (typeof v !== "number") continue
        if (byRole && k === legacyTimer.active_role && k !== byRole.session_id) {
          elapsed[byRole.session_id] = (elapsed[byRole.session_id] ?? 0) + v
        } else {
          elapsed[k] = v
        }
      }
      channel.timer = {
        active_member_id: byRole?.session_id ?? null,
        segment_started_at: typeof legacyTimer.segment_started_at === "number" ? legacyTimer.segment_started_at : null,
        elapsed_ms: elapsed,
        limit_ms: typeof legacyTimer.limit_ms === "number" ? legacyTimer.limit_ms : null,
        limit_member_id: byRole?.session_id ?? null,
      }
    } else {
      channel.timer = {
        active_member_id: typeof legacyTimer.active_member_id === "string" ? legacyTimer.active_member_id : null,
        segment_started_at: typeof legacyTimer.segment_started_at === "number" ? legacyTimer.segment_started_at : null,
        elapsed_ms:
          legacyTimer.elapsed_ms && isRecord(legacyTimer.elapsed_ms)
            ? (legacyTimer.elapsed_ms as Record<string, number>)
            : {},
        limit_ms: typeof legacyTimer.limit_ms === "number" ? legacyTimer.limit_ms : null,
        limit_member_id: typeof legacyTimer.limit_member_id === "string" ? legacyTimer.limit_member_id : null,
      }
    }
  }
  for (const id of Object.keys(state.messages)) {
    const msg = state.messages[id]!
    if (msg.root_message_id === undefined) msg.root_message_id = null
    if (msg.delivery_method === undefined) msg.delivery_method = null
  }
  if (!Array.isArray(state.errors)) state.errors = []
}

// Ordinary changes to a loaded legacy document must not adopt the current
// root as a side effect. Keep this property of the original snapshot even
// when a different StateStore for the same project commits the write.
const unboundSnapshots = new WeakSet<State>()

export class StateStore {
  readonly dir: string
  readonly file: string
  readonly projectDir: string
  private readonly binding: string
  constructor(projectDir: string) {
    this.projectDir = resolve(projectDir)
    this.binding = projectBinding(this.projectDir)
    this.dir = join(this.projectDir, STATE_DIR)
    this.file = join(this.dir, STATE_FILE)
  }

  async withLock<T>(fn: () => T | Promise<T>): Promise<T> {
    return withProjectLock(this.dir, fn)
  }

  /**
   * One-time cutover from the legacy single-host layout:
   *   legacy state dir / state.json (schema v1)
   *     -> <project>/.opencomms/state.json (schema v2)
   *
   * Discipline: when the new dir is absent and a VALID v1
   * state exists, back it up, migrate it, and write MIGRATED_FROM_V1 so a
   * second load never re-migrates (no double-members, no duplication). An
   * existing v2 state is left alone except for the narrow upgrade case where
   * it contains only GUI-created empty sessions: legacy channels then replace
   * same-name placeholders and coexist with other placeholders. When an
   * active v2 document wins, the marker records that v1 was skipped so a
   * later archive cannot reactivate old deliveries. The legacy dir is untouched.
   *
   * Tampered legacy files are NOT migrated: fail-closed to empty state, with
   * the reason recorded in errors.
   *
   * Returns a migration notice for the errors/audit trail (or null).
   */
  migrateFromLegacyIfPresent(): string | null {
    checkPrivateDirectory(this.dir)
    if (documentRevision(join(this.dir, MIGRATION_MARKER), 4096) !== null) return null
    const legacyDir = join(this.projectDir, LEGACY_STATE_DIR)
    checkPrivateDirectory(legacyDir)
    if (documentRevision(join(legacyDir, STATE_FILE)) === null) return null
    return withProjectLockSync(this.dir, () => this.migrateLocked())
  }
  private migrateLocked(): string | null {
    const markerPath = join(this.dir, MIGRATION_MARKER)
    if (documentRevision(markerPath, 4096) !== null) return null
    const legacyDir = join(this.projectDir, LEGACY_STATE_DIR)
    checkPrivateDirectory(legacyDir)
    const legacyFile = join(legacyDir, STATE_FILE)
    if (documentRevision(legacyFile) === null) return null

    // A real v2 conversation always wins. The sole recoverable collision is
    // a pre-upgrade GUI placeholder: it has no members, messages, or queues.
    let placeholderState: State | null = null
    if (documentRevision(this.file) !== null) {
      let current: ReturnType<typeof validateState>
      try {
        current = this.validate(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(readFileSync(this.file))))
      } catch {
        return null
      }
      if (!current.ok) return null
      if (current.state.migrated_from_v1 || !isEmptyOperatorState(current.state)) {
        // Persist the decision before returning a snapshot that a caller might
        // empty. A failed publication must not fall through to a normal write.
        const decision = current.state.migrated_from_v1
          ? { recovered_at: Date.now(), from: LEGACY_STATE_DIR, schema: 1 }
          : { skipped_at: Date.now(), reason: "existing-v2" }
        assertLease(this.dir)
        try {
          createPrivateFile(markerPath, JSON.stringify(decision))
          if (documentRevision(markerPath, 4096) === null) throw new Error("Missing migration marker.")
        } catch (cause) {
          throw new Error("Cannot record the migration decision. Preserve both directories and check file access.", {
            cause,
          })
        }
        return null
      }
      placeholderState = current.state
    }

    let legacyRaw: Buffer
    try {
      legacyRaw = readFileSync(legacyFile)
    } catch (error) {
      return `Legacy state at ${LEGACY_STATE_DIR}/ unreadable (${(error as Error).message}); starting fresh in ${STATE_DIR}/.`
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(legacyRaw))
    } catch (error) {
      return `Legacy state unreadable (not JSON or invalid UTF-8); starting fresh in ${STATE_DIR}/.`
    }
    const result = validateState(parsed, { legacy: true })
    if (!result.ok) {
      return `Legacy state rejected (${result.reason}); starting fresh in ${STATE_DIR}/. Original file left untouched.`
    }

    // Migrate: v1 -> v2 member model (legacy rows keep their era defaults), keep everything
    // else verbatim; backfill handles timer/max_members normalization.
    const migrated = result.state
    migrated.schema_version = SCHEMA_VERSION
    migrated.migrated_from_v1 = true
    backfillState(migrated)
    for (const channel of Object.values(migrated.channels)) {
      channel.members = channel.members.map((m) =>
        makeMember(
          {
            session_id: m.session_id,
            role: m.role,
            role_prompt: m.role_prompt,
            host: LEGACY_HOST_ID,
            surface: "cli",
            delivery_mode: "push",
            host_session_id: m.session_id,
            stale_policy: { mode: "window", window_ms: DEFAULT_STALE_POLICY.window_ms },
          },
          m.joined_at,
        ),
      )
    }
    if (placeholderState) {
      // Keep unrelated empty sessions the GUI created before the upgrade. A
      // same-name placeholder is deliberately replaced by the real v1 channel.
      for (const [name, channel] of Object.entries(placeholderState.channels)) {
        if (!migrated.channels[name]) migrated.channels[name] = channel
      }
      migrated.errors.push(...placeholderState.errors)
    }
    if (!Array.isArray(migrated.errors)) migrated.errors = []
    migrated.errors.push({
      at: Date.now(),
      message: `Migrated OpenComms state from ${LEGACY_STATE_DIR}/state.json (schema v1) to ${STATE_DIR}/state.json (schema v2)${placeholderState ? "; recovered over empty GUI placeholders" : ""}; legacy file backed up as state.v1.bak.json and left in place.`,
    })

    ensurePrivateDirectory(this.dir)
    const backup = (name: string, bytes: Buffer) => {
      const file = join(this.dir, name)
      if (!createPrivateFile(file, bytes) && !readFileSync(file).equals(bytes))
        throw new Error("An earlier migration backup differs. Inspect the preserved files before migrating.")
    }
    backup("state.v1.bak.json", legacyRaw)
    if (placeholderState) backup("state.v2.empty.bak.json", readFileSync(this.file))
    this.save(rememberRevision(migrated, this.file, documentRevision(this.file)))
    writePrivateFile(markerPath, JSON.stringify({ migrated_at: Date.now(), from: LEGACY_STATE_DIR, schema: 1 }))
    return `Migrated OpenComms state from ${LEGACY_STATE_DIR}/state.json (schema v1) to ${STATE_DIR}/state.json (schema v2)${placeholderState ? ", recovering over empty GUI placeholders" : ""}. Channels, members, queues, and timers preserved.`
  }

  private readonly validate = (value: unknown): ReturnType<typeof validateState> => {
    const result = validateState(value)
    if (result.ok && result.state.project_binding !== undefined && result.state.project_binding !== this.binding)
      return { ok: false, reason: "document belongs to a different project" }
    return result
  }
  /** Inspect eligibility for operator recovery without migration or extra
   * copies of a rejected channel journal. Absence is a valid empty project. */
  requiresRecovery(): boolean {
    try {
      const state = loadDocument(
        this.file,
        this.validate,
        () => ({ ...emptyState(), recovery_required: true }),
        undefined,
        "inspect",
      )
      return state?.recovery_required === true
    } catch {
      return true
    }
  }

  load(): State {
    const notice = this.migrateFromLegacyIfPresent()
    const state = loadDocument(this.file, this.validate, (reason, kind) => {
      const base = emptyState()
      base.recovery_required = true
      base.coordination_stopped = true
      base.errors.push({
        at: Date.now(),
        message: "State file " + kind + " (" + reason + "). Original preserved. Inspect backups before recovery.",
      })
      return base
    })
    if (state) {
      if (state.project_binding === undefined) unboundSnapshots.add(state)
      backfillState(state)
      return state
    }
    const fresh = rememberRevision(emptyState(), this.file, null)
    if (notice) fresh.errors.push({ at: Date.now(), message: notice })
    return fresh
  }

  save(state: State): void {
    if (unboundSnapshots.has(state)) {
      if (state.project_binding !== undefined)
        throw new Error("Review the original project before binding existing state.")
    } else state.project_binding ??= this.binding
    saveDocument(this.file, state, this.validate)
  }

  async restore(backup: string, beforeRestore?: () => void): Promise<void> {
    return this.withLock(() =>
      restoreDocument(this.file, backup, this.validate, (state) => {
        beforeRestore?.()
        // A verified newer document may know that a route was retired
        // after the selected backup. Inspect without migration or creating
        // a corruption report. Only a retry veto may cross this boundary.
        const prior = loadDocument(this.file, this.validate, () => emptyState(), undefined, "inspect")
        const current = prior?.project_binding === this.binding ? prior.messages : undefined
        backfillState(state)
        state.project_binding = this.binding
        state.coordination_stopped = true
        state.emergency_pause_ids = []
        for (const msg of Object.values(state.messages)) {
          if (msg.delivery_status === "pending" || msg.delivery_status === "in_flight") {
            msg.delivery_status = "uncertain"
            msg.delivery_recovered = true
            delete msg.delivery_owner_pid
            delete state.delivered_to[msg.message_id]
            msg.delivery_error = "Restored from backup. Check the recipient before replay."
          }
          const known = current?.[msg.message_id]
          if (
            msg.delivery_status === "uncertain" &&
            !msg.delivery_retired &&
            known?.delivery_retired === true &&
            sameEnvelope(known, msg)
          ) {
            msg.delivery_retired = true
            msg.delivery_error = "The original route was retired after the backup. Check the host before resolving."
          }
        }
        state.queues = {}
      }),
    )
  }

  /** Convenience: load, mutate, save, all under the cross-process lock. */
  async update(mutate: (state: State) => void | Promise<void>): Promise<State> {
    return this.withLock(async () => {
      const state = this.load()
      await mutate(state)
      this.save(state)
      return state
    })
  }
}

/** Call from a locked mutation. Missing owners are pre-lease handovers.
 * An inconclusive process probe must leave the lease alone. */
export function recoverAbandonedDeliveries(state: State): string[] {
  return sweepInFlight(state, (m) => !m.delivery_owner_pid || processIsGone(m.delivery_owner_pid))
}

export function stateDirFor(projectDir: string): string {
  return join(projectDir, STATE_DIR)
}

export function isInsideStateDir(projectDir: string, candidate: string): boolean {
  const dir = dirname(candidate)
  return dir === stateDirFor(projectDir)
}
