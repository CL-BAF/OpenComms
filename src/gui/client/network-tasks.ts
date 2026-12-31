/** Network coordination uses the operator API. Nothing here sends as a worker or runs a task. */
export const NETWORK_TASKS = String.raw`
const netTaskFilters = [
  ["all", "All"],
  ["open", "Open"],
  ["decisions", "Needs decision"],
  ["blocked", "Blocked"],
]
let netTaskFilter = "all"
const netTaskPages = netPageReader(
  "tasks",
  (data, scope) => {
    const summary = data.summary
    return (
      summary &&
      ["total", "open", "decisions", "blocked", "accepted", "cancelled"].every(
        (k) => Number.isSafeInteger(summary[k]) && summary[k] >= 0,
      ) &&
      summary.total === summary.open + summary.accepted + summary.cancelled &&
      summary.total >= data.items.length &&
      data.items.every(
        (t) =>
          networkTaskLabel(t.status) !== "Unknown" &&
          taskIncluded(t.status, scope) &&
          Number.isSafeInteger(t.revision) &&
          t.revision > 0 &&
          Number.isSafeInteger(t.reports_omitted) &&
          t.reports_omitted >= 0 &&
          Number.isInteger(t.progress) &&
          t.progress >= 0 &&
          t.progress <= 100 &&
          typeof t.master === "string" &&
          typeof t.owner === "string" &&
          networkBody(t.objective, netFrame) !== null &&
          Array.isArray(t.reports) &&
          networkValidReports(t, networkReportCount(t)) &&
          t.reports.length <= 8 &&
          t.reports_omitted + t.reports.length === networkReportCount(t) &&
          t.reports.every((r) => networkBody(r?.text, netFrame) !== null),
      )
    )
  },
  () => netTaskFilter,
)

function netCoordinator(s, c) {
  const capacity = networkTaskCapacity(s, c.master)
  const choose = networkTaskGuide("appoint", s, c.name)
  const { note, section } = networkTaskAccess(s, c)
  return (
    '<article class="net-card net-coordinator"><div class="net-heading"><div><h3>Coordinator</h3>' +
    (c.master ? "<code>" + esc(c.master) + "</code>" : "<p>No coordinator selected</p>") +
    '</div><div class="net-controls">' +
    (choose
      ? netButton("appoint", c.master ? "Change" : "Choose coordinator", "team", c.master ? "small" : "primary")
      : "") +
    (c.master ? netButton("clear-master", "Remove", "", "small danger") : "") +
    (section === "agents"
      ? '<button type="button" class="small" data-net-tab="agents">Review agents</button>'
      : section === "nodes"
        ? '<button type="button" class="small" data-net-tab="nodes">Check nodes</button>'
        : section === "channels"
          ? '<button type="button" class="small" id="netOpenMembership">Manage members</button>'
          : "") +
    '</div></div><p class="net-footnote">' +
    esc(note) +
    "</p>" +
    (capacity ? netHint(capacity, "attention") : "") +
    "</article>"
  )
}
function netTaskStats(summary) {
  return (
    '<div class="net-heading net-section"><h3>Assignments on this node</h3><p id="netTaskTotals">' +
    esc(summary.accepted + " accepted · " + summary.cancelled + " cancelled") +
    "</p></div>" +
    '<div class="net-controls net-task-filters" role="group" aria-label="Filter tasks">' +
    netTaskFilters
      .map(
        ([key, label]) =>
          '<button type="button" class="small" id="netFilter-' +
          key +
          '" data-net-filter="' +
          key +
          '" aria-pressed="' +
          (key === netTaskFilter) +
          '">' +
          label +
          " <span>" +
          esc(summary[key === "all" ? "total" : key]) +
          "</span></button>",
      )
      .join("") +
    "</div>"
  )
}
function netTaskCard(s, c, t) {
  const { hidden, notice, corrected } = networkTaskReview(t, netPeerReview)
  const decide =
    networkTaskGuide("approve-task", s, c.name, t, hidden) || networkTaskGuide("accept-task", s, c.name, t, hidden)
  const cancel = networkTaskGuide("cancel-task", s, c.name, t, hidden)
  const needs = taskIncluded(t.status, "decisions")
  const tag = needs
    ? "warn"
    : t.status === "accepted"
      ? "good"
      : t.status === "blocked"
        ? "bad"
        : t.status === "cancelled"
          ? "dim"
          : "info"
  const reports = t.reports.slice().reverse()
  const progress = t.progress + "%"
  const report = (r) =>
    netPeerText(
      r.text,
      (r.correction ? "Correction" : "Report") +
        " · " +
        r.progress +
        "%" +
        (r.blocked ? " · Blocked" : "") +
        " · " +
        stamp(r.at),
    )
  return (
    '<article class="net-task" id="netTask-' +
    esc(t.id) +
    '"><div class="net-heading"><h3>' +
    netPerson(s, t.master) +
    " <span>→</span> " +
    netPerson(s, t.owner) +
    "</h3><time>" +
    esc(stamp(t.updated)) +
    "</time></div>" +
    '<div class="net-label">' +
    netTag(networkTaskLabel(t.status), tag) +
    (t.sensitive ? netTag("Sensitive") : "") +
    '<progress aria-label="Reported progress" value="' +
    esc(t.progress) +
    '" max="100"></progress><span>' +
    esc(progress) +
    "</span></div>" +
    (notice ? netHint(notice, "attention") : "") +
    (t.reports_omitted
      ? netHint("Earlier reports omitted · " + t.reports_omitted + ". Only the last eight remain.", "attention")
      : "") +
    netPeerText(t.objective, "Objective") +
    (reports.length ? report(reports[0]) : "") +
    '<details id="netEvidence-' +
    esc(t.id) +
    '"><summary id="netTaskDetails-' +
    esc(t.id) +
    '">Task details' +
    (reports.length > 1 ? " and earlier reports" : "") +
    "</summary>" +
    netRow("Task ID", t.id) +
    netRow("Coordinator", t.master) +
    netRow("Owner", t.owner) +
    netRow("Created", stamp(t.created)) +
    netRow("Revision", t.revision) +
    (t.approved !== null ? netRow("Approved", stamp(t.approved)) : "") +
    (t.accepted !== null ? netRow("Accepted", stamp(t.accepted)) : "") +
    (reports.length === 8 ? "<p>Only the latest eight reports are retained.</p>" : "") +
    reports.slice(1).map(report).join("") +
    "</details>" +
    (needs && !hidden && !decide && !s.paused
      ? netHint("Review both writers’ credentials, channel access and assignment details before deciding.", "attention")
      : "") +
    (decide || cancel
      ? '<div class="net-controls">' +
        (decide
          ? netButton(
              decide.fixed.decision === "approve" ? "approve-task" : "accept-task",
              decide.fixed.decision === "approve"
                ? "Review assignment"
                : corrected
                  ? "Review correction"
                  : "Review work",
              "check",
              "primary small",
              t.id,
            )
          : "") +
        (cancel ? netButton("cancel-task", "Cancel task", "", "small danger", t.id) : "") +
        "</div>"
      : "") +
    "</article>"
  )
}
netPanels.set("tasks", {
  title: "Tasks",
  count: (s) => s.tasks?.decisions,
  read: netTaskPages.read,
  reset() {
    netTaskFilter = "all"
    netTaskPages.reset()
  },
  guide(action, s, target, page) {
    const c = netSelectedRoom(s)
    if (!c || page?.channel !== c.name || !page.data) return null
    const task = page.data.items.find((t) => t.id === target)
    return networkTaskGuide(action, s, c.name, task, task && networkTaskReview(task, netPeerReview).hidden)
  },
  render(s, page) {
    const c = netSelectedRoom(s)
    const header =
      '<div class="net-heading net-section"><div><h2>Channel tasks</h2><p>Choose a master agent to coordinate work. Assignments give no access to projects, commands or credentials.</p></div></div>'
    if (!c) return header + netNoRoom()
    const label = (room) => {
      const n = s.tasks?.channels?.find((r) => r.channel === room.name)?.decisions
      return room.name + (n ? " · " + plural(n, "decision") : "")
    }
    const data = page.data
    const other = s.tasks?.channels?.filter((r) => r.channel !== c.name && r.decisions > 0).length
    const notice = other
      ? '<p class="net-footnote">' +
        esc(
          plural(other, "other channel") + (other === 1 ? " needs" : " need") + " a decision. Choose a channel above.",
        ) +
        "</p>"
      : ""
    const paused = s.paused
      ? netHint(
          "Network paused. You can still cancel tasks. Resume to approve assignments or accept work.",
          "attention",
        )
      : ""
    const remote = c.master && !c.master.endsWith("@" + s.node)
    const empty = remote
      ? "Review on the other node"
      : netTaskFilter === "all"
        ? "No assignments recorded here"
        : "No tasks match this filter"
    const intro = remote
      ? "Open Network → Tasks on the coordinator’s node to review current assignments."
      : netTaskFilter === "all"
        ? "Tasks appear here when a coordinator on this node delegates work."
        : "Change the filter to view other assignments."
    const list = !data
      ? ""
      : netCoordinator(s, c) +
        paused +
        netTaskStats(data.summary) +
        (data.items.length
          ? '<div class="net-list net-records">' + data.items.map((t) => netTaskCard(s, c, t)).join("") + "</div>"
          : '<div class="net-empty">' + icon("tasks") + "<h3>" + empty + "</h3><p>" + intro + "</p></div>")
    return header + netRoomChooser(s, c, notice + list + netTaskPages.controls(page), label)
  },
  bind(s, page, root) {
    netTaskPages.bind(s, page)
    bindAll(
      "[data-net-filter]",
      async (el) => {
        const scope = el.dataset.netFilter
        if (!netTaskFilters.some(([key]) => key === scope) || scope === netTaskFilter) return
        netTaskFilter = scope
        netTaskPages.reset()
        await netGo("tasks")
        if (app.route === "network" && netTab === "tasks" && document.activeElement === $("#view"))
          $("#netFilter-" + scope)?.focus()
      },
      root,
    )
  },
})
for (const method of ["channels.master", "tasks.decide"])
  netResults.set(method, {
    valid: (data, s, p) => networkTaskReceipt(method, data, p),
    message: (data, p) =>
      method === "channels.master"
        ? (data.master ? "Coordinator saved" : "Coordinator removed") +
          (data.cancelled === undefined ? "" : " · " + data.cancelled + " cancelled")
        : p.decision === "approve"
          ? "Assignment approved"
          : p.decision === "accept"
            ? "Work accepted"
            : "Task cancelled",
    beforeRefresh: () => "tasks",
  })
`
