/**
 * A linked OpenCode server may submit to its own idle root sessions.
 * A filesystem change wakes the owner. Observing another server's queue
 * never grants this instance permission to prompt that session.
 */
import { unwatchFile, watchFile, type Stats } from "node:fs"
import { LEGACY_HOST_ID, type Channel, type Member, type MessageEnvelope, type State } from "../../core/types.js"
import { processIsGone } from "../../core/project-lock.js"
import {
  commitDelivery,
  drainQueue,
  formatUntrustedMessage,
  handoverRecipient,
  isSentinelProjectId,
  markDeliveryUncertain,
  pendingRecipients,
  requeueFailedDelivery,
  sweepInFlight,
} from "../../core/engine.js"

export const DELIVERY_RETRY_MS = 2_000
const WAKE_DEBOUNCE_MS = 150
type Prompt = { path: { id: string }; body: { parts: Array<{ type: "text"; text: string }> }; signal: AbortSignal }
export interface DeliveryClient {
  session: {
    prompt(input: Prompt): Promise<unknown>
    promptAsync?(input: Prompt): Promise<unknown>
  }
}
export interface DeliveryControllerOptions {
  scope?: { projectId: string; worktree: string }
  store: {
    dir: string
    file: string
    withLock<T>(fn: () => T): Promise<T>
    save(state: State): void
  }
  load(): State
  client: DeliveryClient
  recordError(message: string): void
  spawnDelivery?(recipientSessionId: string): void
}
export interface DeliveryController {
  markLocal(sessionId: string | undefined | null): void
  markBusy(sessionId: string): void
  markIdle(sessionId: string, snapshot?: State): void
  forget(sessionId: string): void
  deliverPending(sessionId: string, opts?: { allowCrossServer?: boolean }): Promise<void>
  notifyRecipient(recipientSessionId: string): void
  startupSweep(): Promise<void>
  dispose(): void
}

export function linkedEndpoint(member: Member, sessionId: string): boolean {
  return (
    member.session_id === sessionId &&
    member.surface === "cli" &&
    (member.host === "opencode" || member.host === LEGACY_HOST_ID) &&
    member.delivery_mode === "push" &&
    (member.host_session_id === sessionId || member.host_session_id === null)
  )
}

interface LinkedRoute {
  channel: Channel
  member: Member
  fingerprint: string
}

/** One OpenCode session can join several channels. Never use an idle event
 * from a different project, transport or earlier join to authorise a prompt. */
export function linkedRoutes(state: State, id: string, scope?: DeliveryControllerOptions["scope"]): LinkedRoute[] {
  const routes: LinkedRoute[] = []
  for (const channel of Object.values(state.channels)) {
    if (channel.lifecycle !== "active") continue
    const members = channel.members.filter((m) => m.session_id === id)
    const member = members[0]
    if (!member) continue
    if (members.length !== 1 || !linkedEndpoint(member, id)) return []
    if (
      scope &&
      (channel.worktree !== scope.worktree ||
        (channel.project_id !== scope.projectId && !isSentinelProjectId(channel.project_id)))
    )
      return []
    routes.push({
      channel,
      member,
      fingerprint: JSON.stringify([
        channel.id,
        channel.project_id,
        channel.worktree,
        member.role,
        handoverRecipient(member),
      ]),
    })
  }
  return routes
}

/** A completion from an earlier attempt cannot consume a later lease, even inside this PID. */
function ownsAttempt(current: MessageEnvelope | undefined, lease: MessageEnvelope) {
  return (
    current?.delivery_status === "in_flight" &&
    current.delivery_owner_pid === process.pid &&
    current.channel_id === lease.channel_id &&
    current.recipient_session_id === lease.recipient_session_id &&
    current.attempts === lease.attempts &&
    current.delivery_started_at === lease.delivery_started_at &&
    // Removing an in-flight recipient drops the retry target but keeps the attempt.
    (!current.delivery_recipient || current.delivery_recipient === lease.delivery_recipient)
  )
}

type Outcome = "accepted" | "rejected" | "uncertain"
async function submit(client: DeliveryClient, id: string, text: string): Promise<Outcome> {
  // The installed v1 SDK explicitly reports acceptance via HTTP 204 on
  // promptAsync. For the synchronous fallback, verify the response identity.
  const asyncMode = !!client.session.promptAsync
  const signal = AbortSignal.timeout(asyncMode ? 30_000 : 10 * 60_000)
  const input: Prompt = { path: { id }, body: { parts: [{ type: "text", text }] }, signal }
  try {
    const result = (await (client.session.promptAsync
      ? client.session.promptAsync(input)
      : client.session.prompt(input))) as
      { response?: { status?: number }; error?: unknown; data?: { info?: { sessionID?: string } } } | undefined
    const status = result?.response?.status
    if (status && [400, 401, 403, 404, 409, 413, 422, 429].includes(status)) return "rejected"
    if (!result || result.error != null) return "uncertain"
    if (asyncMode) return status === 204 ? "accepted" : "uncertain"
    return result.data?.info?.sessionID === id && (status === undefined || status === 200) ? "accepted" : "uncertain"
  } catch {
    return "uncertain"
  }
}

