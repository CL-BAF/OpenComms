/** Local overview joins independent, fallible reads. No permission requests, model probing or host launches. */
export const OVERVIEW = String.raw`
function taskMeter(tasks, known) {
  const bins = [
    ["queued", "Queued"],
    ["running", "Running"],
    ["blocked", "Blocked"],
    ["review", "In review"],
    ["verified_complete", "Verified"],
    ["failed", "Failed"],
    ["cancelled", "Cancelled"],
  ]
  const totals = new Map(bins.map(([state]) => [state, tasks.filter((t) => taskGroup(t) === state).length]))
  return (
    '<section id="taskMeter" class="task-meter" aria-label="Task totals">' +
    bins
      .filter(([state]) => (state !== "cancelled" && state !== "failed") || totals.get(state) > 0)
      .map(
        ([state, title]) =>
          '<button data-total="' +
          state +
          '" type="button"><span class="meter-name"><i class="pip ' +
          state +
          '"></i>' +
          title +
          "</span><strong>" +
          (known ? totals.get(state) : "—") +
          "</strong></button>",
      )
      .join("") +
    (tasks.length
      ? '<div class="meter-track" aria-hidden="true">' +
        bins
          .filter(([s]) => totals.get(s))
          .map(([s]) => '<span class="pip ' + s + '" style="flex:' + totals.get(s) + '"></span>')
          .join("") +
        "</div>"
      : "") +
    "</section>"
  )
}
function recentMessages(channels, available) {
  const sorted = channels
    .filter((c) => c.latest)
    .sort((a, b) => b.last_activity - a.last_activity)
    .slice(0, 5)
  if (!available) return '<p class="muted">Channel data unavailable</p>'
  if (!sorted.length) return '<p class="quiet">Messages will appear here after the first exchange.</p>'
  return sorted
    .map((c) => {
      const m = c.latest
      return (
        '<div class="digest-row"><div class="grow">' +
        channelLink(c.name, c.id, icon("sessions") + esc(c.name)) +
        '<div class="secondary">' +
        (m.provenance === "operator"
          ? "Local operator"
          : m.provenance === "notice"
            ? "System notice"
            : "Untrusted peer · " + esc(m.sender_role)) +
        " → " +
        esc(m.recipient_role) +
        '</div></div><div class="digest-end">' +
        deliveryBadge(m.delivery_status) +
        '<time title="' +
        esc(stamp(c.last_activity)) +
        '">' +
        esc(ago(c.last_activity)) +
        "</time></div></div>"
      )
    })
    .join("")
}
function compactRoster(rows, complete) {
  const sample = rows
    .slice()
    .sort((a, b) => b.active.length - a.active.length || b.waiting - a.waiting)
    .slice(0, 6)
  return (
    '<div id="teamStrip">' +
    (sample
      .map((row) => {
        const id = row.managed ? row.a.id : row.memberships[0].member.session_id
        const channel = row.memberships[0]?.channel
        const task = row.active[0]
        return (
          '<div class="digest-row"><span class="avatar" aria-hidden="true">' +
          esc(Array.from(row.name || "?")[0].toUpperCase()) +
          '</span><div class="grow"><button class="link agent-name" data-agent-ref="' +
          esc(id) +
          '" data-agent-card="' +
          esc(cardKey(row)) +
          '">' +
          esc(row.name) +
          "</button>" +
          (row.a.designated === "lead" ? '<span class="lead-chip">Lead</span>' : "") +
          '<div class="secondary">' +
          esc([row.mode, hostName(row.host), row.model].join(" · ")) +
          "</div>" +
          (task
            ? taskRef(task.task_id, task.title)
            : channel
              ? channelLink(channel.name, channel.id, icon("sessions") + esc(channel.name))
              : "") +
          '</div><div class="digest-end">' +
          availabilityPill(row) +
          "<span>" +
          esc(row.transport === "Unknown" ? "Presence unknown" : row.transport) +
          "</span>" +
          (row.waiting ? "<span>" + row.waiting + " queued</span>" : "") +
          "</div></div>"
        )
      })
      .join("") ||
      (!complete
        ? '<p class="quiet">Roster unavailable</p>'
        : notice(
            "No agents yet",
            "Link an existing session from its channel, or create an authorised managed agent.",
            jump("team", "Open agents"),
          ))) +
    "</div>"
  )
}
function overviewTasks(tasks, known) {
  if (!known) return '<p class="quiet">Task data unavailable</p>'
  const work = tasks
    .filter((t) => !terminalTask(t))
    .sort((a, b) => (b.updated_at || 0) - (a.updated_at || 0))
    .slice(0, 6)
  return (
    work
      .map(
        (t) =>
          '<div class="digest-row"><div class="grow">' +
          taskRef(t.task_id, t.title) +
          '<div class="secondary">' +
          esc(
            t.blocker ||
              [t.owner || "Unassigned", t.channel && "#" + t.channel, ago(t.updated_at)].filter(Boolean).join(" · "),
          ) +
          "</div></div>" +
          statusTag(taskGroup(t), taskStateLabel(t)) +
          "</div>",
      )
      .join("") ||
    '<p class="quiet">' +
      (tasks.length
        ? "No active work. The task board retains completed and cancelled work."
        : "Plan dependencies or assign a task from the task board.") +
      "</p>"
  )
}
function overviewControls(agents, requests, known) {
  const seen = agents.filter((a) => Number.isInteger(a.health?.pending_approvals))
  const pending = seen.reduce((n, a) => n + a.health.pending_approvals, 0)
  const unknown = agents.length - seen.length
  return (
    '<div class="digest-row"><div class="grow"><strong>Host permissions</strong><div class="secondary">' +
    esc(
      !known
        ? "Agent data unavailable"
        : !agents.length
          ? "No managed agents"
          : (seen.length ? pending + " pending" : "") +
            (unknown ? (seen.length ? " · " : "") + unknown + " unchecked" : ""),
    ) +
    "</div></div>" +
    jump("approvals", "Inspect") +
    "</div>" +
    '<div class="digest-row"><div class="grow"><strong>Node pairing</strong><div class="secondary">' +
    (requests ? requests.length + " pending" : "Trust data unavailable") +
    "</div></div>" +
    jump("nodes", "Nodes") +
    "</div>" +
    (requests || [])
      .map(
        (p, i) =>
          '<div class="digest-row"><div class="grow">' +
          esc(p.name || p.node_id || p.id) +
          '<div class="secondary">' +
          esc([p.platform, ago(p.requested_at)].filter(Boolean).join(" · ")) +
          '</div></div><button class="small" data-pair="' +
          i +
          '">Review…</button></div>',
      )
      .join("")
  )
}
function overviewHealth(live, valid, policy, boot, agents, managedKnown, totals) {
  const count = (key) => totals?.[key] ?? 0
  const holds = holdCount(totals)
  const failed = count("failed") + count("stale") + count("rejected")
  const configs = boot.data?.connectors || []
  const reported = agents.filter((a) => Number.isSafeInteger(a.health?.usage?.total_tokens))
  const one = (label, value) => smallLabel(label, valid && totals ? value : "Unknown")
  return (
    '<div class="health-lines">' +
    smallLabel(
      "Coordination",
      capabilityData.coordination_stopped == null
        ? "Unknown"
        : capabilityData.coordination_stopped
          ? "Stopped"
          : "Enabled",
    ) +
    smallLabel("Scheduler", policy.ok ? queueState(policy.data) : "Unknown") +
    smallLabel(
      "Channels",
      valid ? live.length + " open · " + live.filter((c) => c.paused).length + " paused" : "Unknown",
    ) +
    one("Delivery", count("pending") + " queued · " + count("in_flight") + " in flight") +
    one("Uncertain", count("uncertain")) +
    one("Failed, stale or rejected", failed) +
    "</div>" +
    (holds > 0
      ? '<button class="link held-link" id="inspectHolds">Inspect unresolved deliveries (' +
        esc(holds) +
        ")" +
        icon("arrow") +
        "</button>"
      : "") +
    '<div class="sub-rule"></div><div class="health-lines">' +
    smallLabel(
      "Configured connectors",
      boot.ok ? configs.filter((c) => c.stages.configuration_validated === true).length : "Unknown",
    ) +
    smallLabel(
      "Runtimes verified reachable",
      boot.ok ? configs.filter((c) => c.stages.runtime_reachable === true).length : "Unknown",
    ) +
    smallLabel(
      "Model exchanges verified",
      boot.ok ? configs.filter((c) => c.stages.model_communication_verified === true).length : "Unknown",
    ) +
    (managedKnown && reported.length
      ? reported
          .map((a) => smallLabel(a.name + " · reported tokens", displayCount(a.health.usage.total_tokens)))
          .join("")
      : smallLabel("Token usage", "Unknown")) +
    '</div><p class="secondary">Delivery counts cover retained messages. Presence and usage require host evidence.</p>'
  )
}
async function renderOverview() {
  const token = viewToken
  const [ag, sessions, list, boot, trust, policy] = await Promise.all([
    api("/api/orchestrator/agents"),
    api("/api/sessions"),
    readTaskIndex(),
    api("/api/integrations/bootstrap"),
    api("/api/orchestrator/trust"),
    api(schedulerPath),
  ])
  if (token !== viewToken || app.route !== "overview") return
  const agents = ag.ok ? ag.data.agents : [],
    live = sessions.ok ? sessions.data.live : [],
    tasks = list.ok ? list.data.tasks : []
  const pending = trust.ok ? trust.data?.pending_requests || [] : null
  const roster = projectRoster(agents, live, tasks, policy.ok ? policy.data : undefined)
  const leads = agents.filter((a) => a.designated === "lead")
  const leadText =
    leads.length === 1
      ? "Managed lead · " + leads[0].name
      : leads.length > 1
        ? "Multiple designated leads. Check the project state."
        : agents.length
          ? "No designated lead"
          : "Project workspace"
  const active = tasks.filter((t) => !terminalTask(t))
  updateCounter("team", roster.length)
  updateCounter("tasks", active.length)
  updateCounter("sessions", live.length)
  updateCounter("nodes", pending?.length)
  updateCounter(
    "approvals",
    agents.reduce((n, a) => n + (a.health?.pending_approvals || 0), 0),
  )
  const issues = requestIssues([
    ["Managed agents", ag],
    ["Channels", sessions],
    ["Tasks", list],
    ["Integrations", boot],
    ["Trust", trust],
    ["Scheduling", policy],
  ])
  let h =
    '<div class="toolbar"><div><h2>' +
    esc(cleanName(projectLabel())) +
    "</h2><p>" +
    esc(leadText) +
    '</p></div><div class="detail-actions"><button id="planFromOverview">' +
    icon("tasks") +
    'Plan a task</button><button class="primary" id="channelFromOverview">' +
    icon("add") +
    "New channel</button></div></div>" +
    issues
  if (boot.ok && boot.data.integration !== "current")
    h +=
      '<div class="setup-line">' +
      icon(boot.data.integration === "absent" ? "integrations" : "warn") +
      '<div class="grow">' +
      esc(boot.data.message) +
      '</div><button id="bootAction" class="small">Integrations' +
      icon("arrow") +
      "</button></div>"
  h +=
    taskMeter(tasks, list.ok) +
    '<div class="digest"><div><section class="panel">' +
    sectionTitle("Agents", "team", "Manage") +
    compactRoster(roster, sessions.ok && ag.ok) +
    '</section><section class="panel">' +
    sectionTitle("Work in progress", "tasks", "Task board") +
    overviewTasks(tasks, list.ok) +
    '</section><section class="panel">' +
    sectionTitle("Latest per channel", "sessions", "Channels") +
    recentMessages(live, sessions.ok) +
    "</section></div>" +
    '<div><section class="panel">' +
    sectionTitle("Coordination health", "settings-diagnostics", "Diagnostics") +
    overviewHealth(live, sessions.ok, policy, boot, agents, ag.ok, sessions.data?.project_delivery) +
    '</section><section class="panel">' +
    sectionTitle("Approvals") +
    overviewControls(agents, pending, ag.ok) +
    "</section></div></div>"
  $("#view").innerHTML = h
  wireJumps()
  bindAll("#inspectHolds", visitHolds)
  bindAll("[data-total]", (el) => {
    visitTaskGroup(el.dataset.total)
  })
  bindAll("[data-agent-ref]", (el) => visitAgent(el.dataset.agentRef, el.dataset.agentCard))
  bindAll("[data-pair]", (el) => {
    const p = pending[Number(el.dataset.pair)]
    openNodeApprovalModal(p.node_id || p.id, p)
  })
  $("#channelFromOverview").onclick = openNewModal
  $("#planFromOverview").onclick = () => openPlan(false)
  if ($("#bootAction")) $("#bootAction").onclick = () => renderRoute("settings-integrations")
}
`
