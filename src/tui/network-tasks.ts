/** The operator sees local assignments. Opening a channel never claims work or changes a task. */
import type { OperatorReply, ParametersFor } from "../operator.js"
import type { SetupReady } from "../gui/network-guide.js"
import { countLabel } from "./text.js"
import {
  networkTaskAccess,
  networkTaskCapacity,
  networkTaskLabel,
  networkTaskGuide,
  networkTaskReview,
} from "../gui/network-tasks.js"
import { guidedAction } from "./network-change.js"
import type { NetworkTask } from "../network/responses.js"
import {
  activityActions,
  emptyPage,
  peerDetails,
  peerReview,
  person,
  readActivity,
  type ActivityPage,
} from "./network-activity.js"
import type { Call } from "./backend.js"
import type { Row } from "./rows.js"
import type { Action } from "./actions.js"
import { channelRows, type Room } from "./network-channels.js"
import { date } from "./data.js"

export type TaskFilter = NonNullable<ParametersFor<"node.tasks">["filter"]>
export type TaskPage = ActivityPage<NetworkTask> & {
  summary?: OperatorReply<"node.tasks">["summary"]
  filter: TaskFilter
  returned?: boolean
}
const filters: TaskFilter[] = ["all", "open", "decisions", "blocked"]
export const filterName: Record<TaskFilter, string> = {
  all: "All",
  open: "Open",
  decisions: "Decisions",
  blocked: "Blocked",
}
export const nextFilter = (filter: TaskFilter) => filters[(filters.indexOf(filter) + 1) % filters.length]!

export async function readTasks(
  call: Call,
  s: SetupReady,
  channel: string,
  previous: string[] = [],
  filter: TaskFilter = "all",
): Promise<TaskPage> {
  const reply = await readActivity("node.tasks", call, s, channel, previous, filter)
  if ("error" in reply) return { previous, filter, items: [], next: null, error: reply.error }
  // All decisions on an older page may have been resolved since the previous refresh.
  // Never leave an operator looking at an empty page with work on earlier pages.
  if (previous.length && reply.items.length === 0 && filter !== "all") {
    return { ...(await readTasks(call, s, channel, [], filter)), returned: true }
  }
  return { ...reply, previous, filter }
}

export function taskRooms(s: SetupReady) {
  return channelRows(s, "assignments").map((row) => {
    const master = s.channels.find((c) => c.name === row.value.room)?.master
    if (master && !master.endsWith("@" + s.node))
      return { ...row, badge: "Remote", subtitle: "Remote coordinator · " + person(master, s.node) }
    const totals = s.tasks?.channels.find((c) => c.channel === row.value.room)
    if (!totals) return row
    return {
      ...row,
      badge: totals.decisions ? countLabel(totals.decisions, "decision") : totals.open + " open",
      subtitle: totals.blocked ? totals.blocked + " blocked · " + row.subtitle : row.subtitle,
    }
  })
}

function summaryRow(s: SetupReady, room: Room, summary: NonNullable<TaskPage["summary"]>, note: string): Row {
  const capacity = networkTaskCapacity(s, room.master)
  const remote = room.master && !room.master.endsWith("@" + s.node)
  return {
    id: "summary:" + room.name,
    searchValues: [],
    title: remote ? "Remote coordinator" : summary.open + " open · " + summary.blocked + " blocked",
    subtitle: room.master ? "Coordinator · " + person(room.master, s.node) : "No coordinator",
    badge: remote ? "" : summary.decisions ? countLabel(summary.decisions, "decision") : summary.total + " total",
    value: {},
    details: () => [
      "Channel · " + room.name,
      "Coordinator",
      room.master ?? "Not selected",
      note,
      "Membership does not grant access to files or tools.",
      ...(networkTaskGuide("appoint", s, room.name)
        ? ["M · " + (room.master ? "Change coordinator" : "Choose coordinator")]
        : []),
      ...(room.master ? ["U · Remove coordinator"] : []),
      ...(s.paused ? ["Paused · Cancel tasks here. Resume before approving or accepting work."] : []),
      ...(capacity ? ["", capacity] : []),
      "",
      "Assignments on this node · " + summary.total,
      "Open · " + summary.open,
      "Awaiting approval · " + summary.awaiting_approval,
      "Assigned · " + summary.assigned,
      "In progress · " + summary.in_progress,
      "Blocked · " + summary.blocked,
      "Ready for review · " + summary.submitted,
      "Accepted · " + summary.accepted,
      "Cancelled · " + summary.cancelled,
      "",
      "F filters the list. These totals cover every page.",
      "Only the latest eight reports are retained per assignment.",
    ],
  }
}

