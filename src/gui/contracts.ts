/** Named, bounded actions shared by the browser and native transport. */
export const ACTION_ROUTES = [
  { method: "GET", path: "/api/capabilities", command: "capabilities" },
  { method: "GET", path: "/api/workspace", command: "workspace_state" },
  { method: "POST", path: "/api/workspace", command: "workspace_select" },
  { method: "GET", path: "/api/sessions", command: "sessions_list" },
  { method: "POST", path: "/api/sessions", command: "session_create" },
  { method: "GET", path: "/api/sessions/:name/members", command: "session_members" },
  { method: "GET", path: "/api/sessions/:name/join-command", command: "session_join_command" },
  { method: "POST", path: "/api/sessions/:name/members/remove", command: "member_remove" },
  { method: "POST", path: "/api/sessions/:name/save", command: "session_save" },
  { method: "POST", path: "/api/sessions/:name/resume", command: "session_resume" },
  { method: "POST", path: "/api/sessions/:name/pause", command: "session_pause" },
  { method: "POST", path: "/api/sessions/:name/unpause", command: "session_unpause" },
  { method: "DELETE", path: "/api/sessions/:name", command: "session_delete" },
  { method: "GET", path: "/api/orchestrator/agents", command: "agents_list" },
  { method: "POST", path: "/api/orchestrator/agents/create", command: "agent_create" },
  { method: "POST", path: "/api/orchestrator/agents/stop", command: "agent_stop" },
  { method: "POST", path: "/api/orchestrator/agents/restart", command: "agent_restart" },
  { method: "POST", path: "/api/orchestrator/agents/recover", command: "agent_recover" },
  { method: "POST", path: "/api/orchestrator/agents/link", command: "agent_link" },
  { method: "GET", path: "/api/orchestrator/agents/:agent_id/permissions", command: "permissions_list" },
  {
    method: "POST",
    path: "/api/orchestrator/agents/:agent_id/permissions/:permission_id",
    command: "permission_respond",
  },
  { method: "GET", path: "/api/orchestrator/tasks", command: "tasks_list" },
  { method: "POST", path: "/api/orchestrator/tasks/assign", command: "task_assign" },
  { method: "GET", path: "/api/orchestrator/tasks/:task_id", command: "task_get" },
  { method: "POST", path: "/api/orchestrator/tasks/:task_id/transition", command: "task_transition" },
  { method: "POST", path: "/api/orchestrator/tasks/:task_id/reassign", command: "task_reassign" },
  { method: "POST", path: "/api/orchestrator/tasks/:task_id/recover", command: "task_recover" },
  { method: "GET", path: "/api/orchestrator/team-templates", command: "team_template_list" },
  { method: "POST", path: "/api/orchestrator/team-templates", command: "team_template_save" },
  { method: "DELETE", path: "/api/orchestrator/team-templates/:template_id", command: "team_template_delete" },
  { method: "GET", path: "/api/orchestrator/context", command: "context_list" },
  { method: "POST", path: "/api/orchestrator/context", command: "context_add" },
  { method: "GET", path: "/api/orchestrator/context/handoff", command: "context_handoff" },
  { method: "GET", path: "/api/orchestrator/events", command: "events_list" },
  { method: "GET", path: "/api/orchestrator/nodes", command: "nodes_list" },
  { method: "GET", path: "/api/orchestrator/nodes/:node_id/runtimes", command: "runtimes_list" },
  { method: "GET", path: "/api/orchestrator/trust", command: "trust_view" },
  { method: "POST", path: "/api/orchestrator/nodes/approve", command: "node_approve" },
  { method: "POST", path: "/api/orchestrator/nodes/revoke", command: "node_revoke" },
  { method: "POST", path: "/api/orchestrator/audit", command: "audit_log" },
  { method: "GET", path: "/api/integrations", command: "integrations_overview" },
  { method: "GET", path: "/api/integrations/bootstrap", command: "integration_bootstrap" },
  { method: "POST", path: "/api/integrations/:id/:action", command: "integration_action" },
  { method: "GET", path: "/api/diagnostics", command: "diagnostics" },
  { method: "POST", path: "/api/emergency-stop", command: "emergency_stop" },
  { method: "GET", path: "/api/sessions/:channel/messages", command: "messages_list" },
  { method: "POST", path: "/api/sessions/:channel/messages", command: "message_send" },
  { method: "POST", path: "/api/sessions/:channel/limits", command: "session_limits" },
  { method: "POST", path: "/api/sessions/:channel/members/:member_id/role", command: "member_role" },
  { method: "POST", path: "/api/deliveries/:message_id/resolve", command: "delivery_resolve" },
  { method: "GET", path: "/api/orchestrator/scheduler", command: "scheduler_status" },
  { method: "POST", path: "/api/orchestrator/scheduler", command: "scheduler_configure" },
  { method: "POST", path: "/api/orchestrator/tasks/plan", command: "task_plan" },
  { method: "POST", path: "/api/orchestrator/tasks/schedule", command: "task_schedule" },
  { method: "GET", path: "/api/orchestrator/workflows", command: "workflows_list" },
  { method: "POST", path: "/api/orchestrator/workflows", command: "workflow_create" },
  { method: "GET", path: "/api/workspace/changes", command: "workspace_changes" },
  { method: "GET", path: "/api/diagnostics/export", command: "diagnostic_export" },
] as const

