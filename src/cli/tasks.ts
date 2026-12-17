/** Loopback clients for task, member and session operations. */

import { resolve } from "node:path"
import { dispatchView, matchesDispatchReceipt } from "../gui/dispatch-view.js"
import { handoffView } from "../gui/handoff-view.js"
import { readOperatorDetail, validHistoryWindow } from "../orchestrator/task-detail-reader.js"
import { cleanDisplayLine } from "../core/display.js"
import { MAX_RETAINED_TASKS } from "../core/task-limits.js"
import { consoleRequest, exitCodeForStatus } from "./console-client.js"
import { invalidArguments, removalPositionals, taskPositionals } from "./arguments.js"
import {
  channelSelectionIssue,
  positiveDecimal,
  readTaskInput,
  requestIdIssue,
  validAgentRevision,
  validChannelIdentity,
} from "./input.js"
import { randomUUID } from "node:crypto"

export interface TaskCliResult {
  code: number
  output: string
}

function ok(output: string): TaskCliResult {
  return { code: 0, output }
}
function fail(code: number, output: string): TaskCliResult {
  return { code, output }
}

function flagValue(tokens: string[], name: string): string | undefined {
  const idx = tokens.indexOf(name)
  return idx >= 0 ? tokens[idx + 1] : undefined
}

function invalid(argv: string[], message: string) {
  return fail(2, argv.includes("--json") ? JSON.stringify({ ok: false, message }) : message)
}

function destination(action: "assign" | "reassign", argv: string[]) {
  const syntax = invalidArguments(["task", action, ...argv])
  if (syntax) return invalid(argv, syntax)
  const requestId = flagValue(argv, "--request-id") ?? randomUUID()
  const issue = requestIdIssue(requestId)
  if (issue) return invalid(argv, issue)
  const expected = flagValue(argv, "--expected-agent")
  if (expected !== undefined && !validAgentRevision(expected))
    return invalid(argv, "Copy the agent's identity_revision from agent list --json for --expected-agent.")
  const channelId = flagValue(argv, "--channel-id")
  if (channelId !== undefined && !validChannelIdentity(channelId))
    return invalid(argv, "Use the exact channel identity for --channel-id.")
  return { request_id: requestId, expected_agent: expected, channel_id: channelId }
}

export interface TaskDeps {
  fetch?: typeof globalThis.fetch
  base?: string
}

let injectedDeps: TaskDeps | null = null

export function setTaskDeps(deps: TaskDeps | null): void {
  injectedDeps = deps
}

function fetchJson(argv: string[], path: string, init?: { method?: string; body?: unknown }) {
  return consoleRequest(path, init, flagValue(argv, "--project"), injectedDeps)
}

const tasksPath = "/api/orchestrator/tasks"
const cursorPattern = /^[0-9a-f]{64}$/
type TaskLabel = Record<string, unknown>
interface BoardPage {
  tasks: TaskLabel[]
  total: number
  next_offset: number | null
  snapshot: string
}

function taskLine(t: TaskLabel, board = false) {
  const field = (value: unknown) => (value == null ? String(value) : cleanDisplayLine(value))
  const owner = t.owner ?? t.agent_id ?? (board ? "unassigned" : t.agent_id)
  const parts = [field(t.task_id) + " " + field(t.title)]
  if (board) parts.push("revision=" + field(t.revision))
  parts.push(
    "owner=" + field(owner),
    "execution=" + field(t.execution_state ?? "unknown"),
    "delivery=" + field(t.delivery_state ?? t.status),
  )
  if (t.blocker) parts.push("blocker=" + field(t.blocker))
  if (t.channel) parts.push("channel=" + field(t.channel))
  return parts.join(" | ")
}

// The cursor counts *all* rows, even if no match appears until a later page.
// A console predating the projection may ignore view=board and send full records.
function validBoard(value: unknown, offset: number, query?: string): value is BoardPage {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false
  const { tasks, total, next_offset, snapshot } = value as BoardPage
  if (
    !Array.isArray(tasks) ||
    !Number.isSafeInteger(total) ||
    total < 0 ||
    total > MAX_RETAINED_TASKS ||
    typeof snapshot !== "string" ||
    !cursorPattern.test(snapshot)
  )
    return false
  const end = offset + tasks.length
  if (end > total || (!tasks.length && total > 0) || next_offset !== (end < total ? end : null)) return false
  const ids = new Set<string>()
  for (const t of tasks) {
    if (
      !t ||
      typeof t !== "object" ||
      Array.isArray(t) ||
      typeof t.task_id !== "string" ||
      !/^tsk_[0-9a-f]{24}$/.test(t.task_id) ||
      ids.has(t.task_id) ||
      !Number.isSafeInteger(t.revision) ||
      Number(t.revision) < 1 ||
      typeof t.matches !== "boolean" ||
      (!query && !t.matches) ||
      typeof t.title !== "string" ||
      typeof t.execution_state !== "string" ||
      typeof t.delivery_state !== "string" ||
      [t.owner, t.agent_id, t.blocker, t.channel].some((v) => v != null && typeof v !== "string") ||
      "body" in t ||
      "history" in t ||
      "evidence" in t
    )
      return false
    ids.add(t.task_id)
  }
  return true
}