export const taskRowId = (id: string) => "assignment:" + id

function assignment(s: SetupReady, t: NetworkTask): Row {
  const status = networkTaskLabel(t.status)
  const { hidden, corrected, notice } = networkTaskReview(t, peerReview)
  const withheld = hidden && (t.status === "awaiting_approval" || t.status === "submitted")
  return {
    id: taskRowId(t.id),
    title: t.progress + "% · " + person(t.owner, s.node),
    subtitle:
      (withheld ? status + " · " : hidden ? "Hidden text · " : corrected ? "Correction · " : "") +
      (t.sensitive ? "Sensitive · " : "") +
      t.id.slice(0, 8) +
      " · " +
      date(t.updated),
    badge: withheld ? "Hidden text" : status,
    value: { untrusted: true, withheld },
    ...peerDetails(
      [
        status + " · " + t.progress + "% reported",
        ...(notice ? [notice] : []),
        "Channel · " + t.channel,
        "Owner",
        t.owner,
        "Coordinator",
        t.master,
        "Task ID",
        t.id,
        "Revision · " + t.revision,
        ...(t.reports_omitted ? ["Earlier reports omitted · " + t.reports_omitted] : []),
        "Created · " + date(t.created),
        "Updated · " + date(t.updated),
        ...(t.sensitive
          ? [t.approved !== null ? "Sensitive · Approved " + date(t.approved) : "Sensitive · Never approved"]
          : []),
        ...(t.accepted !== null ? ["Accepted · " + date(t.accepted)] : []),
        "",
        "Objective · Untrusted",
        { framed: t.objective },
        ...t.reports
          .slice()
          .reverse()
          .flatMap((r, i) => [
            "",
            (r.correction ? "Correction" : i ? "Earlier report" : "Latest report") +
              " · " +
              r.progress +
              "%" +
              (r.blocked ? " · Blocked" : ""),
            date(r.at),
            { framed: r.text },
          ]),
        "",
        "End of peer content · No permissions granted.",
      ],
      [
        t.id,
        t.master,
        t.owner,
        t.channel,
        status,
        t.status,
        t.progress + "%",
        date(t.created),
        date(t.updated),
        ...(t.sensitive ? ["sensitive"] : []),
        ...t.reports.flatMap((r) => [r.progress + "%", date(r.at), ...(r.blocked ? ["blocked"] : [])]),
      ],
    ),
  }
}

export function taskRows(s: SetupReady, room: Room, page: TaskPage): Row[] {
  if (!page.summary) return emptyPage(room.name, "Tasks unavailable", "R refreshes this channel.", page.error)
  const { note, short } = networkTaskAccess(s, room)
  const overview = summaryRow(s, room, page.summary, note)
  const remote = room.master && !room.master.endsWith("@" + s.node)
  if (!page.items.length)
    return [
      overview,
      ...emptyPage(
        room.name,
        remote ? "Review on the other node" : page.filter === "all" ? "No assignments" : "No matching tasks",
        remote || page.filter === "all" ? short : "Use F to change the filter.",
      ),
    ]
  return [overview, ...page.items.map((t) => assignment(s, t))]
}

export function taskActions(s: SetupReady, room: Room | undefined, page: TaskPage | undefined, row?: Row): Action[] {
  const actions = activityActions(page, row, "tasks")
  if (room && page?.summary && row) {
    const task = page.items.find((item) => taskRowId(item.id) === row.id)
    const hidden = task && networkTaskReview(task, peerReview).hidden
    const guide = (action: string, key: string) =>
      guidedAction(s, networkTaskGuide(action, s, room.name, task, hidden), key)
    if (row.id === "summary:" + room.name) actions.unshift(...guide("appoint", "m"), ...guide("clear-master", "u"))
    if (task) actions.unshift(...guide("approve-task", "v"), ...guide("accept-task", "v"), ...guide("cancel-task", "x"))
  }
  if (page)
    actions.push({ key: "f", local: "taskFilter", title: "Show " + filterName[nextFilter(page.filter)].toLowerCase() })
  return actions
}
