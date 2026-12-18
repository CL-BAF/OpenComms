/** Operator-only reconciliation of a staged managed handoff. No queue
 * mutation, provider operation or dispatch function is available here. */
import { handoverRecipient } from "../core/engine.js"
import type { ApiResult } from "./api.js"
import { managedAgentIssue, managedRevision } from "./runtime.js"
import { assignmentIssue } from "./scheduling.js"
import { pushEvent, type OrchestratorState } from "./state.js"
import {
  assignmentDigest,
  dependencyBlockers,
  hasDeliveryDecision,
  ownershipConflicts,
  queueHasExactly,
  stagedTaskDigest,
  taskRecipient,
  unattemptedAssignment,
  validTask,
  type RecoveryDecision,
  type TaskEngineSnapshot,
  type TaskRecord,
  type TaskReassignment,
} from "./tasks.js"

type Evidence = {
  projectDir: string
  state: OrchestratorState
  engine: TaskEngineSnapshot
  task: TaskRecord
  handoff: TaskReassignment
}

const interrupted = (task: TaskRecord) => task.reassignments?.filter((r) => r.dispatch_state === "dispatching") ?? []
const uniqueRequest = (state: OrchestratorState, receipt: TaskReassignment) =>
  !state.tasks.some(
    (task) =>
      task.request_id === receipt.request_id ||
      task.reassignments?.some((other) => other !== receipt && other.request_id === receipt.request_id),
  )

function ownershipIssue({ projectDir, state, engine, task, handoff: h }: Evidence) {
  const point = h.checkpoint!
  const previous = state.agents.find((a) => a.id === h.from_owner)
  const target = state.agents.find((a) => a.id === h.to_owner)
  const fromChannel = engine.channels?.[h.from_channel],
    toChannel = engine.channels?.[h.to_channel]
  if (
    !previous ||
    !target ||
    previous.id === target.id ||
    previous.lifecycle_operation ||
    target.lifecycle_operation ||
    previous.status === "starting" ||
    target.status === "starting" ||
    managedAgentIssue(state, previous, projectDir) ||
    managedAgentIssue(state, target, projectDir) ||
    managedRevision(previous) !== point.from_agent_revision ||
    managedRevision(target) !== h.request_target?.agent_revision
  )
    return "A managed owner changed or is unavailable. Inspect the original sessions."
  if (
    fromChannel?.id !== point.from_channel_id ||
    toChannel?.id !== h.request_target.channel_id ||
    fromChannel.lifecycle !== "active" ||
    toChannel.lifecycle !== "active" ||
    taskRecipient(engine, previous, h.from_channel) !== h.from_recipient_session_id ||
    taskRecipient(engine, target, h.to_channel) !== h.to_recipient_session_id
  )
    return "A channel or member link changed. Inspect both original memberships."
  const source = fromChannel.members.find((m) => m.session_id === h.from_recipient_session_id)
  const destination = toChannel.members.find((m) => m.session_id === h.to_recipient_session_id)
  if (
    !source ||
    !destination ||
    source.role !== previous.role ||
    destination.role !== target.role ||
    handoverRecipient(source) !== point.from_endpoint ||
    handoverRecipient(destination) !== task.recipient_endpoint
  )
    return "The source or destination endpoint changed. Inspect both original sessions."
  if (
    dependencyBlockers(task, state.tasks).length ||
    ownershipConflicts(task.ownership, state.tasks, task.task_id).length
  )
    return "Resolve conflicting ownership or unverified dependencies before recovery."
  const byId = new Map(state.tasks.map((t) => [t.task_id, t]))
  return assignmentIssue(task, previous, projectDir, byId) ?? assignmentIssue(task, target, projectDir, byId)
}

/** Messages for this task outside its recorded references: either none, or
 * exactly one unattempted operator assignment carrying this handoff's own
 * operation ID, queued once at its destination. Anything else needs review. */
