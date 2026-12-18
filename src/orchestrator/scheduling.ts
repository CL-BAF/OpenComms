/** Opt-in scheduling on the existing task journal and operator queue. No host launches or host I/O. */
import { normalizeRole } from "../core/engine.js"
import { taskCapacityIssue } from "./journal-limits.js"
import { protectedDispatch } from "./dispatch-recovery.js"
import { createHash, randomBytes } from "node:crypto"
import { resolve } from "node:path"
import type { ApiResult, OrchestratorApiDeps } from "./api.js"
import {
  defaultSchedulerSettings,
  validSchedulerSettings,
  pushEvent,
  type AgentRecord,
  type OrchestratorState,
} from "./state.js"
import { managedAgentIssue, managedRevision } from "./runtime.js"
import { managedCapabilities, requiredCapabilityIssue } from "./managed-capabilities.js"
import {
  MAX_TASK_REASSIGNMENTS,
  journalTasks,
  publishedInitial,
  taskRecipient,
  currentTaskTarget,
  taskContributors,
  unattemptedSource,
  validTaskChannel,
  stringList,
  validTaskSchedule,
  validTask,
  indexTaskConstraints,
  ownershipConflicts,
  parseOwnership,
  dependencyBlockers,
  commitTaskDispatch,
  commitTaskHandoff,
  taskDispatchContent,
  dispatchSizeIssue,
  type TaskRecord,
  type TaskSchedule,
  type TaskEngineSnapshot,
  type TaskReassignment,
} from "./tasks.js"
import {
  WORKFLOW_TEMPLATES,
  workflowStages,
  workflowSummaries,
  independentStage,
  type WorkflowStage,
} from "./workflows.js"

export type SchedulingAvailability = "idle" | "busy" | "unknown" | "unavailable"

/** Passive checks only. Never reconnect a host or await provider I/O inside a project lock. */
export interface SchedulerController {
  active(): boolean
  availability(agent: AgentRecord, engine: TaskEngineSnapshot): SchedulingAvailability
}

export interface SchedulerDeps extends Pick<
  OrchestratorApiDeps,
  | "projectDir"
  | "schedulerController"
  | "withLock"
  | "loadOrchestrator"
  | "saveOrchestrator"
  | "loadChannelEngineState"
  | "saveChannelEngineState"
  | "engineSend"
> {
  servePassword?: () => string
  feed?: OrchestratorApiDeps["feed"]
  now?: () => number
}

type Args = Record<string, unknown>
const fail = (message: string, code = "invalid_request", data?: unknown): ApiResult => ({
  ok: false,
  message,
  code,
  ...(data === undefined ? {} : { data }),
})
const pass = (message: string, data: unknown): ApiResult => ({ ok: true, message, data })
const schedulingHold = (message: string) => fail(message, "temporarily_unavailable", { reason: "scheduling_held" })
/** Only policy or shutdown races are routine for background passes. Keep storage
 * failures and refused dispatches visible even with the same transport code. */
export function isSchedulingHold(result: ApiResult) {
  return (
    !result.ok &&
    result.code === "temporarily_unavailable" &&
    !!result.data &&
    typeof result.data === "object" &&
    "reason" in result.data &&
    result.data.reason === "scheduling_held"
  )
}
const needsController = () =>
  schedulingHold("Start opencomms gui --server in the intended project and wait for its managed worker observations.")
function observed(
  controller: SchedulerController | undefined,
  agent: AgentRecord,
  engine: TaskEngineSnapshot,
): SchedulingAvailability {
  if (!controller?.active()) return "unknown"
  try {
    return controller.availability(agent, engine)
  } catch {
    // A failed ownership read is no substitute for a local idle observation.
    return "unknown"
  }
}
const unique = (items: string[]) => [...new Set(items)]
const taskId = () => "tsk_" + randomBytes(12).toString("hex")
const fingerprint = (input: unknown) => createHash("sha256").update(JSON.stringify(input)).digest("hex")
const policyFor = (state: OrchestratorState) => state.scheduler ?? defaultSchedulerSettings()
/** Bind edits to exactly the policy the operator saw. Agent heartbeats,
 * task progress and object insertion order do not invalidate an edit. */
const policyRevision = (policy: ReturnType<typeof policyFor>) =>
  fingerprint([
    policy.enabled,
    policy.paused,
    policy.concurrency,
    policy.fallback,
    policy.retry_base_ms,
    policy.max_attempts,
  ])
const keysAllowed = (args: Args, allowed: string[]) =>
  !!args && typeof args === "object" && !Array.isArray(args) && Object.keys(args).every((k) => allowed.includes(k))
const text = (value: unknown, max: number) => typeof value === "string" && !!value.trim() && value.length <= max
const intentKeys = [
  "channel",
  "channel_id",
  "description",
  "request_id",
  "priority",
  "dependencies",
  "ownership",
  "acceptance_criteria",
  "required_capabilities",
  "required_role",
  "required_model",
  "preferred_agents",
]
const stopped = (state: OrchestratorState, engine: TaskEngineSnapshot) =>
  !!(state.recovery_required || state.coordination?.stopped || engine.recovery_required || engine.coordination_stopped)
const liveTask = (task: TaskRecord) =>
  task.dispatch_state !== "planned" && !["failed", "verified_complete", "cancelled"].includes(task.execution_state)
const unconfirmed = (task: TaskRecord) =>
  task.dispatch_state === "dispatching" ||
  !!task.reassignments?.some((r) => r.dispatch_state === "dispatching") ||
  ["uncertain", "in_flight"].includes(task.delivery_state)
const heartbeat = (a: AgentRecord, now: number) =>
  typeof a.last_heartbeat === "number" &&
  a.last_heartbeat <= now &&
  a.last_heartbeat >= now - 90_000 &&
  a.last_heartbeat >= a.created_at
const channelFor = (engine: TaskEngineSnapshot, name: string) =>
  engine.channels && Object.hasOwn(engine.channels, name) ? engine.channels[name] : undefined

function note(state: OrchestratorState, type: string, message: string, task?: TaskRecord) {
  pushEvent(state, {
    kind: "orchestration",
    type,
    message,
    task_id: task?.task_id ?? null,
    agent_id: task?.owner ?? null,
    node_id: state.local_node_id,
  })
}

