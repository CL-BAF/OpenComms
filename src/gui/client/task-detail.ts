/** Task inspection never executes artifact references or peer messages. */
export const TASK_DETAIL = String.raw`
function displayEvidence(t) {
  const references = new Set([...t.acceptance_criteria, ...t.evidence.map((e) => e.criterion)])
  return (
    Array.from(references)
      .map((criterion) => {
        const rows = t.evidence.filter((e) => e.criterion === criterion)
        const required = t.acceptance_criteria.includes(criterion)
        const yes = rows.some((e) => e.passed && e.kind !== "artifact") && !rows.some((e) => !e.passed)
        return (
          '<div class="evidence-block"><div class="section-head"><strong>' +
          esc(criterion) +
          "</strong>" +
          statusTag(
            !required ? "" : yes ? "verified_complete" : "blocked",
            !required ? "Supplementary" : yes ? "Passing" : "Needs evidence",
          ) +
          "</div>" +
          rows
            .map(
              (e) =>
                '<div class="evidence-line">' +
                statusTag(e.passed ? "verified_complete" : "failed", (e.passed ? "Pass" : "Fail") + " · " + e.kind) +
                "<p>" +
                esc(e.summary) +
                "</p>" +
                copyRef(e.reference) +
                "</div>",
            )
            .join("") +
          "</div>"
        )
      })
      .join("") || '<p class="quiet">No criteria recorded. Set them before requesting verification.</p>'
  )
}
function copyRef(ref) {
  return (
    '<div class="reference-row"><code>' +
    esc(ref) +
    '</code><button type="button" class="ghost square" data-copy-ref title="Copy reference" aria-label="Copy reference">' +
    icon("copy") +
    "</button></div>"
  )
}
function priorProof(entry, snapshot) {
  const rows = entry.superseded_evidence || [],
    refs = entry.superseded_artifacts || [],
    criteria = entry.superseded_criteria || []
  if (!(rows.length + refs.length + criteria.length)) return ""
  // Refresh only restores expanded sections and focus on the exact same
  // retained evidence. A restored record may reuse an earlier revision.
  const key = "proof-" + snapshot + "-" + entry.revision
  return (
    '<details class="prior-proof" id="' +
    key +
    '"><summary id="' +
    key +
    '-toggle">Previous evidence and scope</summary>' +
    (criteria.length
      ? "<p>Earlier criteria</p><ul>" + criteria.map((c) => "<li>" + esc(c) + "</li>").join("") + "</ul>"
      : "") +
    rows
      .map(
        (e) =>
          '<div class="evidence-line">' +
          statusTag(e.passed ? "verified_complete" : "failed", (e.passed ? "Pass" : "Fail") + " · " + e.kind) +
          "<strong>" +
          esc(e.criterion) +
          "</strong><p>" +
          esc(e.summary) +
          "</p>" +
          copyRef(e.reference) +
          "</div>",
      )
      .join("") +
    (refs.length ? "<p>Replaced artifacts</p>" + refs.map(copyRef).join("") : "") +
    "</details>"
  )
}
function taskHistory(t, data) {
  const records = []
  const page = data.history_page,
    older = !!page?.offset,
    paged = older || !!page?.next_offset
  const resolution = t.dispatch_resolution
  if (!older && resolution && ["cancel_unpublished", "confirm_queued"].includes(resolution.decision))
    records.push({
      at: resolution.at,
      label:
        resolution.decision === "confirm_queued" ? "Queued assignment confirmed" : "Unpublished assignment cancelled",
      by: "Operator · revision " + resolution.revision,
      copy: "Initial dispatch " + cleanDisplayLine(resolution.dispatch_id),
    })
  for (const r of t.history || [])
    records.push({
      revision: r.revision,
      at: r.at,
      label: words(r.from) + " → " + words(r.to),
      copy: r.blocker || r.review?.summary || "",
      prior: priorProof(r, page.snapshot),
      by:
        (r.review ? r.review.reviewer + " · " + words(r.review.outcome) + " · " : "") +
        r.actor_id +
        " · revision " +
        r.revision +
        " · " +
        plural(r.evidence_count, "evidence item"),
    })
  for (const h of older ? [] : t.reassignments || []) {
    if (h.resolution)
      records.push({
        at: h.resolution.at,
        label:
          h.resolution.decision === "restore_previous" ? "Previous owner restored" : "Queued replacement confirmed",
        by: "Operator · revision " + h.resolution.revision,
        copy: "Handoff request " + h.request_id + " · " + h.from_message_id + " → " + h.message_id,
      })
    records.push({
      at: h.at,
      label: "Handoff · " + words(h.dispatch_state),
      copy: h.reason,
      by: (h.from_owner || "Unknown") + " → " + h.to_owner + " · #" + h.to_channel,
    })
  }
  for (const e of older ? [] : data.events || []) {
    if (
      (e.type === "task_dispatch_recovered" && resolution && Math.abs(e.at - resolution.at) < 1000) ||
      (e.type === "task_handoff_recovered" &&
        t.reassignments?.some((r) => r.resolution && Math.abs(e.at - r.resolution.at) < 1000)) ||
      (e.type === "task_execution_changed" && t.history?.some((r) => Math.abs(e.at - r.at) < 1000)) ||
      (e.type === "task_reassigned" && t.reassignments?.some((r) => Math.abs(e.at - r.at) < 1000))
    )
      continue
    records.push({ at: e.at, label: words(e.type), by: [e.agent_id, "Event " + e.seq].filter(Boolean).join(" · ") })
  }
  const total = page.total
  const heading = paged
    ? (t.history.length === 1
        ? "Transition " + (page.offset + 1)
        : "Transitions " + (page.offset + 1) + "–" + (page.offset + t.history.length)) +
      " of " +
      total +
      " retained · newest first"
    : plural(total, "retained transition")
  const controls = paged
    ? '<div class="history-actions">' +
      (older ? '<button type="button" class="small" id="historyNewest">Newest transitions</button>' : "") +
      (page.next_offset !== null
        ? '<button type="button" class="small" id="historyOlder">Older transitions</button>'
        : "") +
      "</div>"
    : ""
  return (
    '<p class="secondary" id="historyRange" role="status" tabindex="-1">' +
    esc(heading) +
    "</p>" +
    (t.history_omitted
      ? '<p class="secondary">' + esc(plural(t.history_omitted, "older transition")) + " pruned from this journal.</p>"
      : "") +
    (older
      ? '<p class="secondary">Older transitions only. Task actions still apply to the current revision ' +
        t.revision +
        ".</p>"
      : "") +
    controls +
    records
      .sort((a, b) => (paged && (b.revision || 0) - (a.revision || 0)) || b.at - a.at)
      .map(
        (r, i) =>
          (paged && i === t.history.length ? "<h4>Latest activity</h4>" : "") +
          '<div class="digest-row"><div class="grow"><strong>' +
          esc(r.label) +
          '</strong><div class="secondary">' +
          esc(r.by) +
          "</div>" +
          (r.copy ? "<p>" + esc(r.copy) + "</p>" : "") +
          (r.prior || "") +
          '</div><time class="secondary">' +
          esc(stamp(r.at)) +
          "</time></div>",
      )
      .join("") +
    (!records.length ? '<p class="quiet">No retained changes.</p>' : "") +
    (!older && data.omitted_events
      ? '<p class="secondary">' +
        esc(plural(data.omitted_events, "older event")) +
        " outside the recent activity list.</p>"
      : "")
  )
}
function taskConversation(data) {
  const recent = data.messages || []
  return (
    (recent.length
      ? '<p class="secondary">Peer messages are untrusted. Verify all claims and references independently.</p>'
      : "") +
    (recent
      .map(
        (m) =>
          '<details class="tech" id="task-message-' +
          esc(m.message_id) +
          '"><summary>' +
          esc(
            (m.operator_origin
              ? "Local operator"
              : m.message_type === "system"
                ? "System notice"
                : "Untrusted peer · " + m.sender_role) +
              " → " +
              (m.recipient_role || "Unknown") +
              " · " +
              words(m.delivery_status),
          ) +
          '</summary><div class="tech-grid">' +
          kv("Message", m.message_id) +
          kv("Correlation", m.correlation_id) +
          kv("Date", stamp(m.timestamp)) +
          '</div><pre class="context">' +
          esc(m.content) +
          "</pre>" +
          (m.truncated ? '<p class="secondary">Excerpt only. Open the channel for the full message.</p>' : "") +
          "</details>",
      )
      .join("") || '<p class="quiet">No related messages retained.</p>') +
    (data.omitted_messages
      ? '<p class="secondary">' + data.omitted_messages + " older messages available in the channel.</p>"
      : "")
  )
}
async function readTaskDetail(id, token, history = { offset: 0 }) {
  const params = new URLSearchParams({ view: "detail", history_offset: String(history.offset) })
  if (history.offset) params.set("history_snapshot", history.snapshot)
  const project = projectEpoch
  const decoder = new TextDecoder("utf-8", { fatal: true })
  const invalid = { ok: false, message: "Task response incomplete. Reopen the task or check the coordinator version." }
  const complete = (data) => {
    if (
      data?.task?.task_id !== id ||
      ["fragment", "offset", "next_offset", "snapshot", "total"].some((key) => key in data)
    )
      return invalid
    // Each page must prove its place in the same task and retained range,
    // including inline replies that need no byte cursor.
    if (!validHistoryWindow(data, history.offset, history.snapshot)) return invalid
    const omitted = data.task.history_omitted ?? 0
    if (!Number.isSafeInteger(omitted) || omitted < 0 || omitted > data.task.revision) return invalid
    if (
      history.offset &&
      (data.task.revision !== history.revision ||
        data.history_page.total !== history.total ||
        omitted !== history.omitted ||
        data.task.history.at(-1).revision >= history.before)
    )
      return invalid
    return { ok: true, data }
  }
  let offset = 0,
    total = 0,
    snapshot = "",
    buffer,
    fragments = 0
  while (true) {
    const result = await api("/api/orchestrator/tasks/" + encodeURIComponent(id) + "?" + params)
    if (token !== viewToken || projectEpoch !== project || typeof result?.ok !== "boolean") return invalid
    if (!result.ok) return result
    const page = result.data
    if (page && typeof page === "object" && "task" in page) return offset ? invalid : complete(page)
    if (
      typeof page?.fragment !== "string" ||
      !page.fragment.length ||
      ++fragments > 32 ||
      page.fragment.length > 3000000 ||
      !Number.isSafeInteger(page.total) ||
      page.total < 1 ||
      page.total > 32 * 1024 * 1024 ||
      page.offset !== offset ||
      typeof page.snapshot !== "string" ||
      !/^[0-9a-f]{64}$/.test(page.snapshot) ||
      (offset && (snapshot !== page.snapshot || total !== page.total))
    )
      return invalid
    snapshot = page.snapshot
    total = page.total
    try {
      const binary = atob(page.fragment)
      if (!binary.length || btoa(binary) !== page.fragment || offset + binary.length > total) return invalid
      if (!buffer) buffer = new Uint8Array(total)
      for (let i = 0; i < binary.length; i++) buffer[offset + i] = binary.charCodeAt(i)
      offset += binary.length
      if (page.next_offset !== (offset === total ? null : offset)) return invalid
      if (offset === total) {
        if (!globalThis.crypto?.subtle)
          return {
            ok: false,
            message:
              "This browser cannot verify large task records. Use an up-to-date local browser or the terminal reader.",
          }
        const bytes = new Uint8Array(await crypto.subtle.digest("SHA-256", buffer))
        const digest = Array.from(bytes, (n) => n.toString(16).padStart(2, "0")).join("")
        if (digest !== snapshot) return invalid
        const data = JSON.parse(decoder.decode(buffer))
        return complete(data)
      }
    } catch {
      return invalid
    }
    params.set("offset", String(offset))
    params.set("snapshot", snapshot)
  }
}
function recoveryFacts(view) {
  return (
    '<div class="tech-grid handoff-facts">' +
    view.fields.map((field) => kv(field.label, field.value)).join("") +
    "</div>"
  )
}
function taskRecoveryAlert(view) {
  if (!view) return ""
  const action = view.choice && allowed("task_recover")
  return (
    '<section class="task-recovery" aria-label="Interrupted handoff"><div><h3>Interrupted handoff</h3><p>' +
    esc(view.reason) +
    "</p>" +
    (!view.choice
      ? "<p>" + esc(view.warning) + "</p>"
      : !action
        ? "<p>" + esc(capabilityReason("task_recover")) + "</p>"
        : "") +
    '<details id="recoveryFacts"><summary>Owners and delivery IDs</summary>' +
    recoveryFacts(view) +
    "</details></div>" +
    (action ? '<button id="taskRecover">Review recovery</button>' : "") +
    "</section>"
  )
}
function recoverHandoff(view) {
  if (!view.choice || !allowed("task_recover")) return
  const { label, task_id, ...selection } = view.choice
  const dialog = modal(
    label,
    "<p>" +
      esc(view.reason) +
      "</p>" +
      recoveryFacts(view) +
      "<p>" +
      esc(view.warning) +
      "</p>" +
      '<label class="check"><input id="reviewRecovery" name="confirm" type="checkbox" required> I checked both owners and the original and proposed deliveries.</label>',
    label,
    async (fd) => {
      if (!fd.has("confirm")) return formError("Review both deliveries before confirming.")
      const result = await postJson("/api/orchestrator/tasks/" + encodeURIComponent(task_id) + "/recover", {
        ...selection,
        actor_id: "operator",
        confirm: true,
      })
      if (!dialog.form.isConnected) return
      if (!result.ok) return formError(result.message)
      if (
        result.data?.task_id !== task_id ||
        (result.data?.reassignment?.request_id ?? result.data?.handoff_request_id) !== selection.handoff_request_id ||
        result.data?.resolution !== (selection.decision === "restore_previous" ? "restored" : "confirmed_queued")
      )
        return formError("Recovery could not be confirmed. Inspect the original task before repeating this decision.")
      closeModal()
      toast(result.message)
      await openTaskDetail(task_id)
    },
  )
}
async function openTaskDetail(id, requested, refresh = false) {
  const project = projectEpoch
  const saved = refresh ? $("#taskHistory")?.historyCursor : null
  const history = requested ?? (saved?.project === project && saved.id === id ? saved : undefined)
  taskDetailId = id
  const token = ++viewToken
  const back = '<button class="back" id="taskBack">' + icon("back") + "Task board</button>"
  const leave = (event) => {
    if (event.currentTarget.isConnected && projectEpoch === project && taskDetailId === id)
      renderRoute("tasks", boardOrigin?.id === id ? boardOrigin : null)
  }
  const refreshFocus = refresh && $("#taskHistory") ? focusRevision : null
  if (refreshFocus === null) {
    $("#view").innerHTML =
      back + '<p id="taskHistoryPending" role="status" class="loading">Reading task and execution history…</p>'
    $("#taskBack").onclick = leave
  }
  const result = await readTaskDetail(id, token, history)
  if (
    token !== viewToken ||
    projectEpoch !== project ||
    app.route !== "tasks" ||
    taskDetailId !== id ||
    consoleLink.closed
  )
    return
  if (refreshFocus !== null && deferViewRefresh(refreshFocus)) return
  const moveFocus = requested && !$("#modalForm") && !$("#accessDialog") && document.activeElement === document.body
  if (!result.ok) {
    const message =
      result.code === "snapshot_changed"
        ? "The task changed while reading its history. Load the newest transitions and review the current task before acting."
        : result.message
    $("#view").innerHTML = back + '<div id="taskHistoryUnavailable">' + unavailable("Task", { message }) + "</div>"
    $("#taskBack").onclick = leave
    const retry = $("#taskHistoryUnavailable [data-retry]")
    retry.textContent = "Load newest transitions"
    wireRecovery(() => {
      if (retry.isConnected && projectEpoch === project && taskDetailId === id) openTaskDetail(id, { offset: 0 })
    })
    if (moveFocus) retry.focus()
    return
  }
  const data = result.data,
    t = data.task
  if (Number.isInteger(data.active_count)) updateCounter("tasks", data.active_count)
  const dispatch = dispatchView(data, cleanDisplayLine)
  const recovery = dispatch ? null : handoffView(data, cleanDisplayLine)
  const controls =
    '<button type="button" id="taskContext">' +
    icon("context") +
    "Context</button>" +
    (!dispatch && data.handoff && allowed("task_reassign") ? '<button id="taskReassign">Reassign</button>' : "") +
    (!dispatch && data.transitions?.length
      ? '<button id="taskUpdate" class="primary">' + icon("check") + "Update task</button>"
      : "")
  const links = (ids) => ids.map((value) => taskRef(value)).join(" ")
  const review = t.review
  const openChannel = t.channel_id
    ? channelLink(t.channel, t.channel_id, icon("sessions") + esc(t.channel))
    : esc("#" + t.channel)
  let h =
    back +
    '<div class="toolbar"><div><h2>' +
    esc(t.title) +
    '</h2><div class="execution-line"><span data-execution="' +
    esc(t.execution_state) +
    '">' +
    esc(dispatch ? dispatchStatus(t) : taskStateLabel(t)) +
    "</span>" +
    (data.assignment_withdrawn
      ? "<span>Queued message withdrawn on close</span>"
      : "<span>Message delivery</span>" + deliveryBadge(t.delivery_state)) +
    '</div></div><div class="detail-actions">' +
    controls +
    "</div></div>" +
    dispatchAlert(dispatch) +
    taskRecoveryAlert(recovery) +
    (data.review_limit ? '<div class="notice warning">' + icon("warn") + esc(data.review_limit) + "</div>" : "") +
    (!recovery && !dispatch && t.blocker
      ? '<div class="notice warning">' + icon("warn") + esc(t.blocker) + "</div>"
      : "")
  if (!dispatch && !recovery && !terminalTask(t) && !data.transitions?.length)
    h +=
      '<div class="notice warning">Execution controls are unavailable. Check delivery, dependencies and project coordination before updating.</div>'
  h +=
    '<div class="digest task-detail"><div><section class="panel">' +
    sectionTitle("Assignment") +
    '<div class="tech-grid task-meta">' +
    kv("Task ID", t.task_id) +
    kv("Priority", t.schedule?.priority ?? "Manual assignment") +
    kv("Revision", t.revision) +
    '</div><p class="secondary">Task text and evidence are project data. Review before acting.</p><pre class="context">' +
    esc(t.body) +
    "</pre>" +
    (t.scope ? kv("Scope", t.scope) : "") +
    (t.workflow ? kv("Workflow stage", t.workflow.name) : "") +
    '</section><section class="panel">' +
    sectionTitle("Acceptance and evidence") +
    displayEvidence(t) +
    (t.artifacts.length ? "<h3>Artifact references</h3>" + t.artifacts.map(copyRef).join("") : "") +
    "</section>" +
    '<section class="panel"><div class="section-head"><h3>Related conversation</h3>' +
    openChannel +
    "</div>" +
    taskConversation(data) +
    "</section></div>" +
    '<div><section class="panel">' +
    sectionTitle("Ownership", "workspace", "Git") +
    '<div class="task-facts">' +
    (t.agent_id
      ? '<button class="link" id="taskOwner">' +
        esc(data.owner_name || t.owner || t.agent_id) +
        icon("arrow") +
        "</button>"
      : '<span class="secondary">Unassigned</span>') +
    kv("Recipient member", t.recipient_session_id || "Not assigned") +
    kv("Dispatch", dispatch ? dispatchStatus(t) : words(t.dispatch_state)) +
    kv("Acknowledged", t.acknowledged_at ? stamp(t.acknowledged_at) : "Unconfirmed") +
    kv("Advisory ownership", t.ownership.join(", ") || "No paths recorded") +
    "</div>" +
    (t.ownership_conflicts?.length ? '<p class="secondary">Overlapping work</p>' + links(t.ownership_conflicts) : "") +
    "</section>" +
    '<section class="panel"><div class="section-head"><h3>Dependencies</h3><button class="link" id="taskGraph">View graph' +
    icon("arrow") +
    "</button></div>" +
    (t.dependencies
      .map(
        (dep) =>
          '<div class="digest-row">' +
          taskRef(dep) +
          statusTag(
            t.dependency_blockers.includes(dep) ? "blocked" : "verified_complete",
            t.dependency_blockers.includes(dep) ? "Waiting" : "Verified",
          ) +
          "</div>",
      )
      .join("") || '<p class="secondary">No prerequisites</p>') +
    "</section>" +
    '<section class="panel"><h3>Review</h3>' +
    smallLabel("Rounds", t.review_rounds + " / " + t.max_review_rounds) +
    (review
      ? '<div class="task-facts">' +
        kv("Reviewer", review.reviewer) +
        kv("Outcome", words(review.outcome)) +
        kv("Feedback", review.summary) +
        "</div>"
      : '<p class="secondary">No review recorded for this round.</p>') +
    "</section>" +
    '<section class="panel" id="taskHistory" aria-labelledby="taskHistoryTitle"><h3 id="taskHistoryTitle">Execution history</h3>' +
    taskHistory(t, data) +
    "</section></div></div>"
  $("#view").innerHTML = h
  wireJumps()
  $("#taskBack").onclick = leave
  // Remember only cursor scalars on the current view. Closing, changing
  // projects or submitting a task operation starts a fresh newest read.
  const panel = $("#taskHistory")
  if (history?.offset) panel.historyCursor = history
  const currentPanel = () =>
    panel.isConnected &&
    projectEpoch === project &&
    taskDetailId === id &&
    app.route === "tasks" &&
    !$("#modalForm") &&
    !$("#accessDialog")
  const navigate = (cursor) => () => {
    if (currentPanel()) openTaskDetail(id, cursor)
  }
  if ($("#historyNewest")) $("#historyNewest").onclick = navigate({ offset: 0 })
  if ($("#historyOlder"))
    $("#historyOlder").onclick = navigate({
      id,
      project,
      offset: data.history_page.next_offset,
      snapshot: data.history_page.snapshot,
      total: data.history_page.total,
      revision: t.revision,
      omitted: t.history_omitted ?? 0,
      before: t.history[0].revision,
    })
  if (moveFocus) {
    $("#historyRange").focus({ preventScroll: true })
    panel.scrollIntoView({ block: "start" })
  }
  if ($("#taskUpdate")) $("#taskUpdate").onclick = () => openTaskTransition(t, data.transitions, data.review_limit)
  $("#taskContext").onclick = () => openTaskContext(id)
  if ($("#taskReassign")) $("#taskReassign").onclick = () => openTaskReassign(t)
  if ($("#taskRecover")) $("#taskRecover").onclick = () => recoverHandoff(recovery)
  if ($("#dispatchRecover"))
    $("#dispatchRecover").onclick = () => {
      // A pending read may already have advanced the token. Bind the
      // decision to this click and still recheck the preview on submit.
      if (currentPanel()) recoverDispatch(dispatch, viewToken)
    }
  if ($("#taskOwner")) $("#taskOwner").onclick = () => visitAgent(t.agent_id)
  bindAll("[data-copy-ref]", (el) => copyText(el.previousElementSibling.textContent, "Reference copied"))
  $("#taskGraph").onclick = () => {
    boardMode = "graph"
    graphTask = t.task_id
    renderRoute("tasks")
  }
}
`
