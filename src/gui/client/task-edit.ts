/** Review outcomes are independent of delivery. Keep every existing evidence row, including supplemental and failing checks. */
export const TASK_EDIT = String.raw`
function evidenceEditor(criterion, evidence, i, locked = false) {
  const e = evidence || { kind: "check", reference: "", summary: "", passed: false }
  return (
    '<fieldset class="proof"><legend>' +
    esc(criterion) +
    (locked ? " · Masked evidence (read-only)" : "") +
    "</legend>" +
    '<label class="field">Evidence type<select name="kind_' +
    i +
    '">' +
    [
      ["check", "Check result"],
      ["behavior", "Behavior observation"],
      ["review", "Review"],
      ["artifact", "Artifact only"],
    ]
      .map(
        ([key, name]) => '<option value="' + key + '" ' + (key === e.kind ? "selected" : "") + ">" + name + "</option>",
      )
      .join("") +
    "</select></label>" +
    '<label class="field">Reference<textarea name="reference_' +
    i +
    '" rows="2" maxlength="4000" placeholder="Test command, log or artifact"></textarea></label>' +
    '<label class="field">What the evidence demonstrates<textarea name="summary_' +
    i +
    '" maxlength="4000"></textarea></label>' +
    '<label class="check"><input type="checkbox" name="passed_' +
    i +
    '" ' +
    (e.passed ? "checked" : "") +
    "> This check passed</label></fieldset>"
  )
}
function openTaskTransition(t, options, reviewLimit) {
  if (!options?.length) return toast("No transition is available. Refresh the current task.")
  const choices = {
    assigned: "Mark assigned",
    running: t.execution_state === "review" ? "Request changes" : "Start or resume work",
    blocked: "Mark blocked",
    failed: "Record failure",
    cancelled: "Cancel task",
    review: "Request review",
    verified_complete: "Accept verified completion",
  }
  // The backend preserves the original for an unchanged masked record at
  // its existing index. Never submit a reconstruction of a partial preview.
  const masked = (s) => typeof s === "string" && s.includes("[REDACTED]")
  const fields = t.evidence.map((e) => ({
    criterion: e.criterion,
    evidence: e,
    locked: [e.criterion, e.reference, e.summary].some(masked),
  }))
  let addable = t.acceptance_criteria.filter((criterion) => !masked(criterion))
  for (const criterion of addable) if (!fields.some((f) => f.criterion === criterion)) fields.push({ criterion })
  // One per line is reversible only for simple lists. Give each existing
  // multiline or padded record its own control so editing a sibling is safe.
  const maxFields = 128 + fields.length - t.evidence.length
  const lists = { criteria: t.acceptance_criteria, artifacts: t.artifacts }
  const separate = (items) => items.some((s) => masked(s) || s !== s.trim() || /[\r\n]/.test(s))
  const listEditor = (key, title) => {
    const items = lists[key]
    const row = (name, label) => '<label class="field">' + label + '<textarea name="' + name + '"></textarea></label>'
    if (!separate(items)) return row(key, title + " (one per line)")
    return (
      "<p>" +
      title +
      (items.some(masked)
        ? ". Keep masked entries in their original positions.</p>"
        : ". Clear an entry to remove it.</p>") +
      items.map((_, i) => row(key + "_" + i, title + " " + (i + 1))).join("") +
      row(key, "Additional " + title.toLowerCase() + " (one per line)")
    )
  }
  const protectedData =
    fields.some((f) => f.locked) || masked(t.blocker) || Object.values(lists).some((items) => items.some(masked))
  const editingReview = t.execution_state === "review"
  const lastReview = editingReview && !!reviewLimit
  const h =
    "<p>" +
    esc(t.title) +
    " · Revision " +
    t.revision +
    "</p>" +
    (reviewLimit ? '<p class="notice warning">' + esc(reviewLimit) + "</p>" : "") +
    (protectedData
      ? '<p class="field-help">Masked records are read-only. Inspect their original evidence separately before deciding. Edit only the intended unmasked entries.</p>'
      : "") +
    '<label class="field">Next execution state<select id="nextState" name="state">' +
    options.map((s) => '<option value="' + esc(s) + '">' + esc(choices[s]) + "</option>").join("") +
    "</select></label>" +
    '<label id="blockerField" class="field">Blocker and recovery<textarea name="blocker" maxlength="4000"></textarea></label>' +
    '<details class="form-extra"><summary>Acceptance criteria</summary>' +
    listEditor("criteria", "Acceptance criteria") +
    '<p class="field-help">To change the scope, update the criteria before requesting a new review.</p></details>' +
    '<h3>Evidence</h3><p class="field-help">A passing check, behavior observation or review is required for every criterion. An artifact alone is insufficient.</p>' +
    '<div id="proofs">' +
    fields.map((p, i) => evidenceEditor(p.criterion, p.evidence, i, p.locked)).join("") +
    "</div>" +
    '<div class="inline-fields"><label class="field">Criterion<select id="moreCriterion"></select></label><button id="moreProof" class="small" type="button">Add evidence</button></div>' +
    '<p class="field-help" id="proofHelp"></p>' +
    listEditor("artifacts", "Artifact references") +
    (editingReview
      ? '<div id="reviewFields"><h3>Independent review</h3><p class="field-help">Record the actual reviewer and their findings. The operator decides whether to accept the work.</p><label class="field">Reviewer<input name="reviewer" maxlength="200"></label><label class="field">Feedback<textarea name="review_summary" maxlength="4000"></textarea></label></div>'
      : "") +
    '<label class="check" id="decisionField"><input type="checkbox" id="operatorDecision"><span></span></label><p class="form-error" role="alert"></p>'
  const normalized = new Map()
  const originalValue = (name, current) => {
    const original = normalized.get(name)
    return original?.display === current ? original.raw : current
  }
  const readList = (key, value) => {
    const items = lists[key]
    const added = lines(value(key))
    if (!separate(items)) return added
    const retained = []
    for (const [i, original] of items.entries()) {
      if (masked(original) && retained.length !== i) return null
      const item = masked(original) ? original : value(key + "_" + i)
      if (item.trim()) retained.push(item)
    }
    return retained.concat(added)
  }

  const { form } = modal("Update task", h, "Record outcome", async (fd) => {
    const value = (name) => originalValue(name, String(fd.get(name) ?? ""))
    const state = String(fd.get("state")),
      final = state === "verified_complete"
    const body = { state, actor_id: "operator", expected_revision: t.revision }
    if (["blocked", "failed"].includes(state)) body.blocker = masked(t.blocker) ? t.blocker : value("blocker")
    const criteria = readList("criteria", value),
      artifacts = readList("artifacts", value)
    if (!criteria || !artifacts)
      return formError("Keep entries before masked records in place. Restore the cleared entry.")
    if (JSON.stringify(criteria) !== JSON.stringify(lists.criteria)) {
      if (final) return formError("Revisit scope before accepting this review.")
      body.acceptance_criteria = criteria
    }
    if (JSON.stringify(artifacts) !== JSON.stringify(lists.artifacts)) body.artifacts = artifacts
    const evidence = []
    for (const [i, field] of fields.entries()) {
      if (field.locked) {
        evidence.push(field.evidence)
        continue
      }
      const ref = value("reference_" + i),
        summary = value("summary_" + i),
        passed = fd.has("passed_" + i)
      if (!ref.trim() && !summary.trim() && !passed && !field.evidence) continue
      if (!field.evidence && !criteria.includes(field.criterion))
        return formError(
          "Evidence " +
            (i + 1) +
            " refers to a removed criterion. Restore the criterion or clear its new reference, summary and pass selection.",
        )
      if (!ref.trim() || !summary.trim())
        return formError("Provide a reference and summary for each evidence entry. Existing entries must be retained.")
      evidence.push({
        ...field.evidence,
        criterion: field.criterion,
        kind: fd.get("kind_" + i),
        reference: ref,
        summary,
        passed,
      })
    }
    if (evidence.length > 128) return formError("Use at most 128 evidence entries.")
    if (JSON.stringify(evidence) !== JSON.stringify(t.evidence)) body.evidence = evidence
    if (editingReview && (state === "running" || final || (lastReview && state === "failed"))) {
      const reviewer = String(fd.get("reviewer") || "").trim(),
        summary = String(fd.get("review_summary") || "").trim()
      if (reviewer || summary) body.review = { reviewer, summary, outcome: final ? "accepted" : "changes_requested" }
    }
    const result = await postJson("/api/orchestrator/tasks/" + encodeURIComponent(t.task_id) + "/transition", body)
    if (!result.ok) return formError(result.message)
    closeModal()
    toast(result.message)
    await openTaskDetail(t.task_id)
  })
  // Parsing textarea contents as HTML loses a leading newline. Set values
  // directly, and restore exact CR/CRLF for untouched fields on submission.
  const populate = (name, raw, locked = masked(raw)) => {
    const control = $("#modalForm").elements.namedItem(name)
    control.value = raw
    if (locked) {
      control.readOnly = true
      control.dataset.masked = "true"
    }
    if (control.value !== raw) normalized.set(name, { display: control.value, raw })
  }
  populate("blocker", t.blocker || "")
  for (const [key, items] of Object.entries(lists)) {
    if (separate(items)) items.forEach((item, i) => populate(key + "_" + i, item))
    else populate(key, items.join("\n"))
  }
  t.evidence.forEach((e, i) => {
    const locked = fields[i].locked
    populate("reference_" + i, e.reference, locked)
    populate("summary_" + i, e.summary, locked)
    if (locked) {
      $("#modalForm").elements.namedItem("kind_" + i).disabled = true
      $("#modalForm").elements.namedItem("passed_" + i).disabled = true
    }
  })
  // Read only the criteria controls on input. Keep the exact submitted
  // strings, including untouched CRLF, separate from their option labels.
  const selector = $("#moreCriterion"),
    add = $("#moreProof")
  function updateCriteria() {
    const previous = addable[selector.selectedIndex]
    const items = readList("criteria", (name) => originalValue(name, form.elements.namedItem(name).value))
    const valid = items && items.length <= 64 && items.every((c) => c.length <= 2000)
    addable = valid ? [...new Set(items.filter((c) => !masked(c)))] : []
    selector.replaceChildren(...addable.map((c, i) => new Option(c, String(i))))
    selector.selectedIndex = Math.max(0, addable.indexOf(previous))
    const full = fields.length >= maxFields
    add.disabled = selector.disabled = full || !addable.length
    $("#proofHelp").textContent = full
      ? "Up to 128 evidence entries are supported."
      : !items
        ? "Restore the entries before masked criteria."
        : !valid
          ? "Use up to 64 criteria of at most 2,000 characters each."
          : !addable.length
            ? "Add an unmasked acceptance criterion to attach evidence."
            : "New or edited criteria appear here. Existing proofs keep their original criterion."
  }
  form.querySelectorAll('textarea[name^="criteria"]').forEach((el) => el.addEventListener("input", updateCriteria))
  updateCriteria()
  add.onclick = () => {
    const criterion = addable[selector.selectedIndex]
    if (!criterion || fields.length >= maxFields) return
    const i = fields.push({ criterion }) - 1
    $("#proofs").insertAdjacentHTML("beforeend", evidenceEditor(criterion, null, i))
    $("#proofs").lastElementChild.querySelector("select").focus()
    updateCriteria()
  }
  function updateState() {
    const state = $("#nextState").value,
      final = state === "verified_complete",
      cancel = state === "cancelled",
      failed = state === "failed"
    const decision = $("#operatorDecision")
    const leavingLast = lastReview && state === "running"
    $("#decisionField").hidden = !(final || cancel || failed || leavingLast)
    decision.checked = false
    decision.required = !$("#decisionField").hidden
    decision.nextElementSibling.textContent = leavingLast
      ? "Return to work knowing this task cannot be reviewed again or unlock dependencies."
      : final
        ? "As local operator, I accept this work after independent review."
        : cancel
          ? "Cancel this task and revoke any outstanding queued assignment."
          : "Mark this task failed. A failed task cannot unlock dependent work."
    if ($("#reviewFields")) $("#reviewFields").hidden = !final && state !== "running" && !(lastReview && failed)
    $("#blockerField").hidden = !failed && state !== "blocked"
    $("#modalForm")
      .querySelectorAll('textarea[name^="criteria"]')
      .forEach((el) => (el.readOnly = final || el.dataset.masked === "true"))
  }
  $("#nextState").onchange = updateState
  updateState()
}

function taskWorkers(agents, channels, exceptId) {
  return projectRoster(agents || [], channels || [], [])
    .filter(
      (row) =>
        row.managed &&
        row.a.id !== exceptId &&
        row.a.identity_revision &&
        !row.a.lifecycle_operation &&
        ["idle", "running"].includes(row.a.status),
    )
    .map((row) => ({
      agent: row.a,
      destinations: row.memberships.filter(
        ({ channel, member }) =>
          channel.id &&
          channel.lifecycle === "active" &&
          !channel.paused &&
          !member.stale &&
          member.surface === "api" &&
          member.delivery_mode === "pull",
      ),
    }))
    .filter((row) => row.destinations.length)
}
function workerPicker(workers) {
  return (
    '<div class="inline-fields"><label class="field">Worker<select id="taskAgent" name="agent_id" required>' +
    workers
      .map(({ agent: a }) => '<option value="' + esc(a.id) + '">' + esc(a.name + " · " + a.status) + "</option>")
      .join("") +
    '</select></label><label class="field">Channel<select id="taskChannel" name="channel" required></select></label></div>' +
    '<p class="field-help" id="destinationInfo"></p>'
  )
}
function bindWorkerPicker(workers, initial) {
  const target = $("#taskAgent"),
    selector = $("#taskChannel")
  const choices = () => workers.find((w) => w.agent.id === target.value)?.destinations || []
  const describe = () => {
    const value = choices().find((item) => item.channel.name === selector.value)
    $("#destinationInfo").textContent = value
      ? value.member.role + " · " + value.channel.worktree + " · member " + value.member.session_id
      : "Select an active linked channel."
  }
  const change = () => {
    const before = selector.value || initial
    const list = choices()
    selector.replaceChildren(...list.map(({ channel: c }) => new Option("#" + c.name, c.name)))
    if (list.some((row) => row.channel.name === before)) selector.value = before
    describe()
  }
  target.onchange = change
  selector.onchange = describe
  change()
}
function workerTarget(fd, workers) {
  const selected = workers.find((w) => w.agent.id === fd.get("agent_id"))
  const dest = selected?.destinations.find((d) => d.channel.name === fd.get("channel"))
  if (!dest || !selected.agent.identity_revision || !dest.channel.id) return null
  return {
    agent_id: selected.agent.id,
    expected_agent: selected.agent.identity_revision,
    channel_id: dest.channel.id,
    channel: dest.channel.name,
  }
}
`
