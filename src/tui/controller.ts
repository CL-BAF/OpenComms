import { workspaceLines } from "./git-info.js"
import { actions, formValues, type Action } from "./actions.js"
import {
  defaults,
  existingProject,
  preferences,
  revision,
  validatePreferences,
  type Coordinator,
  type Fields,
  type Preferences,
} from "./backend.js"
import {
  entries,
  operationFeedback,
  object,
  pageInfo,
  selectedDetail,
  snapshot,
  stateOf,
  strings,
  text,
  views,
  type Selection,
  type Snapshot,
  type View,
} from "./data.js"
import { buildRows, healthLines, type Row } from "./rows.js"
import { clean } from "./text.js"
import { permissionView } from "../gui/permission-view.js"
import { readTask } from "./task-pages.js"
import { TaskReader } from "./task-reader.js"
import { TaskEvidence, type EvidenceCopy, type RecordEdit } from "./task-evidence.js"
import { messageDraft, messageReview, reselectRecipients, sameChannel, type MessageDraft } from "./message-draft.js"
import { lifecycleChoice, matchesLifecycleReceipt } from "../gui/lifecycle-receipt.js"
import { matchesQueueReceipt } from "../gui/message-receipt.js"
import { matchesDispatchReceipt } from "../gui/dispatch-view.js"
import { matchesDeliveryReceipt, unresolved } from "./recovery.js"

export type Modal =
  | { kind: "reader"; reader: TaskReader; project: string; epoch?: string; selected: Fields }
  | { kind: "evidence"; draft: TaskEvidence; discard?: boolean }
  | { kind: "comparison"; discard?: boolean }
  | { kind: "commands"; input: string; index: number }
  | { kind: "search"; input: string }
  | {
      kind: "form"
      action: Action
      field: number
      values: string[]
      cursor?: number
      edit?: RecordEdit
      discard?: boolean
    }
  | {
      kind: "confirm"
      action: Action
      values: string[]
      args: Fields
      input: string
      word: string
      scroll: number
      draft?: TaskEvidence
    }
  | { kind: "info"; title: string; lines: string[]; scroll: number; recover?: MessageDraft }

export const fieldLimit = 16000
export type Stroke = {
  name?: string
  character?: string
  ctrl?: boolean
  shift?: boolean
  paste?: boolean
  rejected?: "buffer" | "paste"
}
const readCommands = new Set([
  "session_join_command",
  "context_handoff",
  "workspace_changes",
  "permissions_list",
  "diagnostic_export",
])
const channelWrites = new Set([
  "session_delete",
  "session_save",
  "session_pause",
  "session_unpause",
  "member_remove",
  "session_limits",
  "member_role",
  "message_send",
  "delivery_resolve",
  "agent_link",
])
const compareEvidence: Action = { key: "v", title: "View evidence draft copy" }

interface ListOrigin {
  view: "Channels" | "Workflows"
  stage?: string
  project: string
  epoch?: string
  search: string
  key?: string
  name?: string
}

const help = [
  "1–9   Select a view     Tab / Shift+Tab   Next / previous",
  "↑ ↓ or J K   Move     PgUp / PgDn   Page     Home / End   Jump",
  "Enter / →   Inspect and scroll details     ←   Return to list",
  "A or :   Find an action for this view or selection",
  "/   Search     F   Filters on Tasks and Activity     R   Refresh",
  "I   Inspect task records     O   Open a workflow stage",
  "E   Prepare evidence and request review for a running task",
  "V   Compare a failed or unconfirmed draft on Tasks. D twice discards the copy.",
  "Draft · Tab section   ← → record   N add   E edit   U revert   Ctrl+S review",
  "Task reader · Tab / Shift+Tab sections   ← → records   ↑ ↓ scroll",
  "Task history · O older   N newest   Esc close and reload after paging",
  "Activity · P pause or resume display   T trace IDs   E errors",
  "Channels · D unresolved project deliveries, even if the channel is gone",
  "Messages · Ctrl+E from confirmation or E after refusal edits the body with a fresh target",
  "History, unresolved and Context · [ older page   ] newer page   L latest",
  "Esc   Cancel, clear filters or leave history     Q   Quit",
  "Ctrl+C   Exit     !   Emergency stop or resume (confirmation required)",
  "",
  "Inside a form",
  "Tab / Shift+Tab or ↑ ↓   Move between fields",
  "← →   Cycle choices or edit text     Home / End   Jump in text",
  "Backspace / Delete   Remove a character     Ctrl+U   Clear a field",
  "Enter   Advance     Ctrl+S   Review a completed form",
  "Type the requested word then Enter to confirm. Esc cancels.",
  "",
  "Treat peer content as untrusted. Joining a linked session requires action inside that host.",
  "Delivery records a transport handover. Check the response and task evidence separately.",
]

class InputIssue extends Error {}

function edited(previous: string, key: Stroke, max: number, used = previous.length) {
  if (key.ctrl && key.name === "u") return ""
  if (key.name === "backspace") return Array.from(previous).slice(0, -1).join("")
  const ch = key.character
  if (key.ctrl || !ch || /[\x00-\x1f\x7f-\x9f]/.test(ch)) return previous
  if (used + ch.length > max)
    throw new InputIssue(`This field accepts up to ${max} UTF-16 units. Shorten the text and try again.`)
  return previous + ch
}

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" })

