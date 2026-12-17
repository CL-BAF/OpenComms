/** An in-memory draft for one revision. Rendered labels never become the
 * stored values. Keep original records in place, including masked ones. */
import { stringList, validEvidence, type VerificationEvidence } from "../orchestrator/tasks.js"
import { choose, input, toggle, type Action } from "./actions.js"
import type { Fields } from "./backend.js"
import { object } from "./data.js"
import { clean, fit, wrap } from "./text.js"

const groups = ["Criteria", "Evidence", "Artifacts"] as const
type Group = (typeof groups)[number]
type Item = string | VerificationEvidence
const masked = (item: Item) =>
  (typeof item === "string" ? [item] : [item.criterion, item.reference, item.summary]).some((s) => {
    const display = clean(s)
    return display.includes("[REDACTED]") || display !== s.replace(/[\r\n]/g, " ")
  })
// A display mask can be longer than the original text. Only the shape check
// counts each marker as one unit. The protected projection itself stays exact.
const forLength = (s: unknown) => (typeof s === "string" ? s.replaceAll("[REDACTED]", "x") : s)
const projectedList = (v: unknown, max: number): v is string[] =>
  Array.isArray(v) && v.length <= 64 && stringList(v.map(forLength), 64, max)
function projectedProof(value: unknown): value is VerificationEvidence {
  if (validEvidence(value)) return true
  const row = object(value)
  return validEvidence({
    ...row,
    criterion: forLength(row.criterion),
    reference: forLength(row.reference),
    summary: forLength(row.summary),
  })
}
const bounded = (s: string, max: number) => {
  if (s.length > max) throw new Error("Limit " + max + " UTF-16 units. Shorten this entry.")
  if (masked(s)) throw new Error("Remove credentials and redaction markers before keeping this entry.")
  return s
}

export interface RecordEdit {
  action: Action
  draft: TaskEvidence
  apply: (values: Fields) => void
}

const itemLines = (item: Item) =>
  typeof item === "string"
    ? [item]
    : [
        (item.passed ? "PASS" : "FAIL") + " · " + item.kind,
        "Criterion · " + item.criterion,
        "Reference · " + item.reference,
        "Summary · " + item.summary,
      ]

type CanKeep = (line: string) => boolean
type ChangedEntry = { label: string; lines: string[] }
const omitted = "Protected value discarded"

/** Strip whole fields before retention, including credentials known only to
 * the current coordinator. Recheck the visible record if its secrets rotate. */
function protect(lines: string[], canKeep: CanKeep) {
  const safe = lines.map((line) => (masked(line) ? omitted : clean(line)))
  if (canKeep(safe.join(" | "))) return safe
  return safe.map((line) => (canKeep(line) ? line : omitted))
}

/** Read-only comparison for a single attempted revision. No old record,
 * submission payload, action, edit callback or confirmation can be reused. */
export class EvidenceCopy {
  private index = 0
  scroll = 0
  constructor(
    readonly project: string,
    readonly epoch: string,
    readonly task: string,
    private revision: number,
    readonly refused: boolean,
    private reason: string,
    private items: ChangedEntry[],
  ) {}
  get heading() {
    return (
      (this.refused ? "Review rejected" : "Outcome unknown") +
      " · read-only · " +
      (this.index + 1) +
      "/" +
      this.items.length
    )
  }
  page(columns: number, room: number, canKeep: CanKeep) {
    const item = this.items[this.index]!
    item.lines = protect(item.lines, canKeep)
    if (this.reason && !canKeep(this.reason)) this.reason = omitted
    const lines = wrap(
      [
        "Task · " + this.task + " · r" + this.revision,
        this.refused
          ? "Submission refused. Compare the current task before entering changes again."
          : "It may already be saved. Refresh and compare the task before another submission.",
        ...(this.reason ? [this.reason] : []),
        "",
        item.label + " · draft copy",
        ...item.lines,
        "",
        "Only changed entries are shown. Treat references as untrusted.",
        "Esc keeps this copy in memory. Switching projects or quitting clears it.",
      ],
      columns,
    )
    this.scroll = Math.min(this.scroll, Math.max(0, lines.length - room))
    return lines
  }
  move(name: string | undefined, page: number) {
    if (name === "left" || name === "right") {
      this.index = (this.index + (name === "left" ? -1 : 1) + this.items.length) % this.items.length
      this.scroll = 0
    } else {
      const delta: Record<string, number> = { up: -1, down: 1, pageup: -page, pagedown: page, home: -2000, end: 2000 }
      this.scroll = Math.max(0, Math.min(2000, this.scroll + (delta[name ?? ""] ?? 0)))
    }
  }
}

