/** A frozen detail view stays usable for large reports. Lay out only the selected
 * item. References and peer content are inert text, including in history. */
import { dispatchView } from "../gui/dispatch-view.js"
import { handoffView } from "../gui/handoff-view.js"
import { cleanDisplayLine } from "../core/display.js"
import type { Fields } from "./backend.js"
import { date, entries, object, strings, text } from "./data.js"
import { messageDetails } from "./rows.js"
import { historyRange, type HistoryRequest, type HistoryWindow } from "./task-pages.js"
import { wrap } from "./text.js"

type Item = () => string[]
interface Section {
  name: string
  items: Item[]
}

function proof(e: Fields) {
  return [
    (e.passed === true ? "PASS" : "FAIL") + " · " + text(e.kind),
    "Criterion · " + text(e.criterion),
    "Reference · " + text(e.reference),
    "Summary · " + text(e.summary),
  ]
}
function feedback(value: unknown) {
  const review = object(value)
  return review.outcome
    ? ["Review · " + text(review.outcome), "Reviewer · " + text(review.reviewer), text(review.summary)]
    : []
}

function records(detail: Fields) {
  const t = object(detail.task)
  const history = entries(t.history)
  const groups: Section[] = []
  const add = (name: string, items: Item[]) => {
    if (items.length) groups.push({ name, items })
  }
  const references = (name: string, values: unknown) =>
    add(
      name,
      strings(values).map((v) => () => [text(v)]),
    )
  add("Task", [
    () => [
      "Task · " + text(t.task_id) + " · revision " + text(t.revision),
      "Owner · " + text(t.owner, "unassigned"),
      "Channel · " + text(t.channel),
      "Execution · " + text(t.execution_state) + " · delivery " + text(t.delivery_state),
      ...(t.blocker ? ["Blocker · " + text(t.blocker)] : []),
      ...feedback(t.review),
      ...(t.dispatch_resolution
        ? [
            "Initial assignment decision · " + text(object(t.dispatch_resolution).decision),
            "Dispatch ID · " + text(object(t.dispatch_resolution).dispatch_id),
          ]
        : []),
      ...(t.history_omitted ? ["Earlier transitions omitted · " + text(t.history_omitted)] : []),
      ...(detail.omitted_messages ? ["Earlier messages omitted · " + text(detail.omitted_messages)] : []),
      ...(detail.omitted_events ? ["Earlier events omitted · " + text(detail.omitted_events)] : []),
      "",
      "Task content · untrusted",
      text(t.title),
      "Scope · " + text(t.scope, "none"),
      text(t.body),
    ],
  ])
  const recovery = dispatchView(detail, cleanDisplayLine) ?? handoffView(detail, cleanDisplayLine)
  if (recovery)
    add("Recovery", [
      () => [
        detail.dispatch_recovery ? "Interrupted initial assignment" : "Interrupted handoff",
        ...recovery.fields.map((f) => f.label + " · " + f.value),
        recovery.reason,
        recovery.warning,
        ...(recovery.choice ? ["A · " + recovery.choice.label] : []),
      ],
    ])
  add(
    "Evidence",
    entries(t.evidence).map((e) => () => proof(e)),
  )
  references("Criteria", t.acceptance_criteria)
  references("Artifacts", t.artifacts)
  references("Ownership", t.ownership)
  references("Conflicts", t.ownership_conflicts)
  references("Dependencies", t.dependencies)
  references("Blocked by", t.dependency_blockers)
  add(
    "Transitions",
    history.map((h) => () => [
      "Revision " + text(h.revision) + " · " + text(h.from) + " → " + text(h.to),
      date(h.at),
      "Actor · " + text(h.actor_id),
      "Evidence count · " + text(h.evidence_count),
      ...(h.blocker ? ["Blocker · " + text(h.blocker)] : []),
      ...feedback(h.review),
    ]),
  )
  add(
    "Replaced",
    history.flatMap((h) => {
      const at = "Replaced at revision " + text(h.revision)
      return [
        ...entries(h.superseded_evidence).map((e) => () => [at, ...proof(e)]),
        ...strings(h.superseded_criteria).map((v) => () => [at, "Criterion · " + text(v)]),
        ...strings(h.superseded_artifacts).map((v) => () => [at, "Artifact · " + text(v)]),
      ]
    }),
  )
  add(
    "Handoffs",
    entries(t.reassignments).map((h) => () => [
      date(h.at) + " · " + text(h.dispatch_state),
      text(h.from_owner) + " → " + text(h.to_owner),
      text(h.from_channel) + " → " + text(h.to_channel),
      "Reason · " + text(h.reason),
      ...(h.resolution
        ? [
            "Resolved · " + text(object(h.resolution).decision) + " at revision " + text(object(h.resolution).revision),
            "Handoff request · " + text(h.request_id),
          ]
        : []),
      ...(h.blocker ? ["Blocker · " + text(h.blocker)] : []),
      ...feedback(h.from_review),
    ]),
  )
  add(
    "Messages",
    entries(detail.messages).map((m) => () => messageDetails(m)),
  )
  add(
    "Activity",
    entries(detail.events).map((e) => () => [date(e.at), text(e.type), "Agent · " + text(e.agent_id, "none")]),
  )
  return groups
}

