/** Operator review of an interrupted first assignment. Unlike a transfer
 * there is no prior owner to restore. This module can only save a journal
 * receipt. It cannot send, edit a queue, or mark work verified. */
import { revisionWitness } from "../core/document.js"
import { handoverRecipient } from "../core/engine.js"
import type { ApiResult } from "./api.js"
import { managedAgentIssue, managedRevision } from "./runtime.js"
import { pushEvent, type OrchestratorState } from "./state.js"
import {
  hasDeliveryDecision,
  publishedInitial,
  queueHasExactly,
  stagedTaskDigest,
  taskRecipient,
  validTask,
  type DispatchDecision,
  type TaskEngineSnapshot,
  publicTask,
  type TaskRecord,
} from "./tasks.js"

type Proof = { decision: DispatchDecision; reason: string } | { decision: null; reason: string }
const held = (reason: string): Proof => ({ decision: null, reason })

function inspect(projectDir: string, state: OrchestratorState, engine: TaskEngineSnapshot, task: TaskRecord): Proof {
  const checkpoint = task.dispatch_checkpoint
  if (
    !checkpoint ||
    !validTask(task) ||
    task.dispatch_state !== "dispatching" ||
    task.legacy ||
    task.execution_state !== "ready" ||
    task.delivery_state !== "unknown" ||
    task.acknowledged_at !== null ||
    task.reassignments?.length ||
    task.dispatch_resolution ||
    checkpoint.staged_digest !== stagedTaskDigest(task) ||
    state.tasks.some(
      (t) =>
        t !== task &&
        (t.dispatch_checkpoint?.dispatch_id === checkpoint.dispatch_id ||
          t.dispatch_resolution?.dispatch_id === checkpoint.dispatch_id ||
          (task.message_id && task.message_id === t.message_id) ||
          (task.request_id && t.request_id === task.request_id)),
    )
  )
    return held("The recorded dispatch changed or is ambiguous. Inspect the original journals and host.")
  const owner = state.agents.find((a) => a.id === task.owner)
  const target = task.request_target
  const channel = engine.channels?.[task.channel]
  const member = channel?.members.find((m) => m.session_id === task.recipient_session_id)
  if (
    !owner ||
    task.agent_id !== owner.id ||
    owner.lifecycle_operation ||
    owner.status === "starting" ||
    managedAgentIssue(state, owner, projectDir) ||
    !target ||
    target.agent_revision !== managedRevision(owner) ||
    !member ||
    !channel ||
    channel.lifecycle !== "active" ||
    channel.id !== target.channel_id ||
    channel.id !== task.channel_id ||
    taskRecipient(engine, owner, task.channel) !== member.session_id ||
    member.role !== owner.role ||
    handoverRecipient(member) !== task.recipient_endpoint
  )
    return held("The original managed identity or channel link changed. Check the owner and receiving host.")
  const id = task.message_id
  const message = id ? engine.messages[id] : undefined
  if (message) {
    if (message.delivery_status === "pending" && publishedInitial(task, engine, message))
      return {
        decision: "confirm_queued",
        reason: "The original unattempted envelope is still queued for the recorded recipient.",
      }
    return held("The assignment changed or delivery may have begun. Inspect the recipient and journal.")
  }
  // Mere absence could mean delivery, pruning, archive, restore or a different
  // checkout. Compare the immutable pre-publication file revision as well as
  // independent queue and correlation evidence. Unknown versions stay held.
  if (
    !checkpoint.before_revision ||
    checkpoint.before_revision !== revisionWitness(engine) ||
    !engine.queues ||
    !engine.delivered_to ||
    !channel.processed_correlations ||
    (id &&
      (!queueHasExactly(engine, id, null) ||
        Object.hasOwn(engine.delivered_to, id) ||
        hasDeliveryDecision(engine, id))) ||
    (task.assignment_digest && engine.task_delivery_receipts?.[task.assignment_digest]) ||
    (checkpoint.correlation_id && channel.processed_correlations.includes(checkpoint.correlation_id)) ||
    Object.values(engine.messages).some(
      (m) => m.correlation_id === checkpoint.correlation_id || m.content.endsWith("[task " + task.task_id + "]"),
    )
  )
    return held("The original queue revision or publication evidence cannot be confirmed. Leave the dispatch on hold.")
  return {
    decision: "cancel_unpublished",
    reason:
      "The original queue version is unchanged and there is no publication record. Check the host before cancellation.",
  }
}

export function dispatchRecovery(
  projectDir: string,
  state: OrchestratorState,
  engine: TaskEngineSnapshot,
  task: TaskRecord | undefined,
) {
  if (!task?.dispatch_checkpoint || task.dispatch_state !== "dispatching") return null
  const message = task.message_id ? engine.messages[task.message_id] : undefined
  // Attempted or retired mail follows the existing delivery recovery path.
  if (message && message.delivery_status !== "pending" && publishedInitial(task, engine, message)) return null
  if (
    !message &&
    task.assignment_digest &&
    engine.task_delivery_receipts?.[task.assignment_digest] &&
    task.dispatch_checkpoint.staged_digest === stagedTaskDigest(task)
  )
    return null
  const proof = inspect(projectDir, state, engine, task)
  const gate = (decision: DispatchDecision) => ({ allowed: decision === proof.decision, reason: proof.reason })
  return {
    dispatch_id: task.dispatch_checkpoint.dispatch_id,
    expected_revision: task.revision,
    message_id: task.message_id,
    owner: task.owner,
    channel_id: task.channel_id,
    confirm_queued: gate("confirm_queued"),
    cancel_unpublished: gate("cancel_unpublished"),
  }
}

