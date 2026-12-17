export const ACTIVITY = String.raw`
var renderActivity = async function () {
  var token = viewToken
  renderShell()
  if (!app.workspace || !app.workspace.current_project) {
    emptyProject()
    return
  }
  var ev = await api("/api/orchestrator/events?since=" + activityCursor)
  if (token !== viewToken || app.route !== "activity" || app.detail) return
  if (!ev.ok) {
    if (refreshQueued) {
      toast(ev.message)
      return
    }
    renderShell()
    $("#view").innerHTML =
      '<div class="toolbar"><div><h2>Activity</h2><p>Unified feed: orchestration events + channel notices.</p></div></div><div class="surface-disabled"><span class="waits">Request unavailable</span><div>Activity request failed. Reconnect or inspect Diagnostics.</div><p class="muted" style="margin:0">' +
      esc(ev.message || "Request failed.") +
      "</p></div>"
    return
  }
  var page = ev.data || {}
  var incoming = page.events || []
  incoming.forEach(function (e) {
    if (
      !activityRows.some(function (x) {
        return x.seq === e.seq
      })
    )
      activityRows.push(e)
  })
  activityRows = activityRows.slice(-1000)
  activityCursor = Math.max(activityCursor, Number(page.cursor) || 0)
  var events = activityRows
  var cursor = activityCursor
  var h =
    '<div class="toolbar"><div><h2>Activity</h2><p>Unified feed: orchestration events + channel notices.</p></div><div class="detail-actions"><button id="auditBtn">Audit log…</button>' +
    (cursor ? '<button id="olderBtn">Load next / check updates</button>' : "") +
    '</div></div><div class="grid" style="grid-template-columns:1fr">'
  if (!events.length)
    h +=
      '<div class="empty">No activity recorded yet. Orchestration events (spawn/stop/stale/error) and channel notices appear here as they happen.</div>'
  events.forEach(function (e) {
    var kind = e.kind || "orchestration"
    var detail =
      kind === "channel_notice" && e.message_id
        ? '<div class="agent-identity">message ref: <code>' + esc(e.message_id) + "</code></div>"
        : ""
    var agentDetail = e.agent_id ? '<div class="agent-identity">agent: <code>' + esc(e.agent_id) + "</code></div>" : ""
    var taskDetail = e.task_id ? '<div class="agent-identity">task: <code>' + esc(e.task_id) + "</code></div>" : ""
    h +=
      '<div class="agent"><div class="agent-row"><div><div class="agent-role">' +
      esc(e.message || e.type || "(event)") +
      '<span class="badge ' +
      esc(kind) +
      '">' +
      esc(kind) +
      "</span></div>" +
      agentDetail +
      taskDetail +
      detail +
      '</div><div class="agent-actions"><span class="muted">' +
      esc(e.at ? new Date(e.at).toLocaleString() : "") +
      "</span></div></div></div>"
  })
  h += "</div>"
  $("#view").innerHTML = h
  var ob = $("#olderBtn")
  if (ob)
    ob.onclick = function () {
      renderActivity()
    }
  var ab = $("#auditBtn")
  if (ab)
    ab.onclick = function () {
      openAuditModal()
    }
}
`
