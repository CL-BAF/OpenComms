/** View state, keyboard navigation and refresh coordination for both transports. */
export const SHELL = String.raw`
const prefs = (() => {
  const initial = { contrast: false, compact: false, refresh: 2500 }
  try {
    const v = JSON.parse(localStorage.getItem("opencomms.display") || "{}")
    return {
      contrast: v.contrast === true,
      compact: v.compact === true,
      refresh: [1500, 2500, 5000, 15000, 0].includes(v.refresh) ? v.refresh : 2500,
    }
  } catch {
    return initial
  }
})()
function applyDisplay() {
  document.documentElement.classList.toggle("compact", prefs.compact)
  document.documentElement.classList.toggle("contrast", prefs.contrast)
}
applyDisplay()

const qAll = (selector, root = document) => Array.from(root.querySelectorAll(selector))
const bindAll = (selector, fn, root) =>
  qAll(selector, root).forEach((el) => {
    el.onclick = () => fn(el)
  })
const stamp = (at) =>
  at && Number.isFinite(new Date(at).getTime())
    ? new Date(at).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })
    : "Unknown"
const ago = (at) => {
  if (!at) return "Unknown"
  const delta = (Date.now() - Number(at)) / 1000
  if (!Number.isFinite(delta) || delta < 0) return stamp(at)
  return delta < 60
    ? "Just now"
    : delta < 3600
      ? Math.floor(delta / 60) + "m ago"
      : delta < 86400
        ? Math.floor(delta / 3600) + "h ago"
        : stamp(at)
}
const cleanName = (value) =>
  String(value || "")
    .split(/[\\/]/)
    .filter(Boolean)
    .at(-1) || value
const words = (value) => String(value ?? "Unknown").replace(/_/g, " ")
const plural = (n, label) => n + " " + label + (n === 1 ? "" : "s")
const notice = (title, copy, action = "") =>
  '<div class="empty"><strong>' + esc(title) + "</strong><p>" + esc(copy) + "</p>" + action + "</div>"
const hasProject = () => !!app.workspace?.current_project
const projectLabel = () => app.workspace?.current_project || "Choose a project"
const views = {
  network: renderNetwork,
  chat: renderRuntimeChat,
  "runtime-agents": renderRuntimeAgents,
  "runtime-permissions": renderRuntimePermissions,
  "runtime-settings": renderRuntimeSettings,
  "runtime-usage": renderRuntimeUsage,
  overview: renderOverview,
  team: renderTeam,
  sessions: renderSessions,
  tasks: renderTasks,
  workflows: renderPlanning,
  activity: renderActivity,
  nodes: renderNodes,
  approvals: renderApprovals,
  context: renderContext,
  workspace: renderWorkspace,
  settings: renderSettings,
  "settings-integrations": renderIntegrations,
  "settings-diagnostics": renderDiagnostics,
  "team-templates": renderTemplates,
}
const navButtons = qAll("[data-nav]")
const titles = Object.fromEntries(navButtons.map((el) => [el.dataset.nav, el.querySelector("span").textContent]))
titles["team-templates"] = "Team templates"
titles["settings-diagnostics"] = "Diagnostics"
function updateCounter(route, count) {
  const counter = navButtons.find((el) => el.dataset.nav === route)?.querySelector(".nav-counter")
  if (counter) {
    counter.hidden = !count
    counter.textContent = count > 999 ? "999+" : String(count || 0)
  }
}
function renderShell() {
  const route = app.route
  const title = !hasProject() && route === "chat" ? "Get started" : titles[route] || titles.overview
  $("#projectPath").textContent = cleanName(projectLabel())
  $("#projectBtn").title = projectLabel()
  $("#projectBtn").setAttribute("aria-label", "Choose project. " + projectLabel())
  $("#pageTitle").textContent = title
  document.title = title + " · OpenComms"
  $("#version").textContent = capabilityData.version ? "v" + capabilityData.version : ""
  navButtons.forEach((el) => {
    const current =
      el.dataset.nav === (route === "settings-diagnostics" ? "settings" : route === "team-templates" ? "team" : route)
    el.classList.toggle("active", current)
    if (current) el.setAttribute("aria-current", "page")
    else el.removeAttribute("aria-current")
  })
  const stopped = capabilityData.coordination_stopped === true
  const stop = $("#emergencyBtn")
  stop.hidden = !hasProject() || route === "network"
  stop.classList.toggle("resuming", stopped)
  const text = stopped ? "Resume coordination" : "Stop coordination"
  stop.setAttribute("aria-label", text)
  stop.innerHTML = icon(stopped ? "play" : "pause") + "<span>" + text + "</span>"
  const banner = $("#emergencyStatus")
  banner.hidden = !stopped || !hasProject() || route === "network"
  banner.innerHTML = stopped
    ? icon("pause") +
      "<div><strong>Coordination paused</strong> Delivery and scheduling are suspended. Existing host sessions may still be running.</div>"
    : ""
}
async function loadWorkspace(initial) {
  const epoch = projectEpoch,
    read = ++workspaceRead
  const r = initial ?? (await api("/api/workspace"))
  if (epoch !== projectEpoch || read !== workspaceRead) return r
  if (r.ok) app.workspace = r.data
  renderShell()
  return r
}
function emptyProject() {
  const start = app.route === "chat"
  const choice = (id, symbol, label, detail) =>
    '<button type="button" id="' +
    id +
    '" aria-labelledby="' +
    id +
    'Label" aria-describedby="' +
    id +
    'Detail"><span class="net-emblem">' +
    icon(symbol) +
    '</span><span><strong id="' +
    id +
    'Label">' +
    esc(label) +
    '</strong><span id="' +
    id +
    'Detail">' +
    esc(detail) +
    "</span></span>" +
    icon("arrow") +
    "</button>"
  const network = choice(
    "openNetwork",
    "network",
    "Open network",
    "Start without a project. Connect local agents or link trusted nodes.",
  )
  const project = choice(
    "chooseProject",
    "context",
    "Choose Project",
    "Open a folder for Chat, project channels, tasks and history.",
  )
  const settings = choice(
    "openRuntimeSettings",
    "settings",
    "Runtime settings",
    "Choose a local or hosted model for the built-in runtime.",
  )
  $("#view").innerHTML =
    '<section class="entry-options" aria-labelledby="entryTitle"><h2 id="entryTitle">' +
    (start ? "Set up OpenComms" : "Choose a project") +
    "</h2><p>" +
    (start
      ? "Agent messaging works without a model or cloud account."
      : "This view needs a project folder. Network and model settings are available independently.") +
    "</p>" +
    (start ? network + project : project + network) +
    settings +
    "</section>"
  $("#chooseProject").onclick = openProjectModal
  $("#openNetwork").onclick = () => renderRoute("network")
  $("#openRuntimeSettings").onclick = () => renderRoute("runtime-settings")
}
// Use entity IDs for repeated controls. A row number may refer to a different
// agent, request or message by the time the next snapshot arrives.
const focusKeys = [
  "data-git-filter",
  "data-task-detail",
  "data-graph-task",
  "data-task-ref",
  "data-channel-id",
  "data-hold-key",
  "data-stab",
  "data-agent-card", // the exact entry, before the agent identifier that two different entries can share
  "data-agent-ref",
  "data-connector",
  "data-layout",
  "data-agent-mode",
  "data-net-copy",
  "data-net-tab",
  "data-net-filter", // Counts can change while the filter is focused.
  "data-tab",
  "id",
]
const focusKey = (el) => focusKeys.find((name) => el.getAttribute(name))
function onScreen(el) {
  const rect = el.getBoundingClientRect()
  return rect.bottom > 0 && rect.top < innerHeight && rect.right > 0 && rect.left < innerWidth
}
let focusRevision = 0
document.addEventListener("focusin", () => {
  ++focusRevision
})
function retainViewFocus() {
  const view = $("#view"),
    el = document.activeElement
  if (el === view || !view.contains(el)) return () => {}
  const revision = focusRevision,
    project = projectEpoch,
    route = app.route,
    detail = app.detail,
    task = taskDetailId
  const key = focusKey(el)
  const visible = el.matches(":focus-visible") && onScreen(el)
  const selection =
    typeof el.selectionStart === "number" ? [el.selectionStart, el.selectionEnd, el.selectionDirection] : null
  return () => {
    if (
      el.isConnected ||
      revision !== focusRevision ||
      document.activeElement !== document.body ||
      project !== projectEpoch ||
      route !== app.route ||
      detail !== app.detail ||
      task !== taskDetailId ||
      $("#modalForm") ||
      $("#accessDialog")
    )
      return
    const matches = key
      ? qAll("[" + key + "]", view).filter(
          (next) =>
            next.getAttribute(key) === el.getAttribute(key) &&
            next.tagName === el.tagName &&
            next.type === el.type &&
            (key !== "id" ||
              next.tagName !== "BUTTON" ||
              (el.textContent === next.textContent &&
                el.getAttribute("aria-label") === next.getAttribute("aria-label"))),
        )
      : []
    const next = matches.length === 1 ? matches[0] : null
    if (
      !next ||
      next.disabled ||
      !next.getClientRects().length ||
      (next.tagName === "SELECT" && next.value !== el.value)
    ) {
      view.focus({ preventScroll: true })
      toast("The selected control changed. Review the updated view before continuing.")
      return
    }
    next.focus({ preventScroll: true })
    if (selection && next.value === el.value) next.setSelectionRange(...selection)
    // A refresh also restores the previous view and pane scroll positions.
    // Recheck keyboard visibility afterwards in case a row changed position.
    if (visible)
      requestAnimationFrame(() => {
        if (document.activeElement === next && !onScreen(next))
          next.scrollIntoView({ block: "nearest", inline: "nearest" })
      })
  }
}
function busy() {
  const focused = document.activeElement
  return !!(
    $("#modalForm") ||
    $("#accessDialog") ||
    $("#taskHistoryPending,#taskHistoryUnavailable") ||
    $("#joinSteps[aria-busy],.join-panel :active") ||
    pendingWrites.size ||
    (focused?.id === "netRoom" && netDetectPicker
      ? netRoomPickerOpen()
      : focused?.closest("#view input,#view select,#view textarea")) ||
    (focused?.matches("#view :focus-visible") && !focusKey(focused)) ||
    $("#view [data-unsaved]")
  )
}
let refreshQueued = false,
  missedRefresh = false,
  pendingManualRefresh = null,
  retryTimer
// HTTP channels receive change events without a periodic poll. Retry one missed
// read after the interaction finishes, once the click has had a chance to run.
function retryMissedRefresh() {
  if (!missedRefresh || refreshQueued || document.hidden) return
  const token = viewToken,
    epoch = projectEpoch
  clearTimeout(retryTimer)
  retryTimer = setTimeout(() => {
    if (token === viewToken && epoch === projectEpoch && missedRefresh && !refreshQueued && !document.hidden && !busy())
      refreshCurrent()
  }, 100)
}
// A late response must not replace a control that gained focus after the
// shell saved its focus snapshot, or remove a dialog's return target.
function deferViewRefresh(revision) {
  if ((revision === null || revision === focusRevision) && !$("#modalForm") && !$("#accessDialog")) return false
  missedRefresh = true
  return true
}
let renderedProject
const routeUtilities = new Set(["settings", "settings-diagnostics", "runtime-settings", "network"])
async function display(route, manual, backgroundChannel = false) {
  if (renderedProject !== app.workspace?.project_epoch) {
    renderedProject = app.workspace?.project_epoch
    taskFilter = ""
    selectedSessionTab = "live"
    projectResets.forEach((reset) => reset())
    navButtons.forEach((el) => updateCounter(el.dataset.nav, 0))
  }
  renderShell()
  if (!hasProject() && !routeUtilities.has(route)) {
    emptyProject()
    return
  }
  const token = viewToken
  try {
    let restoreSelection
    if (taskDetailId && route === "tasks") await openTaskDetail(taskDetailId, undefined, true)
    else if (app.detail && route === "sessions")
      restoreSelection = await openDetail(app.detail, undefined, backgroundChannel)
    else await views[route]()
    document.body.dataset.viewReady = route
    return restoreSelection
  } catch (error) {
    if (app.route !== route) return
    const message = "This view could not be refreshed. Inspect Diagnostics or retry."
    if (!manual && token !== viewToken) return
    $("#view").innerHTML = unavailable(titles[route], { message })
    wireRecovery(() => renderRoute(route))
    console.error("OpenComms view failed", route, error?.name)
  }
}
function toggleNavigation(open) {
  $(".main").inert = open
  document.body.classList.toggle("nav-open", open)
  $("#navShade").hidden = !open
  $("#navToggle").setAttribute("aria-expanded", String(open))
  if (open) $("#projectBtn").focus()
}
async function renderRoute(route, returningTask) {
  if (!Object.hasOwn(views, route)) route = "overview"
  if ($("#view [data-unsaved]") && app.route !== route && typeof rememberDraft === "function") rememberDraft()
  taskDetailId = null
  boardOrigin = null
  const changedNetwork = (app.route === "network") !== (route === "network")
  app.route = route
  missedRefresh = false
  if (changedNetwork) consoleLink.configureRefresh()
  app.detail = null
  const token = ++viewToken
  delete document.body.dataset.viewReady
  toggleNavigation(false)
  const view = $("#view")
  view.innerHTML = '<div role="status" class="loading">Loading ' + esc(titles[route]) + "…</div>"
  window.scrollTo(0, 0)
  view.focus({ preventScroll: true })
  const focus = focusRevision
  await display(route, true)
  if (
    returningTask &&
    returningTask.project === projectEpoch &&
    route === "tasks" &&
    app.route === route &&
    token === viewToken &&
    focus === focusRevision &&
    document.activeElement === view
  )
    restoreBoardTask(returningTask.id)
}
// While the view is waiting for data, the operator can still scroll. Record
// movement in the original page and panes only. A new, temporarily shorter
// view must not reset the saved positions while it builds its contents.
function retainViewScroll() {
  const previous = $("#view").firstElementChild
  let scroll = window.scrollY
  const positions = new Map()
  const save = (el) => positions.set(el, [el.scrollLeft, el.scrollTop])
  qAll("#view [data-scroll]").forEach(save)
  const moved = ({ target }) => {
    if (target === document && previous?.isConnected) scroll = window.scrollY
    if (positions.has(target)) save(target)
  }
  document.addEventListener("scroll", moved, true)
  return {
    stop: () => document.removeEventListener("scroll", moved, true),
    restore() {
      const panes = qAll("#view [data-scroll]")
      for (const [el, [left, top]] of positions)
        panes.find((pane) => pane.dataset.scroll === el.dataset.scroll)?.scrollTo(left, top)
      window.scrollTo(0, scroll)
    },
  }
}
async function refreshCurrent(force = false) {
  if (force && refreshQueued) {
    // Check again must survive an older response even when polling is off.
    // Coalesce clicks and drop the request if the operator changes context.
    pendingManualRefresh = { view: viewToken, project: projectEpoch }
    return
  }
  if ((document.hidden && !force) || refreshQueued || (busy() && !force)) {
    missedRefresh = true
    return
  }
  if ($("#modalForm") || $("#accessDialog")) return
  if (!force && !prefs.refresh) {
    missedRefresh = false
    return
  }
  if (force && $("#view [data-unsaved]") && typeof rememberDraft === "function") rememberDraft()
  refreshQueued = true
  missedRefresh = false
  const route = app.route,
    detail = app.detail,
    before = viewToken
  $("#refreshBtn").classList.add("rotating")
  try {
    const caps = await loadCapabilities()
    if (!caps.ok) {
      if (force) toast(caps.message)
      return
    }
    if (!app.workspace) await loadWorkspace()
    if (app.route !== route || app.detail !== detail || before !== viewToken) return
    if (!force && busy()) {
      missedRefresh = true
      return
    }
    // A dialog that opened while the reads were in flight owns the screen: the view is not replaced under it (a review
    // bound to a row would otherwise find that row gone). The refresh is only deferred, and runs once the dialog is closed.
    if ($("#modalForm") || $("#accessDialog")) {
      missedRefresh = true
      return
    }
    const savedDetails = qAll("#view details[open]")
      .map((el) => el.id)
      .filter(Boolean)
    const restoreFocus = retainViewFocus()
    // The channel view advances its token when an automatic roster read
    // can replace the form, so a still-visible Copy button stays usable.
    const backgroundChannel = !force && route === "sessions" && !!detail
    if (!backgroundChannel) ++viewToken
    const position = retainViewScroll()
    let restoreSelection
    try {
      restoreSelection = await display(route, false, backgroundChannel)
    } finally {
      position.stop()
    }
    if (app.route === route && app.detail === detail) {
      for (const id of savedDetails) {
        const el = document.getElementById(id)
        // The roster restores its own cards from what the operator has NOW (including a close made while this refresh was
        // in flight); an earlier snapshot taken here must not overrule it. Every other details element is as before.
        if (route !== "network" && el?.tagName === "DETAILS" && !el.matches("details[data-agent]")) el.open = true
      }
      position.restore()
      restoreFocus()
      restoreSelection?.()
    }
  } finally {
    refreshQueued = false
    $("#refreshBtn").classList.remove("rotating")
    const manual = pendingManualRefresh
    pendingManualRefresh = null
    if (manual?.view === viewToken && manual.project === projectEpoch && !document.hidden && !busy()) {
      await refreshCurrent(true)
    } else retryMissedRefresh()
  }
}
const commandPalette = () => {
  if ($("#modalForm") || $("#accessDialog")) return
  toggleNavigation(false)
  const commands = navButtons.map((el) => ({ name: titles[el.dataset.nav], action: () => renderRoute(el.dataset.nav) }))
  commands.push(
    { name: "Choose project", action: openProjectModal },
    { name: "Diagnostics", action: () => renderRoute("settings-diagnostics") },
  )
  if (hasProject())
    commands.push(
      { name: "New channel", action: openNewModal },
      { name: "Unresolved deliveries", action: visitHolds },
      { name: "Team templates", action: () => renderRoute("team-templates") },
      { name: "Runtime: deploy agent", action: openRuntimeDeploy },
      { name: "Runtime: emergency stop", action: openRuntimeStop },
    )
  const choose = (item) => {
    if (!item) return
    closeModal()
    item.action()
  }
  let current = 0,
    matching = commands
  modal(
    "Go to",
    '<label class="sr-only" for="commandSearch">Find a view or command</label><input type="search" id="commandSearch" role="combobox" aria-autocomplete="list" aria-controls="commandChoices" aria-expanded="true" autocomplete="off" placeholder="Find a view or command"><div id="commandChoices" role="listbox" aria-label="Commands" class="palette"></div><span id="commandStatus" role="status"></span>',
    "Open",
    () => choose(matching[current]),
  )
  const filter = $("#commandSearch")
  const optionId = (item) => "commandOption" + commands.indexOf(item)
  const show = () => {
    const target = $("#commandChoices")
    target.innerHTML = matching
      .map(
        (item, i) =>
          '<button type="button" role="option" tabindex="-1" id="' +
          optionId(item) +
          '" aria-selected="' +
          (current === i) +
          '" data-choice="' +
          i +
          '" class="' +
          (current === i ? "selected" : "") +
          '">' +
          esc(item.name) +
          icon("arrow") +
          "</button>",
      )
      .join("")
    $("#commandStatus").textContent = matching.length ? "" : "No matching commands"
    $("#modalForm [type=submit]").disabled = !matching.length
    if (matching.length) filter.setAttribute("aria-activedescendant", optionId(matching[current]))
    else filter.removeAttribute("aria-activedescendant")
    bindAll("[data-choice]", (el) => choose(matching[Number(el.dataset.choice)]))
    target.querySelector(".selected")?.scrollIntoView({ block: "nearest" })
  }
  filter.oninput = () => {
    matching = commands.filter((item) => item.name.toLowerCase().includes(filter.value.toLowerCase()))
    current = 0
    show()
  }
  filter.onkeydown = (e) => {
    if (!["ArrowUp", "ArrowDown"].includes(e.key) || !matching.length) return
    e.preventDefault()
    current = (current + matching.length + (e.key === "ArrowDown" ? 1 : -1)) % matching.length
    show()
  }
  show()
}
navButtons.forEach((el) => (el.onclick = () => renderRoute(el.dataset.nav)))
$("#projectBtn").onclick = () => {
  toggleNavigation(false)
  openProjectModal()
}
$("#refreshBtn").onclick = () => refreshCurrent(true)
$("#quickFind").onclick = commandPalette
$("#emergencyBtn").onclick = openEmergencyModal
$("#healthBtn").onclick = () => renderRoute("settings-diagnostics")
$("#navToggle").onclick = () => toggleNavigation(true)
$("#navShade").onclick = () => {
  toggleNavigation(false)
  $("#navToggle").focus()
}
matchMedia("(max-width:820px)").addEventListener("change", () => toggleNavigation(false))
document.addEventListener("keydown", (e) => {
  if ($("#accessDialog") || ($(".app-shell").inert && !$("#modalForm"))) return
  if (e.key === "Tab" && document.body.classList.contains("nav-open")) {
    const nav = qAll("#sidebar button:enabled")
    if ((e.shiftKey && document.activeElement === nav[0]) || (!e.shiftKey && document.activeElement === nav.at(-1))) {
      e.preventDefault()
      ;(e.shiftKey ? nav.at(-1) : nav[0]).focus()
    }
  }
  if (e.key === "Escape" && document.body.classList.contains("nav-open")) {
    toggleNavigation(false)
    $("#navToggle").focus()
  }
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") {
    e.preventDefault()
    commandPalette()
  }
})
document.addEventListener("visibilitychange", () => {
  if (!document.hidden && missedRefresh) refreshCurrent()
})
document.addEventListener("focusout", retryMissedRefresh)
for (const event of ["pointerup", "pointercancel", "dragend", "keyup"])
  document.addEventListener(
    event,
    () => {
      if (app.route === "sessions" && app.detail) retryMissedRefresh()
    },
    true,
  )
`
