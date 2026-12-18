/** Managed-only queue delivery; linked host processes retain their own delivery controller. */
import { randomBytes } from "node:crypto"
import { drainQueue, formatUntrustedMessage, handoverRecipient } from "../core/engine.js"
import { ownsAttempt } from "../core/delivery-lease.js"
import { managedReceipts } from "./managed-receipts.js"
import { protectedDispatch } from "./dispatch-recovery.js"
import { idleCheck, initialRoutes, observeEndpoint, unsettled } from "./managed-observation.js"
import { recoverAbandonedDeliveries, type StateStore } from "../core/store.js"
import type { State } from "../core/types.js"
import type { OrchestratorState, OrchestratorStore, AgentRecord, AgentRuntimeStatus } from "./state.js"
import {
  managedAgentIssue,
  managedRevision,
  sameManagedIdentity,
  RuntimeUnavailable,
  type AgentRuntime,
  type RuntimeOwnership,
} from "./runtime.js"
import type { SchedulingAvailability } from "./scheduling.js"
import { taskRecipient } from "./tasks.js"

export interface ManagedDeliveryDeps {
  now?: () => number
  /** Bound passive observations and host acknowledgements separately. */
  observationTimeoutMs?: number
  deliveryTimeoutMs?: number
  canObserve?: (agent: AgentRecord) => boolean
  /** Optional process identity for a replaceable shared transport, never persisted. */
  observationSource?: (agent: AgentRecord) => object | null | undefined
  store: StateStore
  orchestrator: OrchestratorStore
  runtime: (agent: AgentRecord) => AgentRuntime
  changed: () => void
  /** The owner supplies actual runtime credentials; never persist raw host diagnostics. */
  redact?: (detail: string) => string
}

// A crash can leave either side of the atomic queue replacement pending.
// Keep both on hold until recovery. Transfers without checkpoints retain
// their legacy positive-publication handling for the new envelope.
function suspendedMessages(journal: OrchestratorState) {
  const ids = new Set<string>()
  for (const task of journal.tasks) {
    for (const transfer of task.reassignments ?? []) {
      if (transfer.dispatch_state !== "dispatching") continue
      if (transfer.from_message_id) ids.add(transfer.from_message_id)
      if (transfer.checkpoint && transfer.message_id) ids.add(transfer.message_id)
    }
  }
  return ids
}

