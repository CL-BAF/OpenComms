/** Tick-local read-only evidence. Only the controller under its project lock may change delivery state. */
import type { StateStore } from "../core/store.js"
import type { State } from "../core/types.js"
import type { AgentRecord, OrchestratorStore } from "./state.js"

// Other controllers share the engine lock, but never hold it while
// waiting on a host. A completed or pruned batch still invalidates an
// earlier idle observation. Keep just one marker per live membership.
export function observeEndpoint(state: State, endpoint: string) {
  const routes = []
  for (const ch of Object.values(state.channels)) {
    const member = ch.members.find((m) => m.session_id === endpoint)
    if (member) routes.push([ch.id, member.membership_id, member.managed_handover])
  }
  return JSON.stringify([state.coordination_epoch, routes])
}
export const unsettled = (state: State, endpoint: string) =>
  Object.keys(state.messages).some((id) => {
    const m = state.messages[id]!
    return (
      m.recipient_session_id === endpoint && (m.delivery_status === "in_flight" || m.delivery_status === "uncertain")
    )
  })

function deliveryActivity(state: State) {
  const outstanding = new Set<string>()
  let inFlight = false
  for (const id of Object.keys(state.messages)) {
    const m = state.messages[id]!
    if (m.delivery_status === "in_flight") inFlight = true
    if (m.delivery_status === "in_flight" || m.delivery_status === "uncertain") outstanding.add(m.recipient_session_id)
  }
  // An unrelated in-flight lease may require project-wide crash recovery.
  return {
    outstanding,
    quiet: (endpoint: string) =>
      !state.coordination_stopped &&
      !state.recovery_required &&
      !inFlight &&
      !outstanding.has(endpoint) &&
      !state.queues[endpoint]?.length,
  }
}

// A tick samples all selected routes together. Retain only the endpoint evidence
// across host waits, never a mutable channel document or an authority to submit.
export function initialRoutes(state: State, agents: AgentRecord[]) {
  const routes = new Map<string, { fingerprint: string; epoch?: string; outstanding: boolean; quiet: boolean }>()
  if (state.coordination_stopped || state.recovery_required) return routes
  const activity = deliveryActivity(state)
  for (const agent of agents) {
    const endpoint = (agent.member_id ?? agent.host_session_id)!
    routes.set(agent.id, {
      fingerprint: observeEndpoint(state, endpoint),
      epoch: state.coordination_epoch,
      outstanding: activity.outstanding.has(endpoint),
      quiet: activity.quiet(endpoint),
    })
  }
  return routes
}

// Coalesce only status replies already waiting for this read. Reset before
// reading so a later reply (even within the same tick) sees newly queued work.
// A positive work hint always falls through to the original locked checks.
export function idleCheck({ store, orchestrator }: { store: StateStore; orchestrator: OrchestratorStore }) {
  const read = () => ({ activity: deliveryActivity(store.load()), journal: orchestrator.inspect() })
  let checking: Promise<ReturnType<typeof read>> | undefined
  return async (agent: AgentRecord, endpoint: string) => {
    checking ??= Promise.resolve().then(() => {
      checking = undefined
      return read()
    })
    const { activity, journal } = await checking
    const fresh = journal?.agents.find((a) => a.id === agent.id)
    return (
      activity.quiet(endpoint) &&
      !journal?.coordination?.stopped &&
      !journal?.recovery_required &&
      !!fresh &&
      fresh.status === agent.status &&
      fresh.status_detail === agent.status_detail &&
      fresh.last_heartbeat === agent.last_heartbeat
    )
  }
}