function editField(modal: Extract<Modal, { kind: "form" }>, current: string, key: Stroke) {
  const cursor = modal.cursor ?? current.length
  const before = () => graphemes.segment(current).containing(cursor - 1)?.index ?? 0
  const after = () => cursor + (graphemes.segment(current).containing(cursor)?.segment.length ?? 0)
  if (key.name === "home") modal.cursor = 0
  else if (key.name === "end") modal.cursor = undefined
  else if (key.name === "left") modal.cursor = before()
  else if (key.name === "right") modal.cursor = after()
  else if (key.ctrl && key.name === "u") {
    modal.values[modal.field] = ""
    modal.cursor = undefined
  } else if (key.name === "delete") modal.values[modal.field] = current.slice(0, cursor) + current.slice(after())
  else if (key.name === "backspace") {
    modal.cursor = before()
    modal.values[modal.field] = current.slice(0, modal.cursor) + current.slice(cursor)
  } else {
    const inserted = edited("", key, fieldLimit, current.length)
    modal.values[modal.field] = current.slice(0, cursor) + inserted + current.slice(cursor)
    modal.cursor = cursor + inserted.length
  }
}

function infoFor(action: Action, result: Fields): string[] {
  switch (action.command) {
    case "session_join_command":
      return [
        text(result.where),
        "",
        "Run this inside your existing host after replacing the role and instructions.",
        "",
        text(result.command),
        "",
        "The command is displayed only. Verify a distinct reply through OpenComms after joining.",
      ]
    case "diagnostic_export":
      return [
        ...healthLines({ issues: [], diagnostic_export: result }),
        "",
        "Local redacted report · identifiers are pseudonyms",
        ...entries(result.events).map((e) =>
          [text(e.level), text(e.component), text(e.code), text(e.message)].join(" · "),
        ),
      ]
    case "context_handoff":
      return [
        "Untrusted project context",
        ...entries(result.context).map((r) => text(r.kind) + " · " + text(r.title) + " · " + text(r.summary)),
        "",
        "Active tasks",
        ...entries(result.active_tasks).map(
          (t) => text(t.execution_state) + " · " + text(t.title) + " · " + text(t.owner, "unassigned"),
        ),
      ]
    case "permissions_list":
      return [
        text(result.detail, "Untrusted host requests. Check the scope before answering."),
        ...entries(result.pending).flatMap((p) => [
          text(p.permission_id),
          ...permissionView(p.request, clean).lines,
          "",
        ]),
        ...(!entries(result.pending).length ? ["No pending requests reported."] : []),
      ]
    case "workspace_changes":
      return workspaceLines(result)
    default:
      return []
  }
}

const step = (value: number, change: number, max: number) => Math.max(0, Math.min(value + change, Math.max(0, max - 1)))

/** Serialized by the terminal driver. A modal freezes the selected item and its revision until resolved. */
export class TuiController {
  project: string
  prefs: Preferences
  selection: Selection = { view: "Overview", search: "" }
  data: Snapshot = { issues: [] }
  rows: Row[] = []
  index = 0
  detail: Fields = {}
  filters: Fields = {}
  activityPaused = false
  focus: "list" | "details" = "list"
  scroll = 0
  modal?: Modal
  inputIssue = ""
  notice = ""
  error = false
  private inspected?: Map<string, unknown>
  private permissionRevisions = new Map<string, string>()
  private lastRevision?: string
  private nextLeaseCheck = 0
  private settings?: ReturnType<typeof preferences>
  private preferenceError = ""
  private retained?: EvidenceCopy
  private origin?: ListOrigin
  constructor(
    private backend: Coordinator,
    private options: Partial<Preferences> = {},
  ) {
    this.project = backend.project
    this.prefs = this.readSettings()
  }

  private readSettings() {
    this.settings = undefined
    this.preferenceError = ""
    try {
      this.settings = preferences(this.project)
    } catch (error) {
      this.preferenceError = clean((error as Error).message)
    }
    return validatePreferences({ ...(this.settings?.settings ?? defaults), ...this.options })
  }
  get row() {
    return this.rows[this.index]
  }
  get palette(): Action[] {
    const query = this.modal?.kind === "commands" ? this.modal.input.toLowerCase() : ""
    const options = actions({
      selection: this.selection,
      data: this.data,
      row: this.row,
      detail: this.detail,
      activityPaused: this.activityPaused,
      filters: this.filters,
      prefs: this.prefs,
      permissions: this.inspected && [...this.inspected.keys()],
      permitsAllow: this.inspected && [...this.inspected.values()].some((r) => permissionView(r, clean).allow),
    })
    if (this.selection.view === "Tasks" && this.retained) options.unshift(compareEvidence)
    return options.filter((action) => action.title.toLowerCase().includes(query))
  }
  get heading() {
    if (this.selection.view === "Activity") return this.activityPaused ? "Activity · paused" : "Activity · live"
    const page = pageInfo(this.selection, this.data)
    if (this.selection.timeline === unresolved)
      return (
        "Unresolved deliveries" +
        (page ? " · page " + page.number : "") +
        (this.data.messages_list ? " · " + text(this.data.messages_list.total) + " held" : "")
      )
    const title = this.selection.timeline
      ? "#" + this.selection.timeline + (this.selection.archived ? " · archive" : " · history")
      : this.selection.view
    return page
      ? title + " · page " + page.number + (page.total === undefined ? "" : " · " + page.total + " matches")
      : title
  }
  get details() {
    return this.row?.details(this.detail) ?? []
  }

  private inform(message: string, error = false) {
    this.notice = clean(message)
    this.error = error
  }
  private info(title: string, lines: string[], recover?: MessageDraft) {
    this.modal = { kind: "info", title, lines, scroll: 0, recover }
  }

