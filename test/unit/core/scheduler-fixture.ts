import type { AgentRecord } from "../../../src/orchestrator/state.js"
import { managedRevision } from "../../../src/orchestrator/runtime.js"
import type { SchedulerController } from "../../../src/orchestrator/scheduling.js"

/** Deterministic hosts for journal tests. Never infer live ownership from the persisted state. */
export function fixtureSchedulerController(agents: AgentRecord[]) {
  const observed = new Map(agents.map((agent) => [agent.id, managedRevision(agent)]))
  const controller: SchedulerController = {
    active: () => true,
    availability: (agent) => (observed.get(agent.id) === managedRevision(agent) ? "idle" : "unknown"),
  }
  return { controller, observe: (agent: AgentRecord) => observed.set(agent.id, managedRevision(agent)) }
}
