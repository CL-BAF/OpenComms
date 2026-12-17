/** Shared view models for tasks, channel memberships and managed runtimes. No discovery or lifecycle actions. */
export const SNAPSHOT = String.raw`
const terminalTask = (t) => ["verified_complete", "failed", "cancelled"].includes(t.execution_state)
function taskGroup(t) {
  if (terminalTask(t)) return t.execution_state
  if (
    t.execution_state === "blocked" ||
    (t.execution_state === "ready" &&
      (t.dependency_blockers?.length || t.ownership_conflicts?.length || t.schedule?.requires_confirmation))
  )
    return "blocked"
  return ["assigned", "ready"].includes(t.execution_state) ? "queued" : t.execution_state
}
function taskStateLabel(t) {
  if (t.execution_state === "ready")
    return taskGroup(t) === "blocked" ? "Blocked" : t.dispatch_state === "planned" ? "Planned" : "Awaiting dispatch"
  return t.execution_state === "verified_complete" ? "Verified" : words(t.execution_state)
}
const taskColors = { review: "review", blocked: "warning", running: "info", verified_complete: "good", failed: "error" }
function statusTag(state, label = words(state)) {
  return (
    '<span class="badge ' + (Object.hasOwn(taskColors, state) ? taskColors[state] : "") + '">' + esc(label) + "</span>"
  )
}
const jump = (route, label, cls = "link") =>
  '<button type="button" class="' + cls + '" data-jump="' + esc(route) + '">' + esc(label) + icon("arrow") + "</button>"
function wireJumps(root = $("#view")) {
  bindAll("[data-jump]", (el) => renderRoute(el.dataset.jump), root)
  wireChannelLinks(root)
  wireTaskRefs(root)
}
const displayCount = (value) => (Number.isSafeInteger(value) && value >= 0 ? value.toLocaleString() : "Unknown")
const reportedModel = (a) => a.health?.model || a.model || "Model unknown"
function transportState(a) {
  if (a.stale || ["stopped", "failed", "stale", "offline"].includes(a.status)) return "Offline"
  if (a.health?.runtime_reachable === true) return "Reachable"
  if (a.health?.runtime_reachable === false) return "Unreachable"
  return "Unknown"
}
function projectRoster(agents, channels, tasks, policy) {
  // Only merge a managed membership when every available identity agrees.
  const rows = agents.map((a) => ({
    a,
    managed: true,
    memberships: [],
    tasks: tasks.filter((t) => t.agent_id === a.id),
    name: a.name,
    status: a.status,
    host: a.host,
    role: a.role,
    model: reportedModel(a),
    transport: transportState(a),
    dispatch: dispatchAvailability(a, policy),
  }))
  const linked = new Map()
  for (const channel of channels) {
    for (const member of channel.agents || []) {
      const managed = member.operating_mode === "managed"
      const match =
        managed &&
        agents.findIndex(
          (a) =>
            a.host === member.host &&
            a.host_session_id &&
            a.host_session_id === member.host_session_id &&
            (a.member_id || a.host_session_id) === member.session_id &&
            a.worktree === channel.worktree &&
            a.channel_ids?.some((id) => id === channel.id || id === channel.name),
        )
      const key = JSON.stringify([
        member.host,
        member.session_id,
        member.host_session_id,
        member.surface,
        channel.worktree,
        !!member.stale,
      ])
      let row = match !== false && match >= 0 ? rows[match] : linked.get(key)
      if (!row) {
        row = {
          a: member,
          managed: false,
          unowned: managed,
          memberships: [],
          tasks: [],
          name: member.role,
          role: member.role,
          host: member.host,
          model: "Model unknown",
          status: member.stale ? "Stale" : "Linked",
          transport: transportState(member),
        }
        if (managed) row.status = member.stale ? "Stale" : "Unmatched"
        linked.set(key, row)
        rows.push(row)
      }
      row.memberships.push({ channel, member })
    }
  }
  for (const row of rows) {
    row.active = row.tasks.filter((t) => !terminalTask(t))
    row.waiting = row.memberships.reduce((n, p) => n + (p.member.queued_messages || 0), 0)
    row.mode = row.managed ? "Managed" : row.unowned ? "Managed record unavailable" : "Linked"
  }
  return rows
}
const smallLabel = (label, value) =>
  '<div class="info-pair"><span>' + esc(label) + "</span><strong>" + esc(value) + "</strong></div>"
function sectionTitle(title, route, label = "View all") {
  return '<div class="section-head"><h3>' + esc(title) + "</h3>" + (route ? jump(route, label) : "") + "</div>"
}
function requestIssues(pairs) {
  const errors = pairs.filter(([, x]) => !x.ok)
  if (!errors.length) return ""
  return (
    '<div class="notice warning" role="status">' +
    icon("warn") +
    "<div><strong>Some data is unavailable</strong>" +
    errors.map(([title, x]) => "<p>" + esc(title) + " · " + esc(x.message || "Request failed") + "</p>").join("") +
    "</div>" +
    jump("settings-diagnostics", "Diagnostics") +
    "</div>"
  )
}
`
