export const OVERVIEW = String.raw`
var renderOverview = async function () {
  var token = viewToken
  renderShell()
  if (!app.workspace || !app.workspace.current_project) {
    emptyProject()
    return
  }
  var ag = await api("/api/orchestrator/agents")
  var trust = await api("/api/orchestrator/trust")
  var boot = await api("/api/integrations/bootstrap")
  var taskPage = await api("/api/orchestrator/tasks")
  if (token !== viewToken || app.route !== "overview" || app.detail) return
  var overviewTasks = (taskPage.ok && taskPage.data.tasks) || []
  var h = '<div class="detail-wrap">'
  if (boot.ok && boot.data && boot.data.integration !== "current") {
    var bootMeta = {
      absent: ["–", "Install OpenComms in this project", "install"],
      outdated: ["△", "Update the OpenComms project integration", "update"],
      broken: ["✗", "Repair the OpenComms project integration", "repair"],
      incompatible: ["✗", "Repair the project integration marker", "repair"],
      migration_required: ["↻", "Project state migrates automatically on next plugin load", "continue"],
    }
    var bm = bootMeta[boot.data.integration] || ["?", "Project integration needs attention", "continue"]
    h +=
      '<div class="notice" style="border-color:var(--' +
      (bm[2] === "continue" ? "ok" : "warn") +
      ');display:flex;justify-content:space-between;align-items:center;gap:12px"><span><strong>Project integration:</strong> ' +
      esc(boot.data.message) +
      "</span>" +
      (bm[2] === "continue" ? "" : '<button class="small" id="bootAction">' + esc(bm[1]) + "</button>") +
      "</div>"
  }
  if (!ag.ok) {
    if (refreshQueued) {
      toast(ag.message)
      return
    }
    h +=
      '<div class="surface-disabled"><span class="waits">Request unavailable</span><div>The roster request failed. Inspect the error and reconnect or open Diagnostics.</div><p class="muted" style="margin:0">' +
      esc(ag.message || "Request failed.") +
      "</p></div>"
  } else {
    var agents = (ag.data && ag.data.agents) || []
    var lead = agents.filter(function (a) {
      return a.designated === "lead"
    })
    if (lead.length === 0) {
      h +=
        '<div class="surface-disabled"><span class="waits">No designated Lead</span><div>Agents exist (' +
        esc(String(agents.length)) +
        ') but none carries <code>designated:"lead"</code>. OpenComms renders an honest error state rather than guessing which agent leads.</div></div>'
    } else if (lead.length > 1) {
      h +=
        '<div class="surface-disabled"><span class="waits">Contract violation</span><div>' +
        esc(String(lead.length)) +
        ' agents claim <code>designated:"lead"</code> (exactly one per project is allowed). Refusing to display an arbitrary one.</div></div>'
    } else {
      var L = lead[0]
      h +=
        '<section class="panel lead-card"><h3>Lead</h3><div class="overview"><div><div class="kv-label">Name</div><div class="kv-value">' +
        esc(L.name || "(unnamed)") +
        '<span class="lead-chip">Lead</span></div></div><div><div class="kv-label">Status</div><div class="kv-value">' +
        statePill(L.status) +
        '</div></div><div><div class="kv-label">Runtime / host</div><div class="kv-value">' +
        esc([L.runtime, L.host].filter(Boolean).join(" · ") || "Not reported") +
        '</div></div><div><div class="kv-label">Node</div><div class="kv-value">' +
        esc(L.node_id || "local") +
        '</div></div><div><div class="kv-label">Channels</div><div class="kv-value">' +
        esc((L.channel_ids || []).join(", ") || "None") +
        '</div></div><div><div class="kv-label">Last heartbeat</div><div class="kv-value">' +
        esc(L.last_heartbeat ? new Date(L.last_heartbeat).toLocaleString() : "Not yet") +
        '</div></div></div><details class="tech"><summary>Spawn command (redacted)</summary><div class="command">' +
        esc(L.spawn_cmd_redacted || "Not reported") +
        "</div></details></section>"
    }
    h +=
      '<section class="panel"><h3>Team at a glance <span class="muted">(' +
      esc(String(agents.length)) +
      ')</span></h3><div class="agents" id="teamStrip">' +
      (agents.length
        ? agents
            .map(function (a) {
              var task = overviewTasks.find(function (t) {
                return t.agent_id === a.id && !["verified_complete", "failed", "cancelled"].includes(t.execution_state)
              })
              return (
                '<div class="agent"><div class="agent-row"><div><div class="agent-role">' +
                esc(a.name || "(unnamed)") +
                (a.designated === "lead" ? '<span class="lead-chip">Lead</span>' : "") +
                '</div><div class="agent-identity">' +
                esc(
                  "Managed · " +
                    hostName(a.host) +
                    " · " +
                    (a.model || "model unknown") +
                    " · " +
                    (a.node_id || "local"),
                ) +
                '</div></div><div class="agent-actions">' +
                (typeof task !== "undefined" && task
                  ? "<span>" +
                    esc(task.title + " · " + task.execution_state + (task.blocker ? " · " + task.blocker : "")) +
                    "</span>"
                  : "") +
                statePill(a.status) +
                (a.status_detail ? '<span class="muted">' + esc(a.status_detail) + "</span>" : "") +
                "</div></div></div>"
              )
            })
            .join("")
        : '<div class="empty">No managed agents yet. Use Team to explicitly create one, or Sessions to link existing sessions.</div>') +
      "</div></section>"
  }
  var t = trust.ok ? trust.data || {} : null
  var pending = (t && t.pending_requests) || []
  h +=
    '<section class="panel"><h3>Owner inbox</h3>' +
    (pending.length
      ? '<div class="agents">' +
        pending
          .map(function (p) {
            var cap = p.capabilities || {}
            var capText = [
              typeof cap.max_agents === "number" ? "max agents: " + cap.max_agents : "",
              Array.isArray(cap.runtimes) && cap.runtimes.length ? "runtimes: " + cap.runtimes.join(", ") : "",
              cap.headless === true ? "headless" : "",
            ]
              .filter(Boolean)
              .join(" · ")
            return (
              '<div class="agent"><div class="agent-row"><div><div class="agent-role">Node approval request' +
              (p.name ? ": " + esc(p.name) : "") +
              '</div><div class="agent-identity">' +
              esc(
                [p.node_id || p.id || "(unknown id)", p.platform ? "platform: " + p.platform : ""]
                  .filter(Boolean)
                  .join(" · "),
              ) +
              "</div>" +
              (capText ? '<div class="agent-identity">' + esc(capText) + "</div>" : "") +
              (p.requested_at
                ? '<div class="agent-identity">requested: ' + esc(new Date(p.requested_at).toLocaleString()) + "</div>"
                : "") +
              '</div><div class="agent-actions"><button class="small" data-approve="' +
              esc(p.node_id || p.id || "") +
              '">Review…</button></div></div></div>'
            )
          })
          .join("")
      : '<div class="empty">No pending owner approvals. Remote nodes appear here only after an explicit pairing request — never auto-discovered.</div>') +
    (t
      ? '<details class="tech" style="margin-top:8px"><summary>Approved nodes</summary><div class="muted" style="margin-top:6px">' +
        esc(
          (t.approved_nodes || [])
            .map(function (n) {
              return n.name || n.id
            })
            .join(", ") || "Local node only",
        ) +
        "</div></details>"
      : "") +
    "</section>"
  h += "</div>"
  $("#view").innerHTML = h
  var bootBtn = $("#bootAction")
  if (bootBtn) {
    bootBtn.onclick = function () {
      renderRoute("settings-integrations")
    }
  }
  document.querySelectorAll("[data-approve]").forEach(function (el) {
    var nid = el.getAttribute("data-approve")
    var req = (pending || []).find(function (p) {
      return (p.node_id || p.id) === nid
    })
    if (req) {
      el.onclick = function () {
        openNodeApprovalModal(nid, req)
      }
    } else {
      el.disabled = true
      el.title = "Approval request changed. Refresh the roster."
    }
  })
}
`