function replacement({ engine, task, handoff: h }: Evidence): { id: string | null } | { reason: string } {
  const related = new Set(task.related_message_ids)
  const marker = "[task " + task.task_id + "]"
  const destination = engine.channels?.[h.to_channel]
  const candidates: string[] = []
  for (const [id, m] of Object.entries(engine.messages)) {
    if (related.has(id)) continue
    if (m.content.trimEnd().endsWith(marker)) candidates.push(id)
    else if (
      m.recipient_session_id === h.to_recipient_session_id &&
      ["in_flight", "uncertain"].includes(m.delivery_status)
    )
      return { reason: "A delivery to the destination is unsettled. Check the destination host before recovery." }
  }
  if (!candidates.length) return { id: null }
  const id = candidates[0]!
  const m = engine.messages[id]!
  if (
    candidates.length !== 1 ||
    m.message_id !== id ||
    m.operator_origin !== true ||
    m.message_type !== "review_request" ||
    !m.content.includes("\nOperation: " + h.request_id + "\n") ||
    m.recipient_session_id !== h.to_recipient_session_id ||
    !destination ||
    m.channel_id !== destination.id ||
    (h.request_target !== undefined && h.request_target.channel_id !== destination.id) ||
    m.timestamp < h.at ||
    !unattemptedAssignment(m, task.task_id) ||
    !queueHasExactly(engine, id, h.to_recipient_session_id) ||
    hasDeliveryDecision(engine, id) ||
    !engine.delivered_to ||
    Object.hasOwn(engine.delivered_to, id)
  )
    return {
      reason:
        "An envelope for this task exists that does not prove one replacement for this handoff. Check the destination queue and host before recovery.",
    }
  return { id }
}

/** A handoff journaled only in its reserved form, with no replacement ID and
 * no checkpoint. The channel journal is written after this record, so either
 * nothing was published or exactly one replacement for this operation was.
 * Absence alone is never sufficient: the previous assignment must also be
 * exactly as it was. */
function reserved(e: Evidence): { decision: RecoveryDecision } | { reason: string } {
  const { state, engine, task, handoff: h } = e
  const previous = h.from_message_id ? engine.messages[h.from_message_id] : undefined
  if (
    !validTask(task) ||
    task.legacy ||
    !Number.isSafeInteger(task.revision + 1) ||
    !uniqueRequest(state, h) ||
    interrupted(task).length !== 1 ||
    task.reassignments?.at(-1) !== h ||
    task.dispatch_state === "dispatching" ||
    task.owner !== h.from_owner ||
    task.agent_id !== h.from_owner ||
    task.channel !== h.from_channel ||
    task.recipient_session_id !== h.from_recipient_session_id ||
    task.message_id !== h.from_message_id ||
    task.execution_state !== h.from_execution_state ||
    task.blocker !== h.from_blocker ||
    (h.from_message_id !== null && !previous)
  )
    return {
      reason:
        "The interrupted handoff no longer matches the previous assignment. Review the journal before proceeding.",
    }
  if (
    state.tasks.some(
      (other) =>
        other !== task &&
        interrupted(other).some(
          (r) =>
            r.from_recipient_session_id === h.to_recipient_session_id ||
            r.to_recipient_session_id === h.to_recipient_session_id,
        ),
    )
  )
    return { reason: "Another unresolved handoff involves the same destination." }
  const found = replacement(e)
  if ("reason" in found) return found
  if (found.id === null) {
    // Nothing was published, so the original cannot have been withdrawn.
    if (previous?.delivery_status === "rejected")
      return {
        reason: "The original assignment was withdrawn but no replacement exists. Check both hosts before recovery.",
      }
    return { decision: "restore_previous" }
  }
  // The same channel write that published the replacement withdraws a pending original.
  if (previous && (previous.delivery_status === "pending" || !queueHasExactly(engine, previous.message_id, null)))
    return {
      reason: "The original assignment is still queued beside its replacement. Check both queues before recovery.",
    }
  return { decision: "confirm_queued" }
}

const isUnpublished = (h: TaskReassignment) => h.message_id === null && !h.checkpoint

/** A missing replacement is insufficient. Require positive proof of the
 * original pending delivery, or of its atomic withdrawal and replacement. */
