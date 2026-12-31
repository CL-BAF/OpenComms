/** An informational workflow ledger. Decisions never run an action or modify a host's permissions. */
import { accessFor, channelFor, eligible } from "./access.js"
import { requireThat, taskIncluded, type Fields, type ParametersFor, type Priority } from "./contract.js"
import { notify, page } from "./messages.js"
import { untrusted } from "./framing.js"
import { fingerprint, priorReceipt, remember } from "./receipts.js"
import {
  finished,
  fullAddress,
  logChange,
  MAX_TASKS,
  newId,
  nodeOf,
  reportCount,
  validReports,
  withdrawTasks,
  type State,
  type Task,
} from "./model.js"

// Keep one coordinator from occupying the whole node, as for pending deliveries.
export const MAX_OPEN_PER_MASTER = MAX_TASKS / 4

export const taskSummary = (tasks: Task[]) => {
  const counts = {
    awaiting_approval: 0,
    assigned: 0,
    in_progress: 0,
    blocked: 0,
    submitted: 0,
    accepted: 0,
    cancelled: 0,
  }
  for (const t of tasks) counts[t.status]++
  return {
    total: tasks.length,
    open: tasks.length - counts.cancelled - counts.accepted,
    decisions: counts.awaiting_approval + counts.submitted,
    ...counts,
  }
}
export function workflowStatus(s: State) {
  const alerts = s.tasks.filter((t) => {
    if (finished(t)) return false
    const priority: Priority =
      t.status === "awaiting_approval" || t.status === "submitted"
        ? "urgent"
        : t.status === "blocked"
          ? "high"
          : "normal"
    return notify(s.notifications, priority)
  })
  const pending = new Map<string, { channel: string; decisions: number; blocked: number; open: number }>()
  for (const t of s.tasks) {
    if (finished(t)) continue
    const count = pending.get(t.channel) ?? { channel: t.channel, decisions: 0, blocked: 0, open: 0 }
    count.open++
    if (taskIncluded(t.status, "decisions")) count.decisions++
    if (t.status === "blocked") count.blocked++
    pending.set(t.channel, count)
  }
  return {
    ...taskSummary(s.tasks),
    capacity: MAX_TASKS,
    max_open_per_master: MAX_OPEN_PER_MASTER,
    alerts: alerts.length,
    channels: Array.from(pending.values()),
  }
}
export function designate(s: State, p: ParametersFor<"channels.master">, now: number) {
  const c = channelFor(s, p.channel)
  const member = p.agent ? fullAddress(s, p.agent) : null
  if (member) {
    accessFor(s, p.channel, member, true)
    requireThat(eligible(s, member, now), "denied", "Choose a current writer.")
  }
  const previous = c.master === member ? null : c.master
  const cancelled = withdrawTasks(s, c.name, previous, now, p.expected_open)
  c.master = member
  logChange(s, now, "channels.master", c.name + " " + (c.master ?? "cleared"))
  return { channel: c.name, master: c.master, ...(p.expected_open === undefined ? {} : { cancelled }) }
}
/** Only completed records roll off. The independent receipt survives this transaction.
 * A busy coordinator already occupying a quarter of the ledger recycles its own
 * history before another coordinator's. Existing open work always stays put. */
function makeRoom(s: State, actor: string) {
  const own = s.tasks.filter((t) => t.master === actor)
  requireThat(
    own.filter((t) => !finished(t)).length < MAX_OPEN_PER_MASTER,
    "capacity",
    "This coordinator has reached the open assignment limit. Finish or cancel a task first.",
  )
  if (s.tasks.length < MAX_TASKS) return
  const candidates = own.length >= MAX_OPEN_PER_MASTER ? own : s.tasks
  let oldest: Task | undefined
  for (const t of candidates) {
    if (finished(t) && (!oldest || t.updated < oldest.updated)) oldest = t
  }
  requireThat(oldest, "capacity", "All task slots are in use. Finish or cancel an assignment first.")
  s.tasks.splice(s.tasks.indexOf(oldest), 1)
}
export function delegate(s: State, actor: string, p: ParametersFor<"tasks.delegate">, now: number) {
  const { channel, grant: source } = accessFor(s, p.channel, actor, true)
  requireThat(
    channel.master === actor && nodeOf(actor) === s.id,
    "denied",
    "Only this channel's local coordinator may delegate.",
  )
  const owner = fullAddress(s, p.owner)
  const sensitive = p.sensitive ?? false
  const intent = fingerprint(["tasks.delegate", p.channel, source.id, owner, p.objective, sensitive])
  const previous = priorReceipt(s, actor, p.operation_id, intent, now)
  if (previous) return { id: previous.ids[0], duplicate: true }
  const { grant: destination } = accessFor(s, p.channel, owner, true)
  requireThat(owner !== actor && eligible(s, owner, now), "denied", "Choose a different active writer.")
  makeRoom(s, actor)
  const task: Task = {
    id: newId(),
    master: actor,
    source: source.id,
    owner,
    destination: destination.id,
    channel: p.channel,
    objective: p.objective,
    sensitive,
    progress: 0,
    status: sensitive ? "awaiting_approval" : "assigned",
    approved: null,
    accepted: null,
    reports: [],
    created: now,
    updated: now,
    revision: 1,
  }
  s.tasks.push(task)
  remember(s, actor, p.operation_id, intent, [task.id], now)
  return { id: task.id, duplicate: false, status: task.status, revision: task.revision }
}

