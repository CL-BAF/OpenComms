/**
 * A linked OpenCode server may submit to its own idle root sessions.
 * A filesystem change wakes the owner. Observing another server's queue
 * never grants this instance permission to prompt that session.
 */
import { unwatchFile, watchFile, type Stats } from "node:fs"
import { LEGACY_HOST_ID, type Member, type State } from "../../core/types.js"
import { processIsGone } from "../../core/project-lock.js"
import {
  commitDelivery,
  drainQueue,
  formatUntrustedMessage,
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
  markIdle(sessionId: string): void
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
    local.set(id, "busy")
    cancelTimer(id)
  }
  function markIdle(id: string) {
    if (disposed || !id) return
    markLocal(id)
    local.set(id, "idle")
  }

  async function deliverPending(id: string): Promise<void> {
    if (disposed || local.get(id) !== "idle" || delivering.has(id) || timers.has(id)) return
    delivering.add(id)
    try {
      const batch = await store.withLock(() => {
        if (local.get(id) !== "idle" || disposed) return null
        const state = load()
        if (state.coordination_stopped || !state.queues[id]?.length) return null
        const channels = Object.values(state.channels).filter((c) => c.members.some((m) => m.session_id === id))
        if (!channels.length || channels.some((c) => !c.members.some((m) => linkedEndpoint(m, id)))) return null
        const before = state.queues[id]!.length
        const drained = drainQueue(state, id, { canDeliver: (m) => channels.some((c) => c.id === m.channel_id) })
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
        return { ids: drained.map((m) => m.message_id), text }
      })
      if (!batch) return
      const { ids, text } = batch
      // A busy/delete event or stop may have arrived while waiting for the lock.
      let outcome: Outcome = "rejected"
      let attempted = false
      try {
        const current = load()
        if (
          !disposed &&
          local.get(id) === "idle" &&
          !current.coordination_stopped &&
          ids.every((mid) => {
            const msg = current.messages[mid]
            return (
              msg &&
              msg.delivery_status === "in_flight" &&
              msg.delivery_owner_pid === process.pid &&
              Object.values(current.channels).some(
                (c) => c.id === msg.channel_id && !c.paused && c.members.some((m) => !m.stale && linkedEndpoint(m, id)),
              )
            )
          })
        ) {
          local.set(id, "submitting")
          attempted = true
          outcome = await submit(client, id, text)
        }
      } catch {
        outcome = attempted ? "uncertain" : "rejected"
      }
      try {
        await store.withLock(() => {
          const state = load()
          if (outcome === "accepted") commitDelivery(state, id, ids)
          else if (outcome === "uncertain")
            markDeliveryUncertain(
              state,
              id,
              ids,
              "Host acceptance unknown. Inspect the native session before retrying.",
            )
          else {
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
                  : "Delivery was refused. Check the host and the retry count for " + ids[0] + ".",
            })
            state.errors = state.errors.slice(-200)
          }
          store.save(state)
          if (state.queues[id]?.length) schedule(id, outcome === "rejected" ? DELIVERY_RETRY_MS : 10)
        })
      } catch {
        // Only retry recording the result. Never issue the external prompt again.
        try {
          await store.withLock(() => {
            const state = load()
            const own = ids.filter((mid) => state.messages[mid]?.delivery_owner_pid === process.pid)
            if (!own.length) return
            if (outcome === "accepted") commitDelivery(state, id, own)
            else markDeliveryUncertain(state, id, own, "Failed to record a host result. Check the recipient.")
            store.save(state)
          })
          return
        } catch {
          // An unrecoverable storage error leaves the lease in flight.
        }
        recordError(
          "Could not persist the host outcome for " +
            ids[0] +
            ". Inspect the host and project storage before retrying.",
        )
      }
    } catch {
      recordError("Pending delivery could not acquire project state. Check storage and retry.")
    } finally {
      delivering.delete(id)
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
          Object.values(state.channels).some(
            (c) => c.id === msg.channel_id && c.members.some((m) => linkedEndpoint(m, msg.recipient_session_id)),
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