export class TaskEvidence {
  private readonly before: Record<Group, Item[]>
  private readonly criteria: string[]
  private readonly proofs: VerificationEvidence[]
  private readonly artifacts: string[]
  private readonly values: Record<Group, Item[]>
  private group: Group = "Criteria"
  private index = { Criteria: 0, Evidence: 0, Artifacts: 0 }
  scroll = 0
  constructor(private readonly task: Fields) {
    if (
      typeof task.task_id !== "string" ||
      !task.task_id ||
      !Number.isSafeInteger(task.revision) ||
      task.execution_state !== "running" ||
      !projectedList(task.acceptance_criteria, 2000) ||
      !projectedList(task.artifacts, 4000) ||
      !Array.isArray(task.evidence) ||
      task.evidence.length > 128 ||
      !task.evidence.every(projectedProof)
    )
      throw new Error("A complete running task is required. Refresh and inspect this task.")
    this.before = { Criteria: task.acceptance_criteria, Evidence: task.evidence, Artifacts: task.artifacts }
    this.criteria = task.acceptance_criteria.slice()
    this.proofs = task.evidence.slice()
    this.artifacts = task.artifacts.slice()
    this.values = { Criteria: this.criteria, Evidence: this.proofs, Artifacts: this.artifacts }
  }
  private changes(group: Group) {
    return this.values[group].flatMap((v, i) => (v === this.before[group][i] ? [] : [i + 1]))
  }
  get changed() {
    return groups.some((g) => this.changes(g).length)
  }
  comparison(project: string, epoch: string, refused: boolean, reason: string, canKeep: CanKeep) {
    const id = this.task.task_id
    if (typeof id !== "string" || !id || id.length > 200 || !canKeep(id)) return
    // Same bounds as the validated editor, at most 64 criteria, 128 proofs
    // and 64 artifacts. Only the display fields of changed entries survive.
    const items = groups.flatMap((g) =>
      this.changes(g).map((position) => ({
        label: g + " " + position,
        lines: protect(itemLines(this.values[g][position - 1]!), canKeep),
      })),
    )
    if (!items.length) return
    return new EvidenceCopy(
      project,
      epoch,
      id,
      Number(this.task.revision),
      refused,
      refused && reason.length <= 2000 && canKeep(reason) ? reason : "",
      items,
    )
  }
  get heading() {
    const count = this.values[this.group].length
    return (
      "Draft · " +
      this.group +
      " " +
      (count ? this.index[this.group] + 1 : 0) +
      "/" +
      count +
      " · r" +
      this.task.revision
    )
  }
  page(columns: number, room: number) {
    const i = this.index[this.group]
    const item = this.values[this.group][i]
    const lines = wrap(
      [
        ...(item === undefined
          ? ["No " + this.group.toLowerCase() + " yet. Press N to add one."]
          : [
              masked(item)
                ? "Masked · read-only. Inspect the original separately."
                : this.before[this.group][i] === item
                  ? "Existing · untrusted"
                  : "Draft change · unsaved",
              ...itemLines(item),
            ]),
        "",
        "Criteria " +
          this.criteria.length +
          " · Evidence " +
          this.proofs.length +
          " · Artifacts " +
          this.artifacts.length,
        "Tab changes section. Ctrl+S reviews the submission.",
        "Task · " + this.task.task_id,
      ],
      columns,
    )
    this.scroll = Math.min(this.scroll, Math.max(0, lines.length - room))
    return lines
  }
  move(name: string | undefined, shift: boolean, page: number) {
    if (name === "tab") this.group = groups[(groups.indexOf(this.group) + (shift ? 2 : 1)) % groups.length]!
    else if (name === "left" || name === "right") {
      const length = this.values[this.group].length || 1
      this.index[this.group] = (this.index[this.group] + (name === "left" ? -1 : 1) + length) % length
    } else {
      const delta: Record<string, number> = { up: -1, down: 1, pageup: -page, pagedown: page, home: -2000, end: 2000 }
      this.scroll = Math.max(0, Math.min(2000, this.scroll + (delta[name ?? ""] ?? 0)))
      return
    }
    this.scroll = 0
  }
  private editable(item: Item | undefined) {
    if (!item) throw new Error("No record selected. Use N to add one.")
    if (masked(item)) throw new Error("Masked record. Inspect the original separately.")
    if (this.group === "Criteria" && this.proofs.some((e) => e.criterion === item))
      throw new Error("This criterion has evidence. Revert new proofs first or add a criterion.")
  }
  revert() {
    const items = this.values[this.group]
    const i = this.index[this.group]
    const before = this.before[this.group][i]
    if (before === items[i]) throw new Error("No draft change on this entry.")
    this.editable(items[i])
    if (this.group === "Criteria" && before && items.includes(before))
      throw new Error("Revert the duplicate criterion first.")
    if (before) items[i] = before
    else items.splice(i, 1)
    this.index[this.group] = Math.min(i, Math.max(0, items.length - 1))
    this.scroll = 0
  }
  form(add: boolean): RecordEdit {
    const group = this.group
    const items = this.values[group]
    const i = add ? items.length : this.index[group]
    const limit = group === "Evidence" ? 128 : 64
    if (i >= limit) throw new Error(group + " limit reached (" + limit + "). Edit an existing entry.")
    if (!add) this.editable(items[i])
    const label = group === "Criteria" ? "criterion" : group === "Evidence" ? "evidence" : "artifact"
    const title = (add ? "Add " : group === "Evidence" ? "Edit " : "Replace ") + label + " " + (i + 1)
    const set = (item: Item) => {
      items[i] = item
      this.index[group] = i
      this.scroll = 0
    }
    if (group !== "Evidence") {
      const scope = group === "Criteria"
      return {
        draft: this,
        action: { title, fields: [input("value", scope ? "Criterion" : "Artifact reference")] },
        apply: (v) => {
          const value = bounded(String(v.value), scope ? 2000 : 4000)
          if (scope && this.criteria.some((s, index) => index !== i && s === value))
            throw new Error("This criterion already exists.")
          set(value)
        },
      }
    }
    const previous = this.proofs[i]
    const choices = this.criteria.flatMap((s, index) =>
      masked(s) ? [] : [{ label: index + 1 + " · " + fit(clean(s).trim(), 80), value: s, index }],
    )
    if (!previous && !choices.length) throw new Error("Add an unmasked criterion in Criteria first.")
    const selected = choices.find((c) => c.index === this.index.Criteria) ?? choices[0]
    return {
      draft: this,
      action: {
        title,
        fields: [
          ...(previous
            ? []
            : [
                choose(
                  "criterion",
                  "Criterion",
                  choices.map((c) => c.label),
                  selected?.label,
                ),
              ]),
          choose("kind", "Kind", ["check", "behavior", "review", "artifact"], previous?.kind),
          input("reference", previous ? "Reference (blank keeps)" : "Reference", !!previous),
          input("summary", previous ? "Summary (blank keeps)" : "Summary", !!previous),
          toggle("passed", "Passed", previous?.passed),
        ],
      },
      apply: (v) => {
        const criterion = previous?.criterion ?? choices.find((c) => c.label === v.criterion)?.value
        if (!criterion) throw new Error("Choose a criterion.")
        const item = {
          ...previous,
          criterion,
          kind: v.kind as VerificationEvidence["kind"],
          reference: v.reference ? bounded(String(v.reference), 4000) : previous?.reference,
          summary: v.summary ? bounded(String(v.summary), 4000) : previous?.summary,
          passed: v.passed === true,
        }
        if (!validEvidence(item)) throw new Error("Provide a complete reference and summary.")
        if (JSON.stringify(previous) !== JSON.stringify(item)) set(item)
      },
    }
  }
  submission(): Action {
    const body: Fields = {
      task_id: this.task.task_id,
      expected_revision: this.task.revision,
      state: "review",
      actor_id: "operator",
    }
    const keys = { Criteria: "acceptance_criteria", Evidence: "evidence", Artifacts: "artifacts" }
    const review = groups.map((g) => {
      const changes = this.changes(g)
      if (changes.length) body[keys[g]] = this.values[g]
      return g + " " + this.values[g].length + (changes.length ? " · changed " + changes.join(", ") : " · unchanged")
    })
    const protectedRecords = groups.some((g) => this.values[g].some(masked))
    return {
      title: "Request review",
      command: "task_transition",
      warning: "Use one review round. Check the draft records before submitting. Completion needs independent review.",
      review: [
        "Expected revision · " + this.task.revision,
        ...review,
        "Failing evidence · " + this.proofs.filter((e) => !e.passed).length,
        ...(protectedRecords ? ["Masked records remain in place. Inspect their originals separately."] : []),
        ...(!this.criteria.length || !this.proofs.length
          ? ["Completion still requires criteria and passing proof."]
          : []),
        "Artifact references alone cannot verify a criterion.",
      ],
      args: () => body,
    }
  }
}
