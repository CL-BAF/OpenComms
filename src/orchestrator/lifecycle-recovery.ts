/** Reconcile a coordinator that exited during a managed operation. The
 * original host outcome remains unknown. Never call or adopt a session. */
import { createHash } from "node:crypto"
import { projectBinding } from "../core/document.js"
import { processIsGone } from "../core/project-lock.js"
import { managedAgentIssue, managedRevision, RuntimeClaim, type RuntimeOwnership } from "./runtime.js"
import { pushEvent, type AgentRecord, type OrchestratorState } from "./state.js"
import type { ApiResult } from "./api.js"

type Ownership = (agent: AgentRecord) => RuntimeOwnership | undefined

function blocked(state: OrchestratorState, agent: AgentRecord, project: string, ownership: Ownership): string | null {
  if (state.recovery_required) return "Recover the project journal before inspecting this operation."
  if (agent.designated === "lead") return "The designated Lead is protected. Inspect it with the project owner."
  const issue = managedAgentIssue(state, agent, project)
  if (issue) return issue
  if (agent.lifecycle_owner_pid === undefined)
    return "No coordinator process was recorded. Preserve the journal and inspect the original host with the project owner. Automatic clearance is unavailable."
  if (!processIsGone(agent.lifecycle_owner_pid))
    return "The original coordinator is active or its exit cannot be verified. Check that process before continuing."
  try {
    // A shared OpenCode service may be available for new sessions even
    // while another session in it still runs. Require the whole claim free.
    if (agent.runtime === "opencode" && new RuntimeClaim(project, "opencode", "serve").ownership() !== "vacant")
      return "The shared OpenCode service still has an owner or its claim is unreadable. Inspect the original service."
    if (ownership(agent) === "vacant") return null
  } catch {
    // Ownership absence cannot be inferred from a transport or receipt error.
  }
  return "A managed runtime is still owned or its ownership is unknown. Inspect the original host and its receipt."
}

export function lifecycleRecovery(state: OrchestratorState, agent: AgentRecord, project: string, ownership: Ownership) {
  const pending = agent.lifecycle_operation
  if (!pending && agent.status !== "starting") return null
  const kind = pending?.kind ?? "create"
  const operation_id = pending?.id ?? agent.operation_id ?? agent.id
  const at = pending?.at ?? agent.created_at
  // The operator reviewed this particular booking. An agent revision
  // alone omits status, operation kind, time, routing and process owner.
  const revision = createHash("sha256")
    .update(
      JSON.stringify([
        "lifecycle-recovery-v1",
        projectBinding(project),
        managedRevision(agent),
        agent.status,
        kind,
        operation_id,
        at,
        agent.lifecycle_owner_pid,
        agent.designated,
        agent.channel_ids,
      ]),
    )
    .digest("hex")
  const issue = blocked(state, agent, project, ownership)
  return {
    kind,
    operation_id,
    at,
    revision,
    eligible: issue === null,
    reason:
      issue ??
      "The original coordinator exited. Inspect the host and any unfinished work before marking this agent failed. No session will be contacted or work replayed.",
  }
}

/** Called only by the local operator API under its existing project lock. */
export function recoverLifecycle(
  state: OrchestratorState,
  body: Record<string, unknown>,
  project: string,
  ownership: Ownership,
): ApiResult {
  const matchesHash = (v: unknown) => typeof v === "string" && /^[0-9a-f]{64}$/.test(v)
  if (
    typeof body.agent_id !== "string" ||
    !body.agent_id ||
    body.confirm !== true ||
    !matchesHash(body.expected_agent) ||
    !matchesHash(body.expected_operation) ||
    Object.keys(body).some(
      (k) => !["agent_id", "expected_agent", "expected_operation", "confirm", "request_id", "operation_id"].includes(k),
    )
  )
    return {
      ok: false,
      code: "invalid_input",
      message: "Inspect the original host, then confirm the exact agent and pending operation revisions.",
    }
  const agent = state.agents.find((a) => a.id === body.agent_id)
  const stale = {
    ok: false,
    code: "snapshot_changed",
    message: "The managed operation changed. Reload the agent and inspect its current host before deciding.",
  }
  if (!agent || managedRevision(agent) !== body.expected_agent) return stale
  const view = lifecycleRecovery(state, agent, project, ownership)
  if (!view || view.revision !== body.expected_operation) return stale
  if (!view.eligible) return { ok: false, code: "temporarily_unavailable", message: view.reason }
  const { kind, operation_id } = view
  agent.status = "failed"
  agent.status_detail =
    "Interrupted " +
    kind +
    " marked failed by the operator. Host outcome unknown. Inspect the original session, routes and outstanding work before resuming."
  delete agent.lifecycle_operation
  delete agent.lifecycle_owner_pid
  // Persist the decision with the marker change even if this process
  // exits before the HTTP or sidecar response reaches the operator.
  const message =
    "Interrupted " + kind + " marked failed. Session identity and queued work preserved. No host action was taken."
  pushEvent(state, {
    kind: "orchestration",
    type: "agent_lifecycle_recovered",
    message: "Operation " + operation_id + " at " + view.at + ". " + message,
    agent_id: agent.id,
    node_id: agent.node_id,
    task_id: null,
  })
  return { ok: true, message, data: { agent_id: agent.id, operation_id, kind, status: agent.status, recovered: true } }
}
