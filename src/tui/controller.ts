import { workspaceLines } from "./git-info.js"
import { actions, formValues, type Action } from "./actions.js"
import { deploymentReview, recoverDeployment } from "./deployment.js"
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
  chatHold,
  entries,
  linkedRows,
  operationFeedback,
  object,
  pageInfo,
  runtimeFacts,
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
import { clean, clusterEnd, clusterStart, hiddenPath, readablePath } from "./text.js"
import { permissionView } from "../gui/permission-view.js"
import {
  completePermissionReview,
  permissionReceipt,
  permissionFailure,
  permissionObservation,
  permissionRecovery,
} from "../runtime/permission-review.js"
import { visibleTarget } from "../runtime/permission-store.js"
import { startupRetry } from "../runtime/startup-view.js"
import { grantReview, requestReview, permissionRows, permissionProject } from "./runtime-permissions.js"
import { readTask } from "./task-pages.js"
import { TaskReader } from "./task-reader.js"
import { TaskEvidence, type EvidenceCopy, type RecordEdit } from "./task-evidence.js"
import { messageDraft, messageReview, reselectRecipients, sameChannel, type MessageDraft } from "./message-draft.js"
import { lifecycleChoice, matchesLifecycleReceipt } from "../gui/lifecycle-receipt.js"
import { matchesQueueReceipt } from "../gui/message-receipt.js"
import { matchesDispatchReceipt } from "../gui/dispatch-view.js"
import { matchesDeliveryReceipt, unresolved } from "./recovery.js"
import { currentSessionPrompt, sessionPrompt, setupLines, type SessionPrompt } from "./session-setup.js"
import { defaultChatState, type ChatState } from "./chat.js"
import { networkHelp, sections, readNetwork, type NetworkSection } from "./network.js"
import { filterName, nextFilter } from "./network-tasks.js"
import { reviewNetwork, submitNetwork } from "./network-change.js"
import { editPrice } from "./provider-pricing.js"
import { providerHelp, providerKey, visibleValue } from "./providers.js"
import { checkProvider, modelChoices, selectedModel } from "./provider-test.js"
import { newProvider, providerDraft, providerReview, saveProvider, unbindReference } from "./provider-actions.js"
import { agentRowId } from "./network-agents.js"
import { channelRowId, memberRowId } from "./network-channels.js"
import { peerFollowup, peerRowId, nodeCopy } from "./network-peers.js"
import { ConnectionPicker } from "./network-connections.js"
import { PermissionInspector } from "./permission-inspector.js"
import { reworkReceipt, reworkView } from "../runtime/rework-view.js"
import { deploymentOutcome } from "../runtime/deployment-view.js"
import type { ApiResult } from "../orchestrator/api.js"

type FileReview = { review_id: string; details: ReturnType<typeof requestReview> }
export type Modal =
  | { kind: "policy"; reader: PermissionInspector }
  | { kind: "connections"; picker: ConnectionPicker }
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
      /** The next part of a paged review that did not fit in this terminal. */
      reviewNext?: number
      /** Contiguous lines presented for a decision, starting at the top. */
      coverage?: { width: number; through: number }
      draft?: TaskEvidence
      /** The exact native permission snapshot reviewed by the operator. */
      permission?: Fields
      policy?: PermissionInspector
      fileReview?: FileReview
      /** The same rework request again, after an answer that was lost or unclear. */
      resend?: true
    }
  | {
      kind: "info"
      title: string
      lines: string[]
      scroll: number
      recover?: MessageDraft
      deployment?: { action: Action; values: string[]; origin: Scope }
      setup?: {
        action: Action
        values: string[]
        origin: Scope
        steps: string[]
        prompt?: SessionPrompt
        preview: boolean
      }
    }
  | { kind: "permission"; request: Fields; scroll: number; fileReview?: FileReview }

interface Scope {
  project: string
  epoch: string | undefined
  generation: number
}