/** Kahn's algorithm leaves the cycle and anything downstream of it blocked. */
export function cycleBlockedTasks(tasks: readonly TaskRecord[]): Set<string> {
  const counts = new Map(tasks.map((t) => [t.task_id, 0]))
  const children = new Map<string, string[]>()
  for (const task of tasks) {
    for (const dependency of task.dependencies) {
      if (!counts.has(dependency)) continue
      counts.set(task.task_id, counts.get(task.task_id)! + 1)
      const list = children.get(dependency) ?? []
      list.push(task.task_id)
      children.set(dependency, list)
    }
  }
  const ready = [...counts].filter(([, n]) => !n).map(([id]) => id)
  for (let i = 0; i < ready.length; i++) {
    const id = ready[i]!
    counts.delete(id)
    for (const child of children.get(id) ?? []) {
      const remaining = counts.get(child)! - 1
      counts.set(child, remaining)
      if (!remaining) ready.push(child)
    }
  }
  return new Set(counts.keys())
}

interface Intent {
  channel_id?: string
  description: string
  channel: string
  request_id: string | null
  dependencies: string[]
  ownership: string[]
  acceptance_criteria: string[]
  schedule: TaskSchedule
  stages: WorkflowStage[] | null
  stage_roles?: (string | null)[]
}

function parseIntent(body: Args, workflow: boolean, now: number): Intent | string {
  if (!keysAllowed(body, workflow ? [...intentKeys, "template", "stages", "stage_roles"] : intentKeys))
    return "Unsupported planning field."
  if (typeof body.channel !== "string" || !validTaskChannel(body.channel.trim())) return "Select a valid channel name."
  if (body.channel_id !== undefined && !text(body.channel_id, 200)) return "Choose an existing channel identity."
  if (!text(body.description, 16_000)) return "Provide a description of 1–16,000 characters."
  if (
    body.request_id !== undefined &&
    (typeof body.request_id !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(body.request_id))
  )
    return "request_id must be an identifier of 1–128 characters."
  for (const key of ["dependencies", "ownership", "acceptance_criteria"]) {
    if (body[key] !== undefined && !stringList(body[key])) return key + " must be a bounded list of non-empty strings."
  }
  const dependencies = unique((body.dependencies as string[] | undefined) ?? [])
  if (!dependencies.every((id) => /^tsk_[a-f0-9]{24}$/.test(id))) return "Each dependency must be an exact task ID."
  const ownership = parseOwnership((body.ownership as string[] | undefined) ?? [])
  if (typeof ownership === "string") return ownership
  const acceptance_criteria = unique(((body.acceptance_criteria as string[] | undefined) ?? []).map((s) => s.trim()))
  if (acceptance_criteria.join("\n").length > 60_000)
    return "The combined acceptance criteria exceed 60,000 characters."
  const schedule = {
    priority: body.priority === undefined ? 50 : body.priority,
    created_at: now,
    required_role: body.required_role === undefined ? null : body.required_role,
    required_model: body.required_model === undefined ? null : body.required_model,
    required_capabilities: body.required_capabilities === undefined ? [] : body.required_capabilities,
    preferred_agents: body.preferred_agents === undefined ? [] : body.preferred_agents,
    attempts: 0,
    retry_at: null,
    last_agent_id: null,
    requires_confirmation: false,
  }
  if (!validTaskSchedule(schedule) || body.required_role === null || body.required_model === null)
    return "Check priority (0–100), required role, model, canonical capabilities and preferred agent IDs."
  schedule.preferred_agents = unique(schedule.preferred_agents)
  schedule.required_capabilities = unique(schedule.required_capabilities)
  const stages = workflow ? workflowStages(body.template, body.stages) : null
  if (workflow && !stages) return "Choose implement, research, audit or plan and 1–16 short, single-line stages."
  let stageRoles: (string | null)[] | undefined
  if (body.stage_roles !== undefined) {
    if (body.required_role !== undefined) return "Choose one shared required_role or separate stage_roles."
    if (!stages || !Array.isArray(body.stage_roles) || body.stage_roles.length !== stages.length)
      return "Provide one role per stage in order. Use null for a stage with no role constraint."
    stageRoles = []
    for (const role of body.stage_roles) {
      if (role !== null && (typeof role !== "string" || normalizeRole(role) !== role))
        return "Each stage role must be a valid channel role of 1–32 characters or null."
      stageRoles.push(role)
    }
  }
  return {
    // Omit this key for old requests to preserve durable replay fingerprints.
    ...(stageRoles?.some(Boolean) ? { stage_roles: stageRoles } : {}),
    ...(typeof body.channel_id === "string" ? { channel_id: body.channel_id } : {}),
    description: (body.description as string).trim(),
    channel: body.channel.trim().toLowerCase(),
    request_id: (body.request_id as string | undefined) ?? null,
    ownership,
    acceptance_criteria,
    dependencies,
    schedule,
    stages,
  }
}

function intentFingerprint(intent: Intent) {
  const { created_at, ...schedule } = intent.schedule
  return fingerprint({
    ...intent,
    schedule,
    stages: intent.stages?.map(({ name, template }) => ({ name, template })) ?? null,
  })
}

function planTasks(intent: Intent, channel_id: string): TaskRecord[] {
  const tasks: TaskRecord[] = []
  const flat = intent.description.replace(/\s+/g, " ")
  for (const stage of intent.stages ?? [undefined]) {
    const title = (stage ? stage.name + " · " + flat : flat).slice(0, 200)
    const criteria =
      stage && !intent.acceptance_criteria.length
        ? [`Provide evidence for the ${stage.name} stage and record any unresolved findings.`]
        : intent.acceptance_criteria
    tasks.push({
      task_id: taskId(),
      title,
      body: intent.description,
      scope: intent.description.slice(0, 4000),
      channel: intent.channel,
      channel_id,
      owner: null,
      agent_id: null,
      recipient_session_id: "",
      dependencies: tasks.length ? [tasks.at(-1)!.task_id] : intent.dependencies,
      acceptance_criteria: [...criteria],
      ownership: [...intent.ownership],
      ownership_mode: "advisory",
      execution_state: "ready",
      dispatch_state: "planned",
      delivery_state: "unknown",
      acknowledged_at: null,
      blocker: null,
      message_id: null,
      related_message_ids: [],
      artifacts: [],
      evidence: [],
      review: null,
      review_rounds: 0,
      max_review_rounds: 3,
      assigned_at: 0,
      updated_at: intent.schedule.created_at,
      revision: 1,
      request_id: tasks.length ? null : intent.request_id,
      request_fingerprint: !tasks.length && intent.request_id ? intentFingerprint(intent) : null,
      legacy: false,
      schedule: {
        ...structuredClone(intent.schedule),
        required_role: stage && intent.stage_roles ? intent.stage_roles[stage.index]! : intent.schedule.required_role,
      },
      ...(stage ? { workflow: stage } : {}),
    })
  }
  return tasks
}

