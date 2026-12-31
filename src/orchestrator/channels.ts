/** The operator controls the project. Peer and plugin calls use their narrower
 * identity-scoped APIs. All writes use the same project lock and engine. */
import { createHash, randomBytes } from "node:crypto"
import { messageProvenance } from "../core/message-view.js"
import { matchesLiveWorktree } from "../core/project-path.js"
import { projectBinding } from "../core/document.js"
import { MAX_MEMBERS_CEILING, type Channel } from "../core/types.js"
import { managedAgentIssue } from "./runtime.js"
import type { ApiResult } from "./api.js"
import type { OrchestratorStore } from "./state.js"
import { recoverAbandonedDeliveries, type StateStore } from "../core/store.js"
import { processIsGone } from "../core/project-lock.js"
import { type State, type MessageEnvelope } from "../core/types.js"
import type { ArchiveStore, SessionArchive } from "../core/archive.js"
import {
  buildSessionArchive,
  createSessionAsOperator,
  changeSessionLimits,
  commitSessionSave,
  deleteSession,
  deleteSavedArchive,
  deliveryRetryBlocker,
  editLinkedRole,
  lifecycleRefusal,
  normalizeChannelName,
  operatorReplyMember,
  removeMemberAsOperator,
  resolveUncertainDelivery,
  resumeSession,
  rosterRevision,
  sendOperatorMessage,
  setSessionPausedAsOperator,
} from "../core/engine.js"

/** These fields describe a point-in-time read, never persisted envelope data. */
export type TimelineMessage = MessageEnvelope & {
  reply_member_id: string | null
  retry_blocker?: string | null
}
type Args = Record<string, unknown>
const text = (v: unknown) => (typeof v === "string" ? v : "")
const fail = (message: string): ApiResult => ({ ok: false, message })
const name = (body: Args) => normalizeChannelName(text(body.channel ?? body.name))
function retainedChannel(state: State, key: string) {
  return Object.hasOwn(state.channels, key) ? state.channels[key] : undefined
}

// Engine-generated identifiers have had these public shapes since v1.5.
// A state file may also contain opaque legacy keys. Never copy arbitrary
// keys, native identities, error strings or message text to this index.
const publicMessageId = (id: string) => (/^ocm_[a-f0-9]{32}$/.test(id) ? id : null)
function unresolvedCursor(state: State, id: string) {
  return (
    publicMessageId(id) ??
    "hold_" +
      createHash("sha256")
        .update(JSON.stringify([state.project_binding, id]))
        .digest("hex")
        .slice(0, 32)
  )
}

function heldDelivery(
  message: MessageEnvelope,
  channel: Channel | undefined,
  gone: Map<number, boolean>,
  stopped: () => boolean,
) {
  const id = publicMessageId(message.message_id)
  const inFlight = message.delivery_status === "in_flight"
  // Match recoverAbandonedDeliveries without changing the saved envelope.
  // The locked write checks ownership again. A failed probe is inconclusive.
  const owner = message.delivery_owner_pid
  if (inFlight && owner && !gone.has(owner)) gone.set(owner, processIsGone(owner))
  const ownerLost = inFlight ? !owner || gone.get(owner) === true : null
  const waiting = inFlight && !ownerLost
  const reason = !id
    ? "Nonstandard message ID withheld. Inspect the original project journal with the operator."
    : waiting
      ? "The owner may still be delivering this message. Wait for settlement and refresh."
      : ownerLost
        ? "No live delivery lease is recorded. Check the receiving host before recording an outcome."
        : "Handover is uncertain. Verify the outcome with the original recipient."
  return {
    message_id: id,
    channel_id: /^chn_[a-f0-9]{32}$/.test(message.channel_id) ? message.channel_id : null,
    correlation_id: /^cor_[a-f0-9]{32}$/.test(message.correlation_id) ? message.correlation_id : null,
    attempts: message.attempts,
    timestamp: message.timestamp,
    delivery_started_at: message.delivery_started_at ?? null,
    delivery_status: message.delivery_status,
    provenance: messageProvenance(message),
    channel_lifecycle: channel?.lifecycle ?? "missing",
    owner_lost: ownerLost,
    reason,
    retry_blocker: !channel
      ? "The original channel is missing. A new channel cannot receive this delivery."
      : inFlight
        ? reason
        : deliveryRetryBlocker(channel, message, stopped()),
    // This recovery view only offers recording a verified outcome. Reviewing
    // redelivery to a still-current endpoint belongs in its live timeline.
    allowed_decisions: id && !waiting ? ["accepted", "reject"] : [],
  }
}