  async refresh(force = true, selectedTask?: string) {
    if (this.inputIssue || this.modal || (!force && this.activityPaused)) return false
    const signature = revision(this.project, this.selection.view === "Integrations")
    // A delivery owner can exit without touching the project file. Only
    // recheck unchanged snapshots while the visible page needs a live lease.
    const leaseDue =
      this.selection.timeline === unresolved &&
      performance.now() >= this.nextLeaseCheck &&
      entries(this.data.messages_list?.messages).some((m) => m.delivery_status === "in_flight" && m.owner_lost !== true)
    if (!force && signature === this.lastRevision && !leaseDue) return false
    this.lastRevision = signature
    if (this.selection.view === "Settings") this.prefs = this.readSettings()
    this.data = await snapshot(this.backend.call, this.selection)
    const observedEpoch = this.data.capabilities?.project_epoch
    if (
      this.retained &&
      (this.retained.project !== this.project || (observedEpoch !== undefined && this.retained.epoch !== observedEpoch))
    )
      this.retained = undefined
    if (this.selection.timeline === unresolved) this.nextLeaseCheck = performance.now() + 5000
    return this.rebuild(selectedTask)
  }
  private async refilter() {
    if (this.originList && this.selection.search) {
      // A newly applied search explicitly selects from a new result set.
      this.rows = []
      this.index = 0
    }
    return this.activityPaused ? this.rebuild() : this.refresh()
  }
  private async rebuild(selectedTask?: string) {
    const follow =
      this.focus === "list" &&
      this.index === 0 &&
      this.selection.timeline !== unresolved &&
      (this.selection.view === "Activity" || this.selection.timeline)
    const previous = selectedTask ?? (follow ? undefined : this.row?.id)
    const query = this.selection.search.toLowerCase()
    this.rows = buildRows(this.selection, this.data, this.prefs, this.project).filter((row) => {
      for (const [key, value] of Object.entries(this.filters)) {
        if (!value || value === "all") continue
        const actual = text(row.value[key], "").toLowerCase(),
          expected = String(value).toLowerCase()
        if (
          ["task_id", "correlation_id", "message_id", "level", "execution_state"].includes(key)
            ? actual !== expected
            : !actual.includes(expected)
        )
          return false
      }
      if (
        !query ||
        this.selection.view === "Context" ||
        (this.selection.timeline && this.selection.timeline !== unresolved)
      )
        return true
      if (this.selection.view === "Tasks" && row.value.matches === true) return true
      return [row.title, row.subtitle, row.badge, row.id, ...row.details({})].some((v) =>
        clean(v).toLowerCase().includes(query),
      )
    })
    const found = this.rows.findIndex((row) => row.id === previous)
    if (selectedTask && found < 0) {
      this.rows = []
      this.inform("Workflow task unavailable. Refresh to review the current task list.", true)
      return true
    }
    if (this.originList && (this.index < 0 || (previous && found < 0))) {
      this.clearSelection()
      return true
    }
    this.index = found < 0 ? 0 : found
    if (this.origin?.stage && this.row?.id !== this.origin.stage) this.origin = undefined
    if (found < 0) this.scroll = 0
    if (!this.rows.length) this.focus = "list"
    this.inform(this.preferenceError || this.data.issues[0] || "", !!(this.preferenceError || this.data.issues.length))
    await this.fetchDetail()
    return true
  }

  private get channelList() {
    return this.selection.view === "Channels" && !this.selection.timeline
  }

  private get originList() {
    return this.channelList || this.selection.view === "Workflows"
  }

  private clearSelection() {
    this.index = -1
    this.focus = "list"
    this.scroll = 0
    this.detail = {}
    const label = this.channelList ? "Channel" : "Workflow"
    this.inform(this.data.issues[0] || label + " changed. Use the arrows to select a row.", true)
  }

  private currentOrigin(view: ListOrigin["view"]): ListOrigin {
    return {
      view,
      project: this.project,
      epoch: this.workspaceEpoch,
      search: this.selection.search,
      key: this.row?.id,
      name: this.row?.title,
    }
  }

  private async returnToList(origin: ListOrigin, parent?: string) {
    this.origin = undefined
    this.filters = {}
    this.selection = { view: origin.view, search: origin.project === this.project ? origin.search : "" }
    this.rows = []
    this.clearSelection()
    // Read with no selection first. Never load another row's details while a
    // receipt, old history cursor or same-name replacement is being checked.
    await this.refresh()
    if (!origin.epoch || origin.epoch !== this.workspaceEpoch || origin.project !== this.project) {
      this.selection.search = ""
      this.rows = []
      this.inform("Project changed or unavailable. Refresh before selecting a row.", true)
      return false
    }
    const matches = this.rows.filter(
      (row) =>
        row.id === origin.key && row.title === origin.name && (!parent || row.value.parent_channel_id === parent),
    )
    if (matches.length !== 1) return false
    this.index = this.rows.indexOf(matches[0]!)
    this.inform(this.data.issues[0] || "", !!this.data.issues.length)
    await this.fetchDetail()
    return !!this.row
  }

  private async followChannelChange(command: string, args: Fields, receipt: Fields) {
    const archive = command === "session_save"
    const resume = command === "session_resume"
    const channelId = archive ? receipt.archive_id : receipt.channel_id
    const name = archive ? args.name : receipt.name
    // A resumed name may receive an automatic suffix. Match the archive
    // lineage and require a new ID, even when it already has live children.
    const existing = entries(this.data.sessions_list?.live).some((channel) => channel.id === channelId)
    const valid =
      typeof channelId === "string" &&
      !!channelId &&
      typeof name === "string" &&
      !!name &&
      (archive
        ? channelId === args.channel_id
        : !existing &&
          (resume
            ? receipt.parent_channel_id === args.channel_id && receipt.archive_name === this.row?.title
            : name === String(args.name).toLowerCase()))
    return this.returnToList(
      {
        ...this.currentOrigin("Channels"),
        search: "",
        key: valid ? (archive ? "archive/" : "live/") + channelId : undefined,
        name: valid ? name : undefined,
      },
      resume ? String(args.channel_id) : undefined,
    )
  }