export function createDeliveryController(opts: DeliveryControllerOptions): DeliveryController {
  const { store, client, load, recordError } = opts
  const local = new Map<string, "unknown" | "busy" | "submitting" | "idle">()
  const idleRoutes = new Map<string, Set<string>>()
  const delivering = new Set<string>()
  const timers = new Map<string, NodeJS.Timeout>()
  let disposed = false
  let watching = false
  let wakeTimer: NodeJS.Timeout | undefined
  const cancelTimer = (id: string) => {
    clearTimeout(timers.get(id))
    timers.delete(id)
  }
  function schedule(id: string, ms: number) {
    if (disposed || local.get(id) !== "idle" || timers.has(id)) return
    const t = setTimeout(
      () => {
        timers.delete(id)
        void deliverPending(id)
      },
      Math.max(10, ms),
    )
    timers.set(id, t)
    t.unref()
  }
  const onWake = (curr: Stats, prev: Stats) => {
    if (
      disposed ||
      wakeTimer ||
      !curr.nlink ||
      (curr.mtimeMs === prev.mtimeMs && curr.size === prev.size && curr.ino === prev.ino)
    )
      return
    wakeTimer = setTimeout(() => {
      wakeTimer = undefined
      try {
        for (const id of pendingRecipients(load()))
          if (local.get(id) === "idle" && !timers.has(id)) void deliverPending(id)
      } catch {
        recordError("Owner could not read pending deliveries. Check project storage.")
      }
    }, WAKE_DEBOUNCE_MS)
    wakeTimer.unref()
  }
  function markLocal(id: string | null | undefined) {
    if (!id || disposed) return
    if (!local.has(id)) local.set(id, "unknown")
    if (!watching) {
      watchFile(store.file, { interval: 500, persistent: false }, onWake)
      watching = true
    }
  }
  function forget(id: string) {
    local.delete(id)
    idleRoutes.delete(id)
    cancelTimer(id)
    if (watching && !local.size) {
      unwatchFile(store.file, onWake)
      watching = false
    }
  }
  function dispose() {
    disposed = true
    for (const id of local.keys()) forget(id)
    clearTimeout(wakeTimer)
  }
  function markBusy(id: string) {
    if (disposed || !id) return
    markLocal(id)
    idleRoutes.delete(id)
    local.set(id, "busy")
    cancelTimer(id)
  }
  function markIdle(id: string, snapshot?: State) {
    if (disposed || !id) return
    const current = linkedRoutes(snapshot ?? load(), id, opts.scope).filter(({ member }) => !member.stale)
    if (!current.length) return forget(id)
    // Hosts can report both session.status(idle) and session.idle.
    // Do not invalidate an in-progress drain for the same observation.
    const existing = idleRoutes.get(id)
    if (
      local.get(id) === "idle" &&
      existing?.size === current.length &&
      current.every(({ fingerprint }) => existing.has(fingerprint))
    )
      return
    markLocal(id)
    idleRoutes.set(id, new Set(current.map((route) => route.fingerprint)))
    local.set(id, "idle")
  }

  async function deliverPending(id: string): Promise<void> {
    const approved = idleRoutes.get(id)
    if (!approved || disposed || local.get(id) !== "idle" || delivering.has(id) || timers.has(id)) return
    delivering.add(id)
    try {
      const batch = await store.withLock(() => {
        if (local.get(id) !== "idle" || idleRoutes.get(id) !== approved || disposed) return null
        const state = load()
        if (state.coordination_stopped || state.recovery_required || !state.queues[id]?.length) return null
        const channels = linkedRoutes(state, id, opts.scope)
          .filter(({ member, fingerprint }) => !member.stale && approved.has(fingerprint))
          .map(({ channel }) => channel)
        if (!channels.length) return null
        const before = state.queues[id]!.length
        const drained = drainQueue(state, id, { canDeliver: (m) => channels.some((c) => c.id === m.channel_id) }).map(
          (message) => ({ ...message }),
        )
        const text = drained
          .map((m) => formatUntrustedMessage(m, channels.find((c) => c.id === m.channel_id)!.name))
          .join("\n\n---\n\n")
        if (drained.length || before !== state.queues[id]!.length) store.save(state)
        if (!drained.length) {
          const now = Date.now()
          const waits = channels
            .filter((c) => !c.paused && state.queues[id]?.some((mid) => state.messages[mid]?.channel_id === c.id))
            .map((c) => (c.cooldown_until[id] ?? 0) - now)
            .filter((ms) => ms > 0)
          if (waits.length) schedule(id, Math.min(...waits))
          return null
        }
        return { leases: drained, text }
      })
      if (!batch) return
      const { leases, text } = batch
      const ownLeases = (state: State) => leases.filter((lease) => ownsAttempt(state.messages[lease.message_id], lease))
      const sameTarget = (state: State, routes: LinkedRoute[], lease: MessageEnvelope) =>
        state.messages[lease.message_id]?.delivery_recipient === lease.delivery_recipient &&
        routes.find(({ channel, fingerprint }) => channel.id === lease.channel_id && approved.has(fingerprint))
      // A busy/delete event or stop may have arrived while waiting for the lock.
      let outcome: Outcome = "rejected"
      let attempted = false
      try {
        const current = load()
        const routes = linkedRoutes(current, id, opts.scope)
        if (
          !disposed &&
          local.get(id) === "idle" &&
          idleRoutes.get(id) === approved &&
          !current.coordination_stopped &&
          !current.recovery_required &&
          ownLeases(current).length === leases.length &&
          leases.every((lease) => {
            const route = sameTarget(current, routes, lease)
            return route && !route.channel.paused && !route.member.stale
          })
        ) {
          local.set(id, "submitting")
          attempted = true
          outcome = await submit(client, id, text)
        }
      } catch {
        outcome = attempted ? "uncertain" : "rejected"
      }
      const persistOutcome = () =>
        store.withLock(() => {
          const state = load()
          const owned = ownLeases(state)
          if (!owned.length) return
          const ids = owned.map(({ message_id }) => message_id)
          if (outcome === "accepted") commitDelivery(state, id, ids)
          else if (outcome === "uncertain")
            markDeliveryUncertain(
              state,
              id,
              ids,
              "Host acceptance unknown. Inspect the native session before retrying.",
            )
          else {
            const routes = linkedRoutes(state, id, opts.scope)
            // A refused or unsent batch has no host side effect. A new join
            // with the same native ID must never receive its predecessor's retry.
            for (const lease of owned) {
              if (sameTarget(state, routes, lease)) continue
              const msg = state.messages[lease.message_id]!
              msg.delivery_status = "rejected"
              msg.delivery_error = "Original linked membership changed. Check the roster before sending again."
              delete msg.delivery_owner_pid
              delete msg.delivery_started_at
            }
            requeueFailedDelivery(state, id, ids)
            if (attempted && local.get(id) === "submitting") local.set(id, "idle")
            for (const mid of ids) {
              const msg = state.messages[mid]
              if (msg?.delivery_status !== "pending") continue
              const channel = Object.values(state.channels).find((c) => c.id === msg.channel_id)
              if (channel)
                channel.cooldown_until[id] = Math.max(
                  channel.cooldown_until[id] ?? 0,
                  Date.now() + DELIVERY_RETRY_MS * 2 ** Math.min(msg.attempts - 1, 4),
                )
            }
          }
          if (outcome !== "accepted") {
            state.errors.push({
              at: Date.now(),
              message:
                outcome === "uncertain"
                  ? "Host acceptance is uncertain. Check delivery " + ids[0] + " before replay."
                  : attempted
                    ? "Delivery was refused. Check the host and the retry count for " + ids[0] + "."
                    : "Delivery stopped before contacting the host. Check the roster and queue for " + ids[0] + ".",
            })
            state.errors = state.errors.slice(-200)
          }
          store.save(state)
          if (state.queues[id]?.length) schedule(id, outcome === "rejected" ? DELIVERY_RETRY_MS : 10)
        })
      try {
        await persistOutcome()
      } catch {
        // Only retry recording the result. Never issue the external prompt again.
        try {
          await persistOutcome()
          return
        } catch {
          // An unrecoverable storage error leaves the lease in flight.
        }
        recordError(
          "Could not persist the host outcome for " +
            leases[0]!.message_id +
            ". Inspect the host and project storage before retrying.",
        )
      }
    } catch {
      recordError("Pending delivery could not acquire project state. Check storage and retry.")
    } finally {
      delivering.delete(id)
      if (idleRoutes.get(id) !== approved) schedule(id, 10)
    }
  }

  function notifyRecipient(id: string) {
    if (disposed) return
    if (local.has(id)) {
      void deliverPending(id)
      return
    }
    if (!opts.spawnDelivery) return
    try {
      const state = load()
      if (
        !state.coordination_stopped &&
        Object.values(state.channels).some((c) =>
          c.members.some((m) => m.session_id === id && m.delivery_mode === "spawn_push"),
        )
      )
        opts.spawnDelivery(id)
    } catch {
      recordError("Could not read the recipient's delivery mode.")
    }
  }

  async function startupSweep() {
    const swept = await store.withLock(() => {
      const state = load()
      const ids = sweepInFlight(
        state,
        (msg) =>
          (!msg.delivery_owner_pid || processIsGone(msg.delivery_owner_pid)) &&
          linkedRoutes(state, msg.recipient_session_id, opts.scope).some(
            ({ channel }) => channel.id === msg.channel_id,
          ),
      )
      if (ids.length) store.save(state)
      return ids
    })
    if (swept.length)
      recordError("Startup found " + swept.length + " uncertain linked deliveries. Inspect the host before replay.")
  }
  return { markLocal, markIdle, markBusy, forget, deliverPending, notifyRecipient, startupSweep, dispose }
}
