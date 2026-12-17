/** One board model for the table, status lanes and connected task graph. */
export const BOARD = String.raw`
let boardMode = "list",
  boardDraft = null,
  boardGroup = "",
  boardPage = 0,
  boardAgent = "",
  boardSort = "recent",
  graphTask = ""
const boardGroups = [
  ["queued", "Queued"],
  ["running", "Running"],
  ["blocked", "Blocked"],
  ["review", "In review"],
  ["verified_complete", "Verified"],
  ["failed", "Failed"],
  ["cancelled", "Cancelled"],
]
const boardLimit = 80
function resetBoard() {
  taskFilter = ""
  boardDraft = null
  boardGroup = ""
  boardAgent = ""
  boardPage = 0
  graphTask = ""
}
projectResets.add(resetBoard)
function visitTaskGroup(group) {
  resetBoard()
  boardGroup = group
  return renderRoute("tasks")
}
async function readTaskIndex(query = "") {
  const token = viewToken
  for (let attempt = 0; attempt < 2; attempt++) {
    const tasks = [],
      params = new URLSearchParams({ view: "board", query })
    let snapshot
    while (true) {
      const r = await api("/api/orchestrator/tasks?" + params)
      if (token !== viewToken) return { ok: false, message: "Task view changed." }
      if (!r.ok) {
        if (attempt === 0 && r.code === "snapshot_changed") break
        return r
      }
      const page = r.data
      if (
        !page?.snapshot ||
        (snapshot && snapshot !== page.snapshot) ||
        !Array.isArray(page.tasks) ||
        tasks.length + page.tasks.length > page.total
      )
        return { ok: false, message: "Invalid board response. Update and reconnect the coordinator." }
      snapshot = page.snapshot
      tasks.push(...page.tasks)
      if (page.next_offset == null && tasks.length === page.total) return { ok: true, data: { tasks } }
      if (!page.tasks.length || page.next_offset !== tasks.length || page.next_offset >= page.total)
        return { ok: false, message: "Task list changed. Refresh and verify the project." }
      params.set("snapshot", snapshot)
      params.set("offset", String(page.next_offset))
    }
  }
  return { ok: false, message: "Tasks changed. Refresh the board." }
}
function priorityLabel(t) {
  return Number.isInteger(t.schedule?.priority) ? "Priority " + t.schedule.priority : "Manual"
}
function ownerLabel(t, agents) {
  return agents.get(t.agent_id)?.name || t.agent_id || t.owner || "Unassigned"
}
function taskIssues(t) {
  if (t.blocker) return t.blocker
  if (t.delivery_state === "uncertain") return "Check the original handover before acting."
  if (t.schedule?.requires_confirmation) return "Waiting for operator confirmation"
  if (t.dependency_blockers?.length)
    return (
      "Awaiting verification of " +
      (t.dependency_blockers.length === 1 ? "1 dependency" : t.dependency_blockers.length + " dependencies")
    )
  if (t.ownership_conflicts?.length) return "File ownership overlaps another task"
  return ""
}
function taskIndicators(t) {
  const items = [priorityLabel(t)]
  if (t.dependencies?.length) items.push(plural(t.dependencies.length, "prerequisite"))
  if (t.ownership_count) items.push(plural(t.ownership_count, "path"))
  if (t.evidence_count) items.push(plural(t.evidence_count, "evidence item"))
  return items.map((v) => "<span>" + esc(v) + "</span>").join("")
}
function taskTitleButton(t) {
  return (
    '<button type="button" class="link task-title" data-task-detail="' +
    esc(t.task_id) +
    '" title="' +
    esc(t.task_id) +
    '">' +
    esc(t.title) +
    "</button>"
  )
}
function taskCard(t, agents, compact) {
  const group = taskGroup(t),
    issue = taskIssues(t)
  const pending = t.dispatch_state === "planned" && !terminalTask(t)
  const heading =
    '<div class="task-main">' +
    (t.workflow ? '<div class="eyebrow">Stage ' + (t.workflow.index + 1) + " of " + t.workflow.count + "</div>" : "") +
    taskTitleButton(t) +
    '<div class="task-indicators">' +
    taskIndicators(t) +
    "</div>" +
    (issue ? '<p class="task-blocker">' + icon("warn") + esc(issue) + "</p>" : "") +
    "</div>"
  const who =
    '<div class="task-who">' +
    esc(ownerLabel(t, agents)) +
    '<div class="secondary">' +
    esc("#" + t.channel) +
    "</div></div>"
  const state =
    '<div class="task-state">' +
    statusTag(group, taskStateLabel(t)) +
    '<div class="secondary">' +
    (pending
      ? "Awaiting dispatch"
      : t.assignment_withdrawn
        ? "Withdrawn on close"
        : t.dispatch_state === "planned"
          ? "Never dispatched"
          : "Delivery · " + esc(words(t.delivery_state))) +
    "</div></div>"
  const time = '<time title="' + esc(stamp(t.updated_at)) + '">' + esc(ago(t.updated_at)) + "</time>"
  return (
    '<article data-task="' +
    esc(t.task_id) +
    '" class="' +
    (compact ? "task-tile" : "task-line") +
    '">' +
    heading +
    who +
    state +
    time +
    "</article>"
  )
}
function taskListMarkup(tasks, agents) {
  const pages = Math.ceil(tasks.length / boardLimit)
  boardPage = Math.min(boardPage, Math.max(0, pages - 1))
  const page = tasks.slice(boardPage * boardLimit, (boardPage + 1) * boardLimit)
  return (
    '<div class="task-lines"><div class="task-line task-column-labels"><span>Task and scope</span><span>Agent and channel</span><span>Execution</span><span>Updated</span></div>' +
    page.map((t) => taskCard(t, agents, false)).join("") +
    "</div>" +
    (pages <= 1
      ? ""
      : '<div class="page-controls"><button class="small" data-board-page="-1" ' +
        (!boardPage ? "disabled" : "") +
        ">Previous</button>Page " +
        (boardPage + 1) +
        " of " +
        pages +
        '<button class="small" data-board-page="1" ' +
        (boardPage === pages - 1 ? "disabled" : "") +
        ">Next</button></div>")
  )
}
let laneLimits = new Map()
projectResets.add(() => laneLimits.clear())
function kanbanMarkup(tasks, agents) {
  return (
    '<div class="kanban" role="region" tabindex="0" aria-label="Kanban board" data-scroll="kanban">' +
    boardGroups
      .map(([state, label]) => {
        const entries = tasks.filter((t) => taskGroup(t) === state)
        if ((boardGroup && boardGroup !== state) || (!entries.length && ["failed", "cancelled"].includes(state)))
          return ""
        const n = laneLimits.get(state) || 32
        return (
          '<section class="lane"><h3><i class="pip ' +
          state +
          '"></i>' +
          label +
          '<span class="count">' +
          entries.length +
          '</span></h3><div class="lane-tasks" data-scroll="lane-' +
          state +
          '">' +
          (entries
            .slice(0, n)
            .map((t) => taskCard(t, agents, true))
            .join("") || '<div class="quiet">No tasks</div>') +
          (entries.length > n ? '<button class="small" data-more-lane="' + state + '">Show more</button>' : "") +
          "</div></section>"
        )
      })
      .join("") +
    "</div>"
  )
}
function dependencyGraph(anchor, all, visible) {
  const index = new Map(all.map((t) => [t.task_id, t]))
  const t = index.get(anchor) || visible[0]
  graphTask = t.task_id
  const upstream = t.dependencies || [],
    downstream = all.filter((task) => task.dependencies.includes(t.task_id)).map((task) => task.task_id)
  const neighbor = (id) => {
    const item = index.get(id)
    return item
      ? '<button type="button" class="dep-node" data-graph-task="' +
          esc(id) +
          '"><span class="pip ' +
          taskGroup(item) +
          '"></span><span>' +
          esc(item.title) +
          '<span class="secondary">' +
          esc(taskStateLabel(item)) +
          "</span></span>" +
          icon("arrow") +
          "</button>"
      : '<div class="notice warning">Missing task · ' + esc(id) + "</div>"
  }
  const column = (label, ids, empty) =>
    '<div class="dep-side"><h3>' +
    label +
    ' <span class="count">' +
    ids.length +
    "</span></h3>" +
    (ids.map(neighbor).join("") || '<p class="quiet">' + empty + "</p>") +
    "</div>"
  return (
    '<label class="graph-pick">Focus task<select id="graphPick">' +
    (visible.some((item) => item.task_id === t.task_id) ? visible : [t, ...visible])
      .map(
        (item) =>
          '<option value="' +
          esc(item.task_id) +
          '" ' +
          (t === item ? "selected" : "") +
          ">" +
          esc(item.title + " · " + item.task_id) +
          "</option>",
      )
      .join("") +
    "</select></label>" +
    '<p class="secondary">Choose a neighbour to follow its dependencies. Related tasks may be outside the current filter.</p><div class="dep-graph">' +
    column("Requires", upstream, "No prerequisites") +
    icon("arrow") +
    '<section class="dep-focus"><h3>Focused task</h3>' +
    taskTitleButton(t) +
    statusTag(taskGroup(t), taskStateLabel(t)) +
    '<div class="secondary">' +
    esc(taskIssues(t) || "No recorded blocker") +
    "</div></section>" +
    icon("arrow") +
    column("Unlocks", downstream, "No dependent tasks") +
    "</div>"
  )
}

async function renderTasks() {
  const token = viewToken
  const [list, roster, sessions] = await Promise.all([
    readTaskIndex(taskFilter),
    api("/api/orchestrator/agents"),
    api("/api/sessions"),
  ])
  if (token !== viewToken || app.route !== "tasks" || taskDetailId) return
  const restoreFocus = retainViewFocus()
  if (!list.ok) {
    $("#view").innerHTML = unavailable("Task board", list)
    wireRecovery(() => renderRoute("tasks"))
    restoreFocus()
    return
  }
  const all = list.data.tasks
  const agents = new Map((roster.data?.agents || []).map((a) => [a.id, a]))
  const visible = all.filter(
    (t) =>
      (!boardGroup || taskGroup(t) === boardGroup) &&
      (!boardAgent || (t.agent_id || "none") === boardAgent) &&
      (t.matches || ownerLabel(t, agents).toLowerCase().includes(taskFilter.trim().toLowerCase())),
  )
  visible.sort(
    (a, b) =>
      (boardSort === "priority" ? (b.schedule?.priority ?? -1) - (a.schedule?.priority ?? -1) : 0) ||
      (b.updated_at || 0) - (a.updated_at || 0) ||
      (a.workflow?.workflow_id || a.task_id).localeCompare(b.workflow?.workflow_id || b.task_id) ||
      (a.workflow?.index || 0) - (b.workflow?.index || 0) ||
      a.task_id.localeCompare(b.task_id),
  )
  updateCounter("tasks", all.filter((t) => !terminalTask(t)).length)
  const hasFilter = !!(taskFilter || boardGroup || boardAgent)
  const select = (choices, selected) =>
    choices
      .map(
        ([id, title]) =>
          '<option value="' + esc(id) + '" ' + (selected === id ? "selected" : "") + ">" + esc(title) + "</option>",
      )
      .join("")
  const options = [
    ["", "All agents"],
    ["none", "Unassigned"],
    ...Array.from(new Set(all.map((t) => t.agent_id).filter(Boolean))).map((id) => [id, agents.get(id)?.name || id]),
  ]
  if (boardAgent && !options.some(([id]) => id === boardAgent)) options.push([boardAgent, boardAgent])
  const canAssign = allowed("task_assign") && roster.ok && sessions.ok
  let h =
    '<div class="toolbar"><div><h2>Task board <span class="count">' +
    (hasFilter ? visible.length + " / " : "") +
    all.length +
    "</span></h2><p>Track execution and evidence separately from message delivery.</p></div>" +
    '<div class="detail-actions"><button id="assignTaskBtn" ' +
    (canAssign ? "" : 'disabled title="' + esc(capabilityReason("task_assign")) + '"') +
    ">" +
    icon("send") +
    "Assign Task</button>" +
    '<button id="boardPlan" class="primary">' +
    icon("add") +
    "Plan a task</button></div></div>" +
    requestIssues([
      ["Agents", roster],
      ["Channels", sessions],
    ]) +
    '<div class="mode-control"><div class="tabbar" aria-label="Task layout">' +
    [
      ["list", "List", "list"],
      ["kanban", "Kanban", "board"],
      ["graph", "Dependencies", "workflows"],
    ]
      .map(
        ([mode, label, symbol]) =>
          '<button class="' +
          (boardMode === mode ? "active" : "") +
          '" aria-pressed="' +
          (boardMode === mode) +
          '" data-layout="' +
          mode +
          '">' +
          icon(symbol) +
          label +
          "</button>",
      )
      .join("") +
    '</div><div class="grow"></div>' +
    '<label class="sr-only" for="boardSort">Sort by</label><select id="boardSort">' +
    select(
      [
        ["recent", "Last updated"],
        ["priority", "Highest priority"],
      ],
      boardSort,
    ) +
    "</select></div>" +
    '<form id="taskSearch" class="board-filters"><label class="sr-only" for="boardQuery">Search tasks</label><input id="boardQuery" type="search" name="query" maxlength="256" placeholder="Search by title, ID, file or owner" value="' +
    esc(boardDraft ?? taskFilter) +
    '">' +
    '<label class="sr-only" for="boardGroup">Execution group</label><select id="boardGroup" name="status">' +
    select([["", "All states"], ...boardGroups], boardGroup) +
    "</select>" +
    '<label class="sr-only" for="boardAgent">Agent</label><select id="boardAgent" name="owner">' +
    select(options, boardAgent) +
    "</select>" +
    '<button id="boardSubmit">' +
    icon("search") +
    "Search</button>" +
    (hasFilter ? '<button class="ghost" id="clearBoard" type="button">Clear filters</button>' : "") +
    "</form>"
  h += '<div id="boardContent"></div>'
  if (!canAssign)
    h +=
      '<p class="secondary board-hint">' +
      esc(
        allowed("task_assign")
          ? "Check agent and channel data before assigning work."
          : capabilityReason("task_assign"),
      ) +
      "</p>"
  $("#view").innerHTML = h
  const panel = $("#boardContent")
  function draw() {
    const positions = qAll("[data-scroll]", panel).map((el) => [el.dataset.scroll, el.scrollLeft, el.scrollTop])
    panel.innerHTML = !visible.length
      ? notice(
          hasFilter ? "No matching tasks" : "Plan the first task",
          hasFilter
            ? "Check your filters or search term."
            : "Choose a channel and define what will prove the work is complete.",
          hasFilter ? "" : jump("workflows", "Open workflows"),
        )
      : boardMode === "kanban"
        ? kanbanMarkup(visible, agents)
        : boardMode === "graph"
          ? dependencyGraph(graphTask, all, visible)
          : taskListMarkup(visible, agents)
    wireJumps(panel)
    bindAll("[data-task-detail]", (el) => openTaskFromAnywhere(el.dataset.taskDetail, true), panel)
    bindAll(
      "[data-board-page]",
      (el) => {
        boardPage += Number(el.dataset.boardPage)
        draw()
        $("#boardQuery").focus()
      },
      panel,
    )
    bindAll(
      "[data-more-lane]",
      (el) => {
        const group = el.dataset.moreLane
        laneLimits.set(group, (laneLimits.get(group) || 32) + 32)
        draw()
      },
      panel,
    )
    bindAll(
      "[data-graph-task]",
      (el) => {
        graphTask = el.dataset.graphTask
        draw()
        $("#graphPick").focus()
      },
      panel,
    )
    if ($("#graphPick"))
      $("#graphPick").onchange = (e) => {
        graphTask = e.currentTarget.value
        draw()
        $("#graphPick").focus()
      }
    positions.forEach(([id, x, y]) =>
      qAll("[data-scroll]", panel)
        .find((el) => el.dataset.scroll === id)
        ?.scrollTo(x, y),
    )
  }
  // Background reads use the last submitted filter, while edits survive
  // refresh and navigation within this project only.
  $("#boardQuery").oninput = (e) => {
    boardDraft = e.currentTarget.value
  }
  function search() {
    taskFilter = $("#boardQuery").value.trim()
    boardDraft = null
    boardGroup = $("#boardGroup").value
    boardAgent = $("#boardAgent").value
    boardSort = $("#boardSort").value
    graphTask = ""
    boardPage = 0
    ++viewToken
    renderTasks()
  }
  $("#taskSearch").onsubmit = (e) => {
    e.preventDefault()
    search()
  }
  for (const id of ["boardGroup", "boardAgent", "boardSort"]) $("#" + id).onchange = search
  if ($("#clearBoard"))
    $("#clearBoard").onclick = () => {
      resetBoard()
      renderRoute("tasks")
    }
  bindAll("[data-layout]", (el) => {
    boardMode = el.dataset.layout
    qAll("[data-layout]").forEach((button) => {
      button.classList.toggle("active", button === el)
      button.setAttribute("aria-pressed", String(button === el))
    })
    draw()
  })
  $("#boardPlan").onclick = () => openPlan(false)
  if (canAssign) $("#assignTaskBtn").onclick = () => openAssignTaskModal([...agents.values()], sessions.data.live)
  draw()
  restoreFocus()
}
function restoreBoardTask(id) {
  // A task can change page, lane or eligibility while its detail is open.
  // Never substitute a different row when the original is no longer shown.
  const targets = qAll("#boardContent [data-task-detail]").filter((el) => el.dataset.taskDetail === id)
  if (targets.length !== 1 || targets[0].disabled || !targets[0].getClientRects().length) return
  const button = targets[0]
  button.focus({ preventScroll: true })
  if (document.activeElement === button) button.scrollIntoView({ block: "center", inline: "nearest" })
}
`