function inspect(e: Evidence): { decision: RecoveryDecision } | { reason: string } {
  const { state, engine, task, handoff: h } = e
  const point = h.checkpoint
  const oldId = h.from_message_id,
    newId = h.message_id
  if (state.recovery_required || engine.recovery_required)
    return { reason: "Recover both project journals before inspecting this handoff." }
  if (!!state.coordination?.stopped !== !!engine.coordination_stopped)
    return { reason: "The project journals disagree about the emergency stop. Check both journals before recovery." }
  if (isUnpublished(h)) return reserved(e)
  if (!oldId || !newId || !point || !h.request_target)
    return { reason: "The recorded transfer lacks a complete checkpoint. Inspect both owners and queues." }
  if (
    !validTask(task) ||
    task.legacy ||
    !Number.isSafeInteger(task.revision + 1) ||
    !uniqueRequest(state, h) ||
    interrupted(task).length !== 1 ||
    task.reassignments?.at(-1) !== h ||
    task.dispatch_state !== "dispatching" ||
    task.execution_state !== "ready" ||
    task.delivery_state !== "unknown" ||
    task.acknowledged_at !== null ||
    !["assigned", "review", "blocked"].includes(h.from_execution_state) ||
    (h.from_execution_state !== "assigned" && !h.handoff_confirmed) ||
    task.owner !== h.to_owner ||
    task.agent_id !== h.to_owner ||
    task.recipient_session_id !== h.to_recipient_session_id ||
    task.channel !== h.to_channel ||
    task.channel_id !== h.request_target.channel_id ||
    oldId === newId ||
    task.message_id !== newId ||
    !point.from_related_message_ids.includes(oldId) ||
    !task.related_message_ids.includes(newId) ||
    !!task.schedule !== !!point.from_schedule ||
    point.staged_digest !== stagedTaskDigest(task)
  )
    return { reason: "The task or handoff changed after staging. Review the journal before proceeding." }
  const issue = ownershipIssue(e)
  if (issue) return { reason: issue }
  const previous = engine.messages[oldId]
  const proposed = engine.messages[newId]
  if (
    !previous ||
    previous.message_id !== oldId ||
    previous.recipient_session_id !== h.from_recipient_session_id ||
    previous.channel_id !== point.from_channel_id ||
    previous.delivery_recipient !== point.from_endpoint ||
    !unattemptedAssignment(previous, task.task_id) ||
    hasDeliveryDecision(engine, oldId, newId) ||
    assignmentDigest(previous) !== point.from_digest ||
    !engine.delivered_to ||
    Object.hasOwn(engine.delivered_to, oldId) ||
    Object.hasOwn(engine.delivered_to, newId)
  )
    return {
      reason: "The original envelope or a delivery receipt cannot be verified. Check both hosts before retrying.",
    }
  const endpoints = new Set([h.from_recipient_session_id, h.to_recipient_session_id])
  const correlations = new Set([previous.correlation_id, point.proposed_correlation_id])
  // A full reference list can drop its earliest ID when the proposed
  // assignment is appended. Account for both sides of that boundary.
  const related = new Set([...point.from_related_message_ids, ...task.related_message_ids])
  const ids = new Set([oldId, newId])
  const marker = "[task " + task.task_id + "]"
  for (const [id, m] of Object.entries(engine.messages)) {
    if (ids.has(id)) continue
    if (
      ids.has(m.message_id) ||
      correlations.has(m.correlation_id) ||
      (m.reply_to && ids.has(m.reply_to)) ||
      (m.root_message_id && ids.has(m.root_message_id)) ||
      ((endpoints.has(m.recipient_session_id) || related.has(id)) &&
        ["in_flight", "uncertain"].includes(m.delivery_status)) ||
      (m.operator_origin &&
        m.message_type === "review_request" &&
        m.content.trimEnd().endsWith(marker) &&
        (!related.has(id) || m.delivery_status === "pending"))
    )
      return { reason: "Another assignment, reply or unsettled delivery needs inspection. Check the related queues." }
  }
  if (
    state.tasks.some(
      (other) =>
        other !== task &&
        ((other.message_id && ids.has(other.message_id)) ||
          other.related_message_ids.some((id) => ids.has(id)) ||
          interrupted(other).some(
            (r) => endpoints.has(r.from_recipient_session_id) || endpoints.has(r.to_recipient_session_id),
          )),
    )
  )
    return { reason: "Another task or unresolved handoff conflicts with this transfer." }
  const ledger = engine.channels![h.to_channel]!.processed_correlations
  const source = engine.channels![h.from_channel]!.processed_correlations
  if (
    !Array.isArray(ledger) ||
    !Array.isArray(source) ||
    correlations.size !== 2 ||
    source.filter((id) => id === previous.correlation_id).length !== 1 ||
    Object.values(engine.channels!).some(
      (channel) =>
        channel.id !== h.request_target!.channel_id &&
        channel.processed_correlations?.includes(point.proposed_correlation_id),
    )
  )
    return { reason: "The correlation history is unavailable or inconsistent." }
  if (
    previous.delivery_status === "pending" &&
    queueHasExactly(engine, oldId, h.from_recipient_session_id) &&
    !Object.hasOwn(engine.messages, newId) &&
    queueHasExactly(engine, newId, null) &&
    !ledger.includes(point.proposed_correlation_id)
  )
    return { decision: "restore_previous" }
  if (
    previous.delivery_status === "rejected" &&
    queueHasExactly(engine, oldId, null) &&
    proposed?.delivery_status === "pending" &&
    unattemptedAssignment(proposed, task.task_id) &&
    assignmentDigest(proposed) === point.proposed_digest &&
    ledger.filter((id) => id === point.proposed_correlation_id).length === 1 &&
    queueHasExactly(engine, newId, h.to_recipient_session_id)
  )
    return { decision: "confirm_queued" }
  return { reason: "The two queues do not prove one unattempted assignment. Check both destinations before acting." }
}