function boardJson(value: unknown) {
  return JSON.stringify(value, (_key, v: unknown) => (typeof v === "string" ? cleanDisplayLine(v) : v))
}

async function taskBoard(argv: string[]): Promise<TaskCliResult> {
  const asJson = argv.includes("--json")
  const query = flagValue(argv, "--query")
  const snapshot = flagValue(argv, "--snapshot")
  const offset = snapshot === undefined ? 0 : positiveDecimal(flagValue(argv, "--offset"))
  if (
    query !== undefined &&
    (query.length > 256 || /[\x00-\x1f\x7f-\x9f\u2028\u2029\u202a-\u202e\u2066-\u2069\ud800-\udfff]/u.test(query))
  )
    return invalid(argv, "Use --query with at most 256 characters of single-line text.")
  if (offset === undefined || offset >= MAX_RETAINED_TASKS || (snapshot !== undefined && !cursorPattern.test(snapshot)))
    return invalid(
      argv,
      "Copy the positive decimal --offset and 64-character lowercase hexadecimal --snapshot from the preceding page.",
    )
  const params = new URLSearchParams({ view: "board" })
  if (query !== undefined) params.set("query", query)
  if (snapshot !== undefined) {
    params.set("offset", String(offset))
    params.set("snapshot", snapshot)
  }
  const { status, payload } = await fetchJson(argv, tasksPath + "?" + params)
  const issue = (code: number, message: string, kind: string) =>
    fail(code, asJson ? boardJson({ ok: false, code: kind, message, request_id: payload.request_id }) : message)
  const stale = "Tasks or the query changed. Restart the same board query without --offset and --snapshot."
  if (payload.code === "snapshot_changed") return issue(exitCodeForStatus(status), stale, "snapshot_changed")
  if (!payload.ok || status !== 200)
    return fail(
      exitCodeForStatus(status),
      asJson ? boardJson(payload) : cleanDisplayLine(payload.message ?? "Task board unavailable."),
    )
  const data = payload.data
  if (!validBoard(data, offset, query))
    return issue(
      1,
      "Invalid task board page. Check the console version and restart the board read.",
      "invalid_response",
    )
  if (snapshot !== undefined && snapshot !== data.snapshot) return issue(1, stale, "snapshot_changed")
  if (asJson) return ok(boardJson(payload))
  if (!data.total) return ok("No tasks.")
  const matches = data.tasks.filter((t) => t.matches)
  const range = offset + 1 + "–" + (offset + data.tasks.length) + " of " + data.total
  const lines = ["Task board · rows " + range + " · matches on this page " + matches.length]
  if (!matches.length) lines.push("No matches on this page.")
  for (const t of matches) lines.push(taskLine(t, true))
  if (data.next_offset !== null)
    lines.push(
      "Continue with the same project and query using --offset " + data.next_offset + " --snapshot " + data.snapshot,
    )
  return ok(lines.join("\n"))
}

export async function taskList(argv: string[]): Promise<TaskCliResult> {
  const syntax = invalidArguments(["task", "list", ...argv])
  if (syntax) return invalid(argv, syntax)
  if (argv.includes("--board")) return taskBoard(argv)
  const asJson = argv.includes("--json")
  const { status, payload } = await fetchJson(argv, tasksPath)
  const tooLarge = () => {
    const message = "The full task list could not be displayed. Use opencomms task list --board for a bounded page."
    return fail(
      exitCodeForStatus(status),
      asJson
        ? boardJson({ ok: false, code: "response_unavailable", message, request_id: payload.request_id })
        : message,
    )
  }
  if (!payload.ok || status !== 200) {
    if (
      status === 413 ||
      payload.code === "response_unavailable" ||
      /too large|exceeds.*limit|invalid string length|invalid console response \(HTTP 200\)/i.test(
        payload.message ?? "",
      )
    )
      return tooLarge()
    return fail(
      exitCodeForStatus(status),
      asJson ? JSON.stringify(payload) : cleanDisplayLine(payload.message ?? `task list failed (HTTP ${status})`),
    )
  }
  if (asJson) {
    try {
      return ok(JSON.stringify(payload))
    } catch {
      return tooLarge()
    }
  }
  const tasks = (payload.data as { tasks?: Array<Record<string, unknown>> })?.tasks ?? []
  if (!Array.isArray(tasks) || tasks.some((t) => !t || typeof t !== "object"))
    return fail(1, "Invalid task list from the coordinator.")
  if (tasks.length === 0) return ok("No tasks.")
  return ok(tasks.map((t) => taskLine(t)).join("\n"))
}