/** An unrelated queue replacement can consume the only proof that the
 * original assignment never left the journal. Only hold new automatic
 * writes while the operator still has that decision. A caller without a
 * project root can use the exact revision as a conservative timer hint,
 * never to authorize a decision. Re-evaluate under the shared writer lock. */
export function protectedDispatch(
  state: OrchestratorState,
  engine: TaskEngineSnapshot,
  projectDir?: string,
): string | undefined {
  let witness: string | null | undefined
  for (const task of state.tasks) {
    const checkpoint = task.dispatch_checkpoint
    if (
      !checkpoint?.before_revision ||
      task.dispatch_state !== "dispatching" ||
      (task.message_id && engine.messages[task.message_id])
    )
      continue
    if (witness === undefined) witness = revisionWitness(engine)
    if (!witness || witness !== checkpoint.before_revision) continue
    if (projectDir === undefined || dispatchRecovery(projectDir, state, engine, task)?.cancel_unpublished.allowed)
      return task.task_id
  }
  return undefined
}

const fields = new Set([
  "actor_id",
  "task_id",
  "dispatch_id",
  "expected_revision",
  "confirm",
  "decision",
  "request_id",
  "operation_id",
])
const refuse = (message: string, code = "conflict"): ApiResult => ({ ok: false, code, message })
export function reconcileDispatch(
  projectDir: string,
  state: OrchestratorState,
  engine: TaskEngineSnapshot,
  taskId: string,
  body: Record<string, unknown>,
  save: (state: OrchestratorState) => void,
): ApiResult {
  if (body.actor_id !== "operator" || body.confirm !== true)
    return refuse("Only the local operator may explicitly confirm assignment recovery.", "permission_denied")
  const { dispatch_id: id, expected_revision: revision, decision } = body
  if (
    Object.keys(body).some((k) => !fields.has(k)) ||
    (body.task_id !== undefined && body.task_id !== taskId) ||
    typeof id !== "string" ||
    !/^dsp_[a-f0-9]{32}$/.test(id) ||
    typeof revision !== "number" ||
    !Number.isSafeInteger(revision) ||
    revision < 1 ||
    (decision !== "confirm_queued" && decision !== "cancel_unpublished")
  )
    return refuse("Specify one dispatch_id, expected_revision and initial assignment decision.", "invalid_request")
  if (state.recovery_required || engine.recovery_required)
    return refuse("Recover both project journals before making this decision.")
  const prior = state.tasks.find((t) => t.task_id === taskId)
  if (!prior) return refuse("Unknown task. Reload the project task list.", "not_found")
  const result = (task: TaskRecord, replayed: boolean): ApiResult => ({
    ok: true,
    message: replayed
      ? "Assignment recovery already recorded. No further action taken."
      : decision === "confirm_queued"
        ? "Confirmed the original queued assignment. No message sent."
        : "Cancelled the unpublished reservation. No message sent.",
    data: { task_id: taskId, dispatch_id: id, resolution: task.dispatch_resolution, task: publicTask(task), replayed },
  })
  const receipt = prior.dispatch_resolution
  if (receipt) {
    if (
      receipt.dispatch_id !== id ||
      receipt.expected_revision !== revision ||
      receipt.decision !== decision ||
      !validTask(prior)
    )
      return refuse("This assignment has a different receipt. Inspect the task before continuing.")
    return result(prior, true)
  }
  if (prior.revision !== revision || prior.dispatch_checkpoint?.dispatch_id !== id)
    return refuse("The assignment changed. Inspect its current revision and original dispatch.")
  const proof = inspect(projectDir, state, engine, prior)
  if (!proof.decision) return refuse(proof.reason)
  if (proof.decision !== decision) return refuse("The recorded evidence does not allow this decision.")
  const task = structuredClone(prior)
  delete task.dispatch_checkpoint
  if (decision === "confirm_queued") {
    task.dispatch_state = "sent"
    task.execution_state = "assigned"
    task.delivery_state = "queued"
    task.blocker = null
  } else {
    task.dispatch_state = "failed"
    task.execution_state = "cancelled"
    task.delivery_state = "failed"
    task.blocker = "Operator cancelled the unpublished assignment after checking the original host."
  }
  task.revision++
  task.updated_at = Math.max(task.updated_at, Date.now())
  task.dispatch_resolution = {
    dispatch_id: id,
    actor_id: "operator",
    decision,
    expected_revision: revision,
    revision: task.revision,
    at: task.updated_at,
  }
  if (!validTask(task)) return refuse("The recovered task would be invalid. Inspect the project journal.")
  state.tasks[state.tasks.indexOf(prior)] = task
  const response = result(task, false)
  pushEvent(state, {
    kind: "orchestration",
    type: "task_dispatch_recovered",
    message: response.message,
    task_id: taskId,
    agent_id: task.agent_id,
    node_id: null,
  })
  save(state)
  return response
}