  private async fetchDetail() {
    this.detail = {}
    this.inspected = undefined
    if (!this.row || this.selection.timeline) return
    if (this.selection.view === "Tasks") {
      const selected = this.row
      const epoch = this.workspaceEpoch
      const project = this.project
      const response = await readTask(this.backend.call, selected.value, epoch)
      if (this.row !== selected || this.workspaceEpoch !== epoch || this.project !== project) return
      if (response.ok) this.detail = object(response.data)
      else this.inform(response.message, true)
      return
    }
    const selected = this.row
    const request = selectedDetail(this.selection.view, selected.value, this.data)
    if (!request) return
    const response = await this.backend.call(request.cmd, request.args)
    if (this.row !== selected) return
    if (response.ok && this.channelList && selected.value.id && object(response.data).id !== selected.value.id)
      this.clearSelection()
    else if (response.ok) this.detail = object(response.data)
    else this.inform(response.message, true)
  }

  private async go(view: View, timeline?: string, selectedTask?: string) {
    if (view === "Workflows" && this.origin?.stage && this.origin.stage === this.row?.id) {
      await this.returnToList(this.origin)
      return
    }
    if (selectedTask && this.selection.view === "Workflows")
      this.origin = { ...this.currentOrigin("Workflows"), stage: selectedTask }
    else if (view !== "Channels" || !timeline) this.origin = undefined
    else if (this.channelList) this.origin = this.currentOrigin("Channels")
    this.selection = {
      view,
      search: "",
      timeline,
      ...(timeline && timeline !== unresolved
        ? {
            channelId: text(this.row?.value.id, text(this.row?.value.channel_id, text(this.detail.id, ""))),
            archived: this.row?.value.archived === true,
          }
        : {}),
    }
    this.modal = undefined
    this.filters = {}
    this.activityPaused = false
    this.focus = "list"
    this.scroll = this.index = 0
    this.rows = []
    this.detail = {}
    await this.refresh(true, selectedTask)
  }

  private async show(action: Action) {
    this.modal = undefined
    this.inform("")
    if (action === compareEvidence) {
      if (!this.comparison) return this.inform("Draft unavailable. Check the current project.", true)
      this.modal = { kind: "comparison" }
      return
    }
    if (action.target) return this.go(action.target)
    if (action.local === "pause") {
      this.activityPaused = !this.activityPaused
      if (!this.activityPaused) await this.refresh()
      this.inform(
        this.activityPaused
          ? "Activity display paused. R refreshes once. Coordination continues."
          : "Activity display resumed.",
      )
      return
    }
    if (action.local === "inspect") {
      if (!this.row) return
      this.modal = {
        kind: "reader",
        reader: new TaskReader(this.detail),
        project: this.project,
        epoch: this.workspaceEpoch,
        selected: this.row.value,
      }
      return
    }
    if (action.local === "evidence") {
      this.modal = { kind: "evidence", draft: new TaskEvidence(object(this.detail.task)) }
      return
    }
    if (action.local === "help") return this.info("Keyboard help", help)
    if (action.local === "refresh") {
      await this.refresh()
      return
    }
    if (action.local === "history") return this.go("Channels", text(this.row?.value.name))
    if (action.local === "unresolved") return this.go("Channels", unresolved)
    if (action.local === "older" || action.local === "newer" || action.local === "latest") {
      const pages = this.selection.pages?.slice() ?? []
      if (action.local === "older") {
        const cursor = pageInfo(this.selection, this.data)?.next
        if (cursor === undefined) throw new Error("Page unavailable. Refresh the current selection.")
        pages.push(cursor)
      } else if (action.local === "newer") pages.pop()
      else pages.length = 0
      this.selection.pages = pages
      this.rows = []
      this.index = this.scroll = 0
      this.focus = "list"
      await this.refresh()
      return
    }
    if (action.fields?.length) return this.form(action)
    await this.prepare(action, [])
  }

  private form(action: Action, edit?: RecordEdit) {
    this.modal = { kind: "form", action, field: 0, values: action.fields!.map((field) => field.initial ?? ""), edit }
  }