function plannedResult(tasks: TaskRecord[], replayed: boolean): ApiResult {
  const first = tasks[0]!
  return first.workflow
    ? pass(
        replayed
          ? "Workflow already recorded."
          : "Workflow planned. Each stage requires verified completion of its dependencies.",
        { workflow_id: first.workflow.workflow_id, task_ids: tasks.map((t) => t.task_id), tasks, replayed },
      )
    : pass(replayed ? "Task plan already recorded." : "Task planned for the scheduler.", {
        task_id: first.task_id,
        task: first,
        replayed,
      })
}

interface Override {
  task_id: string
  agent_id: string
  expected_revision: number
}
interface QueueEntry {
  task_id: string
  title: string
  channel: string
  priority: number
  revision: number
  retry_at: number | null
  eligible_agents: string[]
  /** Explicit selection can bypass only preference, retry and confirmation gates. */
  manual_agents?: string[]
  fallback: boolean
  reason?: string
}
const awaitingDependencies = "Awaiting verified dependencies "
const queueEntry = (task: TaskRecord, fallback = false): QueueEntry => ({
  task_id: task.task_id,
  title: task.title,
  channel: task.channel,
  priority: task.schedule?.priority ?? 0,
  revision: task.revision,
  retry_at: task.schedule?.retry_at ?? null,
  eligible_agents: [],
  fallback,
})

function disconnected(agent: AgentRecord | undefined, now: number) {
  return (
    !agent ||
    (!agent.lifecycle_operation &&
      (["stale", "failed", "stopped"].includes(agent.status) || (agent.status === "idle" && !heartbeat(agent, now))))
  )
}

/** A read-only hint for the managed timer. A matching message can also
 * reconcile a dispatching reservation. Recheck every proof under lock. */
export function hasSchedulingWork(
  state: OrchestratorState,
  engine: TaskEngineSnapshot,
  now = Date.now(),
  projectDir?: string,
): boolean {
  const policy = state.scheduler
  if (!policy?.enabled || policy.paused || stopped(state, engine) || protectedDispatch(state, engine, projectDir))
    return false
  const due = (plan: TaskSchedule | undefined) =>
    !!plan &&
    !plan.requires_confirmation &&
    plan.attempts < policy.max_attempts &&
    (plan.retry_at === null || plan.retry_at <= now)
  if (state.tasks.some((t) => t.execution_state === "ready" && t.dispatch_state === "planned" && due(t.schedule)))
    return true
  if (!policy.fallback) return false
  const workers = new Map(state.agents.map((a) => [a.id, a]))
  return state.tasks.some((task) => {
    if (
      !due(task.schedule) ||
      heldForOperator(task) ||
      !task.owner ||
      !task.message_id ||
      (task.execution_state !== "assigned" &&
        !(task.execution_state === "ready" && task.dispatch_state === "dispatching"))
    )
      return false
    const envelope = engine.messages[task.message_id]
    return (
      envelope?.delivery_status === "pending" &&
      envelope.attempts === 0 &&
      !envelope.delivery_recovered &&
      disconnected(workers.get(task.owner), now)
    )
  })
}

/** Never wake the timer or replace a reviewed delivery behind the operator.
 * A later explicit transfer has a distinct message ID. */
function heldForOperator(task: TaskRecord): boolean {
  return (
    !!task.dispatch_checkpoint ||
    !!task.reassignments?.some((r) => r.dispatch_state === "dispatching") ||
    (task.dispatch_resolution?.decision === "confirm_queued" &&
      !task.reassignments?.some((r) => r.dispatch_state === "sent")) ||
    !!task.reassignments?.some(
      (r) =>
        r.resolution &&
        (r.resolution.decision === "restore_previous" ? r.from_message_id : r.message_id) === task.message_id,
    )
  )
}

/** Only a positively identified, never-drained operator envelope can move automatically. */
function movable(task: TaskRecord, engine: TaskEngineSnapshot, owner: AgentRecord | undefined): boolean {
  if (heldForOperator(task)) return false
  if (
    task.reassignments?.some(
      (r) =>
        r.from_message_id &&
        r.from_message_id !== task.message_id &&
        ["pending", "in_flight", "uncertain"].includes(engine.messages[r.from_message_id]?.delivery_status ?? ""),
    )
  )
    return false
  return (
    !!task.schedule &&
    task.execution_state === "assigned" &&
    // A pristine new envelope after a confirmed manual transfer is not
    // evidence that the task itself has never been started.
    !task.history?.length &&
    !task.history_omitted &&
    !task.reassignments?.some((r) => r.dispatch_state === "sent" && r.handoff_confirmed) &&
    !task.review &&
    !task.evidence.length &&
    !task.artifacts.length &&
    task.review_rounds === 0 &&
    !unconfirmed(task) &&
    (task.reassignments?.length ?? 0) < MAX_TASK_REASSIGNMENTS &&
    !!unattemptedSource(task, engine, owner, task.channel)
  )
}