export async function taskAssign(argv: string[]): Promise<TaskCliResult> {
  const target = destination("assign", argv)
  if ("code" in target) return target
  const agentId = flagValue(argv, "--agent")
  const title = flagValue(argv, "--title")
  const body = flagValue(argv, "--body")
  const channel = flagValue(argv, "--channel")
  const missing: string[] = []
  if (!agentId) missing.push("--agent <agent_id>")
  if (!title) missing.push("--title <title>")
  if (!body) missing.push("--body <text>")
  if (!channel) missing.push("--channel <channel>")
  if (missing.length > 0) {
    return invalid(
      argv,
      `task assign requires: ${missing.join(", ")}\nUsage: opencomms task assign --agent <id> --title <t> --body <text> --channel <ch> [--expected-agent <identity_revision>] [--channel-id <id>] [--request-id <id>] [--json]`,
    )
  }
  const asJson = argv.includes("--json")
  const repeated = (flag: string): string[] =>
    argv.flatMap((token, i) => (token === flag && argv[i + 1] ? [argv[i + 1]!] : []))
  const { status, payload } = await fetchJson(argv, "/api/orchestrator/tasks/assign", {
    method: "POST",
    body: {
      agent_id: agentId,
      ...target,
      task: {
        title,
        body,
        channel,
        scope: flagValue(argv, "--scope"),
        acceptance_criteria: repeated("--criterion"),
        dependencies: repeated("--dependency"),
        ownership: repeated("--owns"),
      },
    },
  })
  const requestId = payload.request_id ?? target.request_id
  if (asJson)
    return {
      code: status === 200 && payload.ok ? 0 : exitCodeForStatus(status),
      output: JSON.stringify({ ...payload, request_id: requestId }),
    }
  if (!payload.ok)
    return fail(
      exitCodeForStatus(status),
      `${payload.message ?? `task assign failed (HTTP ${status})`}\nrequest_id=${requestId}`,
    )
  return ok(`${payload.message ?? `Task assigned to ${agentId}.`}\nrequest_id=${requestId}`)
}

type HistoryCursor = { offset: number; snapshot?: string }
type TaskDetail = TaskLabel & {
  task: TaskLabel
  history_page?: { offset: number; total: number; next_offset: number | null; snapshot: string }
  messages: TaskLabel[]
  events: TaskLabel[]
  transitions: string[]
  omitted_messages: number
  omitted_events: number
}
const record = (v: unknown): v is TaskLabel => !!v && typeof v === "object" && !Array.isArray(v)
const count = (v: unknown): v is number => Number.isSafeInteger(v) && Number(v) >= 0
function evidenceRows(v: unknown): v is TaskLabel[] {
  return (
    Array.isArray(v) &&
    v.length <= 128 &&
    v.every(
      (e) =>
        record(e) &&
        ["kind", "criterion", "summary", "reference"].every((k) => typeof e[k] === "string") &&
        typeof e.passed === "boolean",
    )
  )
}
const gate = (v: unknown): v is TaskLabel =>
  record(v) && typeof v.allowed === "boolean" && typeof v.reason === "string" && !!v.reason.trim()
function validRecovery(v: TaskLabel, task: TaskLabel) {
  if (v.recovery != null && v.dispatch_recovery != null) return false
  const h = v.recovery ?? v.dispatch_recovery
  if (h == null) return true
  if (!record(h) || h.expected_revision !== task.revision || !gate(h.confirm_queued)) return false
  const other = v.recovery ? h.restore_previous : h.cancel_unpublished
  if (!gate(other) || (other.allowed && h.confirm_queued.allowed)) return false
  return v.recovery
    ? typeof h.handoff_request_id === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(h.handoff_request_id)
    : typeof h.dispatch_id === "string" &&
        /^dsp_[0-9a-f]{32}$/.test(h.dispatch_id) &&
        h.message_id === task.message_id &&
        h.owner === task.owner &&
        h.channel_id === task.channel_id
}

/** Check the public projection, including omission counts. Older consoles
 * can ignore view=detail and return the raw transcript instead. */