  private async prepare(action: Action, values: string[], draft?: TaskEvidence) {
    const epoch = this.data.capabilities?.project_epoch
    if (action.command === "message_send" && this.backend.canKeepMessage) {
      const index = action.fields?.findIndex((field) => field.name === "content") ?? -1
      const content = values[index]
      if (content && (typeof epoch !== "string" || !this.backend.canKeepMessage(this.project, epoch, content))) {
        values[index] = ""
        if (this.modal?.kind === "form") this.modal.cursor = undefined
        throw new Error("Message cleared. Check the project and remove credentials or redaction markers.")
      }
    }
    const args = formValues(action, values)
    let word: string = action.confirm ?? "yes"
    if (draft) {
      if (typeof epoch !== "string" || !epoch || typeof args.task_id !== "string" || !this.keepEvidence(args.task_id)) {
        this.modal = undefined
        throw new Error("Draft cleared. Check the project and reopen the current task.")
      }
      args.__workspace_epoch = epoch
      if (draft.changed && this.comparison) {
        word = "replace"
        action = {
          ...action,
          warning:
            "A failed or unconfirmed save will replace the earlier evidence copy. Esc cancels. " + action.warning,
        }
      }
    }
    if (action.command === "workspace_select" && this.retained)
      action = { ...action, warning: "Switching projects clears the evidence draft copy. " + action.warning }
    if (action.local === "stage") {
      if (typeof args.task_id !== "string" || !args.task_id) throw new Error("Choose an existing task.")
      return this.go("Tasks", undefined, args.task_id)
    }
    if (action.local === "filter") {
      for (const field of action.fields ?? []) delete this.filters[field.name]
      Object.assign(this.filters, args)
      for (const key of Object.keys(this.filters)) if (this.filters[key] === "all") delete this.filters[key]
      this.modal = undefined
      await this.refilter()
      return
    }
    if (action.command === "agent_recover" && typeof epoch === "string") args.__workspace_epoch = epoch
    if (action.command === "workspace_select") args.path = existingProject(String(args.path))
    if (action.command && ["task_reassign", "task_assign", "task_plan", "workflow_create"].includes(action.command)) {
      const channel = action.command === "task_assign" ? object(args.task).channel : args.channel
      const live = entries(this.data.sessions_list?.live).find((c) => c.name === channel)
      if (!live?.id) throw new Error("Channel identity unavailable. Refresh before continuing.")
      args.channel_id = live.id
    }
    if (
      action.command &&
      channelWrites.has(action.command) &&
      !(action.command === "delivery_resolve" && this.selection.timeline === unresolved)
    ) {
      const name = args.channel ?? args.name
      const live = entries(this.data.sessions_list?.live).find((c) => c.name === name)
      const id =
        this.selection.channelId ||
        live?.id ||
        live?.channel_id ||
        (this.detail.name === name ? this.detail.id : undefined)
      if (!live || !id) throw new Error("Channel identity unavailable. Refresh before continuing.")
      args.channel_id = id
      if (live.roster_revision) {
        args.expected_lifecycle = "active"
        args.expected_roster = live.roster_revision
      }
      if (action.command === "message_send" && this.backend.canKeepMessage) {
        if (!live.roster_revision || live.id !== id || !epoch || typeof epoch !== "string")
          throw new Error("Refresh and inspect the current project and channel before sending.")
        args.__workspace_epoch = epoch
        action = messageReview(action, args, live)
      }
    }
    if (
      action.command &&
      [
        "agent_link",
        "agent_stop",
        "agent_restart",
        "permission_respond",
        "task_assign",
        "task_reassign",
        "task_schedule",
      ].includes(action.command)
    ) {
      const agent = entries(this.data.agents_list?.agents).find((a) => a.id === args.agent_id)
      if (agent?.identity_revision) args.expected_agent = agent.identity_revision
    }
    if (action.command && readCommands.has(action.command)) {
      this.modal = undefined
      const result = await this.backend.call(action.command, args)
      if (!result.ok) {
        this.info("Operation failed", operationFeedback(result))
        return this.inform(result.message, true)
      }
      const data = object(result.data)
      if (action.command === "permissions_list") {
        this.inspected = new Map()
        this.permissionRevisions.clear()
        const pending = entries(data.pending)
        for (const p of pending) {
          const id = text(p.permission_id, "")
          if (!id || id !== p.permission_id || pending.filter((v) => v.permission_id === id).length !== 1) continue
          this.inspected.set(id, structuredClone(p.request))
          if (typeof p.request_revision === "string") this.permissionRevisions.set(id, p.request_revision)
        }
      }
      return this.info(action.title, infoFor(action, data))
    }
    if (action.command === "permission_respond") {
      const id = String(args.permission_id)
      if (!this.inspected?.has(id)) throw new Error("Inspect the current request first.")
      if (this.permissionRevisions.has(id)) args.expected_permission = this.permissionRevisions.get(id)
      const preview = permissionView(this.inspected.get(id), clean)
      if (args.response === "allow" && !preview.allow)
        throw new Error("This request is missing a complete preview. Only denial is available.")
      action = { ...action, review: preview.lines }
    }
    this.modal = { kind: "confirm", action, values, args, input: "", word, scroll: 0, draft }
    this.inform("")
  }

  private async editMessage(draft: MessageDraft | undefined) {
    this.modal = undefined
    await this.refresh()
    const selected = this.selection.timeline ? this.selection.channelId : this.row?.value.id
    if (
      !draft ||
      this.selection.view !== "Channels" ||
      selected !== draft.id ||
      !sameChannel(this.backend, this.project, this.data, draft)
    ) {
      this.info("Message discarded", [
        "The original project or channel could not be verified. Inspect the current channel.",
      ])
      return
    }
    const action = this.palette.find((a) => a.command === "message_send" && a.key === (draft.broadcast ? "b" : "m"))
    if (!action) {
      this.info(
        "Message not queued",
        ["No current recipient is available. Check coordination, channel and member status before editing."],
        draft,
      )
      return
    }
    this.form(reselectRecipients(action, draft))
    this.inform(
      draft.broadcast
        ? "Select the new audience and review every recipient."
        : "Choose a recipient again. Any previous reply link was cleared.",
    )
  }

  private interruptedRecovery() {
    this.lastRevision = undefined
    this.info("Recovery unconfirmed", [
      "The response was missing or did not match the reviewed managed operation.",
      "The change may have been saved. Refresh Agents and inspect the original host before proceeding.",
    ])
    this.inform("Recovery unconfirmed. Inspect the agent.", true)
  }

  readonly keepEvidence = (line: string, epoch = this.data.capabilities?.project_epoch) => {
    try {
      return typeof epoch === "string" && !!epoch && this.backend.canKeepMessage?.(this.project, epoch, line) === true
    } catch {
      return false
    }
  }
  get comparison() {
    const copy = this.retained
    // A failed status read can omit the epoch. Check the original epoch with
    // the live coordinator before allowing even one line of the old copy.
    const observedEpoch = this.data.capabilities?.project_epoch
    if (
      copy &&
      (copy.project !== this.project ||
        (observedEpoch !== undefined && copy.epoch !== observedEpoch) ||
        !this.keepEvidence(copy.task, copy.epoch))
    )
      this.retained = undefined
    return this.retained
  }