/** Raw values are used only inside a trusted local process or an authenticated, validated peer frame. */
export function taskData(t: Task) {
  const { source: _source, destination: _destination, ...fields } = t
  return fields
}
export function taskView(t: Task | ReturnType<typeof taskData>) {
  const count = reportCount(t)
  requireThat(validReports(t, count), "incompatible", "The retained task reports could not be verified.")
  return {
    ...("source" in t ? taskData(t) : t),
    provenance: "untrusted_peer",
    objective: untrusted(t.objective),
    reports_omitted: count - t.reports.length,
    reports: t.reports.map((r) => ({ ...r, text: untrusted(r.text) })),
  }
}
export function visibleTasks(s: State, channel: string, actor?: string) {
  channelFor(s, channel)
  const grant = actor ? accessFor(s, channel, actor).grant : undefined
  return s.tasks
    .filter(
      (t) =>
        t.channel === channel &&
        (!grant || t.source === grant.id || (t.destination === grant.id && (!t.sensitive || t.approved !== null))),
    )
    .reverse()
}
export function listTasks(s: State, p: ParametersFor<"node.tasks">, actor?: string) {
  if (actor) accessFor(s, p.channel, actor)
  const rows = visibleTasks(s, p.channel, actor)
  // Find the cursor in the full ordered list, even if the operator just decided that task.
  return {
    ...page(rows, p, taskView, (t) => taskIncluded(t.status, p.filter)),
    summary: taskSummary(rows),
  }
}
function change(t: Task, status: Task["status"], now: number) {
  t.status = status
  t.updated = now
  t.revision++
  return { id: t.id, status, revision: t.revision }
}
function checkRevision(t: Task, revision: number) {
  requireThat(
    t.revision === revision,
    "conflict",
    finished(t)
      ? "The task has changed. It was already " + t.status + ". Refresh to check the result."
      : "The task has changed. Read the current evidence first.",
  )
}
export function reportTask(s: State, actor: string, p: ParametersFor<"tasks.report">, now: number) {
  requireThat(!s.paused, "paused", "The operator paused work.")
  const { channel, grant } = accessFor(s, p.channel, actor, true)
  const task = s.tasks.find(
    (t) => t.id === p.id && t.channel === channel.name && t.owner === actor && t.destination === grant.id,
  )
  requireThat(
    task &&
      channel.master === task.master &&
      eligible(s, task.master, now) &&
      (!task.sensitive || task.approved !== null),
    "denied",
    "No assignment to this account.",
  )
  const blocked = p.blocked ?? false
  const correction = p.correction === true
  const last = task.reports.at(-1)
  if (
    task.revision === p.revision + 1 &&
    last &&
    last.text === p.text &&
    last.progress === p.progress &&
    last.blocked === blocked &&
    (last.correction === true) === correction &&
    !finished(task)
  )
    return { id: task.id, revision: task.revision, status: task.status }
  checkRevision(task, p.revision)
  requireThat(
    !finished(task) &&
      task.status !== "awaiting_approval" &&
      (task.status === "submitted" ? correction && last && last.text !== p.text : !correction),
    "conflict",
    "This task is closed to reports.",
  )
  requireThat(
    p.progress >= task.progress && !(blocked && p.progress === 100) && (!correction || p.progress === 100),
    "invalid",
    "Progress cannot decrease. A blocked task is incomplete.",
  )
  task.progress = p.progress
  task.reports.push({
    at: now,
    progress: p.progress,
    blocked,
    text: p.text,
    ...(correction ? ({ correction: true } as const) : {}),
  })
  task.reports = task.reports.slice(-8)
  return change(task, blocked ? "blocked" : p.progress === 100 ? "submitted" : "in_progress", now)
}
export function cancelTask(s: State, actor: string, p: ParametersFor<"tasks.cancel">, now: number) {
  const task = s.tasks.find((t) => t.id === p.id && t.master === actor)
  requireThat(
    task &&
      accessFor(s, task.channel, actor, true).grant.id === task.source &&
      channelFor(s, task.channel).master === actor,
    "denied",
    "Only the current delegator can cancel.",
  )
  checkRevision(task, p.revision)
  requireThat(!finished(task), "conflict", "This task is already closed.")
  logChange(s, now, "tasks.cancel", actor + " " + task.id)
  return change(task, "cancelled", now)
}
export function decideTask(s: State, p: ParametersFor<"tasks.decide">, now: number): Fields {
  const task = s.tasks.find((t) => t.id === p.id)
  requireThat(task, "not_found", "Assignment not found.")
  checkRevision(task, p.revision)
  requireThat(!finished(task), "conflict", "Assignment already closed.")
  if (p.decision !== "cancel") {
    requireThat(!s.paused, "paused", "Only cancellation is available during a pause.")
    requireThat(
      eligible(s, task.master, now) && eligible(s, task.owner, now),
      "denied",
      "Both participants must have current grants.",
    )
  }
  if (p.decision === "approve") {
    requireThat(task.sensitive && task.status === "awaiting_approval", "conflict", "No sensitive request is waiting.")
    task.approved = now
  }
  if (p.decision === "accept") {
    requireThat(
      task.status === "submitted" && task.progress === 100 && task.reports.length,
      "conflict",
      "Review requires a completed report.",
    )
    task.accepted = now
  }
  logChange(s, now, "tasks.decide", task.id + " " + p.decision + " revision " + task.revision)
  return change(task, p.decision === "approve" ? "assigned" : p.decision === "accept" ? "accepted" : "cancelled", now)
}