function validDetail(v: unknown, id: string): v is TaskDetail {
  if (!record(v) || !record(v.task)) return false
  const task = v.task
  if (
    task.task_id !== id ||
    !count(task.revision) ||
    task.revision === 0 ||
    "dispatch_checkpoint" in task ||
    "assignment_digest" in task ||
    typeof task.title !== "string" ||
    typeof task.body !== "string" ||
    typeof task.execution_state !== "string" ||
    typeof task.delivery_state !== "string" ||
    !evidenceRows(task.evidence) ||
    (task.history !== undefined &&
      (!Array.isArray(task.history) ||
        task.history.length > 64 ||
        !task.history.every(
          (h) =>
            record(h) &&
            count(h.revision) &&
            (h.superseded_evidence === undefined || evidenceRows(h.superseded_evidence)),
        ))) ||
    (task.history_omitted !== undefined && !count(task.history_omitted))
  )
    return false
  return (
    validRecovery(v, task) &&
    (v.review_limit === undefined || typeof v.review_limit === "string") &&
    typeof v.handoff === "boolean" &&
    Array.isArray(v.transitions) &&
    v.transitions.every((t) => typeof t === "string") &&
    count(v.omitted_messages) &&
    count(v.omitted_events) &&
    Array.isArray(v.events) &&
    v.events.length <= 100 &&
    v.events.every((e) => record(e) && typeof e.type === "string" && count(e.seq)) &&
    Array.isArray(v.messages) &&
    v.messages.length <= 24 &&
    v.messages.every(
      (m) =>
        record(m) &&
        typeof m.message_id === "string" &&
        typeof m.content === "string" &&
        typeof m.truncated === "boolean",
    )
  )
}

const unsafeEdit = new Error("An editable field needs additional redaction.")
/** operatorSubmission requires unchanged masked rows at their original indices.
 * Ignore only complete console masks while checking that no further filter
 * would change an editable value. Never alter proof and offer it for reuse. */
function detailJson(v: unknown, task?: TaskLabel) {
  const editable = new WeakSet<object>()
  return JSON.stringify(v, function (this: object, key, value: unknown) {
    const forEdit =
      editable.has(this) || (this === task && ["evidence", "acceptance_criteria", "artifacts", "blocker"].includes(key))
    if (typeof value !== "string") {
      if (forEdit && value && typeof value === "object") editable.add(value)
      return value
    }
    const line = cleanDisplayLine(value)
    // Keep multiline evidence intact for scripts. JSON escapes whitespace.
    if (line === value.replace(/[\r\n\t]/g, " ")) return value
    if (!forEdit) return line
    const probe = value.replace(
      /\b(?:(?:Bearer|Basic) |(?:password|token|api[_-]?key|secret)[ \t]*[=:][ \t]*)\[REDACTED\](?=$|\s|[.,;:!?)](?:\s|$))/gi,
      (mask) => (mask.endsWith("[REDACTED]") ? "[REDACTED]" : mask),
    )
    if (cleanDisplayLine(probe) !== probe.replace(/[\r\n\t]/g, " ")) throw unsafeEdit
    return value
  })
}