  private compareSubmission(draft: TaskEvidence, args: Fields, response: Awaited<ReturnType<Coordinator["call"]>>) {
    const receipt = object(object(response?.data).task)
    if (
      response?.ok === true &&
      receipt.task_id === args.task_id &&
      receipt.execution_state === "review" &&
      receipt.revision === Number(args.expected_revision) + 1
    )
      return false
    this.lastRevision = undefined
    const refused =
      response?.ok === false &&
      (response.code === undefined ||
        [
          "invalid_input",
          "permission_denied",
          "snapshot_changed",
          "unsupported",
          "not_configured",
          "temporarily_unavailable",
        ].includes(response.code))
    const epoch = args.__workspace_epoch
    const copy =
      typeof epoch === "string" && epoch === this.data.capabilities?.project_epoch
        ? draft.comparison(this.project, epoch, refused, response?.message ?? "", this.keepEvidence)
        : undefined
    if (copy) {
      this.retained = copy
      this.modal = { kind: "comparison" }
      this.inform("")
    } else {
      this.info(refused ? "Review rejected" : "Outcome unknown", [
        "No copy retained. Verify the project and inspect the original task before another submission.",
      ])
    }
    return true
  }

  private async execute(modal: Extract<Modal, { kind: "confirm" }>) {
    const { action, args } = modal
    this.modal = undefined
    if (action.local === "preferences") {
      if (!this.settings) throw new Error(this.preferenceError || "Check the project display settings.")
      this.settings.save(validatePreferences(args))
      this.options = {}
      this.prefs = this.readSettings()
      await this.refresh()
      this.inform("Display preferences saved.")
      return
    }
    if (!action.command) throw new Error("Action unavailable.")
    if (action.command === "delivery_resolve" && this.selection.timeline === unresolved) {
      const reviewed = this.row?.value
      // No channel lookup. Its original lifetime can be absent, or a new
      // channel may have taken its name. Recheck only this metadata page.
      await this.refresh()
      const fresh = this.row?.value
      if (
        !reviewed ||
        !fresh ||
        !fresh.message_id ||
        args.message_id !== fresh.message_id ||
        args.expected_attempts !== fresh.attempts ||
        JSON.stringify(reviewed) !== JSON.stringify(fresh) ||
        !strings(fresh.allowed_decisions).includes(String(args.decision)) ||
        stateOf(this.data, "delivery_resolve").state !== "supported"
      )
        throw new Error("Delivery changed or is unavailable. Refresh and verify the original host before deciding.")
    } else if (args.channel_id && channelWrites.has(action.command)) {
      const latest = await this.backend.call("session_detail", { name: args.channel ?? args.name })
      if (!latest.ok || object(latest.data).id !== args.channel_id)
        throw new Error("Channel changed. Refresh before continuing.")
    }
    if (action.command === "permission_respond" && args.response === "allow") {
      const checked = await this.backend.call("permissions_list", { agent_id: args.agent_id })
      const pending = entries(object(checked.data).pending).filter((p) => p.permission_id === args.permission_id)
      if (
        !checked.ok ||
        pending.length !== 1 ||
        !permissionView(pending[0]?.request, clean).allow ||
        JSON.stringify(pending[0]?.request) !== JSON.stringify(this.inspected?.get(String(args.permission_id)))
      ) {
        this.inspected = undefined
        throw new Error("The permission request changed or expired. Inspect the current requests again.")
      }
    }
    let recovery: Fields | undefined
    if (action.command === "agent_recover") {
      const current = await this.backend.call(
        "agents_list",
        args.__workspace_epoch ? { __workspace_epoch: args.__workspace_epoch } : {},
      )
      const matches = entries(object(current.data).agents).filter((a) => a.id === args.agent_id)
      const agent = matches[0]
      const checked = lifecycleChoice(agent)
      if (
        !current.ok ||
        matches.length !== 1 ||
        !agent ||
        !checked ||
        checked.expected_agent !== args.expected_agent ||
        checked.expected_operation !== args.expected_operation
      ) {
        await this.refresh()
        throw new Error("Operation changed or unavailable. Inspect the current agent and original host.")
      }
      recovery = structuredClone(object(agent.lifecycle_recovery))
    }
    let response: Awaited<ReturnType<Coordinator["call"]>>
    try {
      response = await this.backend.call(action.command, args)
    } catch (error) {
      if (action.command === "agent_recover") return this.interruptedRecovery()
      if (modal.draft) response = { ok: false, code: "outcome_uncertain", message: "Task update unconfirmed." }
      else if (action.command === "message_send") response = { ok: false, message: "Message operation interrupted." }
      else throw error
    }
    if (modal.draft?.changed && this.compareSubmission(modal.draft, args, response)) return
    if (recovery && response.ok && !matchesLifecycleReceipt(args.agent_id, recovery, response.data))
      return this.interruptedRecovery()
    // Warn before refreshing. Losing a queue receipt can also prevent the
    // next read, and a failed read must never hide an uncertain send.
    const refused = action.command === "message_send" && response.ok === false && response.messageNotQueued === true
    if (
      action.command === "message_send" &&
      !refused &&
      (!response.ok || (args.__workspace_epoch && !matchesQueueReceipt(args, response.data)))
    ) {
      this.lastRevision = undefined
      this.info("Message outcome unknown", [
        "The message may already be queued. Refresh channel history and check the receiving host before sending again.",
        ...(response.ok
          ? ["The receipt was incomplete or did not match the reviewed recipients."]
          : operationFeedback(response)),
      ])
      return this.inform("Send unconfirmed. No draft retained.", true)
    }
    if (response.ok && action.command === "workspace_select") {
      this.retained = undefined
      this.project = String(args.path)
      this.prefs = this.readSettings()
      await this.go("Overview")
    } else if (
      response.ok &&
      this.channelList &&
      ["session_create", "session_save", "session_resume"].includes(action.command)
    ) {
      if (!(await this.followChannelChange(action.command, args, object(response.data))))
        return this.inform("Channel result unavailable. Check the list before repeating the action.", true)
    } else await this.refresh()
    if (refused) {
      const draft = messageDraft(this.backend, this.project, this.data, args)
      this.info(
        "Message not queued",
        [
          ...operationFeedback(response),
          draft ? "Press E to edit only the body. Choose recipients again. Closing discards it." : "No draft retained.",
        ],
        draft,
      )
      return this.inform(response.message, true)
    }
    if (
      action.command === "task_recover" &&
      args.dispatch_id &&
      response.ok &&
      !matchesDispatchReceipt(args, object(response.data))
    ) {
      this.info("Assignment recovery unconfirmed", [
        "The receipt does not match this task, dispatch, revision and decision.",
        "Check the original host and refresh the task before acting again.",
      ])
      this.inform("Assignment recovery unconfirmed. Inspect the current task.", true)
      return
    }
    if (action.command === "delivery_resolve" && response.ok && !matchesDeliveryReceipt(args, object(response.data))) {
      this.info("Delivery outcome unconfirmed", [
        "The receipt is missing or does not match the reviewed message and decision.",
        "The operation may have succeeded. Inspect the project and original host before acting again.",
      ])
      this.inform("Delivery unconfirmed. Check the outcome before retrying.", true)
      return
    }
    if (!response.ok || response.message.length > 120)
      this.info(response.ok ? action.title : "Operation failed", operationFeedback(response))
    this.inform(response.message, !response.ok)
  }