const CAPACITY = 4
const IDLE_LIFETIME_MS = 30_000
export function createManagedDelivery(deps: ManagedDeliveryDeps) {
  const now = deps.now ?? Date.now
  let stopped = false
  let next = 0
  let paused = false
  let generation = 0
  const active = new Map<string, Promise<void>>()
  // Never persist idle evidence. A restart or another project controller
  // must observe its own worker, even if the journal heartbeat is recent.
  const samples = new Map<
    string,
    {
      at: number
      revision: string
      heartbeat: number | null
      fingerprint: string
      source: object | null | undefined
      ownership: () => RuntimeOwnership | undefined
    }
  >()
  const receipts = managedReceipts(deps.store, now, deps.changed)
  const waiters = new Set<() => void>()
  // The adapters have their own request deadlines. This final deadline also
  // covers an adapter that stops answering altogether. A timed out submission
  // remains uncertain and cannot be retried by the controller.
  async function bounded<T>(operation: () => Promise<T>, ms: number): Promise<T> {
    let cancel!: () => void, timer!: ReturnType<typeof setTimeout>
    const timeout = new Promise<never>((_, reject) => {
      cancel = () => reject(new Error("Managed host did not respond. Inspect the existing session."))
      waiters.add(cancel)
      timer = setTimeout(cancel, ms)
    })
    try {
      return await Promise.race([operation(), timeout])
    } finally {
      waiters.delete(cancel)
      clearTimeout(timer)
    }
  }
  const retryAfter = new Map<string, { generation: number; failures: number; at: number }>()
  const backoff = (agent: AgentRecord) => {
    const prior = retryAfter.get(agent.id)
    const failures = prior?.generation === agent.restart_count ? Math.min(6, prior.failures + 1) : 1
    retryAfter.set(agent.id, { generation: agent.restart_count, failures, at: now() + 1000 * 2 ** (failures - 1) })
  }

  // A status response is only evidence about the identity that was queried.
  const current = (state: OrchestratorState, agent: AgentRecord): AgentRecord | undefined => {
    if (stopped || paused || state.coordination?.stopped || state.recovery_required) return
    const fresh = state.agents.find((a) => a.id === agent.id)
    if (
      !fresh ||
      !fresh.host_session_id ||
      fresh.lifecycle_operation ||
      !["idle", "running", "stale"].includes(fresh.status) ||
      !sameManagedIdentity(fresh, agent) ||
      managedAgentIssue(state, fresh, deps.store.projectDir)
    )
      return
    return fresh
  }

  const observe = async (agent: AgentRecord, epoch: number, enginePaused: () => boolean) => {
    let runtime: AgentRuntime | undefined
    const ownership = () => runtime?.ownership?.(agent)
    let initialOwner: RuntimeOwnership | undefined
    const external = () => {
      const owner = ownership()
      return owner === "other" || owner === "unknown" || owner !== initialOwner
    }
    try {
      runtime = deps.runtime(agent)
      if (runtime.runtime !== agent.runtime || runtime.host !== agent.host)
        throw new RuntimeUnavailable("Wrong runtime for this managed host.", "unsupported")
      initialOwner = ownership()
      if (initialOwner === "other" || initialOwner === "unknown" || enginePaused()) return
      const resumed = await bounded(
        () => runtime!.resume(agent, { allowReconnect: false }),
        deps.observationTimeoutMs ?? 45_000,
      )
      if (!resumed.ok) throw new RuntimeUnavailable(resumed.message)
      if (epoch !== generation || !current(deps.orchestrator.load(), agent) || external() || enginePaused()) return
      if (resumed.handle.delivery_blocker)
        return { status: "stale" as const, detail: resumed.handle.delivery_blocker, handle: undefined, external }
      const status = await bounded(() => resumed.handle.status(), deps.observationTimeoutMs ?? 45_000)
      if (!["idle", "running", "stale", "stopped", "failed"].includes(status.status))
        throw new RuntimeUnavailable("Unknown host status. Inspect the managed session.")
      return { ...status, handle: resumed.handle, external, ownership }
    } catch (error) {
      // A process-local miss is not evidence that another controller disconnected.
      // A fresh heartbeat also protects coordinators predating durable process claims.
      if (
        external() ||
        (ownership() !== "local" && agent.last_heartbeat !== null && now() - agent.last_heartbeat < 90_000)
      ) {
        backoff(agent)
        return
      }
      return {
        status: "stale" as AgentRuntimeStatus,
        detail: error instanceof Error ? error.message : "Host connection failed. Reconnect the managed session.",
        handle: undefined,
        external,
      }
    }
  }

  const heartbeatDue = (agent: AgentRecord) => now() - (agent.last_heartbeat ?? 0) >= IDLE_LIFETIME_MS
  function availability(agent: AgentRecord, state: State): SchedulingAvailability {
    if (
      stopped ||
      paused ||
      state.coordination_stopped ||
      state.recovery_required ||
      deps.canObserve?.(agent) === false ||
      !agent.host_session_id ||
      agent.lifecycle_operation ||
      !["idle", "running"].includes(agent.status)
    ) {
      samples.delete(agent.id)
      return "unavailable"
    }
    if (agent.status === "running" || receipts.has(agent.id)) return "busy"
    const sample = samples.get(agent.id)
    if (!sample || active.has(agent.id)) return "unknown"
    const age = now() - sample.at
    const endpoint = agent.member_id ?? agent.host_session_id
    if (
      age < 0 ||
      age >= IDLE_LIFETIME_MS ||
      sample.heartbeat !== agent.last_heartbeat ||
      sample.source !== deps.observationSource?.(agent) ||
      sample.revision !== managedRevision(agent) ||
      sample.fingerprint !== observeEndpoint(state, endpoint)
    ) {
      samples.delete(agent.id)
      return "unknown"
    }
    // OpenCode owns one shared serve. Its validated local transport uses
    // "vacant" per session, while ACP and Codex claim individual workers.
    let owner: RuntimeOwnership | undefined
    try {
      owner = sample.ownership()
      if (agent.runtime === "opencode" ? owner === "vacant" && deps.canObserve?.(agent) === true : owner === "local")
        return "idle"
    } catch {
      owner = "unknown"
    }
    samples.delete(agent.id)
    return !owner || owner === "unknown" ? "unknown" : "unavailable"
  }
  async function poll(
    agent: AgentRecord,
    epoch: number,
    routes: ReturnType<typeof initialRoutes>,
    stillIdle: ReturnType<typeof idleCheck>,
  ): Promise<void> {
    const route = routes.get(agent.id)
    if (!route) return
    const source = deps.observationSource?.(agent)
    const sameTransport = () => deps.canObserve?.(agent) !== false && source === deps.observationSource?.(agent)
    const endpoint = (agent.member_id ?? agent.host_session_id)!
    const enginePaused = (state = deps.store.load()) =>
      !!(
        state.coordination_stopped ||
        state.recovery_required ||
        !sameTransport() ||
        observeEndpoint(state, endpoint) !== route.fingerprint
      )
    // A sibling may start work between the shared sample and this worker's
    // resume. A lease seen before either host call invalidates this idle
    // sample even if it settles before the queue lock is available.
    let hadOutstanding = route.outstanding
    const at = now()
    const freshObservation = () => {
      const age = now() - at
      return age >= 0 && age < IDLE_LIFETIME_MS && sameTransport()
    }
    const observed = await observe(agent, epoch, () => {
      const state = deps.store.load()
      if (enginePaused(state)) return true
      hadOutstanding ||= unsettled(state, endpoint)
      return false
    })
    if (!observed || epoch !== generation || stopped || paused) return
    if (observed.status === "idle" && !freshObservation()) return
    const rememberIdle = (fresh: AgentRecord) => {
      // A claim lost during the status lookup invalidates the reply. A
      // later reacquisition must not resurrect it before the first read.
      if (epoch !== generation || stopped || paused || !observed.handle || observed.external() || !freshObservation())
        return
      samples.set(agent.id, {
        at,
        source,
        revision: managedRevision(agent),
        heartbeat: fresh.last_heartbeat,
        fingerprint: route.fingerprint,
        ownership: observed.ownership,
      })
    }
    const detail = observed.detail
      ? (deps.redact ? deps.redact(observed.detail) : observed.detail)
          .replace(/(Bearer|Basic)\s+[A-Za-z0-9+/=_-]+/gi, "$1 [REDACTED]")
          .replace(/((?:password|token|secret|api[_-]?key)\s*[:=]\s*)[^\s,;]+/gi, "$1[REDACTED]")
          .slice(0, 2_000)
      : null
    if (observed.status === "stale") backoff(agent)
    else if (agent.status === "stale") retryAfter.delete(agent.id)
    if (
      route.quiet &&
      !hadOutstanding &&
      observed.status === "idle" &&
      agent.status === "idle" &&
      (agent.status_detail ?? null) === detail &&
      !heartbeatDue(agent) &&
      (await stillIdle(agent, endpoint)) &&
      !heartbeatDue(agent)
    )
      return rememberIdle(agent)
    let recordedHeartbeat = agent.last_heartbeat
    const statusChanged = await deps.orchestrator.withLock(() => {
      const state = deps.orchestrator.load()
      const fresh = current(state, agent)
      if (
        epoch !== generation ||
        !fresh ||
        fresh.status !== agent.status ||
        fresh.last_heartbeat !== agent.last_heartbeat ||
        observed.external() ||
        enginePaused()
      )
        return null
      const changed = fresh.status !== observed.status || (fresh.status_detail ?? null) !== detail
      const heartbeat = observed.status !== "stale" && heartbeatDue(fresh)
      if (changed || heartbeat) {
        fresh.status = observed.status
        fresh.status_detail = detail
        if (observed.status !== "stale") fresh.last_heartbeat = now()
        deps.orchestrator.save(state)
      }
      recordedHeartbeat = fresh.last_heartbeat
      return changed
    })
    if (statusChanged) deps.changed()
    if (
      statusChanged === null ||
      !observed.handle ||
      observed.status !== "idle" ||
      stopped ||
      paused ||
      epoch !== generation
    )
      return
    let queueChanged = false
    const batch = await deps.store.withLock(() => {
      const journal = deps.orchestrator.load()
      const latest = current(journal, agent)
      if (
        epoch !== generation ||
        latest?.status !== "idle" ||
        latest.last_heartbeat !== recordedHeartbeat ||
        !freshObservation() ||
        observed.external()
      )
        return []
      const state = deps.store.load()
      // An observation can outlive a scheduler crash. A new drain or
      // abandoned-lease repair would replace the exact queue revision the
      // operator still needs. Already attempted work must still settle.
      if (enginePaused(state)) return []
      const held = protectedDispatch(journal, state, deps.store.projectDir)
      if (!held && recoverAbandonedDeliveries(state).length) {
        deps.store.save(state)
        queueChanged = true
      }
      if (hadOutstanding || unsettled(state, endpoint)) return []
      if (!state.queues[endpoint]?.length) {
        rememberIdle(latest)
        return []
      }
      if (held) return []
      const channels = new Map(Object.values(state.channels).map((c) => [c.id, c]))
      const queueSnapshot = () =>
        JSON.stringify((state.queues[endpoint] ?? []).map((id) => [id, state.messages[id]?.delivery_status]))
      const before = queueSnapshot()
      const suspended = suspendedMessages(journal)
      const drained = drainQueue(state, endpoint, {
        now: now(),
        canDeliver: (msg) => {
          const channel = channels.get(msg.channel_id)
          return (
            !suspended.has(msg.message_id) &&
            !!channel &&
            channel.lifecycle === "active" &&
            taskRecipient(state, latest, channel.name) === endpoint
          )
        },
      })
      if (drained.length) {
        const marker = randomBytes(16).toString("hex")
        for (const id of new Set(drained.map((m) => m.channel_id))) {
          const member = channels.get(id)!.members.find((m) => m.session_id === endpoint)!
          member.managed_handover = marker
        }
      }
      queueChanged = before !== queueSnapshot()
      if (drained.length || queueChanged) deps.store.save(state)
      return drained.map((message) => ({ message: { ...message }, name: channels.get(message.channel_id)!.name }))
    })
    if (queueChanged && !batch.length) deps.changed()
    if (!batch.length) return
    let outcome: "delivered" | "failed" | "uncertain" = "failed"
    let attempted = false
    try {
      const journal = deps.orchestrator.load()
      const latest = current(journal, agent)
      const engine = deps.store.load()
      const suspended = suspendedMessages(journal)
      const unchangedBatch =
        epoch === generation &&
        !engine.coordination_stopped &&
        engine.coordination_epoch === route.epoch &&
        !engine.recovery_required &&
        latest?.status === "idle" &&
        latest.last_heartbeat === recordedHeartbeat &&
        batch.every(({ message, name }) => {
          const channel = engine.channels[name]
          const member = channel?.members.find((m) => m.session_id === endpoint)
          const inFlight = engine.messages[message.message_id]
          return (
            !suspended.has(message.message_id) &&
            channel?.id === message.channel_id &&
            !channel.paused &&
            channel.lifecycle === "active" &&
            taskRecipient(engine, latest, name) === endpoint &&
            !!member &&
            handoverRecipient(member) === message.delivery_recipient &&
            ownsAttempt(inFlight, message) &&
            inFlight.delivery_recipient === message.delivery_recipient
          )
        })
      // The lease write may outlive a process, heartbeat or authority.
      // Recheck after framing, immediately before initiating the host call.
      const framed = unchangedBatch ? batch.map((b) => formatUntrustedMessage(b.message, b.name)).join("\n\n") : null
      if (framed !== null && !observed.external() && freshObservation()) {
        attempted = true
        outcome = "uncertain"
        const result = await bounded(() => observed.handle!.deliver(framed), deps.deliveryTimeoutMs ?? 1_200_000)
        if (result === "delivered" || result === "failed") outcome = result
      }
    } catch {
      // A throw before submission cannot have reached the host. Once the
      // call begins, a missing acknowledgement is an uncertain outcome.
    }
    if (attempted && outcome === "failed") backoff(agent)
    else retryAfter.delete(agent.id)
    await receipts.record(
      agent.id,
      endpoint,
      batch.map((b) => b.message),
      outcome,
      attempted,
    )
  }

  const close = () => {
    if (!stopped) {
      stopped = true
      samples.clear()
      generation++
    }
  }
  async function shutdown(graceMs = 2000) {
    close()
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      const complete = Promise.allSettled([...active.values()])
      const grace = new Promise<void>((resolve) => {
        timer = setTimeout(resolve, graceMs)
      })
      await Promise.race([complete, grace])
      for (const cancel of waiters) cancel()
      await complete
      await receipts.flush(true)
    } finally {
      if (timer) clearTimeout(timer)
    }
  }
  return {
    close,
    shutdown,
    availability,
    get busy() {
      return !!(active.size || receipts.size)
    },
    get pendingReceipts() {
      return receipts.size
    },
    flush: () => receipts.flush(),
    setPaused(value: boolean) {
      if (paused !== value) {
        paused = value
        samples.clear()
        generation++
      }
    },
    async tick(onIdle?: () => void) {
      if (receipts.size) await receipts.flush()
      if (stopped || paused || active.size + receipts.size >= CAPACITY) return
      const initial = deps.orchestrator.load()
      if (initial.coordination?.stopped || initial.recovery_required) return
      const agents = initial.agents
      if (retryAfter.size || samples.size) {
        const live = new Set(agents.map((a) => a.id))
        for (const id of retryAfter.keys()) if (!live.has(id)) retryAfter.delete(id)
        for (const [id, sample] of samples)
          if (!live.has(id) || now() - sample.at >= IDLE_LIFETIME_MS) samples.delete(id)
      }
      const start = next
      const started: Promise<void>[] = []
      const selected: AgentRecord[] = []
      const stillIdle = idleCheck(deps)
      let routes: ReturnType<typeof initialRoutes> | undefined
      // Reserve each worker synchronously. Re-entrant ticks may fill free
      // slots, never wait on a provider before checking the next worker.
      for (let i = 0; i < agents.length && active.size + receipts.size < CAPACITY && !stopped && !paused; i++) {
        const index = (start + i) % agents.length
        const agent = agents[index]!
        const delay = retryAfter.get(agent.id)
        if (
          active.has(agent.id) ||
          receipts.has(agent.id) ||
          (delay?.generation === agent.restart_count && delay.at > now())
        )
          continue
        if (deps.canObserve?.(agent) === false || !current(initial, agent)) continue
        next = index + 1
        selected.push(agent)
        samples.delete(agent.id)
        const epoch = generation
        const work = Promise.resolve()
          .then(() => {
            if (epoch !== generation || stopped || paused) return
            routes ??= initialRoutes(deps.store.load(), selected)
            return poll(agent, epoch, routes, stillIdle)
          })
          .finally(() => active.delete(agent.id))
          .then(() => {
            if (!stopped && !paused && epoch === generation && samples.has(agent.id)) onIdle?.()
          })
        active.set(agent.id, work)
        started.push(work)
      }
      const results = await Promise.allSettled(started)
      const failed = results.find((r) => r.status === "rejected")
      if (failed) throw failed.reason
    },
  }
}