function detailText(data: TaskDetail) {
  const t = data.task
  const recovery = dispatchView(data, cleanDisplayLine) ?? handoffView(data, cleanDisplayLine)
  const lines = [
    taskLine(t, true),
    "Transitions available · " + (data.transitions.map(cleanDisplayLine).join(", ") || "none"),
    ...(data.review_limit ? [cleanDisplayLine(data.review_limit)] : []),
    "Handoff available · " + (data.handoff ? "yes" : "no"),
    (data.history_page ? "Earlier transitions omitted from storage · " : "Earlier transitions omitted · ") +
      (t.history_omitted ?? 0),
    "Earlier messages omitted · " + data.omitted_messages,
    "Earlier events omitted · " + data.omitted_events,
  ]
  const page = data.history_page
  if (page && Array.isArray(t.history)) {
    const shown = t.history.length
    lines.push(
      "Retained history · " +
        shown +
        " of " +
        page.total +
        " entries · " +
        page.offset +
        " newer · chronological within this page",
    )
    if (page.total > shown)
      lines.push(
        "Review all retained pages before editing. The first edit may trim oversized history after saving a private backup.",
      )
  }
  if (recovery)
    lines.push(
      "",
      "Operator recovery · inspect the original sessions before acting",
      ...recovery.fields.map((f) => f.label + " · " + f.value),
      recovery.reason,
      recovery.warning,
      ...(recovery.choice ? ["Available decision · " + recovery.choice.decision] : []),
    )
  lines.push("", "Task and evidence · untrusted content", cleanDisplayLine(t.body))
  function field(label: string, value: unknown) {
    if (value == null || value === "") return
    for (const item of Array.isArray(value) ? value : [value])
      lines.push(label + " · " + (record(item) ? detailJson(item) : cleanDisplayLine(item)))
  }
  function evidence(entries: unknown) {
    if (!Array.isArray(entries)) return
    for (const e of entries)
      if (record(e))
        lines.push(
          (e.passed === true ? "PASS" : "FAIL") +
            " · " +
            cleanDisplayLine(e.kind) +
            " · " +
            cleanDisplayLine(e.criterion),
          "  " + cleanDisplayLine(e.summary),
          "  Reference · " + cleanDisplayLine(e.reference),
        )
  }
  for (const key of [
    "scope",
    "channel_id",
    "ownership",
    "ownership_conflicts",
    "dependencies",
    "dependency_blockers",
    "acceptance_criteria",
    "artifacts",
    "workflow",
    "schedule",
    "dispatch_resolution",
    "reassignments",
    "review",
  ])
    field(key.replaceAll("_", " "), t[key])
  evidence(t.evidence)
  if (Array.isArray(t.history) && t.history.length) {
    lines.push("", "Retained transitions and superseded evidence")
    for (const h of t.history) {
      const { superseded_evidence, ...entry } = h
      lines.push(detailJson(entry))
      evidence(superseded_evidence)
    }
  }
  lines.push("", "Recent messages · untrusted excerpts (" + data.messages.length + ")")
  for (const m of data.messages)
    lines.push(
      [
        m.message_id,
        m.timestamp,
        m.operator_origin === true ? "operator" : "peer",
        m.sender_role,
        m.recipient_role,
        m.delivery_status,
        m.correlation_id,
        m.truncated ? "truncated" : null,
      ]
        .filter((x) => x != null)
        .map(cleanDisplayLine)
        .join(" | "),
      "  " + cleanDisplayLine(m.content),
    )
  lines.push("", "Recent events (" + data.events.length + ")")
  for (const e of data.events)
    lines.push(
      [e.seq, e.at, e.type, e.agent_id]
        .filter((x) => x != null)
        .map(cleanDisplayLine)
        .join(" | "),
    )
  if (page && page.next_offset !== null)
    lines.push(
      "",
      "Continue on this task and project with --detail --history --offset " +
        page.next_offset +
        " --snapshot " +
        page.snapshot,
    )
  return lines.join("\n")
}

async function showDetail(argv: string[], id: string): Promise<TaskCliResult> {
  const json = argv.includes("--json")
  let history: HistoryCursor | undefined
  if (argv.includes("--history")) {
    const snapshot = flagValue(argv, "--snapshot")
    const offset = snapshot === undefined ? 0 : positiveDecimal(flagValue(argv, "--offset"))
    if (offset === undefined || offset >= 64 || (snapshot !== undefined && !cursorPattern.test(snapshot)))
      return invalid(
        argv,
        "Copy the positive decimal --offset and 64-character lowercase hexadecimal --snapshot from the preceding history page.",
      )
    history = { offset, snapshot }
  }
  const issue = (exit: number, code: string, message: string) =>
    fail(exit, json ? boardJson({ ok: false, code, message }) : cleanDisplayLine(message))
  const restart = () =>
    issue(
      3,
      "snapshot_changed",
      "The task history or workspace changed. Verify the project and start again with opencomms task show " +
        id +
        " --detail --history.",
    )
  const binding: { epoch?: string } = {}
  const port = process.env.OPENCOMMS_ORCH_API_PORT
  const deps = injectedDeps
  const project = resolve(flagValue(argv, "--project") ?? process.cwd())
  let status = 0
  const result = await readOperatorDetail(async (cursor) => {
    if (port !== process.env.OPENCOMMS_ORCH_API_PORT)
      return {
        ok: false,
        code: "snapshot_changed",
        message: "The console port changed. Verify the selected project and start over.",
      }
    const query = new URLSearchParams({ view: "detail" })
    if (history) {
      query.set("history_offset", String(history.offset))
      if (history.snapshot) query.set("history_snapshot", history.snapshot)
    }
    if (cursor) {
      query.set("offset", String(cursor.offset))
      query.set("snapshot", cursor.snapshot)
    }
    const page = await consoleRequest(tasksPath + "/" + id + "?" + query, undefined, project, deps, binding)
    status = page.status
    const p = page.payload
    if (p.ok && (p.outcome !== undefined || p.code !== undefined))
      return {
        ok: false,
        code: "invalid_response",
        message: "Contradictory task detail response. Verify the current project and start over.",
      }
    if (status !== 200 || !p.ok) {
      const code =
        status === 413
          ? "response_unavailable"
          : status === 409
            ? "snapshot_changed"
            : typeof p.code === "string"
              ? p.code
              : "read_failed"
      return { ok: false, code, message: p.message ?? "Could not read task detail. Check the selected project." }
    }
    return { ok: true, message: "ok", data: p.data }
  })
  if (!result.ok) {
    if (history && result.code === "snapshot_changed") return restart()
    const hint =
      !history && result.code === "response_unavailable"
        ? " Use opencomms task show " + id + " --detail --history to review one retained history page at a time."
        : ""
    return issue(
      result.code === "snapshot_changed" ? 3 : exitCodeForStatus(status),
      result.code ?? "invalid_response",
      result.message + hint,
    )
  }
  if (!validDetail(result.data, id) || (!history && Object.hasOwn(result.data, "history_page")))
    return issue(1, "invalid_response", "Invalid task detail. Verify the task ID and console version before acting.")
  if (history && !validHistoryWindow(result.data, history.offset, history.snapshot)) {
    const observed = result.data.history_page?.snapshot
    if (
      history.snapshot &&
      typeof observed === "string" &&
      cursorPattern.test(observed) &&
      history.snapshot !== observed
    )
      return restart()
    return issue(
      1,
      "invalid_response",
      "Invalid task history page. Verify the console version and begin with --detail --history.",
    )
  }
  try {
    return ok(json ? detailJson(result, result.data.task) : detailText(result.data))
  } catch (error) {
    if (error === unsafeEdit)
      return issue(
        1,
        "response_unavailable",
        "An editable task field needs additional redaction. Inspect task show --detail without --json and avoid replacing masked rows.",
      )
    return issue(
      1,
      "response_unavailable",
      "Task detail cannot be displayed. Inspect the task board and preserve the project journal for review.",
    )
  }
}