/** Rank comparable, observed outcomes only when every candidate has a usable sample. */
function rank(
  candidates: AgentRecord[],
  schedule: TaskSchedule,
  history: Map<string, { passed: number; count: number; last: number }>,
  fallback: boolean,
) {
  const comparable = candidates.every((a) => (history.get(a.id)?.count ?? 0) >= 5)
  const preference = (id: string) => {
    const position = schedule.preferred_agents.indexOf(id)
    return position < 0 ? Number.POSITIVE_INFINITY : position
  }
  return candidates
    .sort((a, b) => {
      const left = history.get(a.id)
      const right = history.get(b.id)
      return (
        (fallback ? Number(a.id === schedule.last_agent_id) - Number(b.id === schedule.last_agent_id) : 0) ||
        preference(a.id) - preference(b.id) ||
        (comparable ? right!.passed / right!.count - left!.passed / left!.count : 0) ||
        (left?.last ?? 0) - (right?.last ?? 0) ||
        a.id.localeCompare(b.id)
      )
    })
    .map((agent) => agent.id)
}

/** Manual handoffs may override preferences, never execution or independent review requirements. */
export function assignmentIssue(
  task: TaskRecord,
  agent: AgentRecord,
  projectDir: string,
  byId: ReadonlyMap<string, TaskRecord>,
): string | null {
  const plan = task.schedule
  if (plan?.required_model && agent.model !== plan.required_model) return "This task requires a different model."
  if (plan?.required_role && agent.role.toLowerCase() !== plan.required_role.toLowerCase())
    return "This task requires a different role."
  if (
    independentStage(task) &&
    task.dependencies.some((id) => {
      const prior = byId.get(id)
      return prior && taskContributors(prior).some((worker) => worker.id === agent.id)
    })
  )
    return "This workflow stage requires an independent agent."
  return requiredCapabilityIssue(
    agent.host,
    plan?.required_capabilities,
    resolve(agent.worktree) !== resolve(projectDir),
  )
}