  private get workspaceEpoch() {
    const epoch = this.data.capabilities?.project_epoch
    return typeof epoch === "string" && epoch ? epoch : undefined
  }

  private async browseHistory(modal: Extract<Modal, { kind: "reader" }>, older: boolean) {
    const reader = modal.reader
    const request = reader.request(older)
    if (!request) return
    const current = () =>
      modal.project === this.project &&
      modal.epoch === this.workspaceEpoch &&
      this.selection.view === "Tasks" &&
      this.row?.value === modal.selected
    const unavailable = (message: string) => {
      this.detail = {}
      this.inform("")
      this.info("History unavailable", [
        message,
        "Esc closes this message. Check the workspace, then press R to refresh before inspecting the task again.",
      ])
    }
    if (!modal.epoch || !current()) return unavailable("Workspace changed or could not be verified.")
    try {
      const result = await readTask(this.backend.call, modal.selected, modal.epoch, request)
      if (this.modal !== modal || modal.reader !== reader) return
      if (!current() || object(result.data).reason === "workspace_changed")
        return unavailable("Workspace changed. Check the original project.")
      if (!result.ok)
        return unavailable(
          result.code === "snapshot_changed"
            ? "Task history changed. Review the latest revision."
            : "The task history is incomplete or unavailable.",
        )
      // Release the previous window. Historical records never become the
      // controller's source of current evidence or available transitions.
      this.detail = {}
      modal.reader = new TaskReader(object(result.data), true)
    } catch {
      if (this.modal === modal && modal.reader === reader) unavailable("The history read was interrupted.")
    }
  }

  private async modalKey(key: Stroke, page: number) {
    const modal = this.modal!
    const name = key.name
    if (modal.kind === "reader") {
      if (key.paste || key.ctrl) return
      if (name === "escape") {
        this.modal = undefined
        this.inform("")
        if (!this.detail.task) await this.refresh()
      } else if (name === "o" || name === "n") await this.browseHistory(modal, name === "o")
      else modal.reader.move(name, key.shift === true, page)
      return
    }
    if (modal.kind === "comparison") {
      if (key.paste || key.ctrl) return
      const copy = this.comparison
      if (!copy || name === "escape" || (name === "d" && modal.discard)) {
        if (name === "d") this.retained = undefined
        this.modal = undefined
        this.inform(
          !copy
            ? "Workspace changed. Copy cleared."
            : name === "d"
              ? "Draft copy discarded."
              : "Tasks · V reopens the evidence draft.",
        )
        await this.refresh()
        return
      }
      modal.discard = name === "d"
      this.inform(modal.discard ? "D again discards this copy." : "", !!modal.discard)
      copy.move(name, page)
      return
    }
    if (name === "escape") {
      if (
        modal.kind === "form" &&
        modal.edit &&
        !modal.discard &&
        modal.values.some((value, i) => value !== (modal.action.fields![i]!.initial ?? ""))
      ) {
        modal.discard = true
        this.inform("Esc again discards this entry.", true)
        return
      }
      if (modal.kind === "evidence" && modal.draft.changed && !modal.discard) {
        modal.discard = true
        this.inform("Esc again discards the draft.", true)
        return
      }
      const draft = modal.kind === "form" ? modal.edit?.draft : modal.kind === "confirm" ? modal.draft : undefined
      this.modal = draft ? { kind: "evidence", draft } : undefined
      this.inform("")
      return
    }
    if (modal.kind === "evidence") {
      if (key.paste) return
      modal.discard = false
      this.inform("")
      const draft = modal.draft
      if (key.ctrl && name === "s") return this.prepare(draft.submission(), [], draft)
      if (key.ctrl) return
      if (name === "n" || name === "e") {
        const edit = draft.form(name === "n")
        this.form(edit.action, edit)
      } else if (name === "u") draft.revert()
      else draft.move(name, key.shift === true, page)
      return
    }
    if (modal.kind === "info" || modal.kind === "confirm") {
      if (["up", "down", "pageup", "pagedown", "home", "end"].includes(name ?? "")) {
        const delta =
          name === "up"
            ? -1
            : name === "down"
              ? 1
              : name === "pageup"
                ? -page
                : name === "pagedown"
                  ? page
                  : name === "home"
                    ? -2000
                    : 2000
        modal.scroll = step(modal.scroll, delta, 2001)
        return
      }
    }
    if (modal.kind === "info") {
      if (modal.recover && name === "e" && !key.paste) return this.editMessage(modal.recover)
      if (name === "return" || name === "q") this.modal = undefined
    } else if (modal.kind === "commands") {
      if (name === "return") {
        const action = this.palette[modal.index]
        if (action) await this.show(action)
      } else if (name === "up" || name === "down" || name === "pageup" || name === "pagedown")
        modal.index = step(
          modal.index,
          name === "up" ? -1 : name === "down" ? 1 : name === "pageup" ? -page : page,
          this.palette.length,
        )
      else {
        modal.input = edited(modal.input, key, 80)
        modal.index = 0
      }
    } else if (modal.kind === "search") {
      if (name === "return") {
        this.selection.search = modal.input.trim()
        if (this.selection.timeline !== unresolved) this.selection.pages = undefined
        this.modal = undefined
        await this.refilter()
      } else modal.input = edited(modal.input, key, 200)
    } else if (modal.kind === "confirm") {
      if (key.paste) return
      if (key.ctrl && name === "e" && modal.action.command === "message_send" && modal.args.__workspace_epoch)
        return this.editMessage(messageDraft(this.backend, this.project, this.data, modal.args))
      if (name === "return") {
        if (modal.input === modal.word) await this.execute(modal)
        else {
          modal.input = ""
          this.inform("Type " + modal.word + " then Enter, or Esc to cancel.", true)
        }
      } else modal.input = edited(modal.input, key, 20)
    } else {
      if (modal.discard) {
        modal.discard = false
        this.inform("")
      }
      const fields = modal.action.fields!
      const field = fields[modal.field]!
      const current = modal.values[modal.field]!
      if ((key.ctrl && name === "s") || (name === "return" && modal.field === fields.length - 1)) {
        if (modal.edit) {
          modal.edit.apply(formValues(modal.action, modal.values))
          this.modal = { kind: "evidence", draft: modal.edit.draft }
          this.inform("")
          return
        }
        await this.prepare(modal.action, modal.values)
      } else if (name === "up" || name === "down" || name === "tab" || name === "return") {
        modal.cursor = undefined
        modal.field = step(modal.field, name === "up" || (name === "tab" && key.shift) ? -1 : 1, fields.length)
        this.inform("")
      } else if (field.options && (name === "left" || name === "right")) {
        const list = field.options
        modal.values[modal.field] =
          list[(list.indexOf(current) + (name === "left" ? -1 : 1) + list.length) % list.length]!
      } else if (!field.options) {
        editField(modal, current, key)
        const value = modal.values[modal.field]!
        if (modal.edit && value && value !== current && !this.keepEvidence(value)) {
          modal.values[modal.field] = "[REDACTED]"
          modal.cursor = undefined
          throw new Error("Remove credentials. Ctrl+U clears this protected field.")
        }
      }
    }
  }