export async function taskShow(argv: string[]): Promise<TaskCliResult> {
  const syntax = invalidArguments(["task", "show", ...argv])
  if (syntax) return invalid(argv, syntax)
  const id = flagValue(argv, "--id") ?? taskPositionals("show", argv)[0]
  if (!id) return invalid(argv, "Usage: opencomms task show <task_id> [--detail [--history]] [--json]")
  if (argv.includes("--detail")) {
    if (!/^tsk_[0-9a-f]{24}$/.test(id)) return invalid(argv, "Use the exact task ID from opencomms task list --board.")
    return showDetail(argv, id)
  }
  const { status, payload } = await fetchJson(argv, "/api/orchestrator/tasks/" + encodeURIComponent(id))
  if (payload.ok && record(payload.data) && Object.hasOwn(payload.data, "history_page")) {
    const message = "The console returned a partial task record. Check the selected project and use --detail --history."
    return fail(1, argv.includes("--json") ? boardJson({ ok: false, code: "invalid_response", message }) : message)
  }
  const tooLarge = () => {
    const key = /^tsk_[0-9a-f]{24}$/.test(id) ? id : "<task_id>"
    const message =
      "The full transcript exceeds the response limit. Use opencomms task show " +
      key +
      " --detail for evidence and recent message excerpts."
    return fail(
      exitCodeForStatus(status),
      argv.includes("--json")
        ? boardJson({ ok: false, code: "response_unavailable", message, request_id: payload.request_id })
        : message,
    )
  }
  if (!payload.ok && (status === 413 || payload.code === "response_unavailable")) return tooLarge()
  try {
    return {
      code: payload.ok && status === 200 ? 0 : exitCodeForStatus(status),
      output: JSON.stringify(payload, null, argv.includes("--json") ? undefined : 2),
    }
  } catch {
    return tooLarge()
  }
}

/** Human operator transition; evidence/review JSON files avoid shell quoting. */
export async function taskTransition(argv: string[]): Promise<TaskCliResult> {
  const syntax = invalidArguments(["task", "transition", ...argv])
  if (syntax) return invalid(argv, syntax)
  const id = flagValue(argv, "--id") ?? taskPositionals("transition", argv)[0]
  const state = flagValue(argv, "--state")
  const revision = positiveDecimal(flagValue(argv, "--revision"))
  if (!id || !state || revision === undefined)
    return invalid(
      argv,
      "Usage: opencomms task transition <task_id> --state <state> --revision <n> [--blocker <reason>] [--evidence-file <json>] [--review-file <json>] [--json]",
    )
  const body: Record<string, unknown> = {
    state,
    expected_revision: revision,
    actor_id: "operator",
    blocker: flagValue(argv, "--blocker"),
  }
  try {
    for (const [flag, key] of [
      ["--evidence-file", "evidence"],
      ["--review-file", "review"],
      ["--criteria-file", "acceptance_criteria"],
      ["--artifacts-file", "artifacts"],
    ]) {
      const file = flagValue(argv, flag!)
      if (file) body[key!] = readTaskInput(file)
    }
  } catch {
    return invalid(argv, "Cannot read transition JSON. Use a UTF-8 object or array with unique keys up to 512 KiB.")
  }
  const { status, payload } = await fetchJson(argv, `/api/orchestrator/tasks/${encodeURIComponent(id)}/transition`, {
    method: "POST",
    body,
  })
  return {
    code: payload.ok && status === 200 ? 0 : exitCodeForStatus(status),
    output: argv.includes("--json")
      ? JSON.stringify(payload)
      : (payload.message ?? `Transition failed (HTTP ${status})`),
  }
}