export type ActionCommand = (typeof ACTION_ROUTES)[number]["command"]
export type CapabilityState =
  | "supported"
  | "unsupported"
  | "not_configured"
  | "authentication_required"
  | "permission_denied"
  | "temporarily_unavailable"
  | "execution_failed"

export interface ActionCapability {
  state: CapabilityState
  reason?: string
  recovery?: string
}

/** Preserve backend capability failures across both transport envelopes. */
export function knownFailureState(value: unknown): Exclude<CapabilityState, "supported"> | null {
  if (
    value === "unsupported" ||
    value === "not_configured" ||
    value === "authentication_required" ||
    value === "permission_denied" ||
    value === "temporarily_unavailable" ||
    value === "execution_failed"
  )
    return value
  return null
}

/** Pure resolver; its source is embedded in the offline document too. No arbitrary IPC proxy. */
export function resolveAction(
  path: string,
  method: string,
  body: Record<string, unknown>,
  routes: readonly { method: string; path: string; command: string }[] = ACTION_ROUTES,
): { command: string; args: Record<string, unknown> } | null {
  const url = new URL(path, "http://localhost")
  const parts = url.pathname.split("/")
  for (const route of routes) {
    if (route.method !== method) continue
    const expected = route.path.split("/")
    if (expected.length !== parts.length) continue
    const args = { ...body }
    let match = true
    for (let i = 0; i < expected.length; i++) {
      const segment = expected[i]!
      if (segment.startsWith(":")) args[segment.slice(1)] = decodeURIComponent(parts[i]!)
      else if (segment !== parts[i]) {
        match = false
        break
      }
    }
    if (!match) continue
    for (const key of [
      "host",
      "view",
      "snapshot",
      "role",
      "query",
      "search",
      "id",
      "task_id",
      "kind",
      "status",
      "category",
      "tag",
      "include_history",
      "decision_key",
      "before_id",
      "channel_id",
      "agent_id",
      "managed_threads",
    ]) {
      if (method === "GET" && !(key in args) && url.searchParams.has(key)) args[key] = url.searchParams.get(key)
    }
    if (method === "GET")
      for (const key of ["since", "limit", "before", "offset"])
        if (url.searchParams.has(key)) args[key] = Number(url.searchParams.get(key))
    if (method === "GET" && route.command === "task_get") {
      const offset = url.searchParams.getAll("history_offset")
      const snapshot = url.searchParams.getAll("history_snapshot")
      if (offset.length)
        args.history_offset = offset.length === 1 && /^(0|[1-9][0-9]?)$/.test(offset[0]!) ? Number(offset[0]) : null
      if (snapshot.length) args.history_snapshot = snapshot.length === 1 ? snapshot[0] : null
    }
    return { command: route.command, args }
  }
  return null
}

export function redactDiagnostic(message: string, secrets: string[] = []): string {
  let result = message
  for (const secret of secrets) if (secret) result = result.split(secret).join("[REDACTED]")
  return result
    .replace(/(Bearer|Basic)\s+[A-Za-z0-9+/=_-]+/gi, "$1 [REDACTED]")
    .replace(/((?:password|token|api[_-]?key|secret)\s*[=:]\s*)[^\s,;]+/gi, "$1[REDACTED]")
}

/** The roster and scheduler are separate reads. Never transfer an observation to a replacement worker. */
export function dispatchAvailability(
  agent: Record<string, unknown>,
  policy: Record<string, unknown> | undefined,
): "idle" | "busy" | "unknown" | "unavailable" {
  if (policy?.controller_active !== true || !Array.isArray(policy.workers) || !agent.id || !agent.identity_revision)
    return "unknown"
  const sample = policy.workers.find((w) => w?.agent_id === agent.id)
  if (sample?.identity_revision !== agent.identity_revision) return "unknown"
  if (sample.availability === "idle") return agent.status === "idle" && !agent.lifecycle_operation ? "idle" : "unknown"
  if (sample.availability === "busy" || sample.availability === "unavailable") return sample.availability
  return "unknown"
}

/** Shared scheduler summary for the operator consoles. */
export function queueState(value: Record<string, unknown>): string {
  if (value.emergency_stopped === true) return "Emergency stop"
  if (value.dispatch_hold) return "Review required"
  if (value.enabled === false) return "Disabled"
  if (value.enabled !== true || typeof value.paused !== "boolean") return "Unknown"
  if (value.paused) return "Paused"
  return value.controller_active === true ? "Enabled" : "Controller unavailable"
}
