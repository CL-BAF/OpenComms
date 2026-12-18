/** Project history is append-only. Render all recorded text and references as inert data. */
export const CONTEXT = String.raw`
const contextKinds = {
  proposal: "proposed",
  decision: "accepted",
  constraint: "accepted",
  finding: "verified",
  question: "open",
  rejected: "rejected",
}
const contextLabelFor = (v) => v.charAt(0).toUpperCase() + v.slice(1)
const contextBase = "/api/orchestrator/context"
let contextFilters = {},
  contextPages = [0],
  contextRead = 0,
  contextAdvanced = false,
  contextDraft = null
const expandedContext = new Set()
const resetContext = (filters = {}) => {
  contextFilters = filters
  contextDraft = null
  contextPages = [0]
  contextAdvanced = false
  expandedContext.clear()
  contextRead++
}
projectResets.add(() => resetContext())
function openTaskContext(id) {
  resetContext({ task_id: id })
  renderRoute("context")
}
function contextParams(filters, compact = false) {
  const params = new URLSearchParams()
  for (const [k, v] of Object.entries(filters)) if (v) params.set(k, v)
  params.set("include_history", String(!!filters.include_history))
  params.set("limit", compact ? "12" : "15")
  if (!compact) params.set("offset", String(contextPages.at(-1)))
  return params
}
function contextFilterBar(filters) {
  const options = (choices, key) =>
    choices
      .map(
        (c) =>
          '<option value="' +
          c +
          '" ' +
          (c === filters[key] ? "selected" : "") +
          ">" +
          contextLabelFor(c) +
          "</option>",
      )
      .join("")
  const input = (name, title, max, extra = "") =>
    "<label>" +
    title +
    '<input name="' +
    name +
    '" maxlength="' +
    max +
    '" value="' +
    esc(filters[name]) +
    '" ' +
    extra +
    "></label>"
  const advanced = ["task_id", "id", "category", "tag", "decision_key", "status"]
    .filter((k) => filters[k])
    .map((k) =>
      k === "task_id" ? "Task scope" : k === "id" ? "Record ID" : contextLabelFor(words(k)) + " · " + filters[k],
    )
    .join(" / ")
  return (
    '<form id="contextSearch" role="search"' +
    (contextDraft ? ' data-unsaved="true"' : "") +
    ">" +
    '<div class="ctx-search">' +
    input("query", "Search records", 200, 'placeholder="Title, body, tag or reference" type="search"') +
    '<label>Record type<select name="kind"><option value="">All types</option>' +
    options(Object.keys(contextKinds), "kind") +
    "</select></label>" +
    '<label class="ctx-check"><input type="checkbox" name="include_history" ' +
    (filters.include_history ? "checked" : "") +
    "> Include history</label>" +
    '<button type="submit">' +
    icon("search") +
    'Search</button><button type="button" class="ghost" id="contextReset">Reset</button></div>' +
    '<details id="contextAdvanced" ' +
    (contextAdvanced ? "open" : "") +
    "><summary>Filters" +
    (advanced ? " · " + esc(advanced) : "") +
    "</summary>" +
    '<div class="ctx-controls">' +
    input("task_id", "Task ID", 28, 'placeholder="tsk_…" list="contextTaskIds"') +
    input("category", "Category", 48) +
    input("tag", "Tag", 32) +
    input("decision_key", "Decision key", 100) +
    input("id", "Record ID", 28, 'placeholder="ctx_…"') +
    '<label>Status<select name="status"><option value="">Any status</option>' +
    options([...new Set(Object.values(contextKinds))], "status") +
    "</select></label></div></details>" +
    '<datalist id="contextTaskIds"></datalist></form>'
  )
}
function contextLinks(title, ids, total) {
  if (!ids?.length) return ""
  return (
    '<div class="ctx-links"><span class="secondary">' +
    esc(title) +
    "</span>" +
    ids
      .map(
        (id) => '<button type="button" class="link mono" data-context-ref="' + esc(id) + '">' + esc(id) + "</button>",
      )
      .join("") +
    (total > ids.length ? '<span class="secondary">' + (total - ids.length) + " more</span>" : "") +
    "</div>"
  )
}
function contextRecord(r) {
  const prior = r.historical
  const conflict = r.possible_conflicts_total
  const state = prior ? "" : { verified: "verified_complete", accepted: "running", rejected: "failed" }[r.status] || ""
  const type = contextLabelFor(r.kind)
  const recordStatus = prior ? "Superseded" : contextLabelFor(r.status)
  const excerpt = (r.body || r.summary || "").slice(0, 220)
  const labels = (r.tags || [])
    .map((t) => '<button type="button" class="ctx-tag" data-filter-tag="' + esc(t) + '">' + esc(t) + "</button>")
    .join("")
  const detail = expandedContext.has(r.id) || contextFilters.id === r.id
  return (
    '<article class="ctx-record' +
    (prior ? " ctx-prior" : "") +
    '" data-context-id="' +
    esc(r.id) +
    '">' +
    '<div class="ctx-type"><strong>' +
    esc(type) +
    "</strong>" +
    statusTag(state, recordStatus) +
    "</div>" +
    '<div class="ctx-copy"><h3>' +
    esc(r.title) +
    '</h3><div class="ctx-meta">' +
    (r.task_id ? taskRef(r.task_id) : "<span>Project</span>") +
    (r.category
      ? '<button type="button" class="link" data-context-category="' +
        esc(r.category) +
        '">' +
        esc(r.category) +
        "</button>"
      : "") +
    (r.decision_key
      ? '<button type="button" class="link" data-context-topic="' +
        esc(r.decision_key) +
        '" title="Find current entries with this decision key">' +
        esc(r.decision_key) +
        "</button>"
      : "") +
    labels +
    "</div>" +
    (conflict
      ? '<div class="ctx-conflict">' +
        icon("warn") +
        "<div><strong>Possible conflict</strong> · Other current records for this topic use different wording." +
        contextLinks("Compare", r.possible_conflicts, conflict) +
        "</div></div>"
      : "") +
    '<details data-context-entry="' +
    esc(r.id) +
    '" ' +
    (detail ? "open" : "") +
    '><summary><span class="ctx-excerpt">' +
    esc(excerpt) +
    (excerpt.length < (r.body || "").length ? "…" : "") +
    '</span><span class="ctx-hide">Hide details</span></summary>' +
    '<p class="ctx-text">' +
    esc(r.body ?? r.summary) +
    '</p><p class="ctx-key mono">' +
    esc(r.id) +
    "</p>" +
    (r.references.length
      ? '<h4>Evidence and references</h4><ul class="ctx-refs">' +
        r.references.map((v) => "<li>" + esc(v) + "</li>").join("") +
        "</ul>"
      : "") +
    (r.truncated
      ? '<p class="secondary">Some references are shortened. ' +
        displayCount(r.omitted_references) +
        " omitted. Check the original record.</p>"
      : "") +
    contextLinks("Related", r.related_context) +
    contextLinks("Replaces", r.supersedes) +
    contextLinks("Replaced by", r.superseded_by, r.superseded_by_total) +
    '<div class="ctx-links"><button type="button" data-copy-context="' +
    esc(r.id) +
    '">Copy record ID</button>' +
    (!prior && !r.truncated
      ? '<button type="button" data-revise-context="' + esc(r.id) + '">Add revision</button>'
      : "") +
    "</div></details></div>" +
    '<time class="secondary">' +
    esc(stamp(r.created_at)) +
    "</time></article>"
  )
}
async function fillTaskIds(input, list) {
  if (list.childElementCount || list.dataset.loading) return
  list.dataset.loading = "1"
  const index = await readTaskIndex()
  if (!input.isConnected || !list.isConnected) return
  delete list.dataset.loading
  if (!index.ok) return
  list.innerHTML = index.data.tasks
    .map((t) => '<option value="' + esc(t.task_id) + '">' + esc(t.title) + "</option>")
    .join("")
}
function contextFormFilters(form) {
  const entries = Object.fromEntries(new FormData(form))
  return Object.fromEntries(
    Object.entries(entries)
      .map(([key, value]) => [key, key === "include_history" ? true : String(value).trim()])
      .filter(([, value]) => !!value),
  )
}
function contextNavigate(filters) {
  resetContext(filters)
  $("#contextSearch")?.removeAttribute("data-unsaved")
  renderContext().then(() => $("#view")?.focus({ preventScroll: true }))
}
async function renderContext() {
  const token = viewToken,
    read = ++contextRead
  const x = await api(contextBase + "?" + contextParams(contextFilters))
  if (token !== viewToken || read !== contextRead || app.route !== "context") return
  if ($("#modalForm")) return
  const data = x.ok ? x.data : null
  const records = data?.records || []
  const total = data?.total || 0
  const offset = data?.offset || 0
  const showRange = total && records.length
  const range = showRange ? offset + 1 + "–" + (offset + records.length) + " of " + total : plural(total, "record")
  const list = records.map(contextRecord).join("")
  const view = $("#view")
  view.innerHTML =
    '<div class="toolbar"><div><h2>Project context</h2><p>Decisions, findings and questions recorded for this project.</p></div><div class="ctx-links"><button id="handoffContext">Compact handoff</button><button id="addContext" class="primary">' +
    icon("add") +
    "Add record</button></div></div>" +
    contextFilterBar(contextDraft || contextFilters) +
    (!data
      ? unavailable("Project context", x)
      : '<div class="ctx-results"><strong>' +
        esc(range) +
        "</strong>" +
        (data.conflicting_records_total
          ? statusTag("blocked", data.conflicting_records_total + " with possible conflicts")
          : "") +
        '<div class="ctx-page"><button type="button" id="contextPrevious" ' +
        (contextPages.length > 1 ? "" : "disabled") +
        '>Previous</button><button type="button" id="contextNext" ' +
        (data.next_offset != null ? "" : "disabled") +
        ">Next</button></div></div>" +
        '<p class="ctx-notice">' +
        icon("context") +
        esc(data.notice) +
        "</p>" +
        (contextFilters.task_id
          ? '<div class="ctx-links">Task scope ' + taskRef(contextFilters.task_id) + "</div>"
          : "") +
        '<div class="ctx-log">' +
        (list ||
          '<div class="empty">' +
            (Object.keys(contextFilters).length
              ? "No matching records. Try different filters or include history."
              : "No records yet. Add a question, proposal or decision to start the project history.") +
            "</div>") +
        "</div>")
  const form = $("#contextSearch")
  const task = form.elements.namedItem("task_id")
  task.onfocus = () => fillTaskIds(task, $("#contextTaskIds"))
  $("#contextAdvanced").ontoggle = (e) => {
    if (e.target.isConnected) contextAdvanced = e.target.open
  }
  form.oninput = () => {
    contextRead++
    contextDraft = contextFormFilters(form)
    form.dataset.unsaved = "true"
  }
  form.onsubmit = (e) => {
    e.preventDefault()
    contextNavigate(contextFormFilters(form))
  }
  $("#contextReset").onclick = () => contextNavigate({})
  $("#addContext").onclick = () => openContextModal(null, contextFormFilters(form).task_id)
  $("#handoffContext").onclick = () => openContextHandoff(contextFormFilters(form))
  if (!data) return wireRecovery(() => renderContext())
  $("#contextPrevious").onclick = () => {
    if (contextPages.length > 1) {
      contextPages.pop()
      renderContext()
    }
  }
  $("#contextNext").onclick = () => {
    if (data.next_offset != null) {
      contextPages.push(data.next_offset)
      renderContext()
    }
  }
  wireTaskRefs(view)
  bindAll("[data-context-ref]", (el) => contextNavigate({ id: el.dataset.contextRef, include_history: true }), view)
  bindAll("[data-copy-context]", (el) => copyText(el.dataset.copyContext, "Record ID copied"), view)
  bindAll(
    "[data-revise-context]",
    (el) => openContextModal(records.find((r) => r.id === el.dataset.reviseContext)),
    view,
  )
  bindAll(
    "[data-filter-tag]",
    (el) => contextNavigate({ tag: el.dataset.filterTag, task_id: contextFilters.task_id }),
    view,
  )
  bindAll(
    "[data-context-topic]",
    (el) => contextNavigate({ decision_key: el.dataset.contextTopic, task_id: contextFilters.task_id }),
    view,
  )
  bindAll(
    "[data-context-category]",
    (el) => contextNavigate({ category: el.dataset.contextCategory, task_id: contextFilters.task_id }),
    view,
  )
  for (const details of qAll("[data-context-entry]", view))
    details.ontoggle = () => {
      if (details.isConnected)
        details.open
          ? expandedContext.add(details.dataset.contextEntry)
          : expandedContext.delete(details.dataset.contextEntry)
    }
}
`