/** Operator-only reconciliation for the exact initial assignment or handoff. */
export async function taskRecover(argv: string[]): Promise<TaskCliResult> {
  const syntax = invalidArguments(["task", "recover", ...argv])
  if (syntax) return invalid(argv, syntax)
  const id = flagValue(argv, "--id") ?? taskPositionals("recover", argv)[0]
  const revision = positiveDecimal(flagValue(argv, "--revision"))
  const decision = flagValue(argv, "--decision")
  const handoff = flagValue(argv, "--handoff-request")
  const dispatch = flagValue(argv, "--dispatch-id")
  if (
    !id ||
    !/^tsk_[a-f0-9]{24}$/.test(id) ||
    !revision ||
    (handoff !== undefined) === (dispatch !== undefined) ||
    (handoff !== undefined &&
      (requestIdIssue(handoff) || !["restore_previous", "confirm_queued"].includes(decision ?? ""))) ||
    (dispatch !== undefined &&
      (!/^dsp_[a-f0-9]{32}$/.test(dispatch) || !["cancel_unpublished", "confirm_queued"].includes(decision ?? ""))) ||
    !argv.includes("--confirm")
  )
    return invalid(
      argv,
      "Inspect task show first. Use opencomms task recover <task_id> --revision <n> --confirm with exactly one selector. Use --handoff-request <id> --decision <restore_previous|confirm_queued> for a transfer, or --dispatch-id <id> --decision <cancel_unpublished|confirm_queued> for an initial assignment.",
    )
  const body = {
    actor_id: "operator",
    expected_revision: revision,
    ...(dispatch ? { dispatch_id: dispatch } : { handoff_request_id: handoff }),
    decision,
    confirm: true,
  }
  const { status, payload } = await fetchJson(argv, `/api/orchestrator/tasks/${encodeURIComponent(id)}/recover`, {
    method: "POST",
    body,
  })
  const data = payload.data as
    | {
        task_id?: string
        resolution?: string
        reassignment?: { request_id?: string }
        handoff_request_id?: string
        replayed?: boolean
      }
    | undefined
  const resolved = dispatch ? decision : decision === "restore_previous" ? "restored" : "confirmed_queued"
  if (
    payload.ok &&
    (data?.task_id !== id ||
      typeof data.replayed !== "boolean" ||
      (dispatch
        ? !matchesDispatchReceipt({ ...body, task_id: id }, data)
        : (data.reassignment?.request_id ?? data.handoff_request_id) !== handoff || data.resolution !== resolved))
  ) {
    const message = dispatch
      ? "Unconfirmed assignment recovery. Inspect the same task and dispatch ID before retrying the identical decision."
      : "Unconfirmed handoff recovery. Inspect the same task and request ID before retrying the identical decision."
    return fail(
      1,
      argv.includes("--json")
        ? JSON.stringify({ ok: false, outcome: "uncertain", message, request_id: payload.request_id })
        : message,
    )
  }
  return {
    code: payload.ok && status === 200 ? 0 : exitCodeForStatus(status),
    output: argv.includes("--json")
      ? JSON.stringify(payload)
      : (payload.message || (payload.ok ? "Task recovery recorded." : "Task recovery failed.")) +
        (payload.ok
          ? (dispatch ? "\ndispatch_id=" + dispatch : "\nhandoff_request_id=" + handoff) + "  resolution=" + resolved
          : ""),
  }
}