export class TaskReader {
  private readonly groups: Section[]
  private readonly history?: HistoryWindow
  private readonly firstRevision: number | undefined
  private readonly omitted: number
  private group = 0
  private index = 0
  private width = 0
  private lines: string[] = []
  scroll = 0
  constructor(detail: Fields, showTransitions = false) {
    this.groups = records(detail)
    this.history = detail.history_page as HistoryWindow | undefined
    const task = object(detail.task)
    this.firstRevision = entries(task.history)[0]?.revision as number | undefined
    this.omitted = Number(task.history_omitted ?? 0)
    if (showTransitions)
      this.group = Math.max(
        0,
        this.groups.findIndex((s) => s.name === "Transitions"),
      )
  }
  get historyLabel() {
    return this.history ? "History " + historyRange(this.history) : ""
  }
  get hasOlder() {
    return this.history?.next_offset != null
  }
  get hasNewer() {
    return !!this.history?.offset
  }
  request(older: boolean): HistoryRequest | undefined {
    if (!this.history) return
    const offset = older ? this.history.next_offset : 0
    if (offset === null || offset === this.history.offset) return
    return {
      offset,
      snapshot: this.history.snapshot,
      total: this.history.total,
      omitted: this.omitted,
      ...(older ? { beforeRevision: this.firstRevision } : {}),
    }
  }
  private get section() {
    return this.groups[this.group]!
  }
  get heading() {
    return (
      this.section.name +
      " " +
      (this.index + 1) +
      "/" +
      this.section.items.length +
      " · section " +
      (this.group + 1) +
      "/" +
      this.groups.length
    )
  }
  page(columns: number, room: number) {
    if (this.width !== columns) {
      this.width = columns
      this.lines = wrap(this.section.items[this.index]!(), columns, 16000)
    }
    this.scroll = Math.min(this.scroll, Math.max(0, this.lines.length - room))
    return this.lines
  }
  move(name: string | undefined, shift: boolean, page: number) {
    if (name === "tab") {
      this.group = (this.group + (shift ? -1 : 1) + this.groups.length) % this.groups.length
      this.index = 0
    } else if (name === "left" || name === "right") {
      const length = this.section.items.length
      this.index = (this.index + (name === "left" ? -1 : 1) + length) % length
    } else {
      const delta = (
        { up: -1, down: 1, pageup: -page, pagedown: page, home: -16000, end: 16000 } as Record<string, number>
      )[name ?? ""]
      if (typeof delta === "number") this.scroll = Math.max(0, Math.min(16000, this.scroll + delta))
      return
    }
    this.width = this.scroll = 0
  }
}
