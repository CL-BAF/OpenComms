/**
 * Loopback client for the shared GUI agent API. Exit codes: 0 success,
 * 1 connection/failure, 2 validation, 3 conflict, 4 denied, 5 missing, 6 internal.
 */

import { randomUUID } from "node:crypto"
import { consoleRequest, exitCodeForStatus } from "./console-client.js"
import { managedCodexEvidence } from "../integrations/verification.js"
import { clean } from "../tui/text.js"

export interface AgentCliResult {
  code: number
  output: string
}

function ok(output: string): AgentCliResult {
  return { code: 0, output }
}
function fail(code: number, output: string): AgentCliResult {
  return { code, output }
}

function flagValue(tokens: string[], name: string): string | undefined {
  const idx = tokens.indexOf(name)
  return idx >= 0 ? tokens[idx + 1] : undefined
}

interface ApiResponse {
  ok: boolean
  data?: unknown
  message?: string
}

type FetchLike = (
  url: string,
  init?: { method?: string; headers?: Record<string, string>; body?: string; signal?: AbortSignal },
) => Promise<globalThis.Response>

export interface AgentCommandDeps {
  /** Injected fetch for tests (default: global fetch). */
  fetch?: FetchLike
  /** Base URL override for tests (default: loopback console). */
  base?: string
}

let injectedDeps: AgentCommandDeps | null = null

export function setAgentCommandDeps(deps: AgentCommandDeps | null): void {
  injectedDeps = deps
}

function jsonEnvelope(payload: ApiResponse): string {
  return JSON.stringify(payload)
}

const publicId = (value: unknown): value is string =>
  typeof value === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(value) && clean(value) === value

function currentHealth(agent: Record<string, unknown>): string {
  const evidence = managedCodexEvidence(agent)
  return [
    "runtime=" + (evidence ? "reachable" : "unknown"),
    "authentication=" + (evidence?.authenticated ? "verified" : "unverified"),
    "model-response=" + (evidence?.model ? "verified" : "unverified"),
  ].join(" ")
}

function agentRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false
  const agent = value as Record<string, unknown>
  return ["id", "name", "host", "role", "status", "node_id"].every(
    (field) => typeof agent[field] === "string" && !!agent[field].trim() && !/[\x00-\x1f\x7f-\x9f]/.test(agent[field]),
  )
}

function renderAgentsList(agents: Array<Record<string, unknown>>): string {
  if (agents.length === 0) return "No agents."
  const lines: string[] = []
  for (const a of agents) {
    const model = typeof a["model"] === "string" && a["model"] ? ` model=${a["model"]}` : ""
    lines.push(
      clean(
        `${String(a["id"])} ${String(a["name"])} | ${String(a["role"])} (${String(a["host"])}) | ` +
          `${String(a["status"])} | node=${String(a["node_id"])}${model} | managed ${currentHealth(a)}`,
      ),
    )
  }
  return lines.join("\n")
}

function renderAgent(a: Record<string, unknown>): string {
  const fields: Array<[string, unknown]> = [
    ["id", a["id"]],
    ["name", a["name"]],
    ["status", a["status"]],
    ["role", a["role"]],
    ["host", a["host"]],
    ["mode", "managed"],
    ["runtime", a["runtime"]],
    ["member_id", a["member_id"]],
    ["node_id", a["node_id"]],
    ["model", a["model"]],
    ["worktree", a["worktree"]],
    ["host_session_id", a["host_session_id"]],
    ["last_heartbeat", a["last_heartbeat"]],
    ["controller observation", currentHealth(a)],
  ]
  return fields
    .filter(([, v]) => v !== undefined && v !== null)
    .map(([k, v]) => `${k}: ${clean(v)}`)
    .join("\n")
}