export const fieldLimit = 16000
export type Stroke = {
  name?: string
  character?: string
  ctrl?: boolean
  shift?: boolean
  meta?: boolean
  paste?: boolean
  rejected?: "buffer" | "paste" | "confirmation"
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
  "Ctrl+N   Network · user settings, agents and connected computers",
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

const isRework = (action: Action, args: Fields) => action.command === "runtime_task" && args.action === "rework"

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
  chat: ChatState = defaultChatState()
  focus: "list" | "details" = "list"
  scroll = 0
  private _modal?: Modal
  /**
   * What a prompt was prepared against. A form, a confirmation or a permission prompt may only be dispatched while the
   * project, its epoch and the selection are still the ones it was prepared for; anything it was reached through
   * (a form that becomes a confirmation) keeps the original scope.
   */
  private modalScope?: Scope
  /** Rises whenever the workspace or the selection changes, so a reply that was asked for earlier can be recognised. */
  private generation = 0
  inputIssue = ""
  notice = ""
  private decisionNotice?: { scope: Scope; issue?: string }
  networkPending?: string
  private restoredPage = false
  error = false
  private inspected?: Map<string, unknown>
  private readonly chatScopes = new Map<string, ChatState>()
  private permissionRevisions = new Map<string, string>()
  private lastRevision?: string
  private nextLeaseCheck = 0
  private settings?: ReturnType<typeof preferences>
  private preferenceError = ""
  private retained?: EvidenceCopy
  private origin?: ListOrigin
  private returnView: (typeof views)[number] = "Chat"
  private providerReturn: (typeof views)[number] | "Network" = "Network"
  constructor(
    private backend: Coordinator,
    private options: Partial<Preferences> = {},
    private onNetworkStart?: () => void,
  ) {
    this.project = backend.project
    if (backend.networkOnly) this.selection.view = "Network"
    this.prefs = this.readSettings()
  }

  get networkOnly() {
    return this.backend.networkOnly === true
  }

  get modal(): Modal | undefined {
    return this._modal
  }
  set modal(next: Modal | undefined) {
    const previous = this._modal
    this._modal = next
    const dispatches = (m: Modal | undefined) =>
      m?.kind === "form" || m?.kind === "confirm" || m?.kind === "permission" || m?.kind === "policy"
    if (!dispatches(next)) {
      this.modalScope = undefined
      return
    }
    const chained =
      (next?.kind !== "permission" && (previous?.kind === "form" || previous?.kind === "confirm")) ||
      (previous?.kind === "permission" && next?.kind === "confirm" && !!next.permission) ||
      (previous?.kind === "policy" && next?.kind === "confirm" && !!next.policy)
    if (!(chained && this.modalScope)) this.modalScope = this.scope()
  }

  private scope(): Scope {
    return { project: this.project, epoch: this.workspaceEpoch, generation: this.generation }
  }
  /** Whether the project or the selection moved on since `origin` was taken. The epoch is compared only when asked. */
  private stale(origin: Scope | undefined, epoch = true): boolean {
    return (
      !origin ||
      origin.project !== this.project ||
      origin.generation !== this.generation ||
      (epoch && origin.epoch !== this.workspaceEpoch)
    )
  }

  private readSettings() {
    if (this.networkOnly) return validatePreferences({ ...defaults, ...this.options })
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
    if (this.selection.view === "Providers") return "Providers"
    if (this.selection.view === "Network") {
      const page = this.data.network
      if (page?.history) return "History " + (page.history.previous.length + 1) + " · " + page.room
      if (page?.tasks) return filterName[page.tasks.filter] + " " + (page.tasks.previous.length + 1) + " · " + page.room
      return page?.section === "Channels" && page.room ? page.room + " · Members" : (page?.section ?? "Network")
    }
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
    this.decisionNotice = undefined
    this.notice = clean(message)
    this.error = error
  }
  private info(title: string, lines: string[], recover?: MessageDraft) {
    this.modal = { kind: "info", title, lines, scroll: 0, recover }
  }

  async refresh(force = true, selectedTask?: string) {
    if (this.inputIssue || this.modal || (!force && this.activityPaused)) return false
    if (this.selection.view === "Network" || this.selection.view === "Providers") {
      const asked = this.scope()
      const fresh = await snapshot(this.backend.call, this.selection)
      if (this.stale(asked, false) || this.modal) return false
      const warning = this.error
      const keep =
        !force &&
        !this.data.issues.length &&
        (warning ||
          (this.selection.view === "Providers"
            ? this.data.providers?.revision === fresh.providers?.revision
            : this.data.network?.status.policy === fresh.network?.status.policy))
          ? this.notice
          : ""
      this.data = fresh
      if (fresh.network?.tasks?.returned && this.selection.network) {
        this.selection.network.previous = []
        this.selection.search = ""
      }
      const changed = await this.rebuild()
      if (fresh.network?.tasks?.returned && !this.error) this.inform("Page empty. Newest matches shown.", false)
      if (keep && !this.notice) this.inform(keep, warning)
      return changed
    }
    if (this.networkOnly) return false
    const signature = revision(this.project, this.selection.view === "Integrations")
    // A delivery owner can exit without touching the project file. Only
    // recheck unchanged snapshots while the visible page needs a live lease.
    const leaseDue =
      this.selection.timeline === unresolved &&
      performance.now() >= this.nextLeaseCheck &&
      entries(this.data.messages_list?.messages).some((m) => m.delivery_status === "in_flight" && m.owner_lost !== true)
    if (!force && signature === this.lastRevision && !leaseDue && this.selection.view !== "Chat") return false
    this.lastRevision = signature
    if (this.selection.view === "Settings") this.prefs = this.readSettings()
    const asked = this.scope()
    const fresh = await snapshot(this.backend.call, this.selection, asked.project)
    // A snapshot that was asked for under another project or selection belongs to that one: it is dropped whole.
    if (this.stale(asked, false)) return false
    this.data = fresh
    const observedEpoch = this.data.capabilities?.project_epoch
    if (
      this.retained &&
      (this.retained.project !== this.project || (observedEpoch !== undefined && this.retained.epoch !== observedEpoch))
    )
      this.retained = undefined
    if (this.selection.timeline === unresolved) this.nextLeaseCheck = performance.now() + 5000
    // A refresh must never redirect the next draft character into a decision.
    if (this.selection.view === "Chat" && !fresh.runtimeMismatch && fresh.runtime_state?.withheld === undefined)
      await this.pollChatEvents()
    return this.rebuild(selectedTask)
  }
  refreshInterval(): number {
    if (this.selection.view === "Chat" && this.chat.turnActive && runtimeFacts(this.data).kind === "active") return 200
    return this.prefs.refreshMs
  }
  private async refilter() {
    if ((this.originList || this.selection.view === "Network") && this.selection.search) {
      // A newly applied search explicitly selects from a new result set.
      this.rows = []
      this.index = 0
      this.focus = "list"
      this.scroll = 0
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
    const pageError = this.data.network?.history?.error ?? this.data.network?.tasks?.error
    // A failed read says nothing about matches. Keep the query for recovery,
    // but never let it filter out the error or the retry instructions.
    const query =
      pageError || (this.selection.view === "Providers" && !this.data.providers)
        ? ""
        : this.selection.search.toLowerCase()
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
      return (row.searchValues ?? [row.title, row.subtitle, row.badge, row.id, ...row.details({})]).some((v) =>
        clean(v).toLowerCase().includes(query),
      )
    })
    const found = this.rows.findIndex((row) => row.id === previous)
    if (pageError) {
      this.focus = "list"
      this.index = this.scroll = 0
      this.detail = {}
      this.inform("Page unavailable. R to retry.", true)
      return true
    }
    if (selectedTask && found < 0) {
      this.rows = []
      this.inform("Workflow task unavailable. Refresh to review the current task list.", true)
      return true
    }
    // A wide layout also shows the detail when the list has focus. A refresh
    // must never move that selection or its actions onto a different record.
    if (
      (this.selection.view === "Network" || (this.selection.view === "Providers" && this.data.providers)) &&
      (this.index < 0 ||
        (previous &&
          found < 0 &&
          /^(?:agent|channel|peer|message|assignment|summary|audit|page-error|provider):/.test(previous)))
    ) {
      // A recovered read also needs an explicit selection. Preserve that reason across
      // background refreshes until a key selects a real row again.
      if (this.index >= 0) this.restoredPage = previous?.startsWith("page-error:") === true
      this.focus = "list"
      this.index = -1
      this.scroll = 0
      this.detail = {}
      const issue = this.data.issues[0]
      const note = this.restoredPage ? "Page restored. Select with arrows." : "Row moved off. Select with arrows."
      this.inform(issue || note, !!issue || !this.restoredPage)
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
    const issue =
      this.selection.view === "Network" || this.selection.view === "Providers"
        ? this.data.issues[0]
        : this.preferenceError || this.data.issues[0]
    // Chat refreshes during a turn. Keep a receipt until the next key, but
    // never carry it across a selection change or hide a new problem.
    if (
      this.stale(this.decisionNotice?.scope) ||
      issue !== this.decisionNotice?.issue ||
      this.data.runtimeMismatch ||
      this.data.runtime_state?.withheld
    )
      this.inform(issue || "", !!issue)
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

  private async go(view: View, timeline?: string, selectedTask?: string, network?: NetworkSection) {
    if (this.networkOnly && view !== "Network" && view !== "Providers") return
    const previous = this.selection.view
    if (view === "Providers" && previous !== "Providers") this.providerReturn = previous
    if (view === "Network" && previous !== "Network" && previous !== "Providers") this.returnView = previous
    if (view === "Network" && previous === "Providers" && this.providerReturn !== "Network")
      this.returnView = this.providerReturn
    this.generation++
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
      ...(network
        ? {
            network: {
              section: network,
              room: this.data.network?.room,
              node: this.data.network?.status.initialized ? this.data.network.status.node : undefined,
            },
          }
        : {}),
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

  private setRoom(section: NetworkSection, node: string, room?: string) {
    this.generation++
    this.selection.network = { section, node, room }
    this.selection.search = ""
    this.focus = "list"
    this.scroll = this.index = 0
    this.rows = []
    this.detail = {}
  }

  private async chooseRoom(open: boolean) {
    const page = this.data.network
    if (!page?.status.initialized || !["Channels", "History", "Tasks"].includes(page.section)) return
    const room = open ? this.row?.value.room : undefined
    if (open && typeof room !== "string") return
    this.setRoom(page.section, page.status.node, typeof room === "string" ? room : undefined)
    await this.refresh()
    if (!open && page.room) {
      const i = this.rows.findIndex((r) => r.id === channelRowId(page.room!))
      if (i >= 0) this.index = i
    }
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
    if (action.local === "providerSettings") return this.go("Providers")
    if (action.local === "copyNode" || action.local === "copyNodePath") {
      const row = this.row,
        page = this.data.network
      if (!row || !page?.status.initialized || page.section !== "Nodes")
        return this.inform("Refresh and select a node.", true)
      const path = action.local === "copyNodePath"
      const value = nodeCopy(page.status, row, path)
      if (path && !value) return this.inform("Path hidden. Cannot copy safely.", true)
      const { status } = await readNetwork(this.backend.call)
      if (
        !value ||
        this.modal ||
        this.row !== row ||
        this.data.network !== page ||
        !status.initialized ||
        status.policy !== page.status.policy ||
        nodeCopy(status, row, path) !== value
      )
        return this.inform("Press R to refresh before copying.", true)
      const copied = await this.backend.copyConnection?.(value).catch(() => false)
      return this.inform(
        copied ? (path ? "Path copied." : "Node ID copied.") : "No clipboard. Enter for details.",
        !copied,
      )
    }
    if (action.local === "openRoom" || action.local === "closeRoom") return this.chooseRoom(action.local === "openRoom")
    if (action.local === "taskFilter") {
      const page = this.data.network
      if (!page?.status.initialized || !page.room || !page.tasks) return
      this.setRoom(page.section, page.status.node, page.room)
      this.selection.network!.filter = nextFilter(page.tasks.filter)
      return void (await this.refresh())
    }
    if (action.local === "connect") {
      const s = this.data.network?.status
      const a = s?.initialized && s.agents.find((agent) => agentRowId(agent.address) === this.row?.id)
      if (!s?.initialized || !a || a.status !== "active" || this.data.network?.section !== "Agents")
        return this.inform("Press R. Select an active agent.", true)
      if (!readablePath(s.folder)) return this.info("Connection path hidden", [hiddenPath])
      this.modal = { kind: "connections", picker: new ConnectionPicker(s, a) }
      return
    }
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
    if (action.local === "help")
      return this.info(
        "Keyboard help",
        this.selection.view === "Network"
          ? networkHelp(this.data.network)
          : this.selection.view === "Providers"
            ? providerHelp
            : help,
      )
    if (action.local === "refresh") {
      await this.refresh()
      return
    }
    if (action.local === "history") return this.go("Channels", text(this.row?.value.name))
    if (action.local === "unresolved") return this.go("Channels", unresolved)
    if (action.local === "older" || action.local === "newer" || action.local === "latest") {
      if (this.selection.view === "Network") {
        const page = this.data.network
        const records = page?.history ?? page?.tasks
        if (!page?.status.initialized || !page.room || !records) return
        const previous = records.previous.slice()
        if (action.local === "older") {
          if (!records.next) return this.inform("Older records unavailable. Refresh.", true)
          previous.push(records.next)
        } else if (action.local === "newer") previous.pop()
        else previous.length = 0
        this.setRoom(page.section, page.status.node, page.room)
        this.selection.network!.previous = previous
        if (page.tasks) this.selection.network!.filter = page.tasks.filter
        return void (await this.refresh())
      }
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
    if (action.local === "toggle_panel") {
      this.chat.sidePanel = !this.chat.sidePanel
      return this.rebuild()
    }
    if (action.local === "decide_permission") return this.openPendingPermission()
    if (action.local === "inspect_permissions") return this.showPolicy()
    if (action.fields?.length) return this.form(action)
    await this.prepare(action, [])
  }

  private form(action: Action, edit?: RecordEdit) {
    this.modal = { kind: "form", action, field: 0, values: action.fields!.map((field) => field.initial ?? ""), edit }
  }

  private async prepare(action: Action, values: string[], draft?: TaskEvidence) {
    if (action.network) {
      const review = reviewNetwork(action.network, values)
      if ("error" in review) {
        if (this.modal?.kind === "form") {
          this.modal.field = Math.max(
            0,
            action.network.guide.fields.findIndex((f) => f.key === review.key),
          )
          this.modal.cursor = undefined
        }
        throw new Error(review.error)
      }
      this.inform("")
      this.modal = {
        kind: "confirm",
        action: { ...action, review: review.lines },
        values,
        args: review.params,
        input: "",
        word: action.confirm ?? "yes",
        ...(action.network.guide.method === "tasks.decide" && review.params.decision !== "cancel"
          ? { reviewNext: 0, coverage: { width: 0, through: 0 } }
          : {}),
        scroll: 0,
      }
      return
    }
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
    const focusField = (index: number) => {
      if (this.modal?.kind === "form") {
        this.modal.field = Math.max(0, index)
        this.modal.cursor = undefined
      }
    }
    const args = formValues(action, values, focusField)
    if (action.provider) {
      const change = action.provider
      if (change.kind === "preset") return this.form(newProvider(change.page, args.preset))
      if (change.kind === "models") return this.form(selectedModel(change, args.choice))
      if (change.kind === "price-list" || change.kind === "price-id") return this.form(editPrice(change, args))
      const plan = providerReview(change, args, (name, message) => {
        focusField(action.fields?.findIndex((f) => f.name === name) ?? 0)
        throw new Error(message)
      })
      this.inform("")
      this.modal = {
        kind: "confirm",
        action: { ...action, review: plan.review },
        values,
        args: plan.args,
        word: plan.word,
        input: "",
        scroll: 0,
        reviewNext: 0,
        coverage: { width: 0, through: 0 },
      }
      return
    }
    let word: string = action.confirm ?? "yes"
    if (action.deployment) {
      if (typeof epoch === "string") args.__workspace_epoch = epoch
      action = { ...action, ...deploymentReview(action.deployment, args) }
      if (action.deployment?.changes) word = "deploy"
    }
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
    if ((action.command === "agent_recover" || isRework(action, args)) && typeof epoch === "string")
      args.__workspace_epoch = epoch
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
      const origin = this.scope()
      this.modal = undefined
      const result = await this.backend.call(action.command, args)
      if (!result.ok) {
        this.info("Operation failed", operationFeedback(result))
        return this.inform(result.message, true)
      }
      const data = object(result.data)
      if (action.command === "session_join_command") {
        if (this.stale(origin) || this.modal) return this.inform("Project changed. Refresh before connecting.", true)
        const form = Object.fromEntries((action.fields ?? []).map((f, i) => [f.name, values[i]?.trim() || undefined]))
        const member = linkedRows(this.data).find(
          (m) => m.channel === args.name && m.host === args.host && m.session_id === form.member_id,
        )
        const room = entries(this.data.sessions_list?.live).find((c) => c.name === args.name)
        const steps = setupLines(data, form, member)
        const proposal = sessionPrompt(data, form, room)
        const prompt =
          typeof proposal === "object" &&
          proposal.body.split("\n").every((line) => !line || this.keepEvidence(line, origin.epoch))
            ? proposal
            : undefined
        this.inform(
          typeof proposal === "string" ? proposal : proposal && !prompt ? "Hidden text. Cannot copy safely." : "",
          !!proposal && !prompt,
        )
        this.modal = {
          kind: "info",
          title: action.title,
          lines: steps,
          scroll: 0,
          setup: { action, values, origin, steps, prompt, preview: false },
        }
        return
      }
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
    this.modal = {
      kind: "confirm",
      action,
      values,
      args,
      input: "",
      word,
      scroll: 0,
      draft,
      ...(action.deployment ? { reviewNext: 0, coverage: { width: 0, through: 0 } } : {}),
    }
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

  /** Only a definite refusal allows a deployment to be prepared again. */
  private async deploymentRefused(
    modal: { action: Action; values: string[] },
    origin: Scope | undefined,
    uncertain: boolean,
    refusal?: string,
  ) {
    await this.refresh()
    if (!origin || this.stale(origin))
      return this.inform(
        uncertain
          ? "Deployment unconfirmed. Check the previous project before deploying again."
          : "Project or selection changed. Check the original project before deploying again.",
        true,
      )
    if (this.modal) return this.inform("Check Runtime agents after the pending decision.", true)
    if (uncertain) {
      this.info("Deployment unconfirmed", [
        "An agent may have been deployed. Inspect Runtime agents before acting again.",
        "Nothing was repeated.",
      ])
      return this.inform("Deployment unconfirmed.", true)
    }
    const next = this.palette.find((a) => a.deployment)
    const form =
      next &&
      recoverDeployment(
        modal.action,
        modal.values,
        next,
        (value) => !this.backend.canKeepMessage || this.keepEvidence(value, origin.epoch),
        refusal,
      )
    if (!form) {
      const state = object(this.data.runtime_state)
      if (state.settings_unavailable !== undefined || !state.settings_revision) {
        this.modal = {
          kind: "info",
          title: "Settings unavailable",
          scroll: 0,
          lines: [
            "No agent was deployed. Your entries are kept here.",
            "Check runtime-settings.json and press R to read the current settings again. Esc discards this draft.",
          ],
          deployment: { action: modal.action, values: modal.values, origin },
        }
        return this.inform("No request repeated.", true)
      }
      this.info("Deployment refused", [
        refusal || "Settings changed. No agent was deployed.",
        "The latest deployment settings are unavailable. Refresh and check the runtime before trying again.",
      ])
      return this.inform("Deployment settings unavailable.", true)
    }
    const { notice, ...draft } = form
    this.modal = { kind: "form", ...draft }
    this.inform(notice, true)
  }

  /**
   * A settings edit that did not apply. Nothing is sent again by itself. A refusal brings the form back as it was typed. A
   * conflict (or an unknown outcome after the settings moved on) compares what the form was opened with, what was entered
   * and what is stored now, and a second, explicit confirmation sends only the entries that still differ, against the
   * revision that was just read and shown.
   */
  private async settingsRefused(modal: Extract<Modal, { kind: "confirm" }>, response: unknown) {
    const { action, args, values } = modal
    const answer = object(response)
    const reason = text(object(answer.data).settings_reason, "")
    const unknown =
      reason === "uncertain" ||
      answer.outcome === "uncertain" ||
      answer.outcome === "unknown" ||
      answer.code === "outcome_uncertain"
    if (reason !== "conflict" && !unknown) {
      this.modal = { kind: "form", action, field: 0, values }
      return this.inform(text(answer.message, "The settings were not saved."), true)
    }
    await this.refresh()
    const now = object(this.data.runtime_state)
    const revision = typeof now.settings_revision === "string" ? now.settings_revision : ""
    const stored = object(object(now.settings).master)
    const opened = action.opened
    if (!revision || !opened) {
      this.info("Settings outcome unknown", [
        "Nothing was sent again. The current settings revision could not be read.",
        "Refresh, check the settings and open the form again.",
      ])
      return this.inform("Settings outcome unknown.", true)
    }
    if (unknown && revision === opened.revision) {
      this.modal = { kind: "form", action, field: 0, values }
      return this.inform("The outcome was not confirmed and the settings are unchanged. Your entries are kept.", true)
    }
    const mine = object(args.master)
    const lines: string[] = []
    const next: Fields = {}
    for (const key of ["provider", "model"]) {
      if (!(key in mine)) continue
      const was = text(opened.stored[key], "")
      const want = text(mine[key], "")
      const have = text(stored[key], "")
      if (want === have) {
        lines.push(`${key}: already ${have || "unset"}`)
        continue
      }
      next[key] = want
      lines.push(
        `${key}: opened with ${was || "unset"}, you entered ${want}, stored now ${have || "unset"}${have === was ? "" : " (changed since)"}`,
      )
    }
    if (!Object.keys(next).length) {
      return this.inform("The settings changed, and your entries are already stored. Nothing to send.")
    }
    const reviewed: Action = {
      ...action,
      title: "Settings changed",
      warning:
        "The settings changed after this form was opened. Nothing was saved. Applying sends only the entries below, once, against the revision just read.",
      review: lines,
      opened: { revision, stored: { provider: text(stored.provider, ""), model: text(stored.model, "") } },
    }
    this.modal = {
      kind: "confirm",
      action: reviewed,
      values,
      args: { master: next, expected_revision: revision },
      input: "",
      word: "apply",
      scroll: 0,
    }
    this.inform("The settings changed. Nothing was saved. Review the comparison.", true)
  }

  /** The runtime as it is now, and this task in it. Undefined when either cannot be read. */
  private async runtimeTask(id: unknown) {
    const current = await this.backend.call("runtime_state")
    const state = object(current.data)
    const found = entries(state.tasks).filter((task) => task.id === id)
    return current.ok && state.available === true && found.length === 1 ? { state, task: found[0]! } : undefined
  }

  /** Why a reviewed rework must not be sent any more, or undefined. */
  private async reworkIssue(action: Action, args: Fields) {
    const now = await this.runtimeTask(args.task_id)
    if (!now) return "The task could not be checked."
    const view = reworkView(now.task, now.state.agents)
    if (view?.version !== action.version || now.task.rework_revision !== args.expected_task)
      return "The task changed since this was prepared."
    if (!view?.workers.some((worker) => worker.id === args.agent_id)) return "The chosen worker is no longer running."
    return
  }

  private async reworkResult(modal: Extract<Modal, { kind: "confirm" }>, response: ApiResult) {
    const { action, args } = modal
    const made = reworkReceipt(args.task_id, response)
    let title = ""
    let lines: string[] = []
    if (made) {
      title = "Rework assigned"
      lines = [
        "New task · " + made,
        "Earlier task · " + text(args.task_id) + " · closed, evidence kept",
        "Worker · " + text(args.agent_id),
        "The new result needs an independent review before waiting tasks can start.",
      ]
    } else if (response.ok === false && response.code === "execution_failed") {
      // The runtime uses this code for a refusal and for an unexpected error. The saved task tells them apart.
      const now = await this.runtimeTask(args.task_id).catch(() => undefined)
      const replacement = text(object(now?.task.verification).replaced_by, "")
      if (now) {
        title = replacement ? "Rework not confirmed" : "Rework refused"
        lines = [
          ...operationFeedback(response),
          replacement
            ? "This task now has a replacement · " + replacement + ". Check its worker and instructions."
            : "The task has no replacement. No work was assigned.",
        ]
      }
    } else if (
      // On a resend these say only that the request could not be looked at, not what the first one did.
      !modal.resend &&
      response.ok === false &&
      ["not_configured", "temporarily_unavailable", "permission_denied"].includes(String(response.code))
    ) {
      title = "Rework refused"
      lines = operationFeedback(response)
    }
    if (!title) {
      this.modal = {
        ...modal,
        action: {
          ...action,
          confirm: "retry",
          warning:
            "The answer was lost or unclear, so a replacement for runtime task " +
            text(args.task_id) +
            " may already exist. Retry sends the same request with the same operation ID and cannot assign the work twice. Esc sends nothing.",
          review: operationFeedback(response),
        },
        input: "",
        word: "retry",
        scroll: 0,
        resend: true,
      }
      return this.inform("Rework unconfirmed. Check the task or retry the same request.", true)
    }
    try {
      await this.refresh()
    } finally {
      this.info(title, lines)
      this.inform(title === "Rework assigned" ? title + " · " + lines[0] : response.message, !response.ok)
    }
  }

  private async execute(modal: Extract<Modal, { kind: "confirm" }>) {
    const { action, args } = modal
    const origin = this.modalScope
    this.modal = undefined
    // A prompt prepared under another project, epoch or selection cannot authorize anything now, and neither can a
    // runtime status that is no longer the one it was prepared for (passive, owned elsewhere, stopped, unknown).
    if (action.command !== "workspace_select" && this.stale(origin)) {
      this.inform("The project or selection changed since this was prepared. Nothing was sent. Prepare it again.", true)
      return
    }
    if (modal.permission) return this.submitPermission(origin, modal.permission, args)
    if (modal.policy) return this.submitPolicy(origin, modal.policy, args)
    if (action.provider) {
      const change = action.provider
      if (this.selection.view !== "Providers" || change.page !== this.data.providers)
        return this.inform("Settings changed. Review again.", true)
      if (change.kind === "test") {
        this.networkPending = "Checking " + change.item.config.id
        try {
          this.onNetworkStart?.()
          const result = await checkProvider(this.backend.call, change, args)
          if (this.stale(origin) || this.modal) return
          await this.refresh()
          if (this.selection.view !== "Providers" || this.modal) return
          const page = this.data.providers
          if (!page || page.revision !== change.page.revision || result.kind === "stale")
            return this.info("Settings changed", [
              "The check no longer identifies the current connection. Review the address before testing again.",
              ...this.data.issues,
            ])
          if (result.kind === "failed") return this.info(result.title, [result.message])
          const item = page.items.find((i) => i.config.id === change.item.config.id)
          if (!item || item.blocked || JSON.stringify(item) !== JSON.stringify(change.item))
            return this.info("Check unconfirmed", ["Refresh settings and check the connection again."])
          this.form(modelChoices(page, item, result))
          return
        } finally {
          this.networkPending = undefined
        }
      }
      this.networkPending = "Saving provider settings"
      try {
        this.onNetworkStart?.()
        const result = await saveProvider(this.backend.call, change, args)
        if (this.stale(origin) || this.modal) return
        if (result.saved) {
          this.selection.search = ""
          this.rows = []
          this.index = this.scroll = 0
          this.focus = "list"
        }
        await this.refresh()
        if (!result.saved) {
          const draft = result.conflict ? providerDraft(change, this.data.providers, modal.values) : undefined
          if (draft) {
            this.form(draft)
            this.inform("Settings changed. Draft kept. Review the new values before saving.", true)
          } else this.info(result.title, [result.message, ...this.data.issues])
          return
        }
        if (this.data.providers?.revision !== result.revision) {
          this.info("Saved · Check current settings", [
            "The save was confirmed but the latest settings could not be matched. Review the list before continuing.",
            ...this.data.issues,
          ])
          return
        }
        const index = this.rows.findIndex((row) => row.id === providerKey(result.id))
        this.index = index < 0 && !this.data.providers.items.length ? 0 : index
        this.inform(result.message)
        return
      } finally {
        this.networkPending = undefined
      }
    }
    if (action.network) {
      if (this.selection.view !== "Network" || this.data.network?.status !== action.network.status)
        return this.inform("Selection changed. Check status.", true)
      const method = action.network.guide.method
      this.networkPending =
        method === "peers.check"
          ? "Checking connection"
          : method === "node.sync"
            ? "Checking delivery queue"
            : "Applying network change"
      try {
        this.onNetworkStart?.()
        const result = await submitNetwork(this.backend.call, action.network, args)
        if (this.stale(origin) || this.modal) return
        let target: string | undefined
        if (result.ok && action.network.status.initialized) {
          if (method === "agents.register") target = agentRowId(String(result.data.agent))
          if (method.startsWith("peers.") && method !== "peers.revoke")
            target = peerRowId(String(result.data.peer ?? result.data.id))
          if (method === "channels.create")
            this.setRoom("Channels", action.network.status.node, String(result.data.channel))
          if (method === "tasks.decide" || method === "channels.master") {
            // A filtered decision can disappear. Never land on another task with the same shortcut.
            this.selection.search = ""
            this.rows = []
            this.scroll = this.index = 0
            this.focus = "list"
            this.detail = {}
          }
          if (method === "permissions.grant" || method === "permissions.notify")
            target = memberRowId(String(result.data.channel), String(result.data.member))
        }
        if (target) this.selection.search = ""
        await this.refresh()
        if (!result.ok) {
          this.info(result.uncertain ? "Check network status" : "Network change refused", [
            result.message,
            "The request was not repeated. Close this message and review the network before trying again.",
            ...this.data.issues,
          ])
          this.inform(result.uncertain ? "Check the outcome before retrying." : "Review the latest settings.", true)
          return
        }
        if (target) {
          const index = this.rows.findIndex((r) => r.id === target)
          if (index >= 0) {
            this.index = index
            this.scroll = 0
            this.focus = "list"
          }
        }
        const latest = this.data.network?.status
        if (
          latest?.initialized &&
          action.network.status.initialized &&
          latest.node === action.network.status.node &&
          (method.startsWith("peers.") || method === "node.sync")
        ) {
          const details = peerFollowup(action.network.guide.method, result.data, latest)
          if (details) return this.info(details.title, details.lines)
        }
        if (!this.data.issues.length) this.inform(result.message)
        return
      } finally {
        this.networkPending = undefined
      }
    }
    if (action.command?.startsWith("runtime_") && action.command !== "runtime_settings") {
      const kind = runtimeFacts(this.data).kind
      const activating = action.command === "runtime_control" && args.action === "activate"
      const retrying = activating && typeof args.expected_startup === "string"
      if (retrying) {
        const shown = object(this.data.runtime_state)
        const fresh = await this.backend.call("runtime_state", {})
        const now = object(fresh.data)
        if (
          !fresh.ok ||
          this.stale(origin) ||
          this.modal ||
          !shown.project ||
          shown.project !== now.project ||
          shown.queued_messages !== now.queued_messages ||
          shown.settings_revision !== now.settings_revision ||
          startupRetry(shown) !== args.expected_startup ||
          startupRetry(now) !== args.expected_startup
        ) {
          this.inform("Startup state changed. Nothing was sent. Refresh and review the queue again.", true)
          return
        }
      }
      const allowed =
        action.command === "runtime_control"
          ? args.action === "activate"
            ? retrying
              ? kind === "active"
              : kind === "idle"
            : true
          : kind === "active" || kind === "idle"
      if (!allowed) {
        this.inform(
          "The native runtime is not in the state this was prepared for. Nothing was sent. Refresh and check it.",
          true,
        )
        return
      }
    }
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
    // A resend skips this: if the first request was saved, the task has changed, and the runtime repeats its recorded answer.
    if (isRework(action, args) && !modal.resend) {
      const issue = await this.reworkIssue(action, args)
      if (issue) return this.inform(issue + " Nothing was sent. Open the rework again to review it.", true)
    }
    // The checks above awaited: look again at the project and selection immediately before dispatching.
    if (action.command !== "workspace_select" && this.stale(origin, false)) {
      this.inform("The project or selection changed while this was being checked. Nothing was sent.", true)
      return
    }
    let response: Awaited<ReturnType<Coordinator["call"]>>
    try {
      response = await this.backend.call(action.command, args)
    } catch (error) {
      if (action.command === "agent_recover") return this.interruptedRecovery()
      if (modal.draft) response = { ok: false, code: "outcome_uncertain", message: "Task update unconfirmed." }
      else if (action.command === "message_send") response = { ok: false, message: "Message operation interrupted." }
      else if (action.deployment)
        response = { ok: false, code: "outcome_uncertain", message: "Deployment unconfirmed." }
      else if (action.command === "runtime_settings")
        response = { ok: false, code: "outcome_uncertain", message: "Settings update unconfirmed." }
      else if (isRework(action, args))
        response = { ok: false, code: "outcome_uncertain", message: "Rework unconfirmed." }
      else throw error
    }
    // The answer belongs to the project and selection it was asked under. If they moved on, none of its text, receipt
    // or draft is applied here, and the operator is told only that a result arrived for something else.
    if (action.command !== "workspace_select" && this.stale(origin, false)) {
      if (action.deployment && deploymentOutcome(args, response) === "uncertain")
        return this.inform("Deployment unconfirmed. Check the previous project before deploying again.", true)
      this.inform(
        response.ok === true
          ? "A change finished in the previous project or selection. Open it there to check the result."
          : "A request for the previous project or selection did not complete. Open it there to check; nothing was repeated.",
        response.ok !== true,
      )
      return
    }
    if (action.command === "runtime_settings" && response.ok !== true) return this.settingsRefused(modal, response)
    if (action.deployment) {
      const outcome = deploymentOutcome(args, response)
      if (outcome === "uncertain") return this.deploymentRefused(modal, origin, true)
      if (outcome === "changed") return this.deploymentRefused(modal, origin, false)
      if (outcome === "refused")
        return this.deploymentRefused(
          modal,
          origin,
          false,
          response.message || "Deployment refused. Check your entries.",
        )
    }
    if (isRework(action, args)) return this.reworkResult(modal, response)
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
      // Chat drafts, in-flight sends and streaming state belong to the
      // workspace they were typed in. Retain the outgoing state under its
      // originating project and load the incoming project's own state.
      this.generation++
      this.chatScopes.set(this.project, this.chat)
      this.project = String(args.path)
      this.chat = this.chatScopes.get(this.project) ?? defaultChatState()
      this.chatScopes.delete(this.project)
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
    if (modal.kind === "policy") {
      const reader = modal.reader
      if (key.paste && reader.editing === undefined) return
      this.inform("")
      if (!key.ctrl && !key.paste && reader.editing === undefined && (name === "x" || name === "s")) {
        if (this.stale(this.modalScope)) {
          this.modal = undefined
          return this.inform("Project changed. Nothing was sent.", true)
        }
        const review = reader.review(this.project, name === "s")
        if (!review && !permissionProject(this.project, 4096))
          return this.inform("The project path cannot be shown safely. This change is unavailable.", true)
        if (!review)
          return this.inform(name === "x" ? "No verified entry to revoke." : "No verified changes to save.", true)
        this.modal = {
          kind: "confirm",
          policy: reader,
          action: {
            title: review.title,
            command: "runtime_permission",
            review: review.review,
            reviewQuote: review.quotes,
          },
          args: review.args,
          values: [],
          input: "",
          word: review.word,
          scroll: 0,
          reviewNext: 0,
          coverage: { width: 0, through: 0 },
        }
        return
      }
      if (!key.ctrl && !key.paste && reader.editing === undefined && name === "r") {
        this.modal = undefined
        return this.showPolicy(reader)
      }
      if ((name === "escape" || name === "q") && reader.editing === undefined && !key.paste) {
        this.modal = undefined
        this.inform("")
        return
      }
      reader.navigate(name ?? "", key.character ?? "", page, key.ctrl)
      return
    }
    if (modal.kind === "connections") {
      const picker = modal.picker
      if (key.paste) return
      this.inform("")
      if (name === "escape" || name === "left") {
        if (picker.profile) picker.back()
        else {
          this.modal = undefined
          await this.refresh()
        }
        return
      }
      if (picker.profile) {
        if (!key.ctrl && (key.character ?? "").toLowerCase() === "c") {
          this.inform(await picker.load(this.backend.call, this.backend.copyConnection ?? (async () => false)))
        } else {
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
                      : name === "end"
                        ? 2000
                        : 0
          picker.scroll = step(picker.scroll, delta, 2001)
        }
      } else if (name === "return" || name === "right") {
        if (picker.choices.length) await picker.load(this.backend.call)
      } else if (name === "home" || name === "end") {
        picker.index = name === "home" ? 0 : Math.max(0, picker.choices.length - 1)
      } else if (name === "up" || name === "down" || name === "pageup" || name === "pagedown") {
        picker.index = step(
          picker.index,
          name === "up" ? -1 : name === "down" ? 1 : name === "pageup" ? -page : page,
          picker.choices.length,
        )
      } else {
        const next = edited(picker.query, key, 64)
        if (next !== picker.query) {
          picker.query = next
          picker.index = 0
        }
      }
      return
    }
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
    if (modal.kind === "permission") {
      if (key.paste || key.ctrl || key.meta) return
      if (name === "escape") {
        this.modal = undefined
        this.inform("")
        return
      }
      if (this.stale(this.modalScope)) return this.permissionChanged()
      if (name === "right" || name === "left") {
        const requests = this.pendingPermissions()
        const index = requests.findIndex((r) => r.id === modal.request.id)
        if (!requests.length) return this.permissionChanged()
        return this.showPermission(requests[(index + requests.length + (name === "right" ? 1 : -1)) % requests.length]!)
      }
      if (name === "d") {
        const origin = this.modalScope
        this.modal = undefined
        await this.submitPermission(origin, modal.request, {
          action: "decide",
          request_id: modal.request.id,
          decision: "deny",
        })
        return
      }
      const { choices, quotes, projectLine } = modal.fileReview?.details ?? requestReview(modal.request, this.project)
      const choice = choices.get(name ?? "")
      if (choice && projectLine) {
        this.inform("")
        this.modal = {
          kind: "confirm",
          permission: modal.request,
          fileReview: modal.fileReview,
          action: {
            title: choice === "persistent" ? "Persistent rule" : "Allow " + choice,
            command: "runtime_permission",
            review: [
              projectLine,
              ...(object(this.data.runtime_state?.permissions).unsaved_policy
                ? ["This decision also saves active restrictions. Check Permissions before continuing."]
                : []),
              ...grantReview(modal.request, choice),
            ],
            reviewQuote: quotes,
          },
          args: {
            action: "decide",
            request_id: modal.request.id,
            decision: choice,
            ...(modal.fileReview ? { review_id: modal.fileReview.review_id } : {}),
          },
          values: [],
          input: "",
          word: choice === "persistent" ? "always" : "allow",
          scroll: 0,
          reviewNext: 0,
          coverage: { width: 0, through: 0 },
        }
        return
      }
      const delta =
        name === "up"
          ? -1
          : name === "down"
            ? 1
            : name === "pageup"
              ? -page
              : name === "pagedown" || name === "return"
                ? page
                : name === "home"
                  ? -permissionRows
                  : name === "end"
                    ? permissionRows
                    : 0
      if (delta) modal.scroll = step(modal.scroll, delta, permissionRows + 1)
      return
    }
    if (name === "escape") {
      if (modal.kind === "confirm" && modal.policy) {
        if (this.stale(this.modalScope)) {
          this.modal = undefined
          return this.inform("Project changed. Nothing was sent.", true)
        }
        this.modal = { kind: "policy", reader: modal.policy }
        return this.inform("")
      }
      if (modal.kind === "confirm" && modal.permission) {
        if (this.stale(this.modalScope)) return this.permissionChanged()
        return this.showPermission(modal.permission, modal.fileReview)
      }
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
        const limit = modal.kind === "confirm" && modal.fileReview ? permissionRows : 2000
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
                    ? -limit
                    : limit
        modal.scroll = step(modal.scroll, delta, limit + 1)
        return
      }
    }
    if (modal.kind === "info") {
      if (modal.setup && !key.ctrl && !key.meta && !key.paste && (name === "e" || name === "p" || name === "c")) {
        const setup = modal.setup
        const { prompt, origin } = setup
        if (this.stale(origin)) {
          this.modal = undefined
          return this.inform("Project changed. Refresh first.", true)
        }
        if (name === "e") {
          this.inform("")
          this.modal = { kind: "form", action: setup.action, values: setup.values, field: 0 }
          return
        }
        if (!prompt) return
        if (name === "p") {
          setup.preview = !setup.preview
          modal.title = setup.preview ? "Session prompt" : setup.action.title
          modal.lines = setup.preview ? prompt.body.split("\n") : setup.steps
          modal.scroll = 0
          return this.inform("")
        }
        const latest = await this.backend.call("sessions_list").catch(() => null)
        if (
          this.modal !== modal ||
          this.stale(origin) ||
          !latest?.ok ||
          !currentSessionPrompt(latest.data, this.project, prompt) ||
          !prompt.body.split("\n").every((line) => !line || this.keepEvidence(line, origin.epoch))
        )
          return this.inform("Setup changed. Refresh before copying.", true)
        let copied = false
        try {
          copied = (await this.backend.copyConnection?.(prompt.body)) === true
        } catch {
          /* Preview remains available. */
        }
        if (this.modal === modal)
          this.inform(copied ? "Session prompt copied." : "Clipboard unavailable. Use preview.", !copied)
        return
      }
      if (modal.deployment) {
        if (name === "r" && !key.ctrl && !key.paste) {
          this.modal = undefined
          return this.deploymentRefused(modal.deployment, modal.deployment.origin, false)
        }
        return
      }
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
      if (
        key.ctrl &&
        name === "e" &&
        (modal.action.network || modal.action.deployment || modal.action.provider) &&
        modal.action.fields?.length
      ) {
        this.modal = { kind: "form", action: modal.action, values: modal.values, field: 0 }
        this.inform("")
        return
      }
      if (modal.reviewNext !== undefined) {
        // Only accept a fresh confirmation word after presenting the decision.
        modal.input = ""
        if (name === "return") {
          modal.scroll = modal.reviewNext
          this.inform("")
        } else if (key.character) this.inform("Enter shows the next page.")
        return
      }
      if (key.ctrl && name === "e" && modal.action.command === "message_send" && modal.args.__workspace_epoch)
        return this.editMessage(messageDraft(this.backend, this.project, this.data, modal.args))
      if (name === "return") {
        if (modal.input === modal.word) await this.execute(modal)
        else {
          modal.input = ""
          this.inform(
            modal.word === "cancel task"
              ? "Esc to go back. Type cancel task."
              : "Type " + modal.word + " then Enter, or Esc to cancel.",
            true,
          )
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
        if (
          modal.action.provider &&
          modal.values[modal.field] !== current &&
          unbindReference(fields, modal.values, field.name)
        )
          this.inform("Credential reference cleared.")
      } else if (!field.options) {
        editField(modal, current, key)
        const value = modal.values[modal.field]!
        if (modal.action.provider && value !== current && unbindReference(fields, modal.values, field.name))
          this.inform("Credential reference cleared.")
        if (
          modal.action.provider &&
          value !== current &&
          (!visibleValue(value) || (field.name === "base_url" && /[?#@]/.test(value)))
        ) {
          modal.values[modal.field] = ""
          modal.cursor = undefined
          throw new Error("Hidden or unsafe input cleared.")
        }
        if (modal.edit && value && value !== current && !this.keepEvidence(value)) {
          modal.values[modal.field] = "[REDACTED]"
          modal.cursor = undefined
          throw new Error("Remove credentials. Ctrl+U clears this protected field.")
        }
      }
    }
  }

  private insertChat(cursor: number, text: string) {
    const current = this.chat.input
    if (current.length + text.length > fieldLimit) {
      // Refuse the whole insertion intact. Never slice mid-cluster or trim an
      // unrelated suffix to make room; the cursor stays on its boundary.
      this.inform(
        `The chat draft accepts up to ${fieldLimit} UTF-16 units. Nothing was added; shorten the text first.`,
        true,
      )
      return
    }
    this.chat.input = current.slice(0, cursor) + text + current.slice(cursor)
    this.chat.cursor = cursor + text.length
    this.chatEdited()
  }

  /** An explicit edit of the draft is the operator's visible resolution of an
   * uncertain send. Navigation alone never clears the latch. */
  private chatEdited() {
    if (this.chat.sendState === "uncertain") this.chat.sendState = undefined
  }

  private async chatKey(key: Stroke): Promise<void> {
    const name = key.name
    const raw = key.character ?? ""
    if (key.paste && raw) {
      this.insertChat(this.chat.cursor, raw)
      return
    }
    if (!key.paste && key.ctrl && name === "g") return this.openPendingPermission()
    if (key.ctrl && name === "b") {
      this.chat.sidePanel = !this.chat.sidePanel
      return
    }
    if (key.ctrl && name === "p") {
      this.modal = { kind: "commands", index: 0, input: "" }
      return
    }
    if (name === "tab") {
      await this.go(
        views[
          (views.findIndex((view) => view === this.selection.view) + (key.shift ? -1 : 1) + views.length) % views.length
        ]!,
      )
      return
    }
    // Most terminals send Shift+Enter as a plain Enter, so a trailing backslash or
    // Alt+Enter also starts a new line.
    if (name === "return" && !key.shift && !key.meta && this.chat.input[this.chat.cursor - 1] === "\\") {
      this.chat.input = this.chat.input.slice(0, this.chat.cursor - 1) + this.chat.input.slice(this.chat.cursor)
      this.insertChat(this.chat.cursor - 1, "\n")
      return
    }
    if ((key.shift || key.meta) && name === "return") {
      this.insertChat(this.chat.cursor, "\n")
      return
    }
    if (name === "return") {
      await this.sendChat()
      return
    }
    if (name === "backspace") {
      if (this.chat.cursor > 0) {
        const start = clusterStart(this.chat.input, this.chat.cursor)
        this.chat.input = this.chat.input.slice(0, start) + this.chat.input.slice(this.chat.cursor)
        this.chat.cursor = start
        this.chatEdited()
      }
      return
    }
    if (name === "delete") {
      if (this.chat.cursor < this.chat.input.length) {
        const end = clusterEnd(this.chat.input, this.chat.cursor)
        this.chat.input = this.chat.input.slice(0, this.chat.cursor) + this.chat.input.slice(end)
        this.chatEdited()
      }
      return
    }
    if (name === "home") this.chat.cursor = 0
    else if (name === "end") this.chat.cursor = this.chat.input.length
    else if (name === "left") this.chat.cursor = clusterStart(this.chat.input, this.chat.cursor)
    else if (name === "right") this.chat.cursor = clusterEnd(this.chat.input, this.chat.cursor)
    else if (name === "pageup") this.chat.scroll += 10
    else if (name === "pagedown") this.chat.scroll = Math.max(0, this.chat.scroll - 10)
    else if (raw && !key.ctrl) this.insertChat(this.chat.cursor, raw)
  }

  private async sendChat(): Promise<void> {
    // The settlement of a send belongs to the workspace state that started it.
    // A late result must never read, clear or resend another workspace's draft,
    // even when the text is identical.
    const state = this.chat
    const sent = state.input
    const content = sent.trim()
    if (!content) return
    const reason = chatHold(this.data)
    if (reason) return this.inform("Draft kept. " + reason, true)
    // One in-flight send per workspace state: a repeated or buffered Enter
    // must never hand the same text to the master twice.
    if (state.sending !== undefined) {
      this.inform("The previous message is still being sent. Finish it before sending again.", true)
      return
    }
    // An uncertain handoff stays latched until the operator visibly resolves
    // it by editing the draft. Enter alone never resends it.
    if (state.sendState === "uncertain") {
      this.inform(
        "The last send is unconfirmed and will not be resent automatically. Check the transcript, then edit or clear the draft to decide again.",
        true,
      )
      return
    }
    state.sending = sent
    state.sendState = "sending"
    // What this send was asked under. The draft's own settlement follows its state; what is SHOWN follows the
    // workspace and selection, so a reply that comes back after a round trip is still not this view's to quote.
    const asked = this.scope()
    let result: Awaited<ReturnType<Coordinator["call"]>>
    try {
      result = await this.backend.call("runtime_chat", { content })
    } catch (error) {
      result = {
        ok: false,
        code: "outcome_uncertain",
        message: clean((error as Error)?.message ?? "The send was interrupted."),
      }
    }
    state.sending = undefined
    const visible = () => this.chat === state && !this.stale(asked, false)
    const outcome = (result as typeof result & { outcome?: string }).outcome
    const uncertain =
      result.ok !== true &&
      (result.code === "outcome_uncertain" ||
        outcome === "unknown" ||
        outcome === "uncertain" ||
        /check the outcome before retrying/i.test(result.message ?? ""))
    if (result.ok === true) {
      state.sendState = undefined
      // Remove exactly the confirmed snapshot. Text typed or pasted while the
      // call was in flight is the operator's newer draft and is never cleared.
      const current = state.input
      if (current === sent) {
        state.input = ""
        state.cursor = 0
      } else if (current.startsWith(sent)) {
        state.input = current.slice(sent.length)
        state.cursor = Math.max(0, state.cursor - sent.length)
      } else if (visible())
        this.inform("Message sent. The draft changed while sending, so it was kept for review.", false)
      if (!visible()) this.inform("Message sent in the previous workspace. Its draft was updated there.", false)
    } else if (uncertain) {
      // The master may already have the text. Never resend it automatically.
      state.sendState = "uncertain"
      this.inform(
        visible()
          ? "Send unconfirmed: " +
              clean(result.message ?? "the handoff outcome is unknown.") +
              " The draft is kept. Check the transcript before deciding; it will not be resent automatically."
          : "A send from the previous workspace is unconfirmed. Return to it and check the transcript; nothing is resent automatically.",
        true,
      )
    } else {
      state.sendState = undefined
      const reason = String(object(result.data).reason ?? "")
      // Nothing from a failure for another workspace is shown here, not even its text.
      this.inform(
        visible()
          ? clean(result.message ?? "The master is unavailable.") +
              (reason === "activation_required"
                ? " Nothing was started. Use Ctrl+P → Start native runtime to deliver them deliberately."
                : "") +
              " The draft is kept."
          : "A send from the previous workspace did not go through. Open it there to review its draft.",
        true,
      )
    }
  }

  private async pollChatEvents(): Promise<void> {
    // Events are applied only to the chat state, project and selection that asked for them. A late answer from another
    // workspace (or from the same one before a round trip) carries a prompt, a delta or a cursor that is not this one's.
    const state = this.chat
    const asked = this.scope()
    const result = await this.backend.call("runtime_events", {
      since: state.eventSeq,
      wait_ms: 0,
      limit: 200,
    })
    if (this.chat !== state || this.stale(asked, false)) return
    if (!result.ok) return
    for (const event of entries(object(result.data).events)) {
      if (String(event.agent_id) !== "master") continue
      switch (String(event.type)) {
        case "turn_started":
          this.chat.turnActive = true
          this.chat.scroll = 0
          break
        case "turn_completed":
          this.chat.turnActive = false
          this.chat.pendingText = String(object(event.data).text ?? "")
          break
        case "text_delta":
          this.chat.turnActive = true
          this.chat.pendingText += String(object(event.data).delta ?? "")
          break
      }
    }
    const seq = object(result.data).seq
    this.chat.eventSeq = typeof seq === "number" ? seq : this.chat.eventSeq
    const items = entries(this.data.runtime_transcript?.items ?? [])
    const lastAssistant = [...items].reverse().find((i) => i.kind === "assistant")
    if (this.chat.pendingText && lastAssistant && String(lastAssistant.text ?? "") === this.chat.pendingText)
      this.chat.pendingText = ""
  }

  pendingPermissions(): Fields[] {
    if (this.data.runtime_state?.withheld !== undefined) return []
    return entries(object(object(this.data.runtime_state).permissions).pending)
  }

  private async showPermission(request: Fields, fileReview?: FileReview): Promise<void> {
    const recovery = permissionRecovery(this.data.runtime_state?.permissions, visibleTarget)
    if (recovery.blocked) {
      this.inform("Permission storage unavailable.", true)
      return this.info("Permission storage", [recovery.message, "No decision was sent."])
    }
    this.inform("")
    const view: Extract<Modal, { kind: "permission" }> = {
      kind: "permission",
      request: structuredClone(request),
      scroll: 0,
      fileReview,
    }
    this.modal = view
    if (fileReview || request.review_required !== true || request.incomplete !== true) return
    const origin = this.scope()
    const project = this.data.runtime_state?.project
    if (typeof project !== "string" || project !== this.project) return
    this.networkPending = "Checking permission request"
    try {
      this.onNetworkStart?.()
      const response = await this.backend.call("runtime_permission", { action: "review", request_id: request.id })
      const full = await completePermissionReview(response, project, view.request)
      if (this.modal !== view) return
      const current = this.pendingPermissions().filter((r) => r.id === request.id)
      if (
        this.stale(origin) ||
        project !== this.data.runtime_state?.project ||
        current.length !== 1 ||
        JSON.stringify(current[0]) !== JSON.stringify(view.request)
      )
        return this.permissionChanged()
      if (full) view.fileReview = { review_id: full.review_id, details: requestReview(full.request, project) }
    } catch {
      // A failed detail read leaves the summary visible for denial only.
      if (this.modal === view && this.stale(origin)) this.permissionChanged()
    } finally {
      this.networkPending = undefined
    }
  }

  private async submitPolicy(origin: Scope | undefined, reader: PermissionInspector, body: Fields): Promise<void> {
    const saving = body.action === "save_policy"
    const reviewed = reader.review(this.project, saving)
    if (this.stale(origin) || !reviewed || JSON.stringify(reviewed.args) !== JSON.stringify(body))
      return this.inform("Review changed. Nothing was sent.", true)
    this.networkPending = "Reading runtime permissions"
    let sent = false
    try {
      this.onNetworkStart?.()
      const check = await this.backend.call("runtime_state", {})
      if (this.stale(origin) || this.modal) return this.inform("Project changed. Nothing was sent.", true)
      const state = object(check.data)
      if (
        !check.ok ||
        state.available !== true ||
        state.project !== this.project ||
        !reader.matchesPolicy(object(state.permissions))
      ) {
        this.inform("Nothing was sent.", true)
        return this.info("Review changed", [
          "The current policy no longer matches the reviewed entry or could not be checked.",
          "Nothing was sent. Reopen permissions and review the current policy.",
        ])
      }
      this.networkPending = saving ? "Saving policy" : "Revoking permission"
      this.onNetworkStart?.()
      sent = true
      const result = await this.backend.call("runtime_permission", body).catch(() => undefined)
      const moved = () => this.inform("Check the previous project or selection. Nothing was repeated.", true)
      if (this.stale(origin) || this.modal) return moved()
      const confirmed = permissionReceipt(result, body)
      const failure = permissionFailure(result, body)
      const before = this.data
      await this.refresh().catch(() => false)
      if (this.stale(origin) || this.modal) return moved()
      const view = this.data === before ? undefined : this.data.runtime_state
      const policy = object(view?.permissions)
      const next = new PermissionInspector(policy)
      if (confirmed) {
        const title = saving ? "Policy saved." : reader.section === "grants" ? "Grant revoked." : "Rule revoked."
        this.inform(title)
        if (
          view?.available !== true ||
          view.project !== this.project ||
          !next.editable ||
          next.recovery.pending ||
          (saving
            ? policy.policy_revision !== object(result?.data).policy_revision
            : [...entries(policy.rules), ...entries(policy.grants)].some((item) => item.id === body.id))
        )
          return this.info(title, [
            "The latest policy changed again or could not be checked. Reopen permissions to verify current access.",
          ])
        next.select(reader.section, reader.query)
        this.modal = { kind: "policy", reader: next }
        return
      }
      if (failure === "refused") {
        this.inform("Permission change refused.", true)
        return this.info("Permission change refused", [
          clean(result?.message) || "Review the current permissions before trying again.",
        ])
      }
      const title =
        failure === "active_only"
          ? "Active only in this session"
          : failure === "session_revoked"
            ? "Session grant withdrawn"
            : "Policy change unconfirmed"
      this.inform(title, true)
      this.info(title, [
        failure === "active_only"
          ? "Access may return after restart. Check storage and reopen permissions to save restrictions."
          : failure === "session_revoked"
            ? "The session grant is gone but its record could not be saved."
            : permissionObservation(view, origin?.project, body, reader.current, permissionReceipt),
        "Nothing was repeated.",
      ])
    } catch {
      this.inform(
        sent ? "Policy change unconfirmed. Check permissions." : "Could not verify the policy. Nothing was sent.",
        true,
      )
    } finally {
      this.networkPending = undefined
    }
  }

  private async showPolicy(previous?: PermissionInspector): Promise<void> {
    const origin = this.scope()
    this.networkPending = "Reading runtime permissions"
    try {
      this.onNetworkStart?.()
      const result = await this.backend.call("runtime_state", {}).catch(() => null)
      if (this.stale(origin) || this.modal) return
      const rt = object(result?.data)
      if (result?.ok !== true || rt.available !== true || !rt.project || rt.project !== this.project)
        return this.inform("Permission history unavailable. Check the runtime.", true)
      const reader = new PermissionInspector(structuredClone(object(rt.permissions)))
      if (previous) reader.select(previous.section, previous.query)
      this.inform("")
      this.modal = { kind: "policy", reader }
    } finally {
      this.networkPending = undefined
    }
  }

  private async openPendingPermission(): Promise<void> {
    const request = this.pendingPermissions()[0]
    if (!request) {
      const state = this.data.runtime_state
      const policy = object(state?.permissions)
      if (state?.available !== true || policy.unavailable === true || !Array.isArray(policy.pending))
        return this.inform("Permission status unavailable. Check the runtime.", true)
      // Some older snapshots report only the pending list.
      if (Object.keys(policy).every((key) => key === "pending"))
        return this.inform("No pending permission. History unavailable.")
      return this.showPolicy()
    }
    return this.showPermission(request)
  }

  private permissionChanged(reason = "This permission request is no longer current here."): void {
    // A different reviewer can resolve the request while confirmation is open.
    // Keep the outcome readable across Chat refreshes and on narrow terminals.
    this.inform("No decision was sent. " + reason, true)
    this.info("Request unavailable", [
      "No decision was sent.",
      reason,
      "Check the current permissions before trying again.",
    ])
  }

  private async submitPermission(origin: Scope | undefined, request: Fields, body: Fields): Promise<void> {
    if (this.stale(origin) || runtimeFacts(this.data).kind !== "active") return this.permissionChanged()
    this.networkPending = "Checking permission request"
    let sent = false
    try {
      this.onNetworkStart?.()
      const fresh = await this.backend.call("runtime_state", {})
      if (this.stale(origin) || this.modal) return this.inform("The project changed. No decision was sent.", true)
      if (!fresh.ok) return this.permissionChanged("Could not verify the request. Check the runtime.")
      const state = object(fresh.data)
      const policy = object(state.permissions)
      const recovery = permissionRecovery(policy, visibleTarget)
      if (
        recovery.blocked ||
        JSON.stringify(policy.unsaved_policy) !==
          JSON.stringify(object(this.data.runtime_state?.permissions).unsaved_policy)
      ) {
        this.inform("No decision was sent. Review the policy.", true)
        return this.info("Check permission policy", [
          recovery.blocked ? recovery.message : "Unsaved restrictions changed. Refresh and review them first.",
          "No decision was sent.",
        ])
      }
      const ids = entries(policy.pending).filter((r) => r.id === request.id)
      if (
        state.available !== true ||
        state.project !== this.project ||
        state.project !== this.data.runtime_state?.project ||
        ids.length !== 1 ||
        JSON.stringify(ids[0]) !== JSON.stringify(request)
      )
        return this.permissionChanged()
      this.networkPending = "Sending permission decision"
      this.onNetworkStart?.()
      sent = true
      const result = await this.backend.call("runtime_permission", body).catch(() => undefined)
      if (this.stale(origin) || this.modal) {
        this.inform(
          "A permission decision was sent for the previous project or selection. Check it there. Nothing was repeated.",
          true,
        )
        return
      }
      const confirmed = permissionReceipt(result, body, request)
      const refused = permissionFailure(result, body) === "refused"
      const before = this.data
      await this.refresh().catch(() => false)
      if (this.stale(origin) || this.modal)
        return this.inform("Check the previous project or selection. Nothing was repeated.", true)
      if (confirmed) {
        this.inform(body.decision === "deny" ? "Denied." : "Approved.")
        this.decisionNotice = { scope: this.scope(), issue: this.preferenceError || this.data.issues[0] }
        return
      }
      if (refused) {
        this.inform("Permission refused.", true)
        return this.info("Permission refused", [
          clean(result?.message) || "Check the current request and permissions before trying again.",
        ])
      }
      const observation = permissionObservation(
        this.data !== before ? this.data.runtime_state : undefined,
        origin?.project,
        body,
        request,
        permissionReceipt,
      )
      this.inform("Permission unconfirmed. Nothing was repeated.", true)
      this.info("Permission unconfirmed", [
        observation,
        "Nothing was repeated.",
        ...(typeof request.id === "string" && /^perm_[a-f0-9]{20}$/.test(request.id)
          ? ["", "Request ID · " + request.id]
          : []),
      ])
    } catch {
      if (!sent && !this.stale(origin) && !this.modal)
        return this.permissionChanged("Could not verify the request. Check the runtime.")
      this.inform(
        sent
          ? "Permission unconfirmed. Check history before deciding again."
          : "Could not verify this request. No decision was sent.",
        true,
      )
    } finally {
      this.networkPending = undefined
    }
  }

  async key(key: Stroke, page = 10): Promise<boolean> {
    const name = key.name
    if (key.ctrl && name === "c") return true
    if (this.decisionNotice) this.inform("")
    if (this.inputIssue) {
      if (name === "escape") this.inputIssue = ""
      return false
    }
    try {
      if (key.rejected === "confirmation") {
        if (this.modal?.kind === "confirm") {
          this.modal.input = ""
          this.inform("Type one key at a time.", true)
        }
        return false
      }
      if (key.rejected === "buffer")
        throw new InputIssue("Too many keys at once. Pending keys were discarded. Check the draft before continuing.")
      if (key.rejected === "paste")
        throw new InputIssue(`Paste exceeds ${fieldLimit} UTF-16 units. Shorten the text and try again.`)
      if (this.modal) {
        await this.modalKey(key, page)
        return false
      }
      if (
        (this.selection.view === "Network" || this.selection.view === "Providers") &&
        !this.data.issues.length &&
        !key.paste
      )
        this.inform("")
      if (!key.paste && key.ctrl && name === "n") {
        if (this.selection.view !== "Network") await this.go("Network")
        else if (!this.networkOnly) await this.go(this.returnView)
        return false
      }
      if (this.selection.view === "Chat") {
        await this.chatKey(key)
        return false
      }
      if (key.paste) return false
      if (name === "q") return true
      const char = (key.character ?? "").toLowerCase()
      if (this.selection.view === "Providers" && (name === "tab" || /^[0-9]$/.test(char))) {
        if (!this.networkOnly && name !== "tab") await this.go(views[Number(char)]!)
      } else if (this.selection.view === "Network" && (name === "tab" || /^[0-9]$/.test(char))) {
        const section = this.data.network?.section ?? "Setup"
        const next =
          name === "tab"
            ? (sections.indexOf(section) + (key.shift ? -1 : 1) + sections.length) % sections.length
            : Number(char)
        if (sections[next] && sections[next] !== section && this.data.network?.status.initialized)
          await this.go("Network", undefined, undefined, sections[next])
      } else if (/^[0-9]$/.test(char)) await this.go(views[Number(char)]!)
      else if (name === "tab")
        await this.go(
          views[
            (views.findIndex((view) => view === this.selection.view) + (key.shift ? -1 : 1) + views.length) %
              views.length
          ]!,
        )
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
        else if (this.selection.view === "Providers") await this.go(this.providerReturn)
        else if (this.selection.view === "Network") {
          if (this.data.network?.room && ["Channels", "History", "Tasks"].includes(this.data.network.section))
            await this.chooseRoom(false)
          else if (this.data.network?.section !== "Setup" && this.data.network) await this.go("Network")
          else if (!this.networkOnly) await this.go(this.returnView)
        }
      } else if (name === "left") this.focus = "list"
      else if (name === "return" || name === "right") {
        if (this.selection.view === "Network" && !this.data.network && this.data.issues.length)
          this.info("Network unavailable", this.data.issues)
        else if (
          this.selection.view === "Network" &&
          name === "return" &&
          this.focus === "list" &&
          typeof this.row?.value.room === "string"
        )
          await this.chooseRoom(true)
        else if (this.row && (name === "right" || this.focus === "list")) this.focus = "details"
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
            if ((this.originList || this.selection.view === "Network") && this.index < 0) this.inform("")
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
