/** Display recorded membership separately from observed presence, task execution and lifecycle authority. */
export const ROSTER = String.raw`
const hostNames = {
  opencode: "OpenCode",
  "claude-code": "Claude Code",
  codex: "Codex",
  "gemini-cli": "Gemini CLI",
  "claude-desktop": "Claude Desktop",
  chatgpt: "ChatGPT",
  goose: "Goose",
  cursor: "Cursor",
  cline: "Cline",
  roo: "Roo Code",
  continue: "Continue",
  "vscode-copilot": "VS Code / Copilot",
  "windsurf-cascade": "Windsurf / legacy Cascade",
  acp: "ACP",
}
function hostName(h) {
  return Object.hasOwn(hostNames, h) ? hostNames[h] : h || "Host unknown"
}
function capabilities(c) {
  return c
    ? Object.keys(c)
        .filter((k) => c[k] === true || c[k] === "supported")
        .map(words)
        .join(", ") || "None reported"
    : "Not reported"
}
function statePill(state, label = words(state)) {
  const s = String(state || "").toLowerCase()
  const className = ["running", "idle", "starting", "stale", "stopped", "failed", "offline", "working"].includes(s)
    ? s
    : ""
  return '<span class="pill ' + className + '">' + esc(label) + "</span>"
}
function availabilityPill(row) {
  if (row.managed && (row.a.lifecycle_operation || row.status === "starting"))
    return statePill("starting", row.a.lifecycle_recovery?.eligible ? "Review required" : "Operation pending")
  if (!row.managed || ["stale", "failed", "stopped"].includes(row.status)) return statePill(row.status)
  return statePill(row.dispatch, "Dispatch " + row.dispatch)
}
// What the operator is looking at in the roster is kept by IDENTITY, outside any one render, so overlapping loads and
// refreshes (each of which rebuilds the list from its own data) cannot lose it: the cards the operator has open, the
// card that holds their focus, and a target they just asked to be taken to. None of it is a row position, none of it
// belongs to another project (the project reset clears it), and none of it can outlive a deliberate close, a deleted
// agent or a newer choice.
const MAX_OPEN_AGENTS = 200
let agentFocus = "",
  agentFilter = "",
  agentMode = "all",
  agentOpen = new Set(),
  focusedAgent = "",
  rosterGen = 0
// A card's own stable id (the one it already carries): a managed agent and a linked session can never share one.
function cardKey(row) {
  const id = row.managed ? row.a.id : row.a.session_id
  return (
    (row.managed ? "managed-" : "linked-") +
    encodeURIComponent([id, row.managed ? "" : row.memberships[0].channel.id].join("/"))
  )
}
// Remembering an open card is bounded for every way it can happen (a direct visit as well as a toggle): the oldest go first.
function rememberOpen(key) {
  agentOpen.delete(key)
  agentOpen.add(key)
  while (agentOpen.size > MAX_OPEN_AGENTS) agentOpen.delete(agentOpen.values().next().value)
}
projectResets.add(() => {
  agentFocus = ""
  agentFilter = ""
  agentMode = "all"
  agentOpen = new Set()
  focusedAgent = ""
})
function managedKey(id) {
  return "managed-" + encodeURIComponent(id + "/")
}
/**
 * The state of the cards on screen NOW, read from the page itself and not from toggle events (which arrive a task later):
 * a close the operator has just made is remembered even if the list is rebuilt before its event is delivered. Only a roster
 * drawn for this project counts, so a previous project's cards can never come back through it.
 */
function captureOpen() {
  const panel = $("#agentRows")
  if (!panel || panel.dataset.project !== String(projectEpoch)) return
  for (const card of qAll("details[data-agent]", panel)) {
    if (card.open) rememberOpen(card.id)
    else agentOpen.delete(card.id)
  }
}
// A visit names ONE card: the managed agent, or the exact linked entry (its card key), so two different entries that share
// an identifier are never confused. It is resolved and remembered as open by the render that actually draws it.
function visitAgent(id, key) {
  agentFocus = typeof key === "string" && /^(managed|linked)-/.test(key) ? key : managedKey(id)
  agentFilter = ""
  agentMode = "all"
  return renderRoute("team")
}
// The operator's own focus decides which card is "theirs": focus anywhere else is a newer choice and clears it.
document.addEventListener("focusin", (event) => {
  const card = event.target?.closest?.("#view details[data-agent]")
  focusedAgent = card ? card.id : ""
})
function agentLinks(row) {
  return (
    row.memberships
      .map(
        ({ channel: c, member: m }) =>
          '<div class="digest-row"><div class="grow">' +
          channelLink(c.name, c.id, icon("sessions") + esc(c.name)) +
          '<div class="secondary">' +
          esc(
            m.role +
              " · " +
              words(m.delivery_mode) +
              (m.connection?.receiver || m.connection?.pairing_pending ? " · " + m.connection.label : "") +
              " · " +
              (m.stale ? "Stale" : plural(m.queued_messages || 0, "queued message")),
          ) +
          "</div></div>" +
          (c.latest ? '<span class="secondary">Latest · ' + esc(ago(c.last_activity)) + "</span>" : "") +
          "</div>",
      )
      .join("") || '<p class="quiet">No current membership has been verified.</p>'
  )
}
function agentUsage(a) {
  const u = a.health?.usage
  if (!u) return kv("Token usage", "Unknown")
  return [
    "total_tokens",
    "input_tokens",
    "output_tokens",
    "cached_input_tokens",
    "cache_write_input_tokens",
    "reasoning_output_tokens",
  ]
    .map((key) => kv(words(key), displayCount(u[key])))
    .join("")
}
function lifecycleFacts(op) {
  return (
    '<div class="tech-grid">' +
    kv("Operation", words(op.kind)) +
    kv("Operation ID", op.operation_id) +
    kv("Started", stamp(op.at)) +
    "</div>"
  )
}
/**
 * A review is bound to the roster DRAWING its row was opened on (not to the page-wide view counter, which a refresh that is
 * not drawn under this dialog also advances). If that drawing is replaced, or the row is gone, or anything it was opened
 * for changed, the decision fails closed exactly as before; a drawing that is still the current one goes through every
 * check and is sent once.
 */
function reviewLifecycle(a, button, shown) {
  const choice = lifecycleChoice(a)
  if (!choice || !allowed("agent_recover")) return
  const op = a.lifecycle_recovery
  const project = projectEpoch
  const { form } = modal(
    "Review interrupted " + op.kind,
    "<p>" +
      esc(op.reason) +
      "</p>" +
      '<div class="tech-grid">' +
      kv("Managed agent", a.name) +
      kv("Managed ID", a.id) +
      kv("Host session", a.host_session_id || "Unknown") +
      kv("Workspace", a.worktree) +
      "</div>" +
      lifecycleFacts(op) +
      "<p>Marking this agent failed preserves the recorded session ID and queued work. It cannot undo external work.</p>" +
      '<label class="check"><input type="checkbox" required name="confirm"> I checked the original coordinator and host. The operation ended and no runtime is still active.</label>',
    "Mark agent failed",
    async (fd) => {
      if (!fd.has("confirm") || form.dataset.requiresRefresh) return
      form.dataset.requiresRefresh = "true"
      const current = () =>
        button.isConnected &&
        form.isConnected &&
        app.route === "team" &&
        projectEpoch === project &&
        rosterGen === shown &&
        allowed("agent_recover")
      // Re-read the reviewed identity. The coordinator still checks the
      // exact reservation and owner under its write lock.
      const latest = current() ? await api("/api/orchestrator/agents") : null
      if (!form.isConnected) return
      const matches =
        latest?.ok && Array.isArray(latest.data?.agents) ? latest.data.agents.filter((item) => item.id === a.id) : []
      const fresh = matches.length === 1 ? matches[0] : null
      if (
        !current() ||
        !fresh ||
        fresh.name !== a.name ||
        fresh.status !== a.status ||
        fresh.host_session_id !== a.host_session_id ||
        fresh.worktree !== a.worktree ||
        fresh.lifecycle_recovery?.operation_id !== op.operation_id ||
        fresh.lifecycle_recovery.kind !== op.kind ||
        fresh.lifecycle_recovery.at !== op.at ||
        JSON.stringify(lifecycleChoice(fresh)) !== JSON.stringify(choice)
      )
        return formError(
          "The managed agent or operation changed or could not be verified. Close and refresh Agents before deciding.",
        )
      const result = await postJson("/api/orchestrator/agents/recover", choice)
      if (!form.isConnected) return
      if (!result.ok) return formError(result.message + " Close and refresh Agents before another decision.")
      if (!current() || !matchesLifecycleReceipt(a.id, op, result.data))
        return formError(
          "The recovery receipt could not be verified. Inspect Agents and Diagnostics before continuing.",
        )
      closeModal()
      toast(result.message)
      await visitAgent(a.id)
    },
  )
}
function agentControls(row, i, channels) {
  const a = row.a
  if (!row.managed)
    return row.unowned
      ? '<p class="secondary">No matching managed identity. Inspect its channel and originating coordinator.</p>'
      : '<p class="secondary">Edit the role or disconnect in the channel. This session stays under host control.</p>'
  const blocked = a.lifecycle_operation || a.status === "starting"
  const lead = a.designated === "lead"
  const buttons = []
  const reasons = new Set()
  const button = (key, label, code, reason) => {
    const why = reason || (!allowed(code) ? capabilityReason(code) : "")
    if (why) reasons.add(why)
    buttons.push(
      '<button class="small ' +
        (key === "stop" ? "danger" : "") +
        '" data-' +
        key +
        '="' +
        i +
        '"' +
        (why ? ' disabled title="' + esc(why) + '"' : "") +
        ">" +
        esc(label) +
        "</button>",
    )
  }
  const live = ["running", "idle"].includes(a.status) && a.host_session_id
  if (!a.control_issue && !blocked) {
    if (live) {
      const eligible = channels.some(
        (c) => c.worktree === a.worktree && !c.agents.some((m) => m.session_id === (a.member_id || a.host_session_id)),
      )
      button(
        "link-agent",
        "Link channel",
        "agent_link",
        eligible ? "" : "A new link requires another channel in the agent’s workspace.",
      )
      button(
        "host-permissions",
        "Permissions",
        "permissions_list",
        a.permission_capability?.state === "supported"
          ? ""
          : a.permission_capability?.reason || "Inspect approvals on the host.",
      )
    }
    if (!lead) {
      if (a.host_session_id) button("restart", "Resume session", "agent_restart")
      if (a.status !== "stopped") button("stop", "Stop", "agent_stop")
    }
  }
  if (a.control_issue) reasons.add(a.control_issue)
  const op = blocked && a.lifecycle_recovery
  if (blocked) {
    if (op?.reason) reasons.add(op.reason)
    if (lifecycleChoice(a)) button("recover-agent", "Review operation", "agent_recover")
    else if (!op || op.eligible)
      reasons.add("The interrupted operation could not be verified. Inspect the original coordinator and host.")
  }
  if (lead) reasons.add("The designated lead is protected from individual stop and restart actions.")
  if (!a.host_session_id) reasons.add("Host session unknown. Explicit replacement requires operator approval.")
  return (
    (op ? lifecycleFacts(op) : "") +
    '<div class="detail-actions">' +
    buttons.join("") +
    "</div>" +
    Array.from(reasons)
      .map((reason) => '<p class="secondary">' + esc(reason) + "</p>")
      .join("")
  )
}
function agentDetails(row, i, channels) {
  const a = row.a,
    managed = row.managed
  const worktree = managed ? a.worktree : row.memberships[0].channel.worktree
  const connection = managed ? (a.status === "failed" && a.status_detail) || a.health?.detail || a.status_detail : null
  const work = row.active
    .map(
      (t) =>
        '<div class="digest-row">' +
        taskRef(t.task_id, t.title) +
        statusTag(taskGroup(t), words(t.execution_state)) +
        "</div>",
    )
    .join("")
  return (
    '<div class="agent-detail">' +
    (connection ? '<p class="notice">' + esc(connection) + "</p>" : "") +
    '<div class="agent-part"><div><h3>Identity</h3><div class="tech-grid">' +
    (managed ? kv("Managed agent", a.id) + kv("Node", a.node_id) : kv("Surface", a.surface)) +
    kv("OpenComms member", managed ? a.member_id || row.memberships[0]?.member.session_id : a.session_id) +
    kv("Host session", a.host_session_id || "Not exposed") +
    kv("Workspace", worktree) +
    (managed
      ? kv("Recorded status", words(a.status)) +
        kv("Dispatch availability", row.dispatch) +
        kv("Last heartbeat", stamp(a.last_heartbeat)) +
        kv("Restarts", a.restart_count) +
        kv("Model pin", a.model || "None recorded") +
        kv("Host-reported model", a.health?.model || "Unknown") +
        kv("Active turn", a.health?.active_turn_id || "Unknown")
      : kv("Joined", stamp(a.joined_at))) +
    "</div></div><div><h3>Memberships</h3>" +
    agentLinks(row) +
    (work ? "<h3>Current tasks</h3>" + work : "") +
    "</div></div>" +
    '<div class="agent-detail-lines">' +
    kv(
      managed ? "Runtime capabilities" : "Endpoint capabilities",
      capabilities(managed ? a.capabilities : a.endpoint_capabilities),
    ) +
    (managed ? '<div class="tech-grid">' + agentUsage(a) + kv("Cost", "Unknown") + "</div>" : "") +
    "</div>" +
    agentControls(row, i, channels) +
    (managed
      ? '<details class="tech" id="execution-' +
        esc(a.id) +
        '"><summary>Technical details</summary><div class="tech-grid">' +
        kv("Runtime", hostName(a.runtime)) +
        kv("Required capabilities", (a.required_capabilities || []).map(words).join(", ") || "None") +
        kv("Lifecycle", a.lifecycle_operation?.kind || (a.status === "starting" ? "create" : "No pending change")) +
        '</div><div class="command">' +
        esc(a.spawn_cmd_redacted || "Launch command unavailable") +
        "</div></details>"
      : "") +
    "</div>"
  )
}
function agentCard(row, i, channels) {
  const a = row.a,
    id = row.managed ? a.id : a.session_id
  const name = esc(row.name)
  const detailId = cardKey(row)
  return (
    '<details class="agent-inspect" id="' +
    esc(detailId) +
    '" data-agent="' +
    esc(id) +
    '"><summary class="agent-info"><span class="avatar" aria-hidden="true">' +
    esc(Array.from(row.name || "?")[0].toUpperCase()) +
    "</span>" +
    '<span class="agent-title"><strong>' +
    name +
    "</strong>" +
    (a.designated === "lead" ? '<span class="lead-chip">Lead</span>' : "") +
    '<span class="secondary">' +
    esc(row.mode + (row.managed ? " · " + row.role : "")) +
    "</span></span>" +
    '<span class="agent-runtime"><strong>' +
    esc(hostName(row.host)) +
    '</strong><span class="secondary">' +
    esc(row.model) +
    "</span></span>" +
    '<span class="agent-work">' +
    esc(row.active.length ? plural(row.active.length, "active task") : plural(row.memberships.length, "channel")) +
    '<span class="secondary">' +
    esc(plural(row.waiting, "queued message")) +
    "</span></span>" +
    '<span class="agent-state">' +
    availabilityPill(row) +
    '<span class="secondary">' +
    esc(row.transport === "Unknown" ? "Presence unknown" : row.transport) +
    "</span></span>" +
    icon("down") +
    "</summary>" +
    agentDetails(row, i, channels) +
    "</details>"
  )
}

async function renderTeam() {
  const token = viewToken
  const [ag, sessions, list, policy] = await Promise.all([
    api("/api/orchestrator/agents"),
    api("/api/sessions"),
    readTaskIndex(),
    api(schedulerPath),
    loadCapabilities(),
  ])
  if (token !== viewToken || app.route !== "team") return
  // A dialog that opened while these reads were in flight owns the screen. The list is not rebuilt under it (a review
  // bound to one of its rows would find that row gone); it is refreshed once the dialog is closed.
  if ($("#modalForm") || $("#accessDialog")) {
    missedRefresh = true
    return
  }
  captureOpen()
  const channels = sessions.ok ? sessions.data.live : []
  const rows = projectRoster(
    ag.ok ? ag.data.agents : [],
    channels,
    list.ok ? list.data.tasks : [],
    policy.ok ? policy.data : undefined,
  )
  const issues = requestIssues([
    ["Managed agents", ag],
    ["Channels", sessions],
    ["Tasks", list],
    ["Dispatch availability", policy],
  ])
  updateCounter("team", rows.length)
  const canCreate = allowed("agent_create")
  $("#view").innerHTML =
    '<div class="toolbar"><div><h2>Project roster <span class="count">' +
    rows.length +
    '</span></h2><p>Linked sessions stay with their host. The coordinator controls only managed sessions.</p></div><div class="detail-actions"><button id="teamTemplatesBtn">Team templates</button><button id="connectLinked">Link existing</button><button class="primary" id="createAgentBtn" ' +
    (canCreate ? "" : 'disabled title="' + esc(capabilityReason("agent_create")) + '"') +
    ">" +
    icon("add") +
    "Create agent</button></div></div>" +
    issues +
    '<div class="mode-control"><div class="tabbar" aria-label="Agent mode">' +
    ["all", "linked", "managed"]
      .map(
        (k) =>
          '<button data-agent-mode="' +
          k +
          '" aria-pressed="' +
          (agentMode === k) +
          '" class="' +
          (agentMode === k ? "active" : "") +
          '">' +
          k[0].toUpperCase() +
          k.slice(1) +
          "</button>",
      )
      .join("") +
    '</div><div class="grow"></div><label class="sr-only" for="agentSearch">Search agents, channels and models</label><input type="search" id="agentSearch" placeholder="Search agents, channels and models" maxlength="256" value="' +
    esc(agentFilter) +
    '"></div>' +
    '<div id="agentRows" class="agent-rows"></div><div id="mutationNotice" class="secondary">' +
    esc(
      canCreate
        ? "A linked membership does not establish host presence. Expand a row for identity, capabilities and available controls."
        : capabilityReason("agent_create"),
    ) +
    "</div>"
  function listRows() {
    const q = agentFilter.toLowerCase()
    const filtered = rows.filter(
      (r) =>
        (agentMode === "all" || (r.managed || r.unowned ? "managed" : "linked") === agentMode) &&
        [
          r.name,
          r.role,
          r.host,
          hostName(r.host),
          r.model,
          r.mode,
          r.status,
          r.dispatch,
          r.a.id,
          r.a.host_session_id,
          r.a.member_id,
          r.a.lifecycle_recovery?.operation_id,
          ...r.memberships.flatMap((m) => [m.channel.name, m.member.session_id, m.member.role]),
        ]
          .join(" ")
          .toLowerCase()
          .includes(q),
    )
    const panel = $("#agentRows")
    captureOpen()
    const shown = ++rosterGen
    panel.dataset.project = String(projectEpoch)
    panel.innerHTML =
      filtered.map((r, i) => agentCard(r, i, channels)).join("") ||
      (rows.length
        ? notice("No matching agents", "Change the mode or search term.")
        : issues
          ? notice("Roster incomplete", "Check the failed requests above.")
          : notice(
              "Connect an existing session",
              "Create or choose a channel, then use the join instructions in the original host session.",
              jump("sessions", "Choose a channel"),
            ))
    wireJumps(panel)
    const rowButton = (key, fn) =>
      bindAll("[data-" + key + "]", (el) => fn(filtered[Number(el.getAttribute("data-" + key))].a), panel)
    rowButton("stop", (a) => confirmLifecycle(a, "stop"))
    rowButton("restart", (a) => confirmLifecycle(a, "restart"))
    bindAll(
      "[data-recover-agent]",
      (el) => reviewLifecycle(filtered[Number(el.dataset.recoverAgent)].a, el, shown),
      panel,
    )
    rowButton("host-permissions", (a) => openPermissions(a.id, a.identity_revision, a.name))
    rowButton("link-agent", (a) => openAgentLinkModal(a, channels))
    // Restore what the operator had, by identity, in whatever order the loads finished.
    const cardEls = qAll("details[data-agent]", panel)
    const byKey = new Map(cardEls.map((el) => [el.id, el]))
    const known = new Set(rows.map(cardKey))
    const loaded = ag.ok
    // A visit names one card by its key; if that card is drawn it becomes the remembered, opened target.
    let visited = ""
    if (agentFocus && byKey.has(agentFocus)) {
      visited = agentFocus
      rememberOpen(visited)
    }
    for (const key of [...agentOpen]) {
      const card = byKey.get(key)
      if (card) card.open = true
      else if (loaded && !known.has(key)) agentOpen.delete(key) // the agent is gone: it is not brought back
    }
    for (const card of cardEls)
      card.addEventListener("toggle", () => {
        if (!card.isConnected) return // a card that was replaced has no say: what is on screen was captured when it went
        if (card.open) rememberOpen(card.id)
        else agentOpen.delete(card.id) // a deliberate close is final
      })
    if (loaded && focusedAgent && !known.has(focusedAgent)) focusedAgent = ""
    // The target of a fresh visit wins; otherwise focus goes back to the card that held it, but only if focus was lost to
    // the replacement (nothing else has it now) and only while no dialog is up.
    const lost = !document.activeElement || document.activeElement === document.body
    const want = visited || (lost && !$("#modalForm") && !$("#accessDialog") ? focusedAgent : "")
    const target = want ? byKey.get(want) : undefined
    if (target) {
      // Only a fresh visit opens its target; returning focus never reopens a card the operator closed.
      if (want === visited) target.open = true
      target.querySelector("summary").focus()
    }
    agentFocus = ""
  }
  $("#teamTemplatesBtn").onclick = () => renderRoute("team-templates")
  $("#createAgentBtn").onclick = openCreateAgentModal
  $("#connectLinked").onclick = () => {
    if (!sessions.ok) return toast(sessions.message)
    if (!channels.length) return openNewModal()
    modal(
      "Link an existing session",
      '<p>Choose the channel to open its host-specific join instructions. Keep your existing terminal and project open.</p><label class="field">Channel<select required name="channel">' +
        channels
          .map((c) => '<option value="' + esc(c.id) + '">' + esc("#" + c.name + " · " + c.worktree) + "</option>")
          .join("") +
        "</select></label>",
      "View join instructions",
      async (fd) => {
        const c = channels.find((c) => c.id === fd.get("channel"))
        if (!c) return formError("Select an active channel.")
        closeModal()
        await visitChannel(c.name, c.id)
        $("#hostSel")?.focus()
      },
    )
  }
  bindAll("[data-agent-mode]", (el) => {
    agentMode = el.dataset.agentMode
    qAll("[data-agent-mode]").forEach((b) => {
      b.classList.toggle("active", b === el)
      b.setAttribute("aria-pressed", String(b === el))
    })
    listRows()
  })
  $("#agentSearch").oninput = (e) => {
    agentFilter = e.currentTarget.value
    listRows()
  }
  listRows()
}
`
