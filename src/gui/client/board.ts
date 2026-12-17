export const BOARD = String.raw`
var renderTasks = async function () {
  var token = viewToken
  renderShell()
  if (!app.workspace || !app.workspace.current_project) {
    emptyProject()
    return
  }
  var list = await api("/api/orchestrator/tasks")
  if (token !== viewToken || app.route !== "tasks" || app.detail) return
  if (!list.ok) {
    if (refreshQueued) {
      toast(list.message)
      return
    }
    renderShell()
    $("#view").innerHTML =
      '<div class="toolbar"><div><h2>Tasks</h2><p>Assignment and progress tracking.</p></div></div><div class="surface-disabled"><span class="waits">Request unavailable</span><div>Task request failed. Reconnect or inspect Diagnostics.</div><p class="muted" style="margin:0">' +
      esc(list.message || "Request failed.") +
      "</p></div>"
    return
  }
  var tasks = (list.data && list.data.tasks) || []
  var filter = taskFilter.toLowerCase()
  tasks = tasks.filter(function (t) {
    return (
      !filter ||
      [t.title, t.body, t.scope, t.execution_state, t.blocker, t.agent_id].join(" ").toLowerCase().includes(filter)
    )
  })
  var agents = await api("/api/orchestrator/agents")
  if (token !== viewToken || app.route !== "tasks" || app.detail || taskDetailId) return
  var agentRows = (agents.ok && agents.data && agents.data.agents) || []
  var h =
    '<div class="toolbar"><div><h2>Tasks</h2><p>Assignment and progress tracking.</p></div><button id="assignTaskBtn" ' +
    (allowed("task_assign") ? "" : 'disabled title="' + esc(capabilityReason("task_assign")) + '"') +
    '>Assign Task</button></div><form id="taskSearch"><label>Search tasks<input name="query" value="' +
    esc(taskFilter) +
    '" /></label><button>Search</button></form><div class="grid" style="grid-template-columns:1fr">'
  if (!tasks.length)
    h +=
      '<div class="empty">No tasks yet. Link a managed agent to a session, then assign work with acceptance criteria.</div>'
  tasks.forEach(function (t) {
    var agent = agentRows.find(function (a) {
      return a.id === t.agent_id
    })
    h +=
      '<div class="agent" data-task="' +
      esc(t.task_id || t.id || "") +
      '"><div class="agent-row"><div><div class="agent-role">' +
      esc(t.title || "(untitled)") +
      '</div><div class="agent-identity">agent: ' +
      esc((agent && agent.name) || t.agent_id || "—") +
      " · channel: " +
      esc(t.channel || "—") +
      '</div></div><div class="agent-actions">' +
      statePill(t.execution_state || "ready") +
      '<span class="muted">Delivery: ' +
      esc(t.delivery_state || t.status || "unknown") +
      '</span><button class="small" data-task-detail="' +
      esc(t.task_id) +
      '">Details</button>' +
      "</div></div></div>"
  })
  h += "</div>"
  $("#view").innerHTML = h
  $("#taskSearch").onsubmit = function (e) {
    e.preventDefault()
    taskFilter = String(new FormData(e.target).get("query") || "")
    renderTasks()
  }
  document.querySelectorAll("[data-task-detail]").forEach(function (el) {
    el.onclick = function () {
      openTaskDetail(el.getAttribute("data-task-detail"))
    }
  })
  var ab = $("#assignTaskBtn")
  if (ab)
    ab.onclick = function () {
      openAssignTaskModal(agentRows)
    }
}
`