export async function taskReassign(argv: string[]): Promise<TaskCliResult> {
  const target = destination("reassign", argv)
  if ("code" in target) return target
  const id = flagValue(argv, "--id") ?? taskPositionals("reassign", argv)[0]
  const agent = flagValue(argv, "--agent"),
    reason = flagValue(argv, "--reason")
  const revision = positiveDecimal(flagValue(argv, "--revision"))
  if (!id || !agent || !reason || revision === undefined)
    return invalid(
      argv,
      "Usage: opencomms task reassign <task_id> --agent <id> --reason <context> --revision <n> [--channel <existing>] [--expected-agent <identity_revision>] [--channel-id <id>] [--handoff-confirmed] [--allow-ownership-conflict] [--request-id <id>] [--json]",
    )
  const { status, payload } = await fetchJson(argv, `/api/orchestrator/tasks/${encodeURIComponent(id)}/reassign`, {
    method: "POST",
    body: {
      actor_id: "operator",
      agent_id: agent,
      expected_revision: revision,
      ...target,
      reason,
      channel: flagValue(argv, "--channel"),
      handoff_confirmed: argv.includes("--handoff-confirmed"),
      allow_ownership_conflict: argv.includes("--allow-ownership-conflict"),
    },
  })
  const requestId = payload.request_id ?? target.request_id
  return {
    code: payload.ok && status === 200 ? 0 : exitCodeForStatus(status),
    output: argv.includes("--json")
      ? JSON.stringify({ ...payload, request_id: requestId })
      : `${payload.message ?? `Handoff failed (HTTP ${status})`}\nrequest_id=${requestId}`,
  }
}

export async function taskContext(argv: string[]): Promise<TaskCliResult> {
  const syntax = invalidArguments(["task", "context", ...argv])
  if (syntax) return invalid(argv, syntax)
  const sub = taskPositionals("context", argv)[0] ?? "list"
  let path = "/api/orchestrator/context"
  let init: { method?: string; body?: unknown } | undefined
  if (sub === "handoff" || sub === "list") {
    if (argv.includes("--record-file"))
      return invalid(argv, "Use --record-file only with task context add. Choose read filters for list or handoff.")
    if (sub === "handoff") path += "/handoff"
    const params = new URLSearchParams()
    for (const [flag, key] of Object.entries({
      search: "query",
      task: "task_id",
      id: "id",
      kind: "kind",
      status: "status",
      category: "category",
      tag: "tag",
      "decision-key": "decision_key",
      limit: "limit",
      offset: "offset",
    })) {
      const value = flagValue(argv, "--" + flag)
      if (value) params.set(key, value)
    }
    if (argv.includes("--history")) params.set("include_history", "true")
    if (params.size) path += "?" + params
  } else if (sub === "add") {
    // A read filter such as --task cannot scope an outgoing record. Dropping
    // it here would silently turn a task-specific note into a project record.
    if (argv.some((token) => token.startsWith("--") && !["--record-file", "--project", "--json"].includes(token)))
      return invalid(
        argv,
        "Use filters only with list or handoff. For task context add, set task_id and other metadata in the JSON record.",
      )
    const file = flagValue(argv, "--record-file")
    if (!file) return invalid(argv, "Usage: opencomms task context add --record-file <context.json>")
    try {
      const record = readTaskInput(file)
      if (!record || typeof record !== "object" || Array.isArray(record)) throw new Error()
      const { request_id, operation_id } = record as Record<string, unknown>
      const issue = requestIdIssue(request_id, operation_id)
      if (issue) return invalid(argv, issue)
      init = { method: "POST", body: record }
    } catch {
      return invalid(argv, "Cannot read context JSON. Use one UTF-8 object with unique keys up to 512 KiB.")
    }
  } else
    return invalid(
      argv,
      "Usage: opencomms task context <list|add|handoff> [--search <text>] [--record-file <json>] [--json]",
    )
  const { status, payload } = await fetchJson(argv, path, init)
  return {
    code: payload.ok && status === 200 ? 0 : exitCodeForStatus(status),
    output: JSON.stringify(payload, null, argv.includes("--json") ? undefined : 2),
  }
}

export async function membersRemove(argv: string[]): Promise<TaskCliResult> {
  const channel_id = flagValue(argv, "--channel-id")
  const expected_roster = flagValue(argv, "--expected-roster")
  const issue = invalidArguments(["members", "remove", ...argv]) ?? channelSelectionIssue(channel_id, expected_roster)
  if (issue) return invalid(argv, issue)
  const [channel, sessionId] = removalPositionals(argv)
  if (!channel || !sessionId || !argv.includes("--confirm")) {
    return invalid(argv, "Usage: opencomms members remove <channel> <session_id> --confirm [--json]")
  }
  const asJson = argv.includes("--json")
  const { status, payload } = await fetchJson(argv, `/api/sessions/${encodeURIComponent(channel)}/members/remove`, {
    method: "POST",
    body: {
      target_session_id: sessionId,
      confirm: true,
      channel_id,
      expected_roster,
      expected_lifecycle: channel_id ? "active" : undefined,
    },
  })
  if (asJson)
    return { code: status === 200 && payload.ok ? 0 : exitCodeForStatus(status), output: JSON.stringify(payload) }
  if (!payload.ok) return fail(exitCodeForStatus(status), payload.message ?? `member remove failed (HTTP ${status})`)
  return ok(String(payload.message ?? `Member ${sessionId} removed from ${channel}.`))
}