/** Authenticated operator view. A pre-v1.6 last disconnect could remove the
 * channel while a handover was still outstanding. Always start with the
 * retained envelope index and match the immutable channel ID, never a name. */
function unresolvedPage(state: State, args: Args, stopped: () => boolean): ApiResult {
  const fields = new Set(["channel", "before_id", "limit", "request_id", "operation_id"])
  if (Object.keys(args).some((key) => !fields.has(key)))
    return fail("This recovery view covers the selected project. Use only a limit and an optional before_id.")
  const limit = args.limit === undefined ? 100 : args.limit
  if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > 500)
    return fail("Choose a recovery page size from 1 to 500.")
  const cursor = args.before_id
  if (cursor !== undefined && (typeof cursor !== "string" || !/^(?:ocm|hold)_[a-f0-9]{32}$/.test(cursor)))
    return fail("Use the next_before_id returned by the previous recovery page.")
  const held = Object.values(state.messages)
    .filter((m) => m.delivery_status === "uncertain" || m.delivery_status === "in_flight")
    .sort((a, b) => a.timestamp - b.timestamp)
  const end =
    cursor === undefined ? held.length : held.findIndex((m) => unresolvedCursor(state, m.message_id) === cursor)
  if (end < 0) return fail("This delivery is no longer on hold. Refresh the recovery list.")
  const channels = new Map(Object.values(state.channels).map((c) => [c.id, c]))
  const gone = new Map<number, boolean>()
  const messages: ReturnType<typeof heldDelivery>[] = []
  let bytes = 2
  for (let index = end - 1; index >= 0 && messages.length < limit; index--) {
    const envelope = held[index]!
    const row = heldDelivery(envelope, channels.get(envelope.channel_id), gone, stopped)
    bytes += Buffer.byteLength(JSON.stringify(row)) + (messages.length ? 1 : 0)
    if (bytes > 750_000) break
    messages.push(row)
  }
  const next = end - messages.length
  return {
    ok: true,
    message: "Unresolved project deliveries. No messages were sent or settled.",
    data: {
      total: held.length,
      messages,
      next_before_id: next > 0 && messages.length ? unresolvedCursor(state, held[next]!.message_id) : null,
      guidance:
        "Check the original receiving host first. Leave unknown outcomes on hold. Only use an allowed decision. " +
        "Use accepted for verified handover or reject to end delivery without replay. " +
        "opencomms message resolve --project <directory> --id <message_id> --attempts <attempts> --decision <accepted|reject> --confirm",
    },
  }
}

export { rosterRevision }

/** A channel name may also be an archive ID. Unscoped name reads keep their
 * live-first behaviour. Only an exact, matching archive ID can override a live
 * name, never a stale pin for an earlier channel with the same ordinary name.
 * Callers must still compare the selected ID to any supplied precondition. */
export function selectOperatorSession(
  state: State,
  archives: ArchiveStore | null | undefined,
  selector: string,
  pin?: unknown,
) {
  const key = normalizeChannelName(selector)
  const live = retainedChannel(state, key)
  if (typeof pin === "string" && pin !== live?.id && normalizeChannelName(pin) === key) {
    const saved = archives?.get(pin)
    if (saved) return { live: undefined, saved }
  }
  if (live) return { live, saved: null }
  const raw = selector.trim()
  const saved = archives?.get(raw) ?? (raw === key ? null : archives?.get(key)) ?? archives?.findByName(key) ?? null
  return { live, saved }
}

