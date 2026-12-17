export const CONTEXT_EDIT = String.raw`
function openContextModal(prior = null, taskId = "") {
  const current = prior || {}
  const options = Object.entries(contextKinds)
    .map(
      ([k, status]) =>
        '<option value="' +
        k +
        '" ' +
        (current.kind === k ? "selected" : "") +
        ">" +
        contextLabelFor(k) +
        " · " +
        status +
        "</option>",
    )
    .join("")
  const value = (key) => esc(current[key] || "")
  const rev = prior
    ? '<p>This adds a revision of <span class="mono">' +
      esc(prior.id) +
      "</span>. The previous entry remains in history.</p>"
    : ""
  const input =
    '<div class="ctx-modal">' +
    rev +
    '<div class="ctx-pair"><label>Type and status<select name="kind" ' +
    (prior ? "disabled" : "") +
    ">" +
    options +
    "</select></label>" +
    '<label>Task scope<input name="task_id" placeholder="Project-wide when empty" list="recordTaskIds" maxlength="28" value="' +
    esc(prior ? prior.task_id : taskId) +
    '" ' +
    (prior ? "readonly" : "") +
    "></label></div>" +
    '<datalist id="recordTaskIds"></datalist><label>Title<input name="title" required maxlength="200" value="' +
    value("title") +
    '"></label>' +
    '<label id="contextTopicLabel">Decision key<input name="decision_key" maxlength="100" placeholder="Shared topic for comparing current entries" value="' +
    value("decision_key") +
    '"></label>' +
    '<label>Record<textarea name="body" required rows="5" maxlength="8000">' +
    value("body") +
    "</textarea></label>" +
    '<div class="ctx-pair"><label>Category<input name="category" maxlength="48" value="' +
    value("category") +
    '"></label>' +
    '<label>Tags · one per line<textarea rows="2" name="tags">' +
    esc((current.tags || []).join("\n")) +
    "</textarea></label></div>" +
    '<label><span id="refsLabel">References · one per line</span><textarea name="references" rows="2">' +
    esc((current.references || []).join("\n")) +
    "</textarea></label>" +
    '<details id="contextHistoryEdit" ' +
    (prior ? "open" : "") +
    "><summary>History and related records</summary>" +
    '<label>Replaces · up to 8 IDs, one per line<textarea name="supersedes" rows="2">' +
    esc(prior?.id) +
    "</textarea></label>" +
    '<label>Related · up to 16 IDs, one per line<textarea name="related_context" rows="2">' +
    esc((current.related_context || []).join("\n")) +
    "</textarea></label>" +
    "<p>Revisions keep the same type and task scope. Related records can also be project-wide.</p></details>" +
    '<p class="secondary">Records are retained in this project. Check evidence yourself. Keep secrets and private transcripts out of the record.</p></div>'
  const { form } = modal(prior ? "Add a revision" : "Record project context", input, "Record", async (fd) => {
    const kind = prior?.kind || fd.get("kind")
    const body = {
      kind,
      status: contextKinds[kind],
      title: String(fd.get("title")).trim(),
      body: String(fd.get("body")),
      references: lines(fd.get("references")),
    }
    for (const key of ["decision_key", "category", "task_id"]) {
      const field = String(fd.get(key) || "").trim()
      if (field) body[key] = field
    }
    for (const key of ["tags", "supersedes", "related_context"]) {
      const values = lines(fd.get(key))
      if (values.length) body[key] = values
    }
    if (prior && !body.supersedes?.includes(prior.id))
      return formError("Keep the original record ID in Replaces to save this revision.")
    if (kind === "finding" && !body.references.length)
      return formError("A verified finding needs at least one evidence reference.")
    const x = await postJson(contextBase, body)
    if (!x.ok) return formError(x.message)
    closeModal()
    toast(x.message)
    // Show the new record even when the previous filter excludes it.
    resetContext(body.task_id ? { task_id: body.task_id } : {})
    expandedContext.add(x.data.record.id)
    await renderContext()
  })
  const field = (key) => form.elements.namedItem(key)
  const changeKind = () => {
    const finding = field("kind").value === "finding"
    const topic = ["constraint", "decision"].includes(field("kind").value)
    $("#contextTopicLabel").hidden = !topic
    field("decision_key").disabled = !topic
    field("references").required = finding
    $("#refsLabel").textContent = finding ? "Evidence required · one reference per line" : "References · one per line"
  }
  field("kind").onchange = changeKind
  changeKind()
  if (!prior) field("task_id").onfocus = () => fillTaskIds(field("task_id"), $("#recordTaskIds"))
  field("title").focus({ preventScroll: true })
}

function handoffTask(t) {
  return (
    '<article class="handoff-item"><h3>' +
    esc(t.title) +
    '</h3><div class="ctx-meta">' +
    statusTag(t.execution_state) +
    "<span>Revision " +
    esc(t.revision) +
    "</span><span>Delivery · " +
    esc(words(t.delivery_state)) +
    "</span></div>" +
    '<p class="ctx-text">' +
    esc(t.summary) +
    "</p>" +
    (t.blocker ? '<p class="form-error-text">' + esc(t.blocker) + "</p>" : "") +
    "<p>" +
    esc(t.owner || "Unassigned") +
    " · " +
    esc(plural(t.evidence_count, "evidence item")) +
    " · " +
    esc(plural(t.artifact_count, "artifact")) +
    "</p>" +
    (t.ownership?.length ? "<p>Files · " + esc(t.ownership.join(", ")) + "</p>" : "") +
    (t.review ? "<p>Review · " + esc(words(t.review.outcome)) + " · " + esc(t.review.summary) + "</p>" : "") +
    taskRef(t.task_id, "Open task") +
    "</article>"
  )
}
async function openContextHandoff(filters) {
  const { form } = modal("Compact handoff", '<p role="status">Reading project records…</p>', "", null)
  const r = await api(contextBase + "/handoff?" + contextParams(filters, true))
  if (!form.isConnected) return
  if (!r.ok) return modal("Compact handoff", '<p role="alert">' + esc(r.message) + "</p>", "", null)
  const data = r.data,
    tasks = [...(data.selected_task ? [data.selected_task] : []), ...(data.active_tasks || [])]
  const humanScope =
    Object.entries(filters)
      .filter(([, v]) => v)
      .map(([k, v]) =>
        k === "include_history"
          ? "Includes history"
          : (k === "task_id" ? "Task ID" : k === "id" ? "Record ID" : contextLabelFor(words(k))) + " · " + v,
      )
      .join(" / ") || "Current project records"
  const bundle = JSON.stringify({ filters, ...data }, null, 2)
  modal(
    "Compact handoff",
    '<p class="ctx-notice">' +
      esc(data.notice) +
      "</p><p>" +
      esc(humanScope) +
      "</p>" +
      "<p>Excerpts from " +
      esc(plural(tasks.length, "task")) +
      " and " +
      esc(plural(data.context.length, "record")) +
      ". " +
      (data.omitted_tasks || data.omitted_records
        ? "Omitted " +
          esc(plural(data.omitted_tasks, "task")) +
          " and " +
          esc(plural(data.omitted_records, "record")) +
          ". "
        : "") +
      "Open the originals for complete evidence.</p>" +
      '<button type="button" id="copyHandoff">Copy handoff JSON</button>' +
      '<div id="handoffDigest">' +
      tasks.map(handoffTask).join("") +
      data.context
        .map(
          (entry) =>
            '<article class="handoff-item"><h3>' +
            esc(entry.title) +
            '</h3><p class="secondary">' +
            esc(entry.kind) +
            " · " +
            esc(entry.status) +
            (entry.historical ? " · superseded" : "") +
            "</p>" +
            (entry.possible_conflicts_total
              ? "<p>Possible conflicts · " + esc(entry.possible_conflicts_total) + "</p>"
              : "") +
            '<p class="ctx-text">' +
            esc(entry.summary) +
            "</p>" +
            contextLinks("Record", [entry.id]) +
            "</article>",
        )
        .join("") +
      '</div><details class="handoff-data"><summary>Inspect JSON before sharing</summary><pre class="context">' +
      esc(bundle) +
      "</pre></details>",
    "",
    null,
  )
  $("#copyHandoff").onclick = () => copyText(bundle, "Handoff copied")
  bindAll("#handoffDigest [data-task-ref]", (el) => {
    closeModal()
    openTaskFromAnywhere(el.dataset.taskRef)
  })
  bindAll("#handoffDigest [data-context-ref]", (el) => {
    closeModal()
    contextNavigate({ id: el.dataset.contextRef, include_history: true })
  })
}
`
