export const ROSTER = String.raw`
var hostName = function (h) {
  return (
    {
      opencode: "OpenCode",
      "claude-code": "Claude Code",
      codex: "Codex",
      "gemini-cli": "Gemini CLI",
      "claude-desktop": "Claude Desktop",
      chatgpt: "ChatGPT",
    }[h] || h
  )
}
var capabilities = function (c) {
  return c
    ? Object.keys(c)
        .filter(function (k) {
          return c[k]
        })
        .join(", ")
    : "Not reported"
}
var statePill = function (state) {
  var s = String(state || "").toLowerCase()
  var cls =
    {
      running: "running",
      idle: "idle",
      starting: "starting",
      stale: "stale",
      stopped: "stopped",
      failed: "failed",
      offline: "offline",
      working: "working",
    }[s] || ""
  return '<span class="pill ' + cls + '">' + esc(String(state || "Unknown")) + "</span>"
}
var openCreateAgentModal = async function () {
  var token = viewToken,
    epoch = projectEpoch
  var nodes = await api("/api/orchestrator/nodes")
  if (epoch !== projectEpoch || token !== viewToken) return
  var localNode = ((nodes.ok && nodes.data && nodes.data.nodes) || []).find(function (n) {
    return n.kind === "local"
  })
  if (!localNode) {
    toast(nodes.message || "The local node is unavailable. Inspect Diagnostics.")
    return
  }
  var rt = await api("/api/orchestrator/nodes/" + encodeURIComponent(localNode.id) + "/runtimes")
  if (epoch !== projectEpoch || token !== viewToken) return
  var rows = rt.ok && Array.isArray(rt.data) ? rt.data : []
  var runtimes = rows.filter(function (r) {
    return (
      r.available &&
      (!r.requires_model ||
        (r.providers || []).some(function (p) {
          return p.models && p.models.length
        }))
    )
  })
  if (!runtimes.length) {
    modal(
      "Create agent",
      '<p>No configured managed runtime with the required model information is available.</p><pre class="context">' +
        esc(rt.ok ? JSON.stringify(rows, null, 2) : rt.message) +
        "</pre><p>Install OpenCode and configure OPENCOMMS_ORCH_SERVE_MODEL, or configure OPENCOMMS_ACP_COMMAND with an argv array for a compatible agent. Linked hosts can join an existing Session.</p>",
      "Create agent",
      null,
    )
    return
  }
  modal(
    "Create agent",
    '<p>Launch an explicitly managed agent in the selected source tree. The chosen host keeps its own permissions.</p><div class="field"><label>Name<input name="name" required maxlength="64" pattern="[A-Za-z0-9][A-Za-z0-9_-]*" /></label></div><div class="field"><label>Role<input name="role" required maxlength="32" pattern="[A-Za-z][A-Za-z0-9 _-]*" /></label></div><div class="field"><label>Role prompt<textarea name="role_prompt" required maxlength="4000"></textarea></label></div><div class="field"><label>Runtime<select name="host" id="agentHost">' +
      runtimes
        .map(function (r) {
          return '<option value="' + esc(r.runtime) + '">' + esc(r.runtime) + "</option>"
        })
        .join("") +
      '</select></label></div><div id="agentModelPicker"></div><label><input name="isolated_worktree" type="checkbox" ' +
      (isolationAllowed() ? "" : 'disabled title="' + esc(isolationReason()) + '"') +
      ' /> Create an isolated Git worktree from this project’s current HEAD</label><p class="field-help">' +
      (isolationAllowed() ? "" : esc(isolationReason()) + " ") +
      'Managed agents only. The existing source tree and linked sessions remain where they are. Create a session scoped to the worktree after launch.</p><p class="form-error"></p>',
    "Create agent",
    async function (fd) {
      var host = String(fd.get("host")),
        runtime = runtimes.find(function (r) {
          return r.runtime === host
        })
      var body = {
        name: String(fd.get("name") || "").trim(),
        role: String(fd.get("role") || "").trim(),
        role_prompt: String(fd.get("role_prompt") || "").trim(),
        host: host,
        isolated_worktree: fd.get("isolated_worktree") === "on",
      }
      if (runtime.requires_model) {
        body.model = String(fd.get("model") || "")
        if (!body.model) {
          formError("Select a verified provider/model pin.")
          return
        }
      }
      var x = await api("/api/orchestrator/agents/create", { method: "POST", body: JSON.stringify(body) })
      if (!x.ok) {
        formError(x.message)
        return
      }
      closeModal()
      toast(x.message)
      renderTeam()
    },
  )
  var modelPicker = function () {
    var r = runtimes.find(function (x) {
      return x.runtime === $("#agentHost").value
    })
    var options = []
    ;(r.providers || []).forEach(function (p) {
      ;(p.models || []).forEach(function (m) {
        options.push(m)
      })
    })
    $("#agentModelPicker").innerHTML = r.requires_model
      ? '<div class="field"><label>Model<select name="model" required><option value="">Choose a model…</option>' +
        options
          .map(function (m) {
            return '<option value="' + esc(m) + '">' + esc(m) + "</option>"
          })
          .join("") +
        "</select></label></div>"
      : '<p class="muted">Model selection and telemetry are controlled by this ACP host. OpenComms does not invent a model catalogue.</p>'
  }
  $("#agentHost").onchange = modelPicker
  modelPicker()
}
var renderTeam = async function () {
  var token = viewToken
  renderShell()
  if (!app.workspace || !app.workspace.current_project) {
    emptyProject()
    return
  }
  var ag = await api("/api/orchestrator/agents")
  if (token !== viewToken || app.route !== "team" || app.detail) return
  if (!ag.ok) {
    if (refreshQueued) {
      toast(ag.message)
      return
    }
    renderShell()
    $("#view").innerHTML =
      '<div class="toolbar"><div><h2>Team</h2><p>Managed agents: lifecycle, status and placement.</p></div></div><div class="surface-disabled"><span class="waits">Request unavailable</span><div>Agent lifecycle request failed. Check the coordinator connection and Diagnostics.</div><p class="muted" style="margin:0">' +
      esc(ag.message || "Request failed.") +
      "</p></div>"
    return
  }
  var agents = (ag.data && ag.data.agents) || []
  await loadCapabilities()
  if (token !== viewToken || app.route !== "team") return
  var canMutate = allowed("agent_create")
  var h =
    '<div class="toolbar"><div><h2>Team</h2><p>Managed agents: lifecycle, status and placement.</p></div><button id="teamTemplatesBtn">Saved templates</button><button id="createAgentBtn" ' +
    (canMutate ? "" : 'disabled title="' + esc(capabilityReason("agent_create")) + '"') +
    '>Create Agent</button></div><div class="grid" style="grid-template-columns:1fr">'
  if (!agents.length)
    h +=
      '<div class="empty">No managed agents yet. Create a managed OpenCode agent, then link it to a session before assigning work.</div>'
  agents.forEach(function (a) {
    var identity =
      "Managed · " + hostName(a.host || "") + " · " + (a.model || "model unknown") + " · " + (a.node_id || "local")
    var isLead = a.designated === "lead"
    h +=
      '<div class="agent" data-agent="' +
      esc(a.id || "") +
      '"><div class="agent-row"><div><div class="agent-role">' +
      esc(a.name || "(unnamed)") +
      (a.designated === "lead" ? '<span class="lead-chip">Lead</span>' : "") +
      '</div><div class="agent-identity">role: ' +
      esc(a.role || "—") +
      " · " +
      esc(identity) +
      '</div></div><div class="agent-actions">' +
      statePill(a.status) +
      '<button class="small" data-link-agent="' +
      esc(a.id) +
      '">Link session</button><button class="small" data-host-permissions="' +
      esc(a.id) +
      '">Permissions</button>' +
      (canMutate && !isLead
        ? '<button class="small" data-restart="' +
          esc(a.id || "") +
          '">Restart</button><button class="small danger" data-stop="' +
          esc(a.id || "") +
          '">Stop</button>'
        : "") +
      '</div></div><details class="tech"><summary>Technical details</summary><div class="tech-grid"><div><span class="kv-label">Agent id</span><div>' +
      esc(a.id || "—") +
      '</div></div><div><span class="kv-label">Host session</span><div>' +
      esc(a.host_session_id || "Not exposed") +
      '</div></div><div><span class="kv-label">Channels</span><div>' +
      esc((a.channel_ids || []).join(", ") || "None") +
      '</div></div><div><span class="kv-label">Last heartbeat</span><div>' +
      esc(a.last_heartbeat ? new Date(a.last_heartbeat).toLocaleString() : "Not yet") +
      '</div></div><div><span class="kv-label">Spawn command (redacted)</span><div>' +
      esc(a.spawn_cmd_redacted || "Not reported") +
      "</div></div></div></details></div>"
  })
  h +=
    '</div><div class="notice" id="mutationNotice">' +
    (canMutate
      ? "Managed actions use negotiated capabilities; each operation is validated by the coordinator. Host authentication may still be required."
      : "Managed actions unavailable. Reconnect, select a project and check Diagnostics.") +
    "</div>"
  $("#view").innerHTML = h
  $("#teamTemplatesBtn").onclick = function () {
    renderRoute("team-templates")
  }
  document.querySelectorAll("[data-link-agent]").forEach(function (el) {
    el.onclick = function () {
      openAgentLinkModal(el.getAttribute("data-link-agent"))
    }
  })
  document.querySelectorAll("[data-host-permissions]").forEach(function (el) {
    el.onclick = function () {
      openPermissions(el.getAttribute("data-host-permissions"))
    }
  })
  if (canMutate) {
    var cb = $("#createAgentBtn")
    if (cb) cb.onclick = openCreateAgentModal
    document.querySelectorAll("[data-stop]").forEach(function (el) {
      el.onclick = function () {
        var id = el.getAttribute("data-stop")
        var a = (agents || []).find(function (x) {
          return x.id === id
        })
        if (a && a.designated === "lead") {
          toast("The designated Lead cannot be stopped (server enforces this).")
          return
        }
        openConfirmStopModal(id, a && a.name ? a.name : id)
      }
    })
    document.querySelectorAll("[data-restart]").forEach(function (el) {
      el.onclick = function () {
        openRestartModal(el.getAttribute("data-restart"))
      }
    })
  }
}
`
