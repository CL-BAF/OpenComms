/** Managed-only queue delivery; linked host processes retain their own delivery controller. */
import {
  commitDelivery,
  drainQueue,
  formatUntrustedMessage,
  markDeliveryUncertain,
  requeueFailedDelivery,
} from "../core/engine.js"
import { recoverAbandonedDeliveries, type StateStore } from "../core/store.js"
import type { OrchestratorState, OrchestratorStore, AgentRecord, AgentRuntimeStatus } from "./state.js"
import { managedAgentIssue, sameManagedIdentity, RuntimeUnavailable, type AgentRuntime } from "./runtime.js"
import { taskRecipient } from "./tasks.js"

export interface ManagedDeliveryDeps {
  now?: () => number
  store: StateStore
  orchestrator: OrchestratorStore
  runtime: (agent: AgentRecord) => AgentRuntime
  changed: () => void
  /** The owner supplies actual runtime credentials; never persist raw host diagnostics. */
  redact?: (detail: string) => string
}

export function createManagedDelivery(deps: ManagedDeliveryDeps): { tick(): Promise<void>; close(): void } {
  const now = deps.now ?? Date.now
  let stopped = false
  let next = 0
  const active = new Set<string>()
  const retryAfter = new Map<string, { generation: number; failures: number; at: number }>()
  const backoff = (agent: AgentRecord) => {
    const prior = retryAfter.get(agent.id)
    const failures = prior?.generation === agent.restart_count ? Math.min(6, prior.failures + 1) : 1
    retryAfter.set(agent.id, { generation: agent.restart_count, failures, at: now() + 1000 * 2 ** (failures - 1) })
  }

  // A status response is only evidence about the identity that was queried.
  const current = (state: OrchestratorState, agent: AgentRecord): AgentRecord | undefined => {
    if (stopped || state.coordination?.stopped || state.recovery_required) return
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

  const enginePaused = () => {
    const engine = deps.store.load()
    return engine.coordination_stopped || engine.recovery_required
  }
  const observe = async (agent: AgentRecord) => {
    let runtime: AgentRuntime | undefined
    const ownership = () => runtime?.ownership?.(agent)
    const external = () => ["other", "unknown"].includes(ownership() ?? "")
    try {
      runtime = deps.runtime(agent)
      if (runtime.runtime !== agent.runtime || runtime.host !== agent.host)
        throw new RuntimeUnavailable("Wrong runtime for this managed host.", "unsupported")
      if (external() || enginePaused()) return
      const resumed = await runtime.resume(agent, { allowReconnect: false })
      if (!resumed.ok) throw new RuntimeUnavailable(resumed.message)
      if (!current(deps.orchestrator.load(), agent) || external() || enginePaused()) return
      const status = await resumed.handle.status()
      if (!["idle", "running", "stale", "stopped", "failed"].includes(status.status))
        throw new RuntimeUnavailable("Unknown host status. Inspect the managed session.")
      return { ...status, handle: resumed.handle, external }
    } catch (error) {
      // A process-local miss is not evidence that another controller disconnected.
      // A fresh heartbeat also protects coordinators predating durable process claims.
      if (
        external() ||
        (ownership() !== "local" && agent.last_heartbeat !== null && now() - agent.last_heartbeat < 90_000)
      )
        return
      return {
        status: "stale" as AgentRuntimeStatus,
        detail: error instanceof Error ? error.message : "Host connection failed. Reconnect the managed session.",
        handle: undefined,
        external,
      }
    }
  }

  async function poll(agent: AgentRecord): Promise<boolean> {
    const endpoint = (agent.member_id ?? agent.host_session_id)!
    const observed = await observe(agent)
    if (!observed || stopped) return false
    const detail = observed.detail
      ? (deps.redact ? deps.redact(observed.detail) : observed.detail)
          .replace(/(Bearer|Basic)\s+[A-Za-z0-9+/=_-]+/gi, "$1 [REDACTED]")
          .replace(/((?:password|token|secret|api[_-]?key)\s*[:=]\s*)[^\s,;]+/gi, "$1[REDACTED]")
          .slice(0, 2_000)
      : null
    if (observed.status === "stale") backoff(agent)
    else if (agent.status === "stale") retryAfter.delete(agent.id)
    const statusChanged = await deps.orchestrator.withLock(() => {
      const state = deps.orchestrator.load()
      const fresh = current(state, agent)
      if (
        !fresh ||
        fresh.status !== agent.status ||
        fresh.last_heartbeat !== agent.last_heartbeat ||
        observed.external() ||
        enginePaused()
      )
        return null
      const changed = fresh.status !== observed.status || (fresh.status_detail ?? null) !== detail
      const heartbeat = observed.status !== "stale" && now() - (fresh.last_heartbeat ?? 0) >= 30_000
      if (changed || heartbeat) {
        fresh.status = observed.status
        fresh.status_detail = detail
        if (observed.status !== "stale") fresh.last_heartbeat = now()
        deps.orchestrator.save(state)
      }
      return changed
    })
    if (statusChanged) deps.changed()
    if (statusChanged === null || !observed.handle || observed.status !== "idle" || stopped) return false
    let queueChanged = false
    const batch = await deps.store.withLock(() => {
      const latest = current(deps.orchestrator.load(), agent)
      if (latest?.status !== "idle" || observed.external()) return []
      const state = deps.store.load()
      if (state.coordination_stopped || state.recovery_required) return []
      if (recoverAbandonedDeliveries(state).length) {
        deps.store.save(state)
        queueChanged = true
      }
      if (!state.queues[endpoint]?.length) return []
      if (
        Object.values(state.messages).some(
          (m) =>
            m.recipient_session_id === endpoint &&
            (m.delivery_status === "in_flight" || m.delivery_status === "uncertain"),
        )
      )
        return []
      const channels = new Map(Object.values(state.channels).map((c) => [c.id, c]))
      const queueSnapshot = () =>
        JSON.stringify((state.queues[endpoint] ?? []).map((id) => [id, state.messages[id]?.delivery_status]))
      const before = queueSnapshot()
      const drained = drainQueue(state, endpoint, {
        canDeliver: (msg) => {
          const channel = channels.get(msg.channel_id)
          return !!channel && channel.lifecycle === "active" && taskRecipient(state, latest, channel.name) === endpoint
        },
      })
      queueChanged = before !== queueSnapshot()
      if (drained.length || queueChanged) deps.store.save(state)
      return drained.map((message) => ({ message, name: channels.get(message.channel_id)!.name }))
    })
    if (queueChanged && !batch.length) deps.changed()
    if (!batch.length) return false
    const ids = batch.map((entry) => entry.message.message_id)
    const latest = current(deps.orchestrator.load(), agent)
    const engine = deps.store.load()
    const canSubmit =
      !engine.coordination_stopped &&
      !engine.recovery_required &&
      !observed.external() &&
      latest?.status === "idle" &&
      batch.every(({ message, name }) => {
        const channel = engine.channels[name]
        return (
          channel?.id === message.channel_id &&
          !channel.paused &&
          channel.lifecycle === "active" &&
          taskRecipient(engine, latest, name) === endpoint &&
          engine.messages[message.message_id]?.delivery_status === "in_flight"
        )
      })
    let outcome: "delivered" | "failed" | "uncertain" = canSubmit ? "uncertain" : "failed"
    if (canSubmit) {
      try {
        const result = await observed.handle.deliver(
          batch.map((b) => formatUntrustedMessage(b.message, b.name)).join("\n\n"),
        )
        if (result === "delivered" || result === "failed") outcome = result
      } catch {
        // A throw may be a lost acknowledgement of an accepted prompt.
      }
    }
    await deps.store.withLock(() => {
      const state = deps.store.load()
      if (outcome === "delivered") commitDelivery(state, endpoint, ids)
      else if (outcome === "failed") requeueFailedDelivery(state, endpoint, ids)
      else {
        const reason = "Managed prompt outcome uncertain. Inspect host messages before replay."
        markDeliveryUncertain(state, endpoint, ids, reason)
        state.errors.push({
          at: now(),
          message: `${reason} Managed agent ${agent.id}, messages ${ids.join(", ")}`.slice(0, 2000),
        })
        state.errors = state.errors.slice(-200)
      }
      deps.store.save(state)
    })
    if (canSubmit && outcome === "failed") backoff(agent)
    else retryAfter.delete(agent.id)
    deps.changed()
    return true
  }

  return {
    close() {
      stopped = true
    },
    async tick() {
      // One submitted batch per tick, up to four different sessions in
      // parallel. A slow ACP turn cannot starve the other agents.
      if (stopped || active.size >= 4) return
      const initial = deps.orchestrator.load()
      if (initial.coordination?.stopped || initial.recovery_required) return
      const agents = initial.agents
      const start = next
      for (let i = 0; i < agents.length && !stopped; i++) {
        const index = (start + i) % agents.length
        const agent = agents[index]!
        const delay = retryAfter.get(agent.id)
        if (active.has(agent.id) || (delay?.generation === agent.restart_count && delay.at > now())) continue
        if (!current(deps.orchestrator.load(), agent)) continue
        active.add(agent.id)
        next = index + 1
        try {
          if (await poll(agent)) return
        } finally {
          active.delete(agent.id)
        }
      }
    },
  }
}
