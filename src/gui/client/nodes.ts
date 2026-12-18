export const NODES = String.raw`
var renderNodes = async function () {
  var token = viewToken
  renderShell()
  if (!app.workspace || !app.workspace.current_project) {
    emptyProject()
    return
  }
  var nd = await api("/api/orchestrator/nodes")
  if (token !== viewToken || app.route !== "nodes" || app.detail) return
  if (!nd.ok) {
    if (refreshQueued) {
      toast(nd.message)
      return
    }
    renderShell()
    $("#view").innerHTML =
      '<div class="toolbar"><div><h2>Nodes</h2><p>Machines that may host agents. Multi-machine is opt-in, never assumed.</p></div></div><div class="surface-disabled"><span class="waits">Request unavailable</span><div>Node registry request failed. Reconnect or inspect Diagnostics. Remote nodes require explicit owner approval.</div><p class="muted" style="margin:0">' +
      esc(nd.message || "Request failed.") +
      "</p></div>"
    return
  }
  var nodes = (nd.data && nd.data.nodes) || []
  var trust = await api("/api/orchestrator/trust")
  if (token !== viewToken || app.route !== "nodes" || app.detail) return
  var tv = trust.ok ? trust.data || {} : { pending_requests: [], approved_nodes: [] }
  var local = nodes.filter(function (n) {
    return n.kind === "local"
  })
  var remote = nodes.filter(function (n) {
    return n.kind === "remote"
  })
  var approvedIds = (tv.approved_nodes || []).map(function (n) {
    return typeof n === "string" ? n : n.id || n.node_id
  })
  var h =
    '<div class="toolbar"><div><h2>Nodes</h2><p>Machines that may host agents. Multi-machine is opt-in, never assumed.</p></div></div><div class="grid" style="grid-template-columns:1fr">'
  if (!local.length && !remote.length)
    h +=
      '<div class="empty">No nodes registered. The local node appears automatically once the orchestrator core is active.</div>'
  local.forEach(function (n) {
    var cap = n.capabilities || {}
    h +=
      '<div class="agent"><div class="agent-row"><div><div class="agent-role">' +
      esc(n.name || "(unnamed)") +
      '<span class="lead-chip">Local</span></div><div class="agent-identity">' +
      esc(n.id || "—") +
      " · " +
      esc(n.platform || "platform n/a") +
      " · " +
      esc(n.status || "unknown") +
      '</div></div><div class="agent-actions">' +
      statePill(n.status) +
      '</div></div><details class="tech"><summary>Capabilities</summary><div class="tech-grid"><div><span class="kv-label">Max agents</span><div>' +
      esc(String(cap.max_agents != null ? cap.max_agents : "Not reported")) +
      '</div></div><div><span class="kv-label">Runtimes</span><div>' +
      esc((cap.runtimes || []).join(", ") || "Not reported") +
      '</div></div><div><span class="kv-label">Headless</span><div>' +
      esc(cap.headless === true ? "Yes" : cap.headless === false ? "No" : "Not reported") +
      "</div></div></div></details></div>"
  })
  remote.forEach(function (n) {
    var isApproved = approvedIds.indexOf(n.id || n.node_id) >= 0
    var cap = n.capabilities || {}
    h +=
      '<div class="agent"><div class="agent-row"><div><div class="agent-role">' +
      esc(n.name || "(unnamed)") +
      '<span class="badge ' +
      (isApproved ? "active" : "paused") +
      '">' +
      (isApproved ? "Approved" : "Pending approval") +
      '</span></div><div class="agent-identity">' +
      esc(n.id || "—") +
      " · " +
      esc(n.platform || "platform n/a") +
      " · " +
      esc(n.status || "unknown") +
      '</div></div><div class="agent-actions">' +
      (isApproved
        ? '<button class="small danger" data-revoke="' +
          esc(n.id || n.node_id || "") +
          '" data-nname="' +
          esc(n.name || "") +
          '">Revoke…</button>'
        : '<button class="small" data-approve="' + esc(n.id || n.node_id || "") + '">Review…</button>') +
      '</div></div><details class="tech"><summary>Capabilities</summary><div class="tech-grid"><div><span class="kv-label">Max agents</span><div>' +
      esc(String(cap.max_agents != null ? cap.max_agents : "Not reported")) +
      '</div></div><div><span class="kv-label">Runtimes</span><div>' +
      esc((cap.runtimes || []).join(", ") || "Not reported") +
      '</div></div><div><span class="kv-label">Headless</span><div>' +
      esc(cap.headless === true ? "Yes" : cap.headless === false ? "No" : "Not reported") +
      "</div></div>" +
      (n.approved_at
        ? '<div><span class="kv-label">Approved</span><div>' +
          esc(new Date(n.approved_at).toLocaleString()) +
          "</div></div>"
        : "") +
      "</div></details></div>"
  })
  h +=
    '</div><div class="notice">Remote machines never join by themselves: pairing is requested, then approved HERE by the owner with the confirm token. Revocation marks remote agent records failed. Stop work on the actual remote host; remote interruption is unavailable here.</div>'
  $("#view").innerHTML = h
  document.querySelectorAll("[data-approve]").forEach(function (el) {
    var nid = el.getAttribute("data-approve")
    el.onclick = function () {
      openNodeApprovalModal(nid, null)
    }
  })
  document.querySelectorAll("[data-revoke]").forEach(function (el) {
    var nid = el.getAttribute("data-revoke")
    var nname = el.getAttribute("data-nname") || ""
    el.onclick = function () {
      openNodeRevokeModal(nid, nname)
    }
  })
}
var openNodeApprovalModal = function (nodeId, req) {
  var cap = (req && req.capabilities) || {}
  var context = req
    ? '<div class="overview" style="margin-bottom:12px"><div><div class="kv-label">Node</div><div class="kv-value">' +
      esc(req.name || nodeId) +
      '</div></div><div><div class="kv-label">Platform</div><div class="kv-value">' +
      esc(req.platform || "Not reported") +
      '</div></div><div><div class="kv-label">Max agents</div><div class="kv-value">' +
      esc(String(cap.max_agents != null ? cap.max_agents : "Not reported")) +
      '</div></div><div><div class="kv-label">Runtimes</div><div class="kv-value">' +
      esc((cap.runtimes || []).join(", ") || "Not reported") +
      '</div></div><div><div class="kv-label">Requested</div><div class="kv-value">' +
      esc(req.requested_at ? new Date(req.requested_at).toLocaleString() : "Not reported") +
      "</div></div></div>"
    : ""
  modal(
    "Approve node — owner only",
    '<p class="settings-note">Approve <strong>' +
      esc(nodeId) +
      "</strong>? Approval records trust for the requested grants. Remote managed dispatch is unavailable in this coordinator build. Remote machines never join by themselves — this request came from an explicit pairing flow.</p>" +
      context +
      '<div class="field"><label for="nodeToken">Owner confirm token</label><input id="nodeToken" name="confirm_token" type="password" autocomplete="off" required placeholder="Enter the owner confirm token" /><div class="field-help">The token is surfaced to the human in the CLI/settings surface only — never readable through the API and never stored here. It is cleared after this action.</div></div><p class="form-error"></p>',
    "Approve node",
    async function (fd) {
      var token = String(fd.get("confirm_token") || "")
      if (!token) {
        formError("The owner confirm token is required.")
        return
      }
      var x = await api("/api/orchestrator/nodes/approve", {
        method: "POST",
        body: JSON.stringify({ node_id: nodeId, confirm_token: token }),
      })
      fd.set("confirm_token", "")
      if (!x.ok) {
        formError(x.message)
        return
      }
      closeModal()
      toast(x.message)
      if (app.route === "nodes") renderNodes()
      else renderOverview()
    },
  )
}
var openNodeRevokeModal = function (nodeId, nodeName) {
  modal(
    "Revoke node — owner only",
    '<p class="settings-note">Revoke approval for <strong>' +
      esc(nodeName || nodeId) +
      '</strong>? Revocation removes its trust. This coordinator marks remote agent records failed and does not interrupt their host. Stop work on the actual remote host; records and project data remain.</p><div class="notice">This does not delete the node record; it can be re-paired later with a new approval.</div><div class="field"><label for="revokeToken">Owner confirm token</label><input id="revokeToken" name="confirm_token" type="password" autocomplete="off" required placeholder="Enter the owner confirm token" /><div class="field-help">Same token as approval; entered fresh each action; never stored.</div></div><p class="form-error"></p>',
    "Revoke node",
    async function (fd) {
      var token = String(fd.get("confirm_token") || "")
      if (!token) {
        formError("The owner confirm token is required.")
        return
      }
      var x = await api("/api/orchestrator/nodes/revoke", {
        method: "POST",
        body: JSON.stringify({ node_id: nodeId, confirm_token: token }),
      })
      fd.set("confirm_token", "")
      if (!x.ok) {
        formError(x.message)
        return
      }
      closeModal()
      toast(x.message)
      if (app.route === "nodes") renderNodes()
      else renderOverview()
    },
  )
}
`
