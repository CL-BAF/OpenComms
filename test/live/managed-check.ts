/** Pure opt-in and evidence helpers. No provider startup, login or requests on import. */
import type { AgentRecord } from "../../src/orchestrator/state.js"
import type { SpawnRequest, SpawnResult } from "../../src/orchestrator/runtime.js"
import { lastAssistantText } from "../../src/orchestrator/runtimes/opencode.js"
import { disposableProject, openCodeTestConfig } from "./linked-opencode.js"

const projectKey = "OPENCOMMS_VENDOR_LIVE_PROJECT"

export function managedSettings(env: NodeJS.ProcessEnv) {
  const opt = env.OPENCOMMS_VENDOR_LIVE
  if (!opt || opt === "0") return null
  if (opt !== "1") throw new Error("Only OPENCOMMS_VENDOR_LIVE=1 enables managed vendor execution.")
  const host = env.OPENCOMMS_VENDOR_LIVE_HOST
  if (host === "opencode") return { host, ...openCodeTestConfig(env, projectKey, "http://127.0.0.1:4096") } as const
  if (host !== "acp") throw new Error("Select OPENCOMMS_VENDOR_LIVE_HOST=opencode or acp.")
  const command = env.OPENCOMMS_ACP_COMMAND?.trim()
  if (!command) throw new Error("Set OPENCOMMS_ACP_COMMAND to an authorised, authenticated ACP command.")
  if (/test[\\/]fixtures|acp-agent\.mjs/i.test(command))
    throw new Error("Protocol fixtures are not vendor live evidence.")
  return { host, project: disposableProject(env, projectKey), command } as const
}

/** Use the exact creation tuple. A native session ID alone cannot authorise an ACP load. */
export function resumeRecord(host: "acp" | "opencode", req: SpawnRequest, result: SpawnResult): AgentRecord {
  return {
    id: req.agent_id,
    name: req.name,
    host,
    runtime: host,
    worktree: req.worktree,
    role: req.role,
    role_prompt: req.role_prompt,
    model: req.model ?? null,
    host_session_id: result.host_session_id,
    spawn_cmd_redacted: result.spawn_cmd_redacted,
    node_id: "live-local",
    status: "stopped",
    designated: null,
    channel_ids: [],
    last_heartbeat: null,
    created_at: Date.now(),
    restart_count: 0,
  }
}

/** A failed completion containing the token is not a successful response. */
export function completedReply(rows: Parameters<typeof lastAssistantText>[0], session: string, token: string) {
  for (let i = rows.length - 1; i >= 0; i--) {
    const row = rows[i]
    if (row?.info?.role !== "assistant") continue
    if (
      row.info.error != null ||
      !("sessionID" in row.info) ||
      row.info.sessionID !== session ||
      typeof row.info.time?.completed !== "number" ||
      !Number.isFinite(row.info.time.completed) ||
      row.info.time.completed <= 0
    )
      return false
    const latest = lastAssistantText([row])
    return latest.completed && latest.error === null && latest.text.trim() === token
  }
  return false
}