const fallbackReason = "The previous owner was unavailable before any delivery attempt."
function fallbackContent(task: TaskRecord, agent: AgentRecord) {
  return taskDispatchContent(
    task,
    "Scheduled handoff from " +
      task.owner +
      " to " +
      agent.id +
      ". " +
      fallbackReason +
      " Review task_get(" +
      task.task_id +
      ") before starting.",
  )
}
function inspect(
  state: OrchestratorState,
  engine: TaskEngineSnapshot,
  projectDir: string,
  now: number,
  controller: SchedulerController | undefined,
  manual?: Override,
) {
  const policy = policyFor(state)
  const tasks = state.tasks
  const byId = new Map(tasks.map((task) => [task.task_id, task]))
  const agents = new Map(state.agents.map((a) => [a.id, a]))
  const live = tasks.filter(liveTask)
  const reserved = protectedDispatch(state, engine, projectDir)
  const dispatchHold = reserved
    ? {
        task_id: reserved,
        reason:
          "Automatic scheduling and new managed deliveries are on hold. Inspect the interrupted assignment and its recipient before changing the queue. A queue change can prevent cancellation.",
      }
    : undefined
  const busy = new Set(live.map((t) => t.owner))
  for (const task of live)
    for (const handoff of task.reassignments ?? []) {
      if (handoff.dispatch_state === "dispatching") {
        busy.add(handoff.from_owner)
        busy.add(handoff.to_owner)
      }
    }
  const unavailable = new Set<string>()
  for (const message of Object.values(engine.messages)) {
    if (["pending", "in_flight", "uncertain"].includes(message.delivery_status))
      unavailable.add(message.recipient_session_id)
  }
  const local = state.nodes.find((n) => n.kind === "local" && n.id === state.local_node_id)
  const availability = (agent: AgentRecord): SchedulingAvailability => {
    const endpoint = agent.member_id ?? agent.host_session_id
    if (
      local?.status !== "online" ||
      !endpoint ||
      agent.lifecycle_operation ||
      !["idle", "running"].includes(agent.status) ||
      !heartbeat(agent, now) ||
      managedAgentIssue(state, agent, projectDir)
    )
      return "unavailable"
    if (
      agent.status === "running" ||
      busy.has(agent.id) ||
      unavailable.has(endpoint) ||
      engine.queues?.[endpoint]?.length
    )
      return "busy"
    return observed(controller, agent, engine)
  }
  const workers = state.agents.map((agent) => ({
    agent_id: agent.id,
    identity_revision: managedRevision(agent),
    availability: availability(agent),
  }))
  const idle = state.agents.filter((agent, i) => {
    if (workers[i]!.availability !== "idle") return false
    const caps = managedCapabilities(agent.host)
    return (
      caps.push === "supported" &&
      caps.identity === "supported" &&
      caps.status === "supported" &&
      !requiredCapabilityIssue(agent.host, agent.required_capabilities, resolve(agent.worktree) !== resolve(projectDir))
    )
  })
  const perChannel = new Map<string, AgentRecord[]>()
  const constraints = indexTaskConstraints(tasks)
  const cycles = cycleBlockedTasks(tasks)
  const history = new Map<string, { passed: number; count: number; last: number }>()
  const idleIds = new Set(idle.map((agent) => agent.id))
  for (const task of tasks) {
    const agent = task.owner ? agents.get(task.owner) : undefined
    if (!agent || !idleIds.has(agent.id) || !currentTaskTarget(task, engine, agent)) continue
    const record = history.get(agent.id) ?? { passed: 0, count: 0, last: 0 }
    record.last = Math.max(record.last, task.assigned_at)
    for (const handoff of task.reassignments ?? [])
      if (handoff.dispatch_state === "sent" && handoff.message_id === task.message_id)
        record.last = Math.max(record.last, handoff.at)
    if (
      task.acknowledged_at !== null &&
      task.delivery_state === "acknowledged" &&
      !task.reassignments?.length &&
      (task.execution_state === "failed" || constraints.verified.has(task.task_id))
    ) {
      record.count++
      if (task.execution_state === "verified_complete") record.passed++
    }
    history.set(agent.id, record)
  }

  const ready: QueueEntry[] = []
  const blocked: QueueEntry[] = []
  const hold = (entry: QueueEntry, reason: string) => blocked.push({ ...entry, reason })
  for (const task of tasks) {
    const schedule = task.schedule
    if (manual && manual.task_id !== task.task_id) continue
    const owner = task.owner ? agents.get(task.owner) : undefined
    const offline = disconnected(owner, now)
    const pending = task.execution_state === "ready" && task.dispatch_state === "planned"
    const fallback = !!(schedule && policy.fallback && offline && !manual && movable(task, engine, owner))
    const entry = queueEntry(task, fallback)
    if (!pending && !fallback) {
      if (task.execution_state === "cancelled" || task.execution_state === "verified_complete") continue
      if (dispatchHold?.task_id === task.task_id)
        hold(entry, "Review the unpublished assignment before changing the queue.")
      else if (unconfirmed(task))
        hold(entry, "Reconcile the current delivery and confirm the outcome before any handoff or retry.")
      else if (task.execution_state === "failed")
        hold(entry, "Execution failed. Inspect evidence and scope follow-up work.")
      else if (task.execution_state === "blocked") hold(entry, "Resolve the task blocker or confirm a stopped handoff.")
      else if (task.execution_state === "review" && task.review_rounds >= task.max_review_rounds)
        hold(entry, "Review budget reached. Record the operator decision or scope follow-up work.")
      else if (["failed", "stale"].includes(task.delivery_state) || offline)
        hold(entry, "Owner or delivery unavailable. Check provider access and reconcile the prior work before handoff.")
      continue
    }
    if (!schedule) continue
    const channel = channelFor(engine, task.channel)
    if (cycles.has(task.task_id)) hold(entry, "A dependency cycle blocks this task. Correct the graph before dispatch.")
    else if (!channel || channel.id !== task.channel_id || channel.lifecycle !== "active")
      hold(entry, "The original channel is unavailable. Verify its identity.")
    else if (channel.paused !== false) hold(entry, "The channel is paused or its state is unknown.")
    else {
      const restrictedRetry =
        !policy.fallback &&
        schedule.last_agent_id &&
        schedule.preferred_agents.length &&
        !schedule.preferred_agents.includes(schedule.last_agent_id)
      const confirmation =
        !manual && (schedule.requires_confirmation || schedule.attempts >= policy.max_attempts || restrictedRetry)
      const waiting = !manual && schedule.retry_at !== null && now < schedule.retry_at
      const sizeIssue = dispatchSizeIssue(taskDispatchContent(task))
      if (sizeIssue) {
        hold(entry, sizeIssue)
        continue
      }
      const parents = dependencyBlockers(task, tasks, constraints)
      if (parents.length) {
        hold(entry, awaitingDependencies + parents.join(", "))
        continue
      }
      const conflicts = ownershipConflicts(task.ownership, tasks, task.task_id, constraints)
      if (conflicts.length) {
        hold(entry, "Active file ownership overlaps " + conflicts.slice(0, 8).join(", "))
        continue
      }
      const linked = perChannel.get(task.channel) ?? idle.filter((a) => taskRecipient(engine, a, task.channel))
      perChannel.set(task.channel, linked)
      const compatible = linked.filter((a) => !assignmentIssue(task, a, projectDir, byId))
      if (
        pending &&
        !dispatchHold &&
        !manual &&
        policy.enabled &&
        !policy.paused &&
        !stopped(state, engine) &&
        live.length < policy.concurrency
      )
        entry.manual_agents = rank(compatible, schedule, history, true)
      if (confirmation) {
        hold(
          entry,
          fallback
            ? "Fallback on hold. Check the worker and evidence. Resolve any delivery uncertainty before using Reassign on the task or opencomms task reassign."
            : "Review the previous attempts or restored plan and explicitly select an eligible agent.",
        )
        continue
      }
      if (waiting) {
        hold(entry, "Retry backoff is active after a confirmed dispatch refusal.")
        continue
      }
      const candidates = compatible.filter((a) => {
        if (manual && a.id !== manual.agent_id) return false
        if (
          !manual &&
          !policy.fallback &&
          ((schedule.preferred_agents.length && !schedule.preferred_agents.includes(a.id)) ||
            (schedule.last_agent_id && schedule.last_agent_id !== a.id))
        )
          return false
        return true
      })
      const fits = fallback ? candidates.filter((a) => !dispatchSizeIssue(fallbackContent(task, a))) : candidates
      if (candidates.length && !fits.length) {
        hold(entry, "The scheduled handoff exceeds 100,000 characters. Review its scope.")
        continue
      }
      entry.eligible_agents = rank(fits, schedule, history, policy.fallback)
      if (entry.eligible_agents.length) ready.push(entry)
      else if (independentStage(task)) {
        const reason = "This stage requires an independent agent who did not contribute to its dependencies. "
        if (!manual && compatible.length && schedule.preferred_agents.length && !policy.fallback)
          hold(
            entry,
            reason +
              "Check preferred agents and prior attempts. Review the eligible alternatives before selecting a worker explicitly.",
          )
        else if (schedule.required_role)
          hold(
            entry,
            reason +
              "Channel roles are unique. Check the required role and whether the worker is idle and eligible. Use different roles when planning adjacent implementation and review stages.",
          )
        else hold(entry, reason + "Check the linked workers, model, capabilities and availability.")
      } else
        hold(
          entry,
          "No eligible idle agent. Check the local controller, current managed session, channel link, heartbeat, workload, role, model and required capabilities.",
        )
    }
  }
  ready.sort(
    (a, b) =>
      b.priority - a.priority ||
      byId.get(a.task_id)!.schedule!.created_at - byId.get(b.task_id)!.schedule!.created_at ||
      a.task_id.localeCompare(b.task_id),
  )
  return {
    ...policy,
    policy_revision: policyRevision(policy),
    ...(dispatchHold ? { dispatch_hold: dispatchHold } : {}),
    controller_active: controller?.active() === true,
    workers,
    emergency_stopped: stopped(state, engine),
    active: live.length,
    ready,
    blocked,
    cycle_blocked: [...cycles],
    assignments: live.map((t) => {
      // The read surface can report a proven queue while the journal
      // keeps its original checkpoint and the scheduler holds the slot.
      const envelope = t.dispatch_checkpoint && t.message_id && engine.messages[t.message_id]
      const queued = envelope && envelope.delivery_status === "pending" && publishedInitial(t, engine, envelope)
      return {
        task_id: t.task_id,
        agent_id: t.owner,
        message_id: t.message_id,
        execution_state: queued ? "assigned" : t.execution_state,
        dispatch_state: queued ? "sent" : t.dispatch_state,
        delivery_state: queued ? "queued" : t.delivery_state,
        revision: t.revision,
      }
    }),
  }
}