function preValidate(sub: string, tokens: string[]): { ok: true; positional?: string } | { ok: false; usage: string } {
  const flags = new Set(["--json"])
  const values = new Set(["--project"])
  if (sub === "create") {
    flags.add("--isolated-worktree")
    for (const name of ["--name", "--host", "--role", "--prompt", "--model", "--request-id", "--node"]) values.add(name)
  }
  if (sub === "stop") flags.add("--force")
  const seen = new Set<string>()
  const positions: string[] = []
  for (let i = 1; i < tokens.length; i++) {
    const key = tokens[i]!
    if (!key.startsWith("--")) {
      positions.push(key)
      continue
    }
    if (seen.has(key) || (!flags.has(key) && !values.has(key)))
      return { ok: false, usage: "Unknown or repeated option. Review opencomms agent arguments." }
    seen.add(key)
    if (values.has(key)) {
      const value = tokens[++i]
      if (!value?.trim() || value.startsWith("--"))
        return { ok: false, usage: "A non-empty option value is required for " + key + "." }
    }
  }
  if ((sub === "create" || sub === "list") && positions.length)
    return { ok: false, usage: "Unexpected positional argument. Review opencomms agent arguments." }
  switch (sub) {
    case "list":
      return { ok: true }
    case "create": {
      const operation = flagValue(tokens, "--request-id")
      if (operation !== undefined && !publicId(operation))
        return { ok: false, usage: "Use a public request ID of 1–128 letters, digits, underscores or hyphens." }
      const missing: string[] = []
      if (!flagValue(tokens, "--name")) missing.push("--name <n>")
      if (!flagValue(tokens, "--host")) missing.push("--host <opencode|acp|codex>")
      if (!flagValue(tokens, "--role")) missing.push("--role <r>")
      if (!flagValue(tokens, "--prompt")) missing.push("--prompt <instructions>")
      if (missing.length > 0) {
        return {
          ok: false,
          usage: `agent create requires: ${missing.join(", ")}\nUsage: opencomms agent create --name <n> --host <opencode|acp|codex> --role <r> --prompt "..." [--model <id>] [--request-id <id>] [--isolated-worktree] [--json]\nOpenCode requires provider/model or a configured model. Codex accepts an optional native model ID. ACP uses its configured model. Managed creation is local only.`,
        }
      }
      return { ok: true }
    }
    case "stop":
    case "restart":
    case "status": {
      const positional = positions[0]
      if (!positional || positions.length !== 1) {
        return { ok: false, usage: `Usage: opencomms agent ${sub} <agent_id> [--json]` }
      }
      return { ok: true, positional }
    }
    default:
      return {
        ok: false,
        usage: "Usage: opencomms agent <list|create|stop|restart|status> [args] [--project <dir>] [--json]",
      }
  }
}