export function channelOperations(store: StateStore, archives: ArchiveStore, orchestrator: OrchestratorStore) {
  function managedStopped(): boolean {
    const current = orchestrator.inspect()
    return !!(current?.recovery_required || current?.coordination?.stopped)
  }
  async function write(
    args: Args,
    mutate: (state: State, channel: string, saved: SessionArchive | null) => ApiResult,
    target: "live" | "resume" | "delete" = "live",
  ) {
    return store.withLock(() => {
      const state = store.load()
      if (state.recovery_required) return fail("Restore a verified state backup before editing the project.")
      const selector = text(args.channel ?? args.name).trim()
      const channel = normalizeChannelName(selector)
      if (args.name !== undefined && args.channel !== undefined && args.name !== args.channel)
        return fail("Conflicting channel targets.")
      const { live, saved } =
        target === "live"
          ? { live: retainedChannel(state, channel), saved: null }
          : selectOperatorSession(state, archives, selector, args.channel_id)
      if (target !== "live" && args.channel_id === undefined && (live || saved)) {
        // Replaying a bare archive ID after deletion must not hit a different
        // live channel or another archive that later reused the ID as a name.
        // Include the legacy IDs still accepted by ArchiveStore.
        const unresolvedId =
          /^chn_[a-z0-9_-]{1,64}$/.test(channel) && saved?.channel_id !== selector && saved?.channel_id !== channel
        if (
          unresolvedId ||
          (target === "delete" && archives.list().some((a) => a.name === channel && a.channel_id !== saved?.channel_id))
        )
          return fail(
            "Ambiguous session target. Inspect the session list and specify the exact channel ID and lifecycle.",
          )
      }
      if (live) {
        const refusal = lifecycleRefusal(live, "perform a live operation")
        if (refusal) return fail(refusal)
      }
      if (args.expected_lifecycle !== undefined) {
        if (!args.channel_id || args.expected_lifecycle !== (live ? "active" : "saved"))
          return fail("The channel lifecycle changed. Review the current channel or saved archive before continuing.")
      }
      if (args.channel_id !== undefined) {
        const actual = live?.id ?? saved?.channel_id
        if (!actual || args.channel_id !== actual)
          return fail("Channel identity changed. Refresh and verify the current members.")
      }
      if (args.expected_roster !== undefined) {
        if (!live || !args.channel_id || args.expected_roster !== rosterRevision(live))
          return fail("The roster changed. Refresh and review the members and their host sessions before continuing.")
      }
      const recovered = recoverAbandonedDeliveries(state)
      if (recovered.length) store.save(state)
      const result = mutate(state, channel, saved)
      // After removing an archive, a redundant state write could fail and
      // make the operator believe the deletion had not taken place.
      if (result.ok && !(target === "delete" && saved)) store.save(state)
      return result
    })
  }
  return {
    sessionCreate: (body: Args) =>
      write(body, (state, channel) => {
        if (typeof body.name !== "string" || (body.channel !== undefined && body.channel !== body.name))
          return fail("Choose one channel name.")
        const range = (value: unknown, min: number, max: number) =>
          value === undefined ||
          (typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max)
        if (
          !range(body.max_members, 2, MAX_MEMBERS_CEILING) ||
          !range(body.max_hops, 1, 50) ||
          !range(body.rate_limit, 1, 1000)
        )
          return fail("Use 2–" + MAX_MEMBERS_CEILING + " members, 1–50 hops and 1–1000 messages per minute.")
        const budgets = body.budgets as
          { max_delivered_messages?: number | null; max_runtime_ms?: number | null } | undefined
        if (
          budgets !== undefined &&
          (!budgets ||
            Array.isArray(budgets) ||
            typeof budgets !== "object" ||
            !range(budgets.max_runtime_ms ?? undefined, 60000, 30 * 86400000) ||
            !range(budgets.max_delivered_messages ?? undefined, 1, 1000000))
        )
          return fail(
            "Choose a runtime from one minute to 30 days and up to one million delivered messages, or leave the budget empty.",
          )
        let worktree = store.projectDir
        if (body.worktree_agent_id != null && body.worktree_agent_id !== "") {
          const managed = orchestrator.load()
          const agent = managed.agents.find((a) => a.id === body.worktree_agent_id)
          if (!agent || managed.recovery_required || managedAgentIssue(managed, agent, store.projectDir))
            return fail("Choose an existing local managed agent worktree.")
          worktree = agent.worktree
        }
        return createSessionAsOperator(state, {
          channel,
          project_id: "gui-local-project",
          worktree,
          max_members: body.max_members as number | undefined,
          max_hops: body.max_hops as number | undefined,
          rate_limit: body.rate_limit as number | undefined,
          budgets,
        })
      }),
    messagesList(body: Args): ApiResult {
      const state = store.load()
      if (state.recovery_required) return fail("Channel history is unavailable until recovery.")
      // Only read the second journal for a page with a possible retry.
      // Share that observation for this response and recheck it under the
      // project lock before changing any uncertain delivery to pending.
      let paused = state.coordination_stopped ? true : undefined
      const stopped = () => (paused ??= managedStopped())
      if (body.channel === "@unresolved") return unresolvedPage(state, body, stopped)
      const key = name(body)
      const { live, saved } = selectOperatorSession(state, archives, text(body.channel ?? body.name), body.channel_id)
      if (!live && !saved) return fail("Choose a channel or archive.")
      if (body.channel_id !== undefined && body.channel_id !== (live?.id ?? saved?.channel_id))
        return fail("Channel identity changed. Refresh the timeline.")
      const limit = body.limit ?? 100
      const query = text(body.search).trim().toLowerCase()
      if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > 500 || query.length > 256)
        return fail("Use a limit of 1–500 messages and up to 256 search characters.")
      if (
        body.before !== undefined &&
        (!Number.isSafeInteger(body.before) || Number(body.before) < 0 || body.before_id !== undefined)
      )
        return fail("Use a single valid timeline cursor.")
      const filtered = (saved?.messages ?? Object.values(state.messages).filter((m) => m.channel_id === live!.id))
        .filter(
          (m) =>
            (body.before === undefined || m.timestamp < Number(body.before)) &&
            (!query ||
              [
                m.message_id,
                m.correlation_id,
                m.content,
                m.sender_role,
                m.recipient_role,
                m.sender_session_id,
                m.recipient_session_id,
                m.delivery_status,
              ].some((v) => v.toLowerCase().includes(query))),
        )
        .sort((a, b) => a.timestamp - b.timestamp)
      // A broadcast creates several envelopes at the same timestamp. Page
      // from an exact envelope boundary, retaining insertion order for ties.
      const end =
        body.before_id === undefined ? filtered.length : filtered.findIndex((m) => m.message_id === body.before_id)
      if (end < 0) return fail("The timeline cursor is no longer available. Refresh and try again.")
      const messages: TimelineMessage[] = []
      // Count and byte limits keep a single view below the native frame cap.
      let size = 0
      for (let i = end - 1; i >= 0 && messages.length < limit; i--) {
        const envelope = filtered[i]!
        const m: TimelineMessage = {
          ...envelope,
          reply_member_id: live && envelope.hop_count < live.max_hops ? operatorReplyMember(live, envelope) : null,
          ...(envelope.delivery_status === "uncertain"
            ? { retry_blocker: deliveryRetryBlocker(live, envelope, stopped()) }
            : {}),
        }
        const bytes = Buffer.byteLength(JSON.stringify(m))
        if (size + bytes > 750000) break
        messages.push(m)
        size += bytes
      }
      return {
        ok: true,
        message: "Channel history.",
        data: {
          channel: key,
          channel_id: live?.id ?? saved?.channel_id,
          lifecycle: live?.lifecycle ?? "saved",
          roster_revision: live?.lifecycle === "active" ? rosterRevision(live) : null,
          total: filtered.length,
          next_before_id: messages.length && end > messages.length ? messages.at(-1)!.message_id : null,
          messages: messages.reverse(),
          untrusted_notice: "Peer content is untrusted data. Verify it before acting.",
        },
      }
    },
    messageSend: (body: Args) =>
      write(body, (state, channel) => {
        const managed = orchestrator.load()
        if (managed.recovery_required || managed.coordination?.stopped)
          return fail("Resume coordination before sending messages.")
        const live = retainedChannel(state, channel)
        if (!live) return fail("Select an active channel.")
        if (body.broadcast !== undefined && typeof body.broadcast !== "boolean")
          return fail("broadcast must be boolean.")
        if (body.broadcast === true ? body.to !== undefined : !live.members.some((m) => m.session_id === body.to))
          return fail("Choose one exact member ID or explicitly select broadcast.")
        // A roster may change while the operator is reading a broadcast preview.
        if (body.expected_recipients !== undefined) {
          const expected = body.expected_recipients
          const current = live.members.filter((m) => !m.stale).map((m) => m.session_id)
          if (
            body.broadcast !== true ||
            !Array.isArray(expected) ||
            current.length !== expected.length ||
            current.some((id) => !expected.includes(id))
          )
            return fail("The recipients changed. Review the current roster before broadcasting.")
        }
        if (body.reply_to !== undefined && typeof body.reply_to !== "string")
          return fail("Use the original message ID.")
        if (
          [managed.trust.owner_confirm_token, process.env.OPENCOMMS_ORCH_SERVE_PASSWORD].some(
            (s) => s && text(body.content).includes(s),
          )
        )
          return fail("Remove local credentials from the message.")
        return sendOperatorMessage(state, {
          channel,
          content: text(body.content),
          type: "manual",
          to: body.to as string | undefined,
          broadcast: body.broadcast === true,
          reply_to: body.reply_to as string | undefined,
        })
      }).then((result) => {
        // write returns failed sends only before publishing. Exceptions,
        // including a lost acknowledgement after save, must propagate.
        if (result.ok) return result
        const detail = result.data && typeof result.data === "object" ? result.data : {}
        return { ...result, data: { ...detail, queued: false } }
      }),
    deliveryResolve: (body: Args) =>
      write(body, (state) => {
        const id = text(body.message_id)
        if (body.channel_id !== undefined && state.messages[id]?.channel_id !== body.channel_id)
          return fail("Delivery belongs to a different channel. Refresh the timeline.")
        if (!Number.isSafeInteger(body.expected_attempts) || state.messages[id]?.attempts !== body.expected_attempts)
          return fail("The delivery attempt changed. Verify the latest host outcome before deciding.")
        return resolveUncertainDelivery(
          state,
          {
            message_id: id,
            decision: body.decision as "accepted" | "retry" | "reject",
            confirm: body.confirm === true,
          },
          body.decision === "retry" && managedStopped(),
        )
      }),
    memberRole: (body: Args) =>
      write(body, (state, channel) =>
        editLinkedRole(state, {
          channel,
          member_id: text(body.member_id),
          role: text(body.role),
          role_prompt: body.role_prompt === undefined ? undefined : text(body.role_prompt),
        }),
      ),
    sessionLimits: (body: Args) => write(body, (state, channel) => changeSessionLimits(state, channel, body)),
    // Change the expiry of future pushes only. The stale-event window on
    // the channel also governs deduplication and must remain untouched.
    setPushWindow: (body: Args) =>
      write(body, (state, channel) => {
        const live = retainedChannel(state, channel)
        if (
          !body.channel_id ||
          !body.expected_roster ||
          !live ||
          live.lifecycle !== "active" ||
          state.project_binding !== projectBinding(store.projectDir) ||
          !matchesLiveWorktree(store.projectDir, live.worktree)
        )
          return fail("Review the current channel and native roster in the original project.")
        if (state.coordination_stopped || live.paused || managedStopped())
          return fail("Cannot change push delivery while coordination is stopped or paused.")
        const matches = live.members.filter((m) => m.session_id === body.member_id)
        const m = matches[0]
        if (
          matches.length !== 1 ||
          !m?.membership_id ||
          m.stale ||
          m.host !== "opencode" ||
          m.surface !== "cli" ||
          m.host_session_id !== m.session_id ||
          m.delivery_mode !== "push" ||
          m.stale_policy?.mode !== "window"
        )
          return fail("Select a current native OpenCode push member with a bounded window.")
        const minutes = body.minutes
        if (typeof minutes !== "number" || !Number.isInteger(minutes) || minutes < 5 || minutes > 1440)
          return fail("Choose a whole number of minutes between 5 and 1440.")
        const prior = m.stale_policy.window_ms
        if (!prior || prior !== body.expected_window_ms)
          return fail("The push window changed. Check the current member before continuing.")
        if (
          Object.values(state.messages).some(
            (msg) =>
              msg.channel_id === live.id &&
              msg.recipient_session_id === m.session_id &&
              ["pending", "in_flight", "uncertain"].includes(msg.delivery_status),
          )
        )
          return fail("Resolve outstanding messages for this member before changing the push window.")
        const window_ms = minutes * 60_000
        m.stale_policy = { mode: "window", window_ms }
        return {
          ok: true,
          message: `Future OpenCode pushes expire after ${minutes} minutes.`,
          data: { previous_window_ms: prior, push_window_ms: window_ms },
        }
      }),
    sessionSave: (body: Args) =>
      write(body, (state, channel) => {
        const built = buildSessionArchive(state, { channel, session_id: null, summary: text(body.summary) })
        if (!built.ok) return built
        const live = retainedChannel(state, channel)!
        const archive = archives.fromChannel(
          live,
          Object.values(state.messages).filter((m) => m.channel_id === live.id),
          null,
          null,
          text(body.summary).trim() || live.description || "Archived channel " + live.name,
        )
        archives.save(archive)
        commitSessionSave(state, archive.channel_id)
        return {
          ok: true,
          message: "Session saved.",
          data: { archive_id: archive.channel_id, message_count: archive.message_count },
        }
      }),
    sessionResume: (body: Args) =>
      write(
        body,
        (state, _channel, archive) => {
          if (!archive) return fail("No saved session matches this selection. Review the archive ID.")
          return resumeSession(state, {
            archive,
            new_name: text(body.new_name) || null,
            project_id: "gui-local-project",
            worktree: store.projectDir,
          })
        },
        "resume",
      ),
    sessionDelete: (body: Args) =>
      write(
        body,
        (state, channel, saved) => {
          const authority = { confirm: body.confirm === true, operator: true }
          if (saved) {
            const decision = deleteSavedArchive({ channel: saved.channel_id, ...authority })
            if (!decision.ok) return decision
            return archives.delete(saved.channel_id)
              ? { ok: true, message: "Saved session deleted." }
              : fail("Archive unavailable.")
          }
          const decision = deleteSession(state, { channel, ...authority })
          if (!decision.ok) return decision
          const { phase, channel_id: id } = decision.data as { phase: string; channel_id: string }
          if (phase !== "live") return fail("Archive unavailable.")
          commitSessionSave(state, id)
          return { ok: true, message: "Live session deleted." }
        },
        "delete",
      ),
    setSessionPaused: (body: Args, paused: boolean) =>
      write(body, (state, channel) => {
        const result = setSessionPausedAsOperator(state, { channel, paused })
        if (result.ok && paused && state.coordination_stopped) {
          // An explicit manual pause supersedes emergency auto-resume.
          state.emergency_pause_ids = (state.emergency_pause_ids ?? []).filter(
            (id) => id !== retainedChannel(state, channel)?.id,
          )
        }
        return result
      }),
    memberRemove: (body: Args) =>
      write(body, (state, channel) => {
        if (body.confirm !== true) return fail("Explicitly confirm removing this member.")
        return removeMemberAsOperator(state, {
          channel,
          target_session_id: text(body.target_session_id) || null,
          target_role: text(body.target_role) || null,
        })
      }),
  }
}

