/** Keep cursor-scoped project records separate from exportable diagnostic references. */
export const ACTIVITY = String.raw`
const newLogFilters = () => ({ query: "", component: "", level: "", agent: "" })
let logTab = "project",
  logFilters = newLogFilters(),
  logPaused = false,
  logReport = null,
  logLimit = 80,
  logVersion = 0,
  logRetention = {},
  logReadError = ""
const openLogs = new Set()
function clearActivity() {
  logVersion++
  activityRows = []
  activityCursor = 0
  logFilters = newLogFilters()
  logPaused = false
  logReport = null
  logTab = "project"
  logRetention = {}
  logReadError = ""
  logLimit = 80
  openLogs.clear()
}
projectResets.add(clearActivity)
const eventRefs = [
  "agent_id",
  "task_id",
  "correlation_id",
  "message_id",
  "request_id",
  "session_id",
  "channel_id",
  "node_id",
]
const logSources = { project: "Project events", events: "Diagnostics", errors: "Errors" }
function eventRow(e, project = false) {
  const at = Number.isFinite(e.at) && !isNaN(new Date(e.at).getTime()) ? new Date(e.at).toLocaleString() : "Unknown"
  const level = ["debug", "info", "warn", "error"].includes(e.level) ? e.level : "info"
  const id = project ? "seq-" + e.seq : e.event_id
  const ref = (key) =>
    '<span class="log-ref"><span class="secondary">' +
    esc(words(key).replace(" id", "")) +
    "</span> " +
    (project && key === "task_id" && /^tsk_[a-f0-9]{24}$/.test(e[key])
      ? taskRef(e[key])
      : "<code>" + esc(cleanDisplayLine(e[key])) + "</code>") +
    "</span>"
  const refs = eventRefs
    .filter((key) => e[key])
    .map(ref)
    .join("")
  const facts = [
    ["Origin", e.source || e.kind],
    ["Code", e.code],
    ["Time basis", e.time_basis],
    ["Delivery", e.delivery_method],
    ["Attempts", e.attempts],
    ["Recorded duration", e.duration_ms != null ? e.duration_ms + " ms" : null],
    [project ? "Journal sequence" : "Event reference", project ? e.seq : e.event_id],
  ]
    .filter(([, v]) => v != null)
    .map(([k, v]) => '<span><span class="secondary">' + k + "</span> " + esc(cleanDisplayLine(v)) + "</span>")
    .join("")
  return (
    '<details class="event-row" data-event="' +
    esc(id) +
    '" ' +
    (openLogs.has(id) ? "open" : "") +
    "><summary>" +
    "<time>" +
    esc(at) +
    '</time><span class="log-level log-' +
    level +
    '">' +
    esc(level) +
    "</span>" +
    '<span class="event-kind">' +
    esc(cleanDisplayLine(e.component || e.kind)) +
    "</span>" +
    '<span class="event-message">' +
    esc(cleanDisplayLine(e.message || e.type || e.code)) +
    "</span>" +
    '<span class="event-topic">' +
    esc(words(cleanDisplayLine(project ? e.type : e.category))) +
    "</span></summary>" +
    '<div class="event-detail"><p>' +
    esc(cleanDisplayLine(e.message)) +
    "</p>" +
    "<div>" +
    facts +
    "</div><div>" +
    refs +
    "</div></div></details>"
  )
}
function logItems() {
  return logTab === "project" ? [...activityRows].reverse() : logReport?.[logTab] || []
}
function drawLogRows() {
  const rows = logItems()
  const filter = logFilters
  const query = filter.query.trim().toLowerCase()
  const matching = rows.filter(
    (e) =>
      (!filter.level || e.level === filter.level) &&
      (!filter.component || (e.component || e.kind) === filter.component) &&
      (!filter.agent || e.agent_id === filter.agent) &&
      (!query ||
        [e.message, e.code, e.type, e.category, e.event_id, e.source, ...eventRefs.map((k) => e[k])].some(
          (v) => typeof v === "string" && cleanDisplayLine(v).toLowerCase().includes(query),
        )),
  )
  const count = Math.min(logLimit, matching.length)
  $("#logMatches").textContent = count + " shown · " + matching.length + " matching · " + rows.length + " loaded"
  const root = $("#logRows")
  root.innerHTML =
    matching
      .slice(0, logLimit)
      .map((e) => eventRow(e, logTab === "project"))
      .join("") ||
    '<p class="empty">' +
      (rows.length
        ? "No events match the current filters."
        : logReadError
          ? "Waiting for an event source."
          : "No retained entries in this view.") +
      "</p>"
  for (const entry of qAll("[data-event]", root))
    entry.ontoggle = () => {
      if (!entry.isConnected) return
      if (entry.open) {
        if (openLogs.size >= 500) openLogs.delete(openLogs.values().next().value)
        openLogs.add(entry.dataset.event)
      } else openLogs.delete(entry.dataset.event)
    }
  wireTaskRefs(root)
  $("#moreLog").hidden = count === matching.length
}
function logSelector(key, label, values) {
  const picked = logFilters[key]
  const unique = new Set(values.filter(Boolean))
  if (picked) unique.add(picked)
  return (
    "<label>" +
    esc(label) +
    '<select name="' +
    key +
    '" id="log-' +
    key +
    '"><option value="">All</option>' +
    [...unique]
      .sort()
      .map(
        (x) =>
          "<option " +
          (x === picked ? "selected" : "") +
          ' value="' +
          esc(x) +
          '">' +
          esc(key === "agent" ? x : words(x)) +
          "</option>",
      )
      .join("") +
    "</select></label>"
  )
}
function drawActivity() {
  const project = logTab === "project",
    rows = logItems(),
    page = logRetention
  const more = project && page.has_more
  const report = logReport
  const tail = project
    ? (page.retention
        ? "The project retains up to " +
          page.retention +
          " events. " +
          (page.oldest > 1 ? "Earlier entries have expired. " : "")
        : "") +
      (page.reset ? "The journal was restored. The reader restarted at the first retained entry. " : "") +
      (more ? "Newer entries are available." : "")
    : "Project-specific references replace identifiers. Search by a reference to follow an agent or correlation. " +
      (report?.summary?.[logTab + "_truncated"] ? "Only the most recent entries are included." : "")
  $("#view").innerHTML =
    '<div class="toolbar"><div><h2>Activity</h2><p>' +
    esc(
      logPaused
        ? "Reading paused. The coordinator is still running."
        : prefs.refresh
          ? "Updates while this view is open."
          : "Manual refresh is enabled.",
    ) +
    '</p></div><div class="detail-actions"><button id="logPause" aria-pressed="' +
    logPaused +
    '">' +
    (logPaused ? "Resume updates" : "Pause updates") +
    '</button><button id="olderBtn">' +
    icon("refresh") +
    (more ? "Load next" : "Check updates") +
    "</button>" +
    '<button id="auditBtn">Owner audit</button><button id="logExport">Export</button></div></div>' +
    '<div class="tabbar">' +
    Object.entries(logSources)
      .map(
        ([key, label]) =>
          '<button type="button" class="' +
          (logTab === key ? "active" : "") +
          '" aria-pressed="' +
          (logTab === key) +
          '" data-log-tab="' +
          key +
          '">' +
          label +
          "</button>",
      )
      .join("") +
    "</div>" +
    (logReadError ? '<p role="alert" class="log-warning">' + esc(logReadError) + "</p>" : "") +
    (!project && report ? queueOverview(report) : "") +
    '<form id="logFilters" role="search"><label>Search events<input id="logSearch" type="search" name="query" placeholder="Message, reference or event type" value="' +
    esc(logFilters.query) +
    '" maxlength="256"></label>' +
    logSelector("level", "Severity", ["debug", "info", "warn", "error"]) +
    logSelector(
      "component",
      "Component",
      rows.map((e) => e.component || e.kind),
    ) +
    logSelector(
      "agent",
      project ? "Agent" : "Agent reference",
      rows.map((e) => e.agent_id),
    ) +
    '<button type="reset" class="ghost">Reset</button></form>' +
    '<div class="log-caption"><span id="logMatches" role="status"></span><span>' +
    esc(tail) +
    "</span></div>" +
    '<div id="logRows"></div><button id="moreLog">Show more loaded entries</button>'
  const form = $("#logFilters")
  form.onsubmit = (e) => e.preventDefault()
  form.oninput = () => {
    logFilters = Object.fromEntries(new FormData(form))
    logLimit = 80
    drawLogRows()
  }
  form.onreset = (e) => {
    e.preventDefault()
    logFilters = newLogFilters()
    logLimit = 80
    drawActivity()
    $("#logSearch").focus()
  }
  bindAll("[data-log-tab]", (el) => {
    if (logTab === el.dataset.logTab) return
    logTab = el.dataset.logTab
    logFilters = newLogFilters()
    logLimit = 80
    renderActivity(true)
  })
  $("#moreLog").onclick = () => {
    logLimit += 80
    drawLogRows()
  }
  $("#logPause").onclick = () => {
    logPaused = !logPaused
    logVersion++
    if (logPaused) drawActivity()
    else renderActivity(true)
  }
  $("#olderBtn").onclick = () => renderActivity(true)
  $("#logExport").onclick = () => openDiagnosticExport()
  $("#auditBtn").onclick = openAuditModal
  drawLogRows()
}
async function renderActivity(force = false) {
  if (!app.workspace?.current_project) return emptyProject()
  if (logPaused && force !== true) {
    if (!$("#logRows")) drawActivity()
    return
  }
  const token = viewToken,
    revision = ++logVersion,
    project = logTab === "project"
  const result = await api(
    project ? "/api/orchestrator/events?since=" + activityCursor : "/api/diagnostics/export?limit=300",
  )
  if (token !== viewToken || revision !== logVersion || app.route !== "activity" || $("#modalForm")) return
  logReadError = ""
  if (!result.ok) {
    logReadError =
      cleanDisplayLine(result.message) + " Last successful results remain visible. Check the project and try again."
  } else if (project) {
    const page = result.data
    if (page.reset) {
      activityRows = []
      openLogs.clear()
    }
    const byId = new Map(activityRows.filter((r) => !page.oldest || r.seq >= page.oldest).map((r) => [r.seq, r]))
    for (const e of page.events || []) byId.set(e.seq, e)
    activityRows = [...byId.values()].slice(-500)
    activityCursor = page.cursor
    logRetention = page
  } else logReport = result.data
  drawActivity()
}
`
