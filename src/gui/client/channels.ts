/** Resolve archives by identity so reusing a channel name cannot redirect a history or a write. */
export const CHANNELS = String.raw`
const channelUrl = (key) => "/api/sessions/" + encodeURIComponent(key)
const channelLink = (name, id, body, archived = false) =>
  '<button type="button" class="link" data-channel-key="' +
  esc(archived ? id : name) +
  '" data-channel-id="' +
  esc(id) +
  '">' +
  body +
  "</button>"
function wireChannelLinks(root = $("#view")) {
  bindAll("[data-channel-key]", (el) => visitChannel(el.dataset.channelKey, el.dataset.channelId), root)
}
async function visitChannel(name, id) {
  if (!name || !id) return
  if (app.route !== "sessions") {
    app.route = "sessions"
    renderShell()
  }
  app.detail = null
  window.scrollTo(0, 0)
  await openDetail(name, id)
}
function channelCard(ch, saved) {
  const id = ch.channel_id || ch.id
  const agents = ch.agents || []
  const roles = agents.map((a) => a.role).join(", ")
  const count = agents.reduce((n, a) => n + (a.queued_messages || 0), 0)
  return (
    '<button class="session-card" data-open="' +
    esc(ch.name) +
    '" data-channel-id="' +
    esc(id) +
    '">' +
    '<span class="session-head"><span class="session-name">' +
    icon("sessions") +
    " " +
    esc(ch.name) +
    '</span><span class="badge ' +
    (saved ? "" : ch.paused ? "paused" : "active") +
    '">' +
    (saved ? "Saved" : ch.paused ? "Paused" : "Active") +
    "</span></span>" +
    '<span class="session-desc">' +
    esc(
      saved
        ? ch.summary || ch.description || "Archived roster and retained messages."
        : roles || "Waiting for the first agent to join.",
    ) +
    "</span>" +
    '<span class="session-meta"><span>' +
    esc(saved ? plural(ch.message_count, "message") : agents.length + " / " + ch.max_members + " members") +
    "</span>" +
    (count ? '<span class="badge warning">' + count + " queued</span>" : "") +
    "<span>" +
    esc(saved ? stamp(ch.saved_at) : ch.last_activity ? ago(ch.last_activity) : "No messages") +
    "</span></span></button>"
  )
}
async function renderSessions() {
  const token = viewToken
  const result = await api("/api/sessions")
  if (token !== viewToken || app.route !== "sessions" || app.detail) return
  if (!result.ok) {
    $("#view").innerHTML = unavailable("Channels", result)
    wireRecovery(renderSessions)
    return
  }
  const live = result.data.live || [],
    saved = result.data.archived || [],
    unresolved = holdCount(result.data.project_delivery)
  updateCounter("sessions", live.length)
  $("#view").innerHTML =
    '<div class="toolbar"><div><h2>Project channels</h2><p>Share messages, coordinate assignments and archive the work.</p></div><button class="primary" id="newBtnInline">' +
    icon("add") +
    "New channel</button></div>" +
    '<div class="tabbar channel-tabs"><button data-stab="live">Active (' +
    live.length +
    ')</button><button data-stab="saved">Saved (' +
    saved.length +
    ')</button><button data-stab="unresolved">Unresolved' +
    (unresolved === null ? "" : " (" + esc(unresolved) + ")") +
    '</button></div><div id="stabBody"></div>'
  $("#newBtnInline").onclick = openNewModal
  const show = () => {
    const archived = selectedSessionTab === "saved",
      rows = archived ? saved : live
    qAll("[data-stab]").forEach((el) => {
      const active = el.dataset.stab === selectedSessionTab
      el.classList.toggle("active", active)
      el.setAttribute("aria-pressed", String(active))
    })
    if (selectedSessionTab === "unresolved") return renderHolds($("#stabBody"))
    $("#stabBody").innerHTML = rows.length
      ? '<div class="grid">' + rows.map((ch) => channelCard(ch, archived)).join("") + "</div>"
      : archived
        ? notice("No saved sessions", "Save a channel to preserve its summary, members and retained messages.")
        : notice(
            "Start a shared channel",
            "Create a channel, then copy the join command into each existing host session.",
          )
    bindAll("[data-open]", (el) =>
      visitChannel(archived ? el.dataset.channelId : el.dataset.open, el.dataset.channelId),
    )
  }
  bindAll("[data-stab]", (el) => {
    resetHolds()
    selectedSessionTab = el.dataset.stab
    show()
  })
  await show()
}
function kv(label, value) {
  return (
    '<div><div class="kv-label">' +
    esc(label) +
    '</div><div class="kv-value">' +
    esc(value ?? "Unknown") +
    "</div></div>"
  )
}
function renderAgent(a, saved, index) {
  const managed = a.operating_mode === "managed" || a.surface === "api"
  const state = saved ? "Archived" : a.stale ? "Stale" : a.state || "Unknown"
  return (
    '<div class="member"><div class="session-head"><strong>' +
    esc(a.role) +
    '</strong><span class="badge ' +
    (a.stale ? "warning" : a.state === "Working" ? "info" : "") +
    '">' +
    esc(state) +
    "</span></div>" +
    '<div class="agent-identity">' +
    esc([hostName(a.host), managed ? "Managed" : "Linked", words(a.delivery_mode)].join(" · ")) +
    "</div>" +
    '<details class="tech" id="roster-' +
    index +
    '"><summary>Session and capabilities</summary><div class="tech-grid">' +
    kv("OpenComms member", a.session_id) +
    kv("Host session", a.host_session_id || "Not exposed") +
    kv("Surface", a.surface) +
    kv("Capabilities", capabilities(a.endpoint_capabilities) || "Unknown") +
    (saved ? "" : kv("Queued messages", a.queued_messages ?? 0)) +
    (a.role_prompt_preview
      ? kv("Untrusted role instructions" + (a.role_prompt_truncated ? " (excerpt)" : ""), a.role_prompt_preview)
      : "") +
    "</div></details>" +
    (saved
      ? ""
      : '<div class="detail-actions">' +
        (!managed ? '<button class="small" data-role-index="' + index + '">Edit role</button>' : "") +
        '<button class="small danger" data-remove="' +
        esc(a.session_id) +
        '" data-role="' +
        esc(a.role) +
        '">Remove Agent</button></div>') +
    "</div>"
  )
}
function joinInstructions() {
  return (
    '<section class="panel join-panel"><h3>Connect an existing session</h3><label class="field-label" for="hostSel">Host</label><div class="join-controls"><select id="hostSel">' +
    hosts.map((h) => '<option value="' + esc(h) + '">' + esc(hostName(h)) + "</option>").join("") +
    '</select><button class="small" id="copyBtn" disabled>' +
    icon("copy") +
    "Copy command</button></div>" +
    '<div class="join-where" id="joinWhere"></div><div class="command" id="joinCommand">Loading command…</div><div class="cap-warning" id="joinWarning"></div></section>'
  )
}
function wireJoin(d, token) {
  const select = $("#hostSel"),
    copy = $("#copyBtn")
  const lookup = async () => {
    const host = select.value
    copy.disabled = true
    $("#joinCommand").textContent = "Loading command…"
    const result = await api(channelUrl(d.name) + "/join-command?host=" + encodeURIComponent(host))
    if (token !== viewToken || !select.isConnected || select.value !== host) return
    $("#joinWhere").textContent = result.ok ? result.data.where : result.message
    $("#joinCommand").textContent = result.ok ? result.data.command : ""
    $("#joinWarning").textContent =
      host === "opencode"
        ? "Join from a root session in this worktree."
        : host === "chatgpt"
          ? "Requires a separately configured and authorized HTTPS connector."
          : "Use the existing host session. Pull its inbox explicitly when boundary delivery is unavailable."
    copy.disabled = !(result.ok && result.data.command)
  }
  select.value = selectedJoinHost
  select.onchange = () => {
    selectedJoinHost = select.value
    lookup()
  }
  copy.onclick = () => copyText($("#joinCommand").textContent, "Join command copied")
  lookup()
}
async function copyText(value, label = "Copied") {
  try {
    await navigator.clipboard.writeText(value)
    toast(label)
  } catch {
    toast("Clipboard unavailable. Select and copy the text manually.")
  }
}
async function postJson(path, body) {
  return api(path, { method: "POST", body: JSON.stringify(body) })
}
function channelChange(d, part, title, markup, submit, bodyFor) {
  modal(title, markup, submit, async (fd) => {
    const body = bodyFor(fd)
    if (!body) return
    const result = await postJson(channelUrl(d.name) + part, {
      ...body,
      channel_id: d.id,
      expected_lifecycle: "active",
      expected_roster: d.roster_revision,
    })
    if (!result.ok) return formError(result.message)
    closeModal()
    toast(result.message)
    await openDetail(d.name, d.id)
  })
}
function editLinkedRole(d, a) {
  channelChange(
    d,
    "/members/" + encodeURIComponent(a.session_id) + "/role",
    "Change channel role",
    '<p class="settings-note">This changes the role for member ' +
      esc(a.session_id) +
      " in #" +
      esc(d.name) +
      '. Existing messages keep their original labels.</p><div class="field"><label for="roleName">Role</label><input id="roleName" name="role" maxlength="32" value="' +
      esc(a.role) +
      '" required></div><div class="field"><label for="rolePrompt">New role instructions</label><textarea id="rolePrompt" name="role_prompt" maxlength="32000" placeholder="Leave blank to keep the existing instructions"></textarea></div>',
    "Save role",
    (fd) => ({ role: String(fd.get("role")).trim(), role_prompt: String(fd.get("role_prompt")).trim() || undefined }),
  )
}
function channelLimits(d) {
  const limitField = (key, label, min, max, value, optional = false) =>
    '<div class="field"><label for="limit-' +
    key +
    '">' +
    label +
    '</label><input type="number" name="' +
    key +
    '" id="limit-' +
    key +
    '" min="' +
    min +
    '" max="' +
    max +
    '" value="' +
    esc(value ?? "") +
    '" ' +
    (optional ? 'placeholder="No limit"' : "required") +
    "></div>"
  const budget = d.budgets || {}
  const minutes = budget.max_runtime_ms == null ? null : Math.ceil(budget.max_runtime_ms / 60000)
  channelChange(
    d,
    "/limits",
    "Channel limits",
    "<p>Changes apply to #" +
      esc(d.name) +
      ' and keep the current usage. Clear either lifetime limit to remove it.</p><div class="inline-fields">' +
      limitField("rate_limit", "Messages per minute", 1, 1000, d.rate_limit) +
      limitField("max_hops", "Maximum reply hops", 1, 50, d.max_hops) +
      limitField("max_delivered_messages", "Lifetime handovers", 1, 1000000, budget.max_delivered_messages, true) +
      limitField("minutes", "Lifetime in minutes", 1, 43200, minutes, true) +
      "</div>",
    "Update limits",
    (fd) => ({
      rate_limit: Number(fd.get("rate_limit")),
      max_hops: Number(fd.get("max_hops")),
      max_delivered_messages: fd.get("max_delivered_messages") ? Number(fd.get("max_delivered_messages")) : null,
      max_runtime_ms: !fd.get("minutes")
        ? null
        : Number(fd.get("minutes")) === minutes
          ? budget.max_runtime_ms
          : Number(fd.get("minutes")) * 60000,
    }),
  )
}
let selectedChannelId
projectResets.add(() => {
  selectedChannelId = null
  selectedJoinHost = "opencode"
})
async function openDetail(name, id) {
  const same = app.detail === name && (!id || selectedChannelId === id)
  if (same) rememberDraft()
  if (!same) {
    selectedChannelId = id
    resetHistory(id)
  }
  app.detail = name
  const token = ++viewToken
  const result = await api(
    channelUrl(name) + "/members" + (selectedChannelId ? "?channel_id=" + encodeURIComponent(selectedChannelId) : ""),
  )
  if (token !== viewToken || app.route !== "sessions" || app.detail !== name) return
  if (!result.ok) {
    $("#view").innerHTML =
      '<button class="back" id="backBtn">' + icon("back") + "All channels</button>" + unavailable("Channel", result)
    $("#backBtn").onclick = () => renderRoute("sessions")
    wireRecovery(() => openDetail(name, id))
    return
  }
  const d = result.data,
    saved = d.lifecycle === "saved"
  selectedChannelId = d.channel_id || d.id
  d.id = selectedChannelId
  const paused = d.paused || capabilityData.coordination_stopped
  const agents = d.agents || []
  const panel =
    '<section class="panel"><div class="section-head"><h3>Members <span class="count">' +
    agents.length +
    (d.max_members ? " / " + esc(d.max_members) : "") +
    '</span></h3></div><div id="agentList">' +
    (agents.map((a, i) => renderAgent(a, saved, i)).join("") || '<div class="empty">No agents are linked yet.</div>') +
    "</div></section>"
  const usage = saved
    ? '<section class="panel"><h3>Saved ' +
      esc(stamp(d.saved_at)) +
      '</h3><div class="summary">' +
      esc(d.summary || "No summary recorded.") +
      '</div><details class="tech" id="archiveContext"><summary>Compact context</summary><pre class="context">' +
      esc(d.compact_context || "No context recorded.") +
      "</pre></details></section>"
    : '<section class="panel"><div class="section-head"><h3>Limits and usage</h3><button class="small" id="channelLimits">Edit limits</button></div><div class="overview">' +
      kv("Handovers", (d.delivered_total ?? 0) + " / " + (d.budgets?.max_delivered_messages ?? "Unlimited")) +
      kv("Rate", d.rate_limit + " / min") +
      kv("Reply hops", d.max_hops) +
      kv(
        "Lifetime",
        d.budgets?.max_runtime_ms == null ? "Unlimited" : Math.ceil(d.budgets.max_runtime_ms / 60000) + " min",
      ) +
      kv("Created", stamp(d.created_at)) +
      kv("Parent archive", d.parent_channel_id || "None") +
      "</div></section>"
  $("#view").innerHTML =
    '<button class="back" id="backBtn">' +
    icon("back") +
    'All channels</button><div class="detail-title-row"><div><h2 class="detail-title">' +
    icon("sessions") +
    " " +
    esc(d.name) +
    ' <span class="badge ' +
    (saved ? "" : paused ? "paused" : "active") +
    '">' +
    (saved ? "Saved" : paused ? "Paused" : "Active") +
    '</span></h2><p class="detail-desc">' +
    esc(d.description || "") +
    '</p></div><div class="detail-actions">' +
    (saved
      ? '<button class="primary" id="resumeBtn">Resume as new session</button>'
      : '<button id="pauseBtn" ' +
        (capabilityData.coordination_stopped ? 'disabled title="Resume project coordination first"' : "") +
        ">" +
        icon(d.paused ? "play" : "pause") +
        (d.paused ? "Resume" : "Pause") +
        '</button><button id="saveBtn">Save Session</button>') +
    '<button class="danger" id="deleteBtn">Delete Session</button></div></div><div class="channel-layout"><section id="conversation" class="panel">' +
    timelineShell(d, saved) +
    '</section><div class="channel-side">' +
    panel +
    (saved ? "" : joinInstructions()) +
    usage +
    "</div></div>"
  $("#backBtn").onclick = () => renderRoute("sessions")
  $("#deleteBtn").onclick = () => openDeleteModal(d.name, saved, d.id, d.roster_revision)
  if (saved) $("#resumeBtn").onclick = () => openResumeModal(d.name, d.summary || "", d.id)
  else {
    $("#pauseBtn").onclick = async (e) => {
      const button = e.currentTarget
      button.disabled = true
      const r = await postJson(channelUrl(d.name) + (d.paused ? "/unpause" : "/pause"), {
        channel_id: d.id,
        expected_lifecycle: "active",
        expected_roster: d.roster_revision,
      })
      if (!button.isConnected) return
      if (r.ok) await openDetail(d.name, d.id)
      else button.disabled = false
      toast(r.message)
    }
    $("#saveBtn").onclick = () => openSaveModal(d.name, d.id, d.roster_revision)
    bindAll("[data-remove]", (el) =>
      openRemoveModal(d.name, el.dataset.remove, el.dataset.role, d.id, d.roster_revision),
    )
    bindAll("[data-role-index]", (el) => editLinkedRole(d, agents[Number(el.dataset.roleIndex)]))
    $("#channelLimits").onclick = () => channelLimits(d)
    wireJoin(d, token)
  }
  await wireTimeline(d, saved, token, same)
}
`
