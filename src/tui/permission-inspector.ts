/** A permission snapshot stays fixed while the operator reads it. A subsequent
 * mutation must recheck the project, revision and selected entry separately. */
import { showFormatting } from "../core/display.js"
import {
  permissionEntryVisible,
  permissionRecovery,
  permissionRestrictionPath,
  permissionSnapshotKnown,
} from "../runtime/permission-review.js"
import { visibleTarget } from "../runtime/permission-store.js"
import { containsRedaction } from "../runtime/redaction.js"
import type { Fields } from "./backend.js"
import { date, object } from "./data.js"
import { permissionProject } from "./runtime-permissions.js"
import { clean, clusterStart, wrap } from "./text.js"

function visible(value: unknown, limit: number): value is string {
  return visibleTarget(value, limit) && clean(value) === value
}

const sections = ["history", "grants", "rules"] as const
type Section = (typeof sections)[number]
const labels = { history: "Decisions", grants: "Grants", rules: "Rules" }
const field = (value: unknown) => showFormatting(clean(value), true) || "Unknown"
const facts = (entry: Fields, section: Section) => {
  const d = object(entry.decision)
  const base = [
    "Agent · " + field(entry.agent_id ?? entry.agent),
    "Tool · " + field(entry.tool),
    "Scope · " + field(d.scope ?? entry.scope),
  ]
  if (section === "history") {
    const outcome =
      entry.status === "approved"
        ? d.kind === "once"
          ? "Approved once"
          : d.kind === "persistent"
            ? "Persistent approval"
            : d.kind === "session"
              ? "Session approval"
              : d.kind === "scope"
                ? "Scoped approval"
                : "Unverified approval"
        : entry.status === "denied"
          ? "Denied"
          : entry.status === "expired"
            ? "Expired"
            : entry.status === "cancelled"
              ? "Cancelled"
              : "Unknown decision"
    return [
      outcome,
      ...base,
      ...(d.scope !== undefined && d.scope !== entry.scope ? ["Requested · " + field(entry.scope)] : []),
      "Decided · " + date(d.at),
      "By · " + field(d.by),
      ...(d.expires_at !== undefined ? ["Ends · " + (d.expires_at === null ? "Session end" : date(d.expires_at))] : []),
      "Request ID · " + field(entry.id),
      ...(d.note ? ["Note · " + field(d.note)] : []),
    ]
  }
  if (section === "grants")
    return [
      entry.kind === "scope" ? "Scope grant" : entry.kind === "session" ? "Session grant" : "Unknown grant",
      ...base,
      "Ends · " + (entry.expires_at === null ? "Session end" : date(entry.expires_at)),
      "Created · " + date(entry.created_at),
      "Request ID · " + field(entry.request_id),
      "Grant ID · " + field(entry.id),
    ]
  const effect =
    entry.effect === "deny" ? "Deny" : entry.effect === "ask" ? "Ask" : entry.effect === "allow" ? "Allow" : "Unknown"
  const context =
    entry.effect !== "allow" || entry.origin === "operator"
      ? "All matching contexts"
      : entry.origin === "decision" && typeof entry.binding === "string" && /^[a-f0-9]{32}$/.test(entry.binding)
        ? "Approved context only"
        : "Inactive · unverified origin or context"
  return [
    effect + " rule",
    ...base,
    "Applies to · " + context,
    "Created · " + date(entry.created_at),
    "Rule ID · " + field(entry.id),
    ...(entry.note ? ["Note · " + field(entry.note)] : []),
  ]
}
export class PermissionInspector {
  section: Section = "history"
  query = ""
  editing?: string
  index = 0
  scroll = 0
  readonly recovery
  readonly warning: string[]
  readonly available: boolean
  private matches: Fields[] = []
  constructor(readonly policy: Fields) {
    this.available = permissionSnapshotKnown(policy)
    this.recovery = permissionRecovery(policy, visible)
    this.warning = [
      ...(this.recovery.message ? [this.recovery.message] : []),
      ...(policy.recording_issue === true
        ? ["A permission record or notification may be incomplete. Check project storage."]
        : []),
    ]
    this.select("history")
  }
  get current(): Fields | undefined {
    return this.matches[this.index]
  }
  get editable() {
    return (
      this.available &&
      !this.recovery.blocked &&
      typeof this.policy.policy_revision === "string" &&
      /^[a-f0-9]{64}$/.test(this.policy.policy_revision)
    )
  }
  get canRevoke() {
    return (
      this.editable &&
      this.section !== "history" &&
      !!this.current &&
      permissionEntryVisible(this.current, this.section === "grants", visible)
    )
  }
  get canSave() {
    return this.editable && this.recovery.pending
  }