  async key(key: Stroke, page = 10): Promise<boolean> {
    const name = key.name
    if (key.ctrl && name === "c") return true
    if (this.inputIssue) {
      if (name === "escape") this.inputIssue = ""
      return false
    }
    try {
      if (key.rejected === "buffer")
        throw new InputIssue("Too many keys at once. Pending keys were discarded. Check the draft before continuing.")
      if (key.rejected === "paste")
        throw new InputIssue(`Paste exceeds ${fieldLimit} UTF-16 units. Shorten the text and try again.`)
      if (this.modal) {
        await this.modalKey(key, page)
        return false
      }
      if (key.paste) return false
      if (name === "q") return true
      const char = (key.character ?? "").toLowerCase()
      if (/^[1-9]$/.test(char)) await this.go(views[Number(char) - 1]!)
      else if (name === "tab")
        await this.go(views[(views.indexOf(this.selection.view) + (key.shift ? -1 : 1) + views.length) % views.length]!)
      else if (name === "escape") {
        if (this.focus === "details") this.focus = "list"
        else if (this.selection.search || Object.keys(this.filters).length) {
          this.selection.search = ""
          if (this.selection.timeline !== unresolved) this.selection.pages = undefined
          this.filters = {}
          await this.refilter()
        } else if (this.origin && (this.selection.timeline || this.origin.stage === this.row?.id))
          await this.returnToList(this.origin)
        else if (this.selection.timeline) await this.go("Channels")
      } else if (name === "left") this.focus = "list"
      else if (name === "return" || name === "right") {
        if (this.row && (name === "right" || this.focus === "list")) this.focus = "details"
        else this.focus = "list"
      } else if (name === "a" || char === ":" || (key.ctrl && name === "p"))
        this.modal = { kind: "commands", index: 0, input: "" }
      else if (char === "/") this.modal = { kind: "search", input: this.selection.search }
      else if (["up", "down", "j", "k", "pageup", "pagedown", "home", "end"].includes(name ?? "")) {
        const delta =
          name === "up" || name === "k"
            ? -1
            : name === "down" || name === "j"
              ? 1
              : name === "pageup"
                ? -page
                : name === "pagedown"
                  ? page
                  : name === "home"
                    ? -10000
                    : 10000
        if (this.focus === "details") this.scroll = step(this.scroll, delta, 2001)
        else {
          const next = step(this.index, delta, this.rows.length)
          if (next !== this.index) {
            if (this.originList && this.index < 0) this.inform("")
            if (this.origin?.stage) this.origin = undefined
            this.index = next
            this.scroll = 0
            await this.fetchDetail()
          }
        }
      } else {
        const action = this.palette.find((a) => a.key === char && a.key)
        if (action) await this.show(action)
      }
    } catch (error) {
      if (error instanceof InputIssue) {
        // The user must see the warning before reviewing any partial draft.
        this.inputIssue = error.message
        if (this.modal?.kind === "confirm") this.modal.input = ""
      } else
        this.inform(error instanceof Error ? error.message : "Request failed. Check the outcome before retrying.", true)
    }
    return false
  }
}
