export const CHANNELS = String.raw`
var renderSessions = async function () {
  var token = viewToken
  renderShell()
  if (!app.workspace || !app.workspace.current_project) {
    emptyProject()
    return
  }
  var r = await api("/api/sessions")
  if (token !== viewToken || app.route !== "sessions" || app.detail) return
  if (!r.ok) {
    if (refreshQueued) {
      toast(r.message)
      return
    }
    $("#view").innerHTML = '<div class="empty">' + esc(r.message) + "</div>"
    return
  }
  var live = r.data.live || [],
    saved = r.data.archived || []
  var h =
    '<div class="tabbar"><button class="active" data-stab="live">Active (' +
    esc(String(live.length)) +
    ')</button><button data-stab="saved">Saved (' +
    esc(String(saved.length)) +
    ')</button></div><div id="stabBody"></div>'
  $("#view").innerHTML = h
  var body = $("#stabBody")
  if (!body) return
  var renderLive = function () {
    var h =
      '<div class="toolbar"><div><h2>Active sessions</h2><p>Live OpenComms channels linked to existing agent sessions.</p></div><button class="primary" id="newBtnInline">New Session</button></div><div class="grid">'
    if (!live.length)
      h +=
        '<div class="empty">No active sessions yet. Create a session, then share its real join command with your agents.</div>'
    live.forEach(function (s) {
      var roles =
        s.agents
          .map(function (a) {
            return a.role
          })
          .join(", ") || "Waiting for agents to join"
      var last = s.last_activity ? new Date(s.last_activity).toLocaleString() : "No activity yet"
      h +=
        '<article class="session-card" data-open="' +
        esc(s.name) +
        '"><div class="session-head"><div class="session-name">' +
        esc(s.name) +
        '</div><span class="badge ' +
        (s.paused ? "paused" : "active") +
        '">' +
        (s.paused ? "Paused" : "Active") +
        '</span></div><div class="session-desc">' +
        esc(s.description || "Waiting for the first agent to describe this session…") +
        '</div><div class="role-line">' +
        esc(roles) +
        '</div><div class="session-meta"><span>' +
        esc(String(s.agents.length) + " / " + String(s.max_members) + " agents") +
        "</span><span>" +
        esc(last) +
        "</span></div></article>"
    })
    h += "</div>"
    body.innerHTML = h
    var nb = $("#newBtnInline")
    if (nb) nb.onclick = openNewModal
    bindCards()
  }
  var renderSavedTab = function () {
    var h =
      '<div class="toolbar"><div><h2>Saved sessions</h2><p>Archives keep summaries, rosters and message history without reviving a provider process.</p></div></div><div class="grid">'
    if (!saved.length) h += '<div class="empty">No saved sessions in this project.</div>'
    saved.forEach(function (a) {
      h +=
        '<article class="session-card" data-open="' +
        esc(a.name) +
        '"><div class="session-head"><div class="session-name">' +
        esc(a.name) +
        '</div><span class="badge saved">Saved ' +
        esc(new Date(a.saved_at).toLocaleDateString()) +
        '</span></div><div class="session-desc">' +
        esc(a.description || "No description yet") +
        '</div><div class="role-line">' +
        esc(new Date(a.saved_at).toLocaleString()) +
        '</div><div class="session-meta"><span>' +
        esc(String(a.member_count) + " agents") +
        "</span><span>" +
        esc(String(a.message_count) + " messages") +
        "</span></div></article>"
    })
    h += "</div>"
    body.innerHTML = h
    bindCards()
  }
  var bindCards = function () {
    document.querySelectorAll("[data-open]").forEach(function (el) {
      el.tabIndex = 0
      el.setAttribute("role", "button")
      el.onclick = function () {
        openDetail(el.getAttribute("data-open"))
      }
      el.onkeydown = function (e) {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault()
          el.click()
        }
      }
    })
  }
  document.querySelectorAll("[data-stab]").forEach(function (el) {
    el.onclick = function () {
      document.querySelectorAll("[data-stab]").forEach(function (b) {
        b.classList.toggle("active", b === el)
      })
      selectedSessionTab = el.getAttribute("data-stab")
      if (selectedSessionTab === "saved") renderSavedTab()
      else renderLive()
    }
  })
  document.querySelectorAll("[data-stab]").forEach(function (b) {
    b.classList.toggle("active", b.getAttribute("data-stab") === selectedSessionTab)
  })
  ;(selectedSessionTab === "saved" ? renderSavedTab : renderLive)()
}
var renderAgent = function (a, saved) {
  var identity =
    (a.operating_mode === "managed" ? "Managed" : "Linked") +
    " · " +
    hostName(a.host) +
    " · " +
    (a.surface || "surface unknown") +
    " · " +
    a.delivery_mode
  return (
    '<div class="agent"><div class="agent-row"><div><div class="agent-role">' +
    esc(a.role) +
    '</div><div class="agent-identity">' +
    esc(identity) +
    '</div></div><div class="agent-actions"><span class="state ' +
    esc(a.state) +
    '">' +
    esc(a.state) +
    "</span>" +
    (saved
      ? ""
      : '<button class="small danger" data-remove="' +
        esc(a.session_id) +
        '" data-role="' +
        esc(a.role) +
        '">Remove Agent</button>') +
    '</div></div><details class="tech"><summary>Technical details</summary><div class="tech-grid"><div><span class="kv-label">OpenComms member</span><div>' +
    esc(a.session_id) +
    '</div></div><div><span class="kv-label">Host session</span><div>' +
    esc(a.host_session_id || "Not exposed") +
    '</div></div><div><span class="kv-label">Capabilities</span><div>' +
    esc(capabilities(a.endpoint_capabilities)) +
    "</div></div></div></details></div>"
  )
}
var openDetail = async function (name) {
  app.detail = name
  var token = ++viewToken
  var r = await api("/api/sessions/" + encodeURIComponent(name) + "/members")
  if (token !== viewToken || app.detail !== name) return
  if (!r.ok) {
    if (refreshQueued) {
      toast(r.message)
      return
    }
    toast(r.message)
    return
  }
  var d = r.data,
    saved = d.lifecycle === "saved"
  renderShell()
  var h =
    '<div class="detail-wrap"><button class="back" id="backBtn">← All sessions</button><div class="detail-title-row"><div><h2 class="detail-title">' +
    esc(d.name) +
    ' <span class="badge ' +
    (saved ? "saved" : "active") +
    '">' +
    (saved ? "Saved" : d.paused ? "Paused" : "Active") +
    '</span></h2><p class="detail-desc">' +
    esc(d.description || "Waiting for the first agent to describe this session…") +
    '</p></div><div class="detail-actions">'
  if (!saved)
    h +=
      '<button id="pauseBtn">' + (d.paused ? "Resume" : "Pause") + '</button><button id="saveBtn">Save Session</button>'
  h += '<button class="danger" id="deleteBtn">Delete Session</button></div></div>'
  h +=
    '<section class="panel"><h3>Overview</h3><div class="overview"><div><div class="kv-label">Lifecycle</div><div class="kv-value">' +
    esc(d.lifecycle) +
    '</div></div><div><div class="kv-label">Created</div><div class="kv-value">' +
    esc(d.created_at ? new Date(d.created_at).toLocaleString() : "Not available") +
    '</div></div><div><div class="kv-label">Parent archive</div><div class="kv-value muted">' +
    esc(d.parent_channel_id || "None") +
    '</div></div><div><div class="kv-label">Members</div><div class="kv-value">' +
    esc(String(d.agents.length) + (d.max_members ? " / " + d.max_members : "")) +
    '</div></div><div><div class="kv-label">Message budget</div><div class="kv-value">' +
    esc(
      d.budgets && d.budgets.max_delivered_messages != null ? String(d.budgets.max_delivered_messages) : "Unlimited",
    ) +
    "</div></div></div></section>"
  if (!saved)
    h +=
      '<section class="panel"><h3>Join Agent</h3><div class="join-box"><div><div class="join-controls"><select id="hostSel">' +
      hosts
        .map(function (x) {
          return '<option value="' + x + '">' + hostName(x) + "</option>"
        })
        .join("") +
      '</select><button class="small" id="copyBtn">Copy command</button></div><div class="join-where" id="joinWhere"></div><div class="command" id="joinCommand">Loading command…</div><div class="cap-warning" id="joinWarning"></div></div></div></section>'
  h +=
    '<section class="panel"><h3>Agents <span class="muted">(' +
    esc(String(d.agents.length)) +
    (d.max_members ? " / " + esc(String(d.max_members)) : "") +
    ')</span></h3><div class="agents" id="agentList">' +
    (d.agents.length
      ? d.agents
          .map(function (a) {
            return renderAgent(a, saved)
          })
          .join("")
      : '<div class="empty">No agents are linked yet. Choose a host above and share the exact command.</div>') +
    "</div></section>"
  if (saved)
    h +=
      '<section class="panel"><h3>Archive information</h3><div class="field"><div class="kv-label">Saved</div><div class="kv-value">' +
      esc(d.saved_at ? new Date(d.saved_at).toLocaleString() : "Not available") +
      '</div></div><div class="field"><div class="kv-label">Summary</div><div class="summary">' +
      esc(d.summary || "No structured summary recorded.") +
      '</div></div><div class="field"><div class="kv-label">Compact context</div><div class="context">' +
      esc(d.compact_context || "No compact context available.") +
      '</div></div><button class="primary" id="resumeBtn">Resume as new session</button></section>'
  h += "</div>"
  $("#view").innerHTML = h
  $("#backBtn").onclick = function () {
    app.detail = null
    renderRoute("sessions")
  }
  $("#deleteBtn").onclick = function () {
    openDeleteModal(d.name, saved)
  }
  if (!saved) {
    $("#pauseBtn").onclick = async function () {
      var action = d.paused ? "unpause" : "pause"
      var x = await api("/api/sessions/" + encodeURIComponent(d.name) + "/" + action, { method: "POST", body: "{}" })
      toast(x.message)
      if (x.ok) openDetail(d.name)
    }
    $("#saveBtn").onclick = function () {
      openSaveModal(d.name)
    }
    document.querySelectorAll("[data-remove]").forEach(function (el) {
      el.onclick = function () {
        openRemoveModal(d.name, el.getAttribute("data-remove"), el.getAttribute("data-role"))
      }
    })
    var loadJoin = async function () {
      var host = $("#hostSel").value
      var x = await api(
        "/api/sessions/" + encodeURIComponent(d.name) + "/join-command?host=" + encodeURIComponent(host),
      )
      if (token !== viewToken || app.detail !== name || !$("#hostSel") || $("#hostSel").value !== host) return
      $("#joinWhere").textContent = x.data ? x.data.where : x.message
      $("#joinCommand").textContent = x.data ? x.data.command : ""
      $("#joinWarning").textContent =
        host === "claude-desktop" || host === "chatgpt"
          ? "PULL only: the agent must call opencomms_pull when it chooses."
          : host === "codex" || host === "claude-code"
            ? "PUSH requires an explicitly enabled, compatible resumed session; otherwise use pull."
            : ""
    }
    $("#hostSel").value = selectedJoinHost
    $("#hostSel").onchange = function () {
      selectedJoinHost = this.value
      loadJoin()
    }
    $("#copyBtn").onclick = async function () {
      try {
        await navigator.clipboard.writeText($("#joinCommand").textContent)
        toast("Join command copied")
      } catch (e) {
        toast("Copy failed — select the command manually")
      }
    }
    loadJoin()
  } else
    $("#resumeBtn").onclick = function () {
      openResumeModal(d.name, d.summary || "")
    }
}
`