export function handoffRecovery(
  projectDir: string,
  state: OrchestratorState,
  engine: TaskEngineSnapshot,
  task: TaskRecord | undefined,
) {
  const handoff = task && interrupted(task).at(-1)
  if (!handoff || !task) return null
  const proof = inspect({ projectDir, state, engine, task, handoff })
  const gate = (decision: RecoveryDecision) => {
    if ("reason" in proof) return { allowed: false, reason: proof.reason }
    return {
      allowed: decision === proof.decision,
      reason: isUnpublished(handoff)
        ? proof.decision === "restore_previous"
          ? "The handoff stopped before any replacement was published. The previous assignment is unchanged. Confirm the destination host never received it."
          : "The handoff published exactly one replacement for this operation before its record was finalised. Confirm it is queued at the destination."
        : proof.decision === "restore_previous"
          ? "Only the original unattempted assignment is still queued."
          : "The original assignment was withdrawn and the exact replacement is queued.",
    }
  }
  return {
    handoff_request_id: handoff.request_id,
    expected_revision: task.revision,
    from_owner: handoff.from_owner,
    to_owner: handoff.to_owner,
    from_message_id: handoff.from_message_id,
    message_id: handoff.message_id,
    restore_previous: gate("restore_previous"),
    confirm_queued: gate("confirm_queued"),
  }
}

const fields = new Set([
  "actor_id",
  "task_id",
  "handoff_request_id",
  "expected_revision",
  "confirm",
  "decision",
  "request_id",
  "operation_id",
])
const refuse = (message: string, code = "conflict"): ApiResult => ({ ok: false, code, message })

/** Caller holds the project lock and supplies only the task journal writer.
 * Re-read evidence here, independently of any earlier UI inspection. */
