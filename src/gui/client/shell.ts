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
  const title = titles[route] || titles.overview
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
  stop.hidden = !hasProject()
  stop.classList.toggle("resuming", stopped)
  const text = stopped ? "Resume coordination" : "Stop coordination"
  stop.setAttribute("aria-label", text)
  stop.innerHTML = icon(stopped ? "play" : "pause") + "<span>" + text + "</span>"
  const banner = $("#emergencyStatus")
  banner.hidden = !stopped || !hasProject()
  banner.innerHTML = stopped
    ? icon("pause") +
      "<div><strong>Coordination paused</strong> Delivery and scheduling are suspended. Existing host sessions may still be running.</div>"
    : ""
}
async function loadWorkspace() {
  const epoch = projectEpoch,
    read = ++workspaceRead
  const r = await api("/api/workspace")
  if (epoch !== projectEpoch || read !== workspaceRead) return r
  if (r.ok) app.workspace = r.data
  renderShell()
  return r
}
function emptyProject() {
  $("#view").innerHTML =
    '<div class="start"><div class="start-emblem">' +
    icon("context") +
    '</div><div class="eyebrow">OpenComms workspace</div><h2>Choose a project</h2><p>Open an existing coding folder to see its channels, tasks and agent connections. Each project keeps its own history.</p><button class="primary" id="chooseProject">' +
    icon("context") +
    "Choose Project</button></div>"
  $("#chooseProject").onclick = openProjectModal
}
function busy() {
  return !!(
    $("#modalForm") ||
    $("#accessDialog") ||
    pendingWrites.size ||
    document.activeElement?.closest("#view input,#view select,#view textarea") ||
    $("#view [data-unsaved]")
  )
}
let refreshQueued = false,
  missedRefresh = false
let renderedProject
const routeUtilities = new Set(["settings", "settings-diagnostics"])
async function display(route, manual) {
  if (renderedProject !== app.workspace?.project_epoch) {
    renderedProject = app.workspace?.project_epoch
    activityRows = []
    activityCursor = 0
    contextQuery = ""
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
    if (taskDetailId && route === "tasks") await openTaskDetail(taskDetailId)
    else if (app.detail && route === "sessions") await openDetail(app.detail)
    else await views[route]()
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
async function renderRoute(route) {
  if (!Object.hasOwn(views, route)) route = "overview"
  if ($("#view [data-unsaved]") && app.route !== route && typeof rememberDraft === "function") rememberDraft()
  taskDetailId = null
  app.route = route
  app.detail = null
  ++viewToken
  toggleNavigation(false)
  const view = $("#view")
  view.innerHTML = '<div role="status" class="loading">Loading ' + esc(titles[route]) + "…</div>"
  window.scrollTo(0, 0)
  view.focus({ preventScroll: true })
  await display(route, true)
}
async function refreshCurrent(force = false) {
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
  const scroll = window.scrollY,
    route = app.route,
    detail = app.detail,
    before = viewToken
  const focus = document.activeElement
  const focusId = focus?.id
  const savedDetails = qAll("#view details[open]")
    .map((el) => el.id)
    .filter(Boolean)
  const positions = qAll("#view [data-scroll]").map((el) => [el.dataset.scroll, el.scrollLeft, el.scrollTop])
  $("#refreshBtn").classList.add("rotating")
  try {
    const caps = await loadCapabilities()
    if (!caps.ok) {
      if (force) toast(caps.message)
      return
    }
    if (!app.workspace) await loadWorkspace()
    if (app.route !== route || app.detail !== detail || before !== viewToken || (busy() && !force)) return
    ++viewToken
    await display(route, false)
    if (app.route === route && app.detail === detail) {
      for (const id of savedDetails) {
        const el = document.getElementById(id)
        if (el?.tagName === "DETAILS") el.open = true
      }
      for (const [id, left, top] of positions)
        qAll("#view [data-scroll]")
          .find((el) => el.dataset.scroll === id)
          ?.scrollTo(left, top)
      window.scrollTo(0, scroll)
      if (focusId && !focus?.isConnected && document.activeElement === document.body)
        document.getElementById(focusId)?.focus({ preventScroll: true })
    }
  } finally {
    refreshQueued = false
    $("#refreshBtn").classList.remove("rotating")
    if (missedRefresh && !busy() && !document.hidden)
      setTimeout(() => {
        if (missedRefresh) refreshCurrent()
      }, 120)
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
      { name: "Team templates", action: () => renderRoute("team-templates") },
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
    '<label class="sr-only" for="commandSearch">Find a view or command</label><input type="search" id="commandSearch" autocomplete="off" placeholder="Find a view or command"><div id="commandChoices" class="palette"></div>',
    "Open",
    () => choose(matching[current]),
  )
  const filter = $("#commandSearch")
  const show = () => {
    const target = $("#commandChoices")
    target.innerHTML =
      matching
        .map(
          (item, i) =>
            '<button type="button" data-choice="' +
            i +
            '" class="' +
            (current === i ? "selected" : "") +
            '">' +
            esc(item.name) +
            icon("arrow") +
            "</button>",
        )
        .join("") || '<span role="status">No matching commands</span>'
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
document.addEventListener("focusout", () => {
  if (missedRefresh)
    setTimeout(() => {
      if (!busy() && missedRefresh && !document.hidden) refreshCurrent()
    }, 100)
})
`