function performDispatch(
  deps: SchedulerDeps,
  state: OrchestratorState,
  engine: TaskEngineSnapshot,
  task: TaskRecord,
  agent: AgentRecord,
  now: number,
  fallback: boolean,
  manual: boolean,
) {
  const plan = task.schedule!
  const policy = policyFor(state)
  const priorSchedule = fallback ? structuredClone(plan) : undefined
  const previous = manual ? 0 : plan.attempts
  const clock = deps.now ?? Date.now
  // Even within the project lock a durable reservation can take long
  // enough to expire the selected worker's last heartbeat.
  const dispatch: Pick<SchedulerDeps, "saveOrchestrator" | "saveChannelEngineState" | "servePassword" | "engineSend"> =
    {
      saveOrchestrator: (s) => deps.saveOrchestrator(s),
      saveChannelEngineState: (s) => deps.saveChannelEngineState(s),
      servePassword: deps.servePassword?.bind(deps),
      engineSend: (...args) =>
        !heartbeat(agent, clock())
          ? { ok: false, message: "Worker heartbeat expired before dispatch. Verify the managed connection." }
          : observed(deps.schedulerController, agent, engine) !== "idle"
            ? { ok: false, message: "Worker idle observation expired before dispatch. Verify the managed connection." }
            : deps.engineSend(...args),
    }
  plan.attempts = 0
  plan.last_agent_id = agent.id
  plan.requires_confirmation = false
  plan.retry_at = null
  const refused = (message: string) => {
    const refusedAt = Math.max(now, clock())
    plan.attempts = previous + 1
    if (
      plan.attempts >= policy.max_attempts ||
      (manual && !policy.fallback && plan.preferred_agents.length && !plan.preferred_agents.includes(agent.id))
    )
      plan.requires_confirmation = true
    else plan.retry_at = refusedAt + Math.min(300_000, policy.retry_base_ms * 2 ** (plan.attempts - 1))
    if (fallback) task.revision++
    else {
      task.agent_id = null
      task.owner = null
      task.recipient_session_id = ""
      task.assigned_at = 0
      task.dispatch_state = "planned"
      task.blocker = message
    }
    task.updated_at = refusedAt
    note(
      state,
      "task_schedule_refused",
      plan.requires_confirmation
        ? "Task dispatch refused. Operator review required."
        : "Task dispatch refused. A bounded retry is pending.",
      task,
    )
  }

  const recipient = taskRecipient(engine, agent, task.channel)!
  if (fallback) {
    const request_id = "fallback_" + randomBytes(12).toString("hex")
    const reason = fallbackReason
    const handoff: TaskReassignment = {
      request_id,
      request_fingerprint: fingerprint([request_id, task.task_id, task.revision, agent.id]),
      from_owner: task.owner,
      from_recipient_session_id: task.recipient_session_id,
      from_channel: task.channel,
      from_message_id: task.message_id,
      from_execution_state: task.execution_state,
      from_review: task.review,
      from_blocker: task.blocker,
      to_owner: agent.id,
      to_recipient_session_id: recipient,
      to_channel: task.channel,
      reason,
      handoff_confirmed: false,
      at: now,
      dispatch_state: "dispatching",
      message_id: null,
      blocker: null,
    }
    const content = fallbackContent(task, agent)
    return commitTaskHandoff(dispatch, state, engine, task, agent, handoff, content, refused, priorSchedule)
  }
  task.agent_id = agent.id
  task.owner = agent.id
  task.recipient_session_id = recipient
  task.assigned_at = now
  task.updated_at = now
  task.revision++
  task.blocker = null
  task.dispatch_state = "dispatching"
  return commitTaskDispatch(dispatch, state, engine, task, agent, refused)
}

// The native response has a 4,000,000-byte frame including two escaped request
// IDs. Account for JSON escaping, not character counts. Size the rows one at a
// time so a large collection of workflow bodies cannot exhaust a single string.
const summaryBytes = 3_990_000
const encodedSize = (value: unknown) => Buffer.byteLength(JSON.stringify(value))
function fits(base: object, ...lists: readonly object[][]) {
  let left = summaryBytes - encodedSize(base)
  for (const list of lists) {
    for (const row of list) {
      left -= encodedSize(row) + 1
      if (left < 0) return false
    }
  }
  return left >= 0
}

function preview(text: string, bytes: number) {
  if (text.length <= bytes && encodedSize(text) <= bytes) return text
  let end = 0
  let left = bytes - encodedSize("…")
  for (const scalar of text) {
    left -= encodedSize(scalar) - 2 // exclude the quotes
    if (left < 0) break
    end += scalar.length
  }
  return text.slice(0, end) + "…"
}

const unavailable = () =>
  fail(
    "The scheduler summary cannot fit without omitting identities. Inspect individual tasks in the task board.",
    "response_unavailable",
  )

/** Preserve the complete manual choices and a lossless ranking via workers[].
 * Only status reads use this projection. Dispatch always uses inspect directly. */
function schedulerStatus(view: ReturnType<typeof inspect>) {
  const base = { ...view, ready: [], blocked: [] }
  if (fits(base, view.ready, view.blocked)) return pass("Scheduler status.", view)
  const workers = new Map(view.workers.map((worker, index) => [worker.agent_id, index]))
  const compact = (row: QueueEntry, dense: boolean) => {
    const title = preview(row.title, dense ? 32 : 128)
    const entry = title === row.title ? row : { ...row, title, title_preview: true }
    if (row.reason?.startsWith(awaitingDependencies)) {
      const ids = row.reason.slice(awaitingDependencies.length).split(", ")
      if (ids.length > 4)
        return {
          ...entry,
          reason_preview: true,
          reason: awaitingDependencies + ids.slice(0, 4).join(", ") + " (+" + (ids.length - 4) + " more)",
        }
    }
    const total = row.eligible_agents.length
    const shown = dense ? 1 : 4
    if (total <= shown) return entry
    return {
      ...entry,
      eligible_agents: row.eligible_agents.slice(0, shown),
      eligible_agents_total: total,
      eligible_agents_preview: true,
      eligible_agent_order: row.eligible_agents.map((id) => workers.get(id)!),
      reason: total + " eligible workers (first " + shown + " listed)",
    }
  }
  const header = { ...base, compact: true }
  // Closed failures still appear in blocked. In a full extended journal,
  // tighten labels and the automatic preview before dropping any choices.
  for (const dense of [false, true]) {
    const ready = view.ready.map((row) => compact(row, dense))
    const blocked = view.blocked.map((row) => compact(row, dense))
    if (fits(header, ready, blocked)) return pass("Scheduler status with previews.", { ...header, ready, blocked })
  }
  return unavailable()
}