/** Project selection remains with the console. An explicit CLI project must match. */
export async function runAgentCommand(tokens: string[], projectDirFlag?: string): Promise<AgentCliResult> {
  const sub = (tokens[0] ?? "").toLowerCase()
  const asJson = tokens.includes("--json")
  const invalidRead = () => {
    const message = "The console returned an invalid agent record. Check the active project and refresh the console."
    return fail(1, asJson ? jsonEnvelope({ ok: false, message }) : message)
  }
  const pre = preValidate(sub, tokens)
  if (!pre.ok) return fail(2, asJson ? jsonEnvelope({ ok: false, message: pre.usage }) : pre.usage)
  const callApi = (path: string, init?: { method?: string; body?: unknown }) =>
    consoleRequest(path, init, projectDirFlag ?? flagValue(tokens, "--project"), injectedDeps)

  switch (sub) {
    case "list": {
      const { status, payload } = await callApi("/api/orchestrator/agents")
      if (!payload.ok || status !== 200)
        return fail(
          exitCodeForStatus(status),
          asJson ? jsonEnvelope(payload) : (payload.message ?? `agents list failed (HTTP ${status})`),
        )
      const agents = (payload.data as { agents?: unknown })?.agents
      if (!Array.isArray(agents) || !agents.every(agentRecord)) return invalidRead()
      return ok(asJson ? jsonEnvelope(payload) : renderAgentsList(agents))
    }
    case "create": {
      const operation = flagValue(tokens, "--request-id") ?? randomUUID()
      const prompt = flagValue(tokens, "--prompt")!
      const body: Record<string, unknown> = {
        name: flagValue(tokens, "--name"),
        host: flagValue(tokens, "--host"),
        role: flagValue(tokens, "--role"),
        role_prompt: prompt,
        operation_id: operation,
      }
      if (tokens.includes("--isolated-worktree")) body.isolated_worktree = true
      const model = flagValue(tokens, "--model")
      if (model) body["model"] = model
      const nodeId = flagValue(tokens, "--node")
      if (nodeId) body["node_id"] = nodeId
      const { status, payload } = await callApi("/api/orchestrator/agents/create", { method: "POST", body })
      const data = payload.data as Record<string, unknown> | undefined
      const agent = (data?.["agent"] ?? data) as Record<string, unknown> | undefined
      const mismatch = payload.request_id !== undefined && payload.request_id !== operation
      // Correlate to the validated local request. Never echo a conflicting ID from a response.
      const receipt = { request_id: operation, operation_id: operation }
      if (
        mismatch ||
        !payload.ok ||
        !publicId(agent?.id) ||
        (data?.operation_id !== undefined && data.operation_id !== operation)
      ) {
        // Never repeat a POST or describe a malformed confirmation as a created
        // agent. Keep the operation ID available for explicit reconciliation.
        const invalid = mismatch || payload.ok
        const message = invalid
          ? "The creation receipt is inconsistent. The result is uncertain. Check the agent list before retrying."
          : clean((payload.message ?? `Agent creation failed (HTTP ${status}).`).split(prompt).join("[REDACTED]"))
        const code =
          "code" in payload && typeof payload.code === "string" && /^[a-z_]{1,64}$/.test(payload.code)
            ? payload.code
            : undefined
        const outcome = invalid || payload.outcome === "uncertain" ? "uncertain" : undefined
        return fail(
          exitCodeForStatus(status),
          asJson
            ? JSON.stringify({ ok: false, ...receipt, code, message, outcome })
            : message + "\noperation_id: " + operation,
        )
      }
      if (asJson) return ok(JSON.stringify({ ...payload, ...receipt }))
      const lines = [`${data?.reused === true ? "existing" : "created"}: ${agent.id}`, "operation_id: " + operation]
      if (typeof agent.spawn_cmd_redacted === "string")
        lines.push(`spawn (redacted): ${clean(agent.spawn_cmd_redacted)}`)
      return ok(lines.join("\n"))
    }
    case "stop": {
      const agentId = (pre as { ok: true; positional?: string }).positional ?? ""
      const body: Record<string, unknown> = { agent_id: agentId }
      if (tokens.includes("--force")) body["force"] = true
      const { status, payload } = await callApi("/api/orchestrator/agents/stop", { method: "POST", body })
      if (asJson)
        return { code: status === 200 && payload.ok ? 0 : exitCodeForStatus(status), output: jsonEnvelope(payload) }
      if (!payload.ok) return fail(exitCodeForStatus(status), payload.message ?? `agent stop failed (HTTP ${status})`)
      return ok(String(payload.message ?? `Agent ${agentId} stopped.`))
    }
    case "restart": {
      const agentId = (pre as { ok: true; positional?: string }).positional ?? ""
      const { status, payload } = await callApi("/api/orchestrator/agents/restart", {
        method: "POST",
        body: { agent_id: agentId },
      })
      if (asJson)
        return { code: status === 200 && payload.ok ? 0 : exitCodeForStatus(status), output: jsonEnvelope(payload) }
      if (!payload.ok)
        return fail(exitCodeForStatus(status), payload.message ?? `agent restart failed (HTTP ${status})`)
      return ok(String(payload.message ?? `Agent ${agentId} restarted.`))
    }
    case "status": {
      const agentId = (pre as { ok: true; positional?: string }).positional ?? ""
      const { status, payload } = await callApi(`/api/orchestrator/agents/${encodeURIComponent(agentId)}`)
      if (!payload.ok || status !== 200)
        return fail(
          exitCodeForStatus(status),
          asJson ? jsonEnvelope(payload) : (payload.message ?? `agent status failed (HTTP ${status})`),
        )
      if (!agentRecord(payload.data) || payload.data.id !== agentId) return invalidRead()
      return ok(asJson ? jsonEnvelope(payload) : renderAgent(payload.data))
    }
    default:
      return fail(2, "Usage: opencomms agent <list|create|stop|restart|status> [args] [--json]")
  }
}
