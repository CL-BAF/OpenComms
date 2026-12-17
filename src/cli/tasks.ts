/** Loopback clients for task, member and session operations. */

import { matchesDispatchReceipt } from "../gui/dispatch-view.js"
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

export async function taskList(argv: string[]): Promise<TaskCliResult> {
  const asJson = argv.includes("--json")
  const { status, payload } = await fetchJson(argv, "/api/orchestrator/tasks")
  if (asJson)
    return { code: status === 200 && payload.ok ? 0 : exitCodeForStatus(status), output: JSON.stringify(payload) }
  if (!payload.ok || status !== 200) {
    return fail(exitCodeForStatus(status), payload.message ?? `task list failed (HTTP ${status})`)
  }
  const tasks = (payload.data as { tasks?: Array<Record<string, unknown>> })?.tasks ?? []
  if (!Array.isArray(tasks) || tasks.some((t) => !t || typeof t !== "object"))
    return fail(1, "Invalid task list from the coordinator.")
  if (tasks.length === 0) return ok("No tasks.")
  const lines = tasks.map(
    (t) =>
      `${String(t["task_id"])} ${String(t["title"])} | owner=${String(t["owner"] ?? t["agent_id"])} | execution=${String(t["execution_state"] ?? "unknown")} | delivery=${String(t["delivery_state"] ?? t["status"])}${t["blocker"] ? ` | blocker=${String(t["blocker"])}` : ""}${t["channel"] ? ` | channel=${String(t["channel"])}` : ""}`,
  )
  return ok(lines.join("\n"))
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

export async function taskShow(argv: string[]): Promise<TaskCliResult> {
  const id = flagValue(argv, "--id") ?? taskPositionals("show", argv)[0]
  if (!id) return invalid(argv, "Usage: opencomms task show <task_id> [--json]")
  const { status, payload } = await fetchJson(argv, `/api/orchestrator/tasks/${encodeURIComponent(id)}`)
  return {
    code: payload.ok && status === 200 ? 0 : exitCodeForStatus(status),
    output: JSON.stringify(payload, null, argv.includes("--json") ? undefined : 2),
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