function workflowList(tasks: TaskRecord[]) {
  const header = { templates: structuredClone(WORKFLOW_TEMPLATES), workflows: [] }
  const full = workflowSummaries(tasks)
  if (fits(header, full)) return pass("Workflow templates and stages.", { ...header, workflows: full })
  const workflows = full.map((row) => {
    const description = preview(row.description, 256)
    return description === row.description ? row : { ...row, description, description_preview: true }
  })
  const compact = { ...header, compact: true }
  if (!fits(compact, workflows)) return unavailable()
  return pass("Workflow descriptions include previews. Open the first task for the full text.", {
    ...compact,
    workflows,
  })
}

export function createScheduler(deps: SchedulerDeps) {
  const clock = deps.now ?? Date.now
  function snapshot(state = deps.loadOrchestrator()) {
    const engine = deps.loadChannelEngineState()
    state.tasks = journalTasks(state, engine)
    return { state, engine }
  }
  const write = async (fn: () => ApiResult): Promise<ApiResult> => {
    try {
      return await deps.withLock(fn)
    } catch {
      return fail(
        "Scheduling could not commit safely. Inspect project storage and the task journal before retrying.",
        "temporarily_unavailable",
      )
    }
  }
  const plan = (body: Args, workflow = false) =>
    write(() => {
      const intent = parseIntent(body, workflow, clock())
      if (typeof intent === "string") return fail(intent)
      const { state, engine } = snapshot()
      if (state.recovery_required || engine.recovery_required)
        return fail("Restore verified project state before planning.")
      const content = JSON.stringify(intent)
      if (
        [state.trust.owner_confirm_token, deps.servePassword?.()].some((secret) => secret && content.includes(secret))
      )
        return fail("Remove coordinator credentials before planning.")
      if (intent.request_id) {
        if (state.tasks.some((t) => t.reassignments?.some((r) => r.request_id === intent.request_id)))
          return fail("That request ID already belongs to a handoff.")
        const existing = state.tasks.find((t) => t.request_id === intent.request_id)
        if (existing) {
          if (!existing.schedule || existing.request_fingerprint !== intentFingerprint(intent))
            return fail("That request ID belongs to a different task or workflow.")
          const group = existing.workflow
            ? state.tasks
                .filter((t) => t.workflow?.workflow_id === existing.workflow!.workflow_id)
                .sort((a, b) => a.workflow!.index - b.workflow!.index)
            : [existing]
          return plannedResult(group, true)
        }
      }
      const channel = channelFor(engine, intent.channel)
      if (!channel || channel.name !== intent.channel || channel.lifecycle !== "active")
        return fail("Choose an existing active channel in this project.")
      if (intent.channel_id !== undefined && intent.channel_id !== channel.id)
        return fail("Channel identity changed. Reopen the plan and choose its channel again.")
      if (intent.dependencies.some((id) => !state.tasks.some((t) => t.task_id === id)))
        return fail("Every dependency must name an existing task.")
      if (
        intent.schedule.preferred_agents.some(
          (id) => !state.agents.some((a) => a.id === id && a.node_id === state.local_node_id),
        )
      )
        return fail("Every preferred agent must belong to this local project.")
      const tasks = planTasks(intent, channel.id)
      for (const task of tasks) {
        const sizeIssue = dispatchSizeIssue(taskDispatchContent(task))
        if (sizeIssue) return fail(sizeIssue)
      }
      const capacityIssue = taskCapacityIssue(state.tasks, state.journal_capacity, tasks.length)
      if (capacityIssue) return fail(capacityIssue)
      state.tasks.push(...tasks)
      const cycles = cycleBlockedTasks(state.tasks)
      if (tasks.some((task) => cycles.has(task.task_id))) return fail("A dependency cycle prevents this plan.")
      if (!tasks.every(validTask)) return fail("Invalid task plan. Check the workspace, dependencies and requirements.")
      note(
        state,
        workflow ? "workflow_created" : "task_planned",
        workflow ? "Created a workflow with " + tasks.length + " planned stages." : "Created a task plan.",
        tasks[0],
      )
      deps.saveOrchestrator(state)
      return plannedResult(tasks, false)
    })
  return {
    status(): ApiResult {
      const { state, engine } = snapshot()
      if (state.recovery_required || engine.recovery_required)
        return fail("Recover the project before checking scheduler status.")
      return schedulerStatus(inspect(state, engine, deps.projectDir, clock(), deps.schedulerController))
    },
    workflows(): ApiResult {
      const { state, engine } = snapshot()
      if (state.recovery_required || engine.recovery_required)
        return fail("Recover the project before inspecting workflows.")
      return workflowList(state.tasks)
    },
    configure(body: Args): Promise<ApiResult> {
      return write(() => {
        if (!keysAllowed(body, [...Object.keys(defaultSchedulerSettings()), "expected_policy"]))
          return fail("Provide supported scheduler settings.")
        const { expected_policy, ...changes } = body
        if (!Object.keys(changes).length) return fail("Provide supported scheduler settings.")
        const guarded = Object.hasOwn(body, "expected_policy")
        if (guarded && (typeof expected_policy !== "string" || !/^[a-f0-9]{64}$/.test(expected_policy)))
          return fail("Copy the current policy revision from scheduler status.")
        const state = deps.loadOrchestrator()
        if (state.recovery_required) return fail("Resolve project recovery before changing scheduler settings.")
        const current = policyFor(state)
        if (guarded && expected_policy !== policyRevision(current))
          return fail(
            "Scheduling policy changed. Refresh and review the latest settings before applying changes.",
            "snapshot_changed",
          )
        const next = { ...current, ...changes }
        if (!validSchedulerSettings(next))
          return fail("Use boolean controls, concurrency 1–64, retry_base_ms 5000–60000 and max_attempts 1–5.")
        const engine = deps.loadChannelEngineState()
        if (engine.recovery_required) return fail("Resolve project recovery before changing scheduler settings.")
        if (stopped(state, engine) && next.enabled && !next.paused)
          return fail("Resume coordination before enabling automatic dispatch.")
        if (next.enabled && !next.paused && !deps.schedulerController?.active()) return needsController()
        state.scheduler = next
        note(
          state,
          "scheduler_configured",
          !next.enabled
            ? "Scheduler disabled."
            : next.paused
              ? "Scheduler paused."
              : "Scheduler enabled with concurrency " + next.concurrency + ".",
        )
        deps.saveOrchestrator(state)
        return pass("Scheduler settings saved.", next)
      })
    },
    plan(body: Args): Promise<ApiResult> {
      return plan(body)
    },
    createWorkflow(body: Args): Promise<ApiResult> {
      return plan(body, true)
    },
    schedule(body: Args = {}): Promise<ApiResult> {
      return write(() => {
        if (!keysAllowed(body, ["task_id", "agent_id", "expected_revision", "expected_agent"]))
          return fail("Unsupported scheduling option.")
        const state = deps.loadOrchestrator()
        const policy = policyFor(state)
        if (!policy.enabled || policy.paused)
          return schedulingHold(policy.enabled ? "Scheduling is paused." : "Scheduling is disabled.")
        const { engine } = snapshot(state)
        if (state.recovery_required || engine.recovery_required)
          return fail("Emergency stop or recovery is active.", "temporarily_unavailable")
        if (stopped(state, engine)) return schedulingHold("Emergency stop or recovery is active.")
        if (!deps.schedulerController?.active()) return needsController()
        let manual: Override | undefined
        if (Object.keys(body).length) {
          const task = state.tasks.find((t) => t.task_id === body.task_id)
          if (
            !task ||
            task.dispatch_state !== "planned" ||
            task.execution_state !== "ready" ||
            typeof body.agent_id !== "string" ||
            task.revision !== body.expected_revision
          )
            return fail("Select a pending plan, eligible agent and current expected_revision.")
          if (body.expected_agent !== undefined) {
            const target = state.agents.find((a) => a.id === body.agent_id)
            if (!target || managedRevision(target) !== body.expected_agent)
              return fail("Managed session changed. Review the worker before scheduling.")
          }
          manual = { task_id: task.task_id, agent_id: body.agent_id, expected_revision: task.revision }
        }
        const now = clock()
        const view = inspect(state, engine, deps.projectDir, now, deps.schedulerController, manual)
        if (view.dispatch_hold) {
          const message = view.dispatch_hold.reason + " Task " + view.dispatch_hold.task_id + "."
          // A pass with no requested override can return an empty assignment
          // list like a full queue. Never accept a requested assignment here.
          if (manual) return schedulingHold(message)
          return pass(message, { assignments: [], rejected: [], dispatch_hold: view.dispatch_hold })
        }
        if (manual && !view.ready.length)
          return fail(view.blocked[0]?.reason ?? "The selected task cannot be scheduled.")
        let slots = policy.concurrency - view.active
        if (manual && slots <= 0) return fail("The configured concurrency limit is in use.")
        const assigned: TaskRecord[] = []
        const workers = new Map(state.agents.map((agent) => [agent.id, agent]))
        const selected = new Set<string>()
        const rejected: Array<{
          task_id: string
          agent_id: string
          retry_at: number | null
          requires_confirmation: boolean
        }> = []
        const assignments: Array<{
          task_id: string
          agent_id: string
          message_id: string
          fallback: boolean
          revision: number
        }> = []
        for (const entry of view.ready) {
          // At most one attempt per agent per pass, including known refusals.
          if (selected.size >= policy.concurrency) break
          if (!entry.fallback && slots <= 0) continue
          const attemptAt = clock()
          const id = entry.eligible_agents.find((a) => {
            const worker = workers.get(a)!
            return (
              !selected.has(a) &&
              heartbeat(worker, attemptAt) &&
              observed(deps.schedulerController, worker, engine) === "idle"
            )
          })
          if (!id) {
            if (manual)
              return fail("Worker heartbeat or idle observation expired. Refresh and select an eligible agent.")
            continue
          }
          const task = state.tasks.find((t) => t.task_id === entry.task_id)!
          const agent = workers.get(id)!
          if (ownershipConflicts(task.ownership, assigned).length) continue
          if (!taskRecipient(engine, agent, task.channel)) continue
          if (entry.fallback && !movable(task, engine, task.owner ? workers.get(task.owner) : undefined)) continue
          selected.add(id)
          const sent = performDispatch(deps, state, engine, task, agent, attemptAt, entry.fallback, !!manual)
          if (!sent.ok) {
            if (sent.uncertain) return fail(sent.message, "uncertain", { task_id: task.task_id, assignments, rejected })
            rejected.push({
              task_id: task.task_id,
              agent_id: id,
              retry_at: task.schedule!.retry_at,
              requires_confirmation: task.schedule!.requires_confirmation,
            })
            continue
          }
          note(
            state,
            entry.fallback ? "task_schedule_fallback" : manual ? "task_schedule_override" : "task_scheduled",
            entry.fallback
              ? "Transferred an undrained assignment to an available agent."
              : "Queued a scheduled task for its managed owner.",
            task,
          )
          assignments.push({
            task_id: task.task_id,
            agent_id: id,
            message_id: sent.message_id,
            fallback: entry.fallback,
            revision: task.revision,
          })
          assigned.push(task)
          if (!entry.fallback) slots--
        }
        if (assignments.length) deps.saveOrchestrator(state)
        if (rejected.length)
          return fail(
            "One or more assignments were refused before dispatch. Review retry status.",
            "temporarily_unavailable",
            { assignments, rejected },
          )
        return pass("Queued " + assignments.length + " assignment(s).", { assignments, rejected })
      })
    },
  }
}
