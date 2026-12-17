/** Review outcomes are independent of delivery. Keep every existing evidence row, including supplemental and failing checks. */
export const TASK_EDIT = String.raw`
function evidenceEditor(criterion, evidence, i) {
  const e = evidence || { kind: "check", reference: "", summary: "", passed: false }
  return (
    '<fieldset class="proof"><legend>' +
    esc(criterion) +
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
    '<label class="field">Reference<input name="reference_' +
    i +
    '" value="' +
    esc(e.reference) +
    '" maxlength="4000" placeholder="Test command, log or artifact"></label>' +
    '<label class="field">What the evidence demonstrates<textarea name="summary_' +
    i +
    '" maxlength="4000">' +
    esc(e.summary) +
    "</textarea></label>" +
    '<label class="check"><input type="checkbox" name="passed_' +
    i +
    '" ' +
    (e.passed ? "checked" : "") +
    "> This check passed</label></fieldset>"
  )
}
function openTaskTransition(t, options) {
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
  const fields = t.evidence.map((e) => ({ criterion: e.criterion, evidence: e }))
  for (const criterion of t.acceptance_criteria)
    if (!fields.some((f) => f.criterion === criterion)) fields.push({ criterion })
  const editingReview = t.execution_state === "review"
  const h =
    "<p>" +
    esc(t.title) +
    " · Revision " +
    t.revision +
    "</p>" +
    '<label class="field">Next execution state<select id="nextState" name="state">' +
    options.map((s) => '<option value="' + esc(s) + '">' + esc(choices[s]) + "</option>").join("") +
    "</select></label>" +
    '<label id="blockerField" class="field">Blocker and recovery<textarea name="blocker" maxlength="4000">' +
    esc(t.blocker || "") +
    "</textarea></label>" +
    '<details class="form-extra"><summary>Acceptance criteria</summary><label class="field">One per line<textarea name="criteria">' +
    esc(t.acceptance_criteria.join("\n")) +
    '</textarea></label><p class="field-help">To change the scope, update the criteria before requesting a new review.</p></details>' +
    '<h3>Evidence</h3><p class="field-help">A passing check, behavior observation or review is required for every criterion. An artifact alone is insufficient.</p>' +
    '<div id="proofs">' +
    fields.map((p, i) => evidenceEditor(p.criterion, p.evidence, i)).join("") +
    "</div>" +
    (t.acceptance_criteria.length
      ? '<div class="inline-fields"><label class="field">Criterion<select id="moreCriterion">' +
        t.acceptance_criteria.map((c, i) => '<option value="' + i + '">' + esc(c) + "</option>").join("") +
        '</select></label><button id="moreProof" class="small" type="button">Add evidence</button></div>'
      : "") +
    '<label class="field">Artifact references (one per line)<textarea name="artifacts">' +
    esc(t.artifacts.join("\n")) +
    "</textarea></label>" +
    (editingReview
      ? '<div id="reviewFields"><h3>Independent review</h3><p class="field-help">Record the actual reviewer and their findings. The operator decides whether to accept the work.</p><label class="field">Reviewer<input name="reviewer" maxlength="200"></label><label class="field">Feedback<textarea name="review_summary" maxlength="4000"></textarea></label></div>'
      : "") +
    '<label class="check" id="decisionField"><input type="checkbox" id="operatorDecision"><span></span></label><p class="form-error" role="alert"></p>'
  modal("Update task", h, "Record outcome", async (fd) => {
    const state = String(fd.get("state")),
      final = state === "verified_complete"
    const body = { state, actor_id: "operator", expected_revision: t.revision }
    if (["blocked", "failed"].includes(state)) body.blocker = String(fd.get("blocker") || "").trim()
    if (String(fd.get("criteria")) !== t.acceptance_criteria.join("\n")) {
      if (final) return formError("Revisit scope before accepting this review.")
      body.acceptance_criteria = lines(fd.get("criteria"))
    }
    if (String(fd.get("artifacts")) !== t.artifacts.join("\n")) body.artifacts = lines(fd.get("artifacts"))
    const evidence = []
    for (const [i, field] of fields.entries()) {
      const ref = String(fd.get("reference_" + i) || ""),
        summary = String(fd.get("summary_" + i) || ""),
        passed = fd.has("passed_" + i)
      if (!ref.trim() && !summary.trim() && !passed && !field.evidence) continue
      if (!ref.trim() || !summary.trim())
        return formError("Provide a reference and summary for each evidence entry. Existing entries must be retained.")
      evidence.push({ criterion: field.criterion, kind: fd.get("kind_" + i), reference: ref, summary, passed })
    }
    if (evidence.length > 128) return formError("Use at most 128 evidence entries.")
    if (JSON.stringify(evidence) !== JSON.stringify(t.evidence)) body.evidence = evidence
    if (editingReview && (state === "running" || final)) {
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
  if ($("#moreProof"))
    $("#moreProof").onclick = () => {
      if (fields.length >= 128) return formError("Up to 128 evidence records are supported.")
      const criterion = t.acceptance_criteria[Number($("#moreCriterion").value)]
      const i = fields.push({ criterion }) - 1
      $("#proofs").insertAdjacentHTML("beforeend", evidenceEditor(criterion, null, i))
      $("#proofs").lastElementChild.querySelector("select").focus()
    }
  function updateState() {
    const state = $("#nextState").value,
      final = state === "verified_complete",
      cancel = state === "cancelled",
      failed = state === "failed"
    const decision = $("#operatorDecision")
    $("#decisionField").hidden = !(final || cancel || failed)
    decision.checked = false
    decision.required = !$("#decisionField").hidden
    decision.nextElementSibling.textContent = final
      ? "As local operator, I accept this work after independent review."
      : cancel
        ? "Cancel this task and revoke any outstanding queued assignment."
        : "Mark this task failed. A failed task cannot unlock dependent work."
    if ($("#reviewFields")) $("#reviewFields").hidden = !final && state !== "running"
    $("#blockerField").hidden = !failed && state !== "blocked"
    $("#modalForm [name=criteria]").readOnly = final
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