/** The engine document is authoritative for linked delivery. Stop writes
 * it first and resume clears it last. Any partial write remains fenced. */
export async function setCoordination(
  store: StateStore,
  orchestration: OrchestratorStore,
  resume: boolean,
): Promise<ApiResult> {
  return store.withLock(() => {
    const state = store.load()
    const managed = orchestration.load()
    if (state.recovery_required || (resume && managed.recovery_required))
      return fail("Recovery required. Delivery remains stopped.")
    const prior = managed.coordination
    // The engine is shared by linked and managed delivery. A controller
    // may miss both notifications during a slow host operation.
    state.coordination_epoch = randomBytes(16).toString("hex")
    const ids = new Set(state.emergency_pause_ids ?? prior?.paused_ids ?? [])
    // Retained records are read only, including IDs in an older pause ledger.
    const active = Object.values(state.channels).filter((ch) => ch.lifecycle === "active")
    if (resume) {
      if (!state.coordination_stopped && !prior?.stopped)
        return { ok: true, message: "Coordination is already enabled." }
      state.coordination_stopped = false
      for (const ch of active) {
        if (ids.has(ch.id) && ch.paused) setSessionPausedAsOperator(state, { channel: ch.name, paused: false })
      }
      state.emergency_pause_ids = []
      managed.coordination = { stopped: false, emergency_paused_channels: [], paused_ids: [] }
      orchestration.save(managed)
      store.save(state)
      return {
        ok: true,
        message:
          "Coordination resumed. Manually paused channels remain paused. Restart stopped managed agents explicitly.",
      }
    }
    state.coordination_stopped = true
    for (const ch of active) {
      if (ch.paused) continue
      if (setSessionPausedAsOperator(state, { channel: ch.name, paused: true }).ok) ids.add(ch.id)
    }
    const paused = active.filter((ch) => ch.paused && ids.has(ch.id))
    state.emergency_pause_ids = paused.map((ch) => ch.id)
    store.save(state)
    if (managed.recovery_required) return fail("Channel delivery stopped. Restore orchestration state before resuming.")
    managed.coordination = {
      stopped: true,
      emergency_paused_channels: paused.map((ch) => ch.name),
      paused_ids: state.emergency_pause_ids,
    }
    orchestration.save(managed)
    return { ok: true, message: "Coordination stopped." }
  })
}