export function reconcileTask(
  projectDir: string,
  state: OrchestratorState,
  engine: TaskEngineSnapshot,
  taskId: string,
  body: Record<string, unknown>,
  save: (updated: OrchestratorState) => void,
): ApiResult {
  if (body.actor_id !== "operator" || body.confirm !== true)
    return refuse("Only the local operator may explicitly confirm a handoff recovery.", "permission_denied")
  const { handoff_request_id: requestId, expected_revision: revision, decision } = body
  if (
    Object.keys(body).some((k) => !fields.has(k)) ||
    (body.task_id !== undefined && body.task_id !== taskId) ||
    typeof requestId !== "string" ||
    !/^[A-Za-z0-9_-]{1,128}$/.test(requestId) ||
    typeof revision !== "number" ||
    !Number.isSafeInteger(revision) ||
    revision < 1 ||
    (decision !== "restore_previous" && decision !== "confirm_queued")
  )
    return refuse(
      "Specify the interrupted handoff_request_id, expected_revision and one recovery decision.",
      "invalid_request",
    )
  if (state.recovery_required || engine.recovery_required)
    return refuse("Recover both project journals before resolving this handoff.")
  const prior = state.tasks.find((t) => t.task_id === taskId)
  if (!prior) return refuse("The task is unknown. Reload the project task list.", "not_found")
  const receipt = prior.reassignments?.find((r) => r.request_id === requestId)
  if (!receipt || !uniqueRequest(state, receipt))
    return refuse("No unique handoff receipt matches this task and request.")
  const restoring = decision === "restore_previous"
  const result = (task: TaskRecord, reassignment: TaskReassignment, replayed: boolean): ApiResult => ({
    ok: true,
    message: replayed
      ? "Handoff recovery already recorded. No further action taken."
      : restoring && reassignment.message_id === null
        ? "Closed a handoff interrupted before publication. The previous assignment is unchanged. No message sent."
        : restoring
          ? "Restored previous ownership of the original queued assignment. No message sent."
          : "Confirmed the published replacement assignment. No message sent.",
    data: {
      task_id: taskId,
      task,
      reassignment,
      replayed,
      resolution: restoring ? "restored" : "confirmed_queued",
    },
  })
  if (receipt.resolution) {
    if (
      receipt.resolution.expected_revision !== revision ||
      receipt.resolution.decision !== decision ||
      receipt.resolution.revision > prior.revision ||
      !validTask(prior)
    )
      return refuse("This handoff already has a different resolution. Inspect the original receipt.")
    return result(prior, receipt, true)
  }
  if (prior.revision !== revision) return refuse("The task changed. Reload its revision and inspect the queues again.")
  if (receipt.dispatch_state !== "dispatching") return refuse("Only a recorded, interrupted handoff can be recovered.")
  const proof = inspect({ projectDir, state, engine, task: prior, handoff: receipt })
  if ("reason" in proof) return refuse(proof.reason)
  if (proof.decision !== decision)
    return refuse("The queued assignment does not match this decision. Inspect both owners again.")

  // All checks succeeded. Keep evidence, workflow and history unmodified.
  // Change only the staged dispatch fields and the original handoff receipt.
  const task = structuredClone(prior)
  const handoff = task.reassignments!.at(-1)!
  // Nothing was staged on the task itself. Keep its real delivery state.
  const closingUnpublished = restoring && isUnpublished(handoff)
  const confirmingReserved = !restoring && isUnpublished(handoff)
  if (closingUnpublished) {
    handoff.dispatch_state = "failed"
    handoff.blocker = "Operator closed a handoff interrupted before publication. No replacement exists."
  } else if (restoring) {
    const point = handoff.checkpoint!
    task.owner = task.agent_id = handoff.from_owner
    task.channel = handoff.from_channel
    task.channel_id = point.from_channel_id
    task.recipient_session_id = handoff.from_recipient_session_id
    task.recipient_endpoint = point.from_endpoint
    task.message_id = handoff.from_message_id
    task.assignment_digest = point.from_digest
    task.related_message_ids = point.from_related_message_ids
    task.execution_state = handoff.from_execution_state
    task.review = handoff.from_review
    task.blocker = handoff.from_blocker
    if (point.from_schedule) task.schedule = point.from_schedule
    else delete task.schedule
    handoff.dispatch_state = "failed"
    handoff.blocker = "Operator restored the previous queued assignment. No replacement was published."
  } else if (confirmingReserved) {
    // Record exactly what the interrupted transfer published. No queue is changed.
    const found = replacement({ projectDir, state, engine, task: prior, handoff: receipt })
    if ("reason" in found || !found.id)
      return refuse("The published replacement can no longer be verified. Inspect both owners again.")
    const proposed = engine.messages[found.id]!
    task.owner = task.agent_id = handoff.to_owner
    task.recipient_session_id = handoff.to_recipient_session_id
    task.channel = handoff.to_channel
    task.channel_id = proposed.channel_id
    task.message_id = found.id
    task.assignment_digest = assignmentDigest(proposed)
    if (proposed.delivery_recipient) task.recipient_endpoint = proposed.delivery_recipient
    else delete task.recipient_endpoint
    task.related_message_ids = [...new Set([...task.related_message_ids, found.id])].slice(-256)
    task.execution_state = "assigned"
    task.review = null
    task.blocker = null
    handoff.message_id = found.id
    handoff.dispatch_state = "sent"
    handoff.blocker = null
  } else {
    task.execution_state = "assigned"
    task.blocker = null
    handoff.dispatch_state = "sent"
    handoff.blocker = null
  }
  delete handoff.checkpoint
  if (!closingUnpublished) {
    task.delivery_state = "queued"
    task.acknowledged_at = null
    task.dispatch_state = "sent"
  }
  task.revision++
  task.updated_at = Math.max(Date.now(), task.updated_at)
  handoff.resolution = {
    actor_id: "operator",
    decision,
    at: task.updated_at,
    expected_revision: revision,
    revision: task.revision,
  }
  if (!validTask(task)) return refuse("The recovered task would be invalid. Inspect the original task journal.")
  // Keep the exact loaded root. Its durable revision is associated by
  // object identity and is required for the store's stale-write guard.
  state.tasks[state.tasks.indexOf(prior)] = task
  const response = result(task, handoff, false)
  pushEvent(state, {
    kind: "orchestration",
    type: "task_handoff_recovered",
    message: response.message,
    task_id: taskId,
    agent_id: task.agent_id,
    node_id: null,
  })
  save(state)
  return response
}