  review(project: string, saving: boolean) {
    if (!(saving ? this.canSave : this.canRevoke)) return undefined
    const target = saving ? undefined : this.current
    const grant = this.section === "grants"
    let projectLine = permissionProject(project, 4096)
    if (!projectLine) {
      if (!saving && !grant && target?.effect !== "allow") return undefined
      const exact = permissionRestrictionPath(project, visible, showFormatting, containsRedaction)
      if (!exact) return undefined
      projectLine = "Project (JSON) · " + exact
    }
    const args: Fields = { action: saving ? "save_policy" : "revoke", expected_policy: this.policy.policy_revision }
    if (target) args.id = target.id
    const details: string[] = []
    if (target) details.push("Withdraw this entry", ...facts(target, this.section))
    for (const item of this.recovery.active)
      if (item.id !== target?.id) details.push("Save active restriction", ...facts(item, "rules"))
    for (const item of this.recovery.stored) details.push("Remove saved allow rule", ...facts(item, "rules"))
    const effect = saving
      ? "Keep these restrictions after restart. Grants and decisions stay unchanged."
      : grant
        ? "Withdraw this session grant. Other rules and grants can still allow access."
        : target?.effect === "allow"
          ? "Remove this allow rule. Other rules and grants can still allow access."
          : "Removing this rule can allow calls under another rule, grant or profile."
    return {
      args,
      word: saving ? "save" : "revoke",
      title: saving ? "Save policy" : grant ? "Revoke grant" : "Revoke rule",
      review: [
        projectLine,
        effect,
        ...(!saving && this.recovery.pending ? ["This also saves remaining active restrictions."] : []),
        "Review the quoted policy entries.",
      ],
      quotes: details,
    }
  }

  /** Validate the complete reviewed snapshot before sending a mutation.
   * Changes in decision history alone do not alter policy precedence. */
  matchesPolicy(latest: Fields): boolean {
    return (
      this.editable &&
      new PermissionInspector(latest).editable &&
      ["policy_revision", "rules", "grants", "unsaved_policy"].every(
        (key) => JSON.stringify(latest[key]) === JSON.stringify(this.policy[key]),
      )
    )
  }
  get title() {
    return (
      labels[this.section] +
      "  " +
      (this.matches.length ? this.index + 1 : 0) +
      "/" +
      this.matches.length +
      (this.query ? " · Filtered" : "")
    )
  }
  select(section: Section, query = "") {
    this.section = section
    this.query = query
    this.editing = undefined
    this.index = this.scroll = 0
    const list = this.available ? (this.policy[section] as Fields[]) : []
    const term = query.toLowerCase()
    this.matches = !term
      ? list
      : list.filter((item) => facts(item, section).some((line) => line.toLowerCase().includes(term)))
  }
  navigate(name: string, character: string, page: number, ctrl = false) {
    if (this.editing !== undefined) {
      if (name === "escape") this.editing = undefined
      else if (name === "return") this.select(this.section, this.editing.trim())
      else if (name === "backspace")
        this.editing = this.editing.slice(0, clusterStart(this.editing, this.editing.length))
      else if (ctrl && name === "u") this.editing = ""
      else if (!ctrl && character && this.editing.length + character.length <= 512)
        this.editing += showFormatting(clean(character))
      return
    }
    if (ctrl) return
    if (character === "/") this.editing = this.query
    else if (character === "1" || character === "2" || character === "3") this.select(sections[Number(character) - 1]!)
    else if (name === "left" || name === "right") {
      this.index = Math.max(0, Math.min(this.matches.length - 1, this.index + (name === "right" ? 1 : -1)))
      this.scroll = 0
    } else if (name === "home") this.scroll = 0
    else if (name === "end") this.scroll = 2000
    else
      this.scroll = Math.max(
        0,
        this.scroll +
          (name === "up" ? -1 : name === "down" ? 1 : name === "pageup" ? -page : name === "pagedown" ? page : 0),
      )
  }
  lines(width: number, room: number) {
    const lead = [...this.warning]
    if (!this.available) lead.push("Permission history and policy unavailable. Close and refresh the runtime.")
    else if (this.query) lead.push("Filter · " + field(this.query))
    if (this.available && !this.current)
      lead.push(
        this.query
          ? "No matches. Press / to edit the filter."
          : "No " + labels[this.section].toLowerCase() + " in this snapshot.",
      )
    const entry = this.current ? facts(this.current, this.section) : []
    if (entry.length && this.recovery.blocked) lead.push("Last loaded entry. Current access unverified.")
    const lines = wrap([...lead, ...entry], width, 2000, new Set(entry.map((_, i) => lead.length + i)), true)
    this.scroll = Math.max(0, Math.min(this.scroll, lines.length - room))
    return lines
  }
}
