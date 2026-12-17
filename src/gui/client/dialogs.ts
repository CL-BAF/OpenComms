/** Session, workspace, lifecycle and task dialogs. Host permissions remain on the backend. */
export const DIALOGS = String.raw`
var toast = function (message) {
  var old = $("#toastRoot .toast")
  if (old) old.remove()
  var el = document.createElement("div")
  el.className = "toast"
  el.textContent = message || "Done"
  $("#toastRoot").appendChild(el)
  const expire = () => {
    el.remove()
    document.removeEventListener("pointerdown", expire, true)
    document.removeEventListener("keydown", expire, true)
  }
  document.addEventListener("pointerdown", expire, true)
  document.addEventListener("keydown", expire, true)
  setTimeout(expire, 2800)
}
var modalFocus = null
var closeModal = function () {
  projectModalPending = false
  $("#modalRoot").replaceChildren()
  document.body.classList.remove("modal-open")
  $(".app-shell").inert = false
  const target = modalFocus?.isConnected && modalFocus.getClientRects().length ? modalFocus : $("#view")
  modalFocus = null
  target.focus({ preventScroll: true })
}
var formError = function (message) {
  const body = $(".modal-body")
  if (!body) return
  let el = body.querySelector(".form-error")
  if (!el) {
    el = document.createElement("p")
    el.className = "form-error"
    body.append(el)
  }
  el.setAttribute("role", "alert")
  el.textContent = message || ""
  if (message) el.scrollIntoView({ block: "center" })
}
var modal = function (title, content, submitText, onSubmit) {
  if (!$("#modalForm")) modalFocus = document.activeElement
  document.body.classList.add("modal-open")
  $(".app-shell").inert = true
  $("#modalRoot").innerHTML =
    '<div class="modal-backdrop" id="modalBackdrop"><section class="modal" role="dialog" aria-modal="true" aria-labelledby="modalTitle" tabindex="-1"><div class="modal-head"><h2 id="modalTitle">' +
    esc(title) +
    '</h2><button type="button" class="ghost square" id="modalClose" aria-label="Close">' +
    icon("close") +
    '</button></div><form id="modalForm"><div class="modal-body">' +
    content +
    '</div><div class="modal-foot"><span id="modalPending" role="status"></span><button type="button" id="modalCancel">Close</button><button type="submit" class="primary">' +
    esc(submitText || "Save") +
    "</button></div></form></section></div>"
  const dialog = $(".modal"),
    form = $("#modalForm")
  let pending = false
  form.dataset.operationId = requestId()
  const close = () => {
    if (!pending) closeModal()
  }
  $("#modalClose").onclick = close
  $("#modalCancel").onclick = close
  $("#modalBackdrop").onclick = (e) => {
    if (e.target.id === "modalBackdrop" && !form.dataset.edited) close()
  }
  form.oninput = () => {
    form.dataset.edited = "true"
  }
  const perform = async (fn) => {
    if (pending || !fn || !form.isConnected) return
    pending = true
    const enabled = Array.from(dialog.querySelectorAll("button:enabled"))
    enabled.forEach((b) => (b.disabled = true))
    form.setAttribute("aria-busy", "true")
    $("#modalPending").textContent = "Working…"
    formError("")
    try {
      await fn()
    } catch {
      if (form.isConnected) formError("The operation failed. Check its outcome and Diagnostics before retrying.")
    } finally {
      pending = false
      if (form.isConnected) {
        form.removeAttribute("aria-busy")
        enabled.forEach((b) => (b.disabled = false))
        $("#modalPending").textContent = ""
        if (document.activeElement === document.body) $("#modalCancel").focus({ preventScroll: true })
      }
    }
  }
  form.onsubmit = function (e) {
    e.preventDefault()
    if (!onSubmit) return
    const data = new FormData(form)
    return perform(() => onSubmit(data))
  }
  if (!onSubmit) {
    const submit = form.querySelector('[type="submit"]')
    submit.disabled = true
    if (!submitText) submit.hidden = true
  }
  const focusable = () =>
    Array.from(
      dialog.querySelectorAll(
        'button:enabled,input:enabled:not([type="hidden"]),textarea:enabled,select:enabled,a[href],summary,[tabindex="0"]',
      ),
    ).filter((el) => el.getClientRects().length && el.tabIndex >= 0)
  dialog.onkeydown = (e) => {
    if (e.key === "Escape") {
      e.preventDefault()
      close()
    }
    if (e.key !== "Tab") return
    const nodes = focusable()
    const i = nodes.indexOf(document.activeElement)
    if (!nodes.length || i < 0 || (e.shiftKey ? i === 0 : i === nodes.length - 1)) {
      e.preventDefault()
      const to = e.shiftKey ? nodes.at(-1) : nodes[0]
      ;(to || dialog).focus()
    }
  }
  const controls = focusable()
  const focus =
    controls.find((el) => el.matches("input,textarea,select")) ||
    controls.find((el) => el.id === "modalCancel") ||
    dialog
  focus.focus({ preventScroll: true })
  return { form, perform }
}
var openProjectModal = async function () {
  if (projectModalPending) return
  projectModalPending = true
  const changed = async (x) => {
    if (!x.ok || !x.data?.current_project) return formError(x.message || "Select an existing project.")
    ++projectEpoch
    ++viewToken
    app.workspace = x.data
    capabilityData = {}
    await loadCapabilities()
    closeModal()
    toast(x.message)
    await renderRoute(app.route)
  }
  const submitProject = async (fd) => {
    const path = String(fd.get("path") || "").trim()
    if (!path) return formError("Choose a project directory.")
    return changed(await api("/api/workspace", { method: "POST", body: JSON.stringify({ path }) }))
  }
  const handle = modal(
    "Choose project",
    '<p class="settings-note">Loading recent projects…</p><p class="form-error"></p>',
    "Open project",
    submitProject,
  )
  const r = await api("/api/workspace")
  if (!handle.form.isConnected) return
  if (r.ok) app.workspace = r.data
  var recent = (app.workspace && app.workspace.recent_projects) || []
  var list = recent.length
    ? recent
        .map(function (p) {
          return (
            '<div class="recent-project ' +
            (p.exists ? "" : "invalid") +
            '"><code title="' +
            esc(p.path) +
            '">' +
            esc(p.path) +
            '</code> <button type="button" class="small" data-project="' +
            esc(p.path) +
            '" ' +
            (p.exists ? "" : "disabled") +
            ">" +
            (p.exists ? "Open" : "Missing") +
            "</button></div>"
          )
        })
        .join("")
    : '<p class="muted">No recent projects yet.</p>'
  var body =
    '<p class="settings-note">The selected project owns its own .opencomms state and archive. Missing recent folders are kept visible until you choose a replacement.</p><div class="field"><label for="projectPathInput">Project directory</label><input id="projectPathInput" name="path" type="text" placeholder="C:\\work\\my-project" required /><div class="field-help">Enter the absolute project path or use Browse when available.</div></div><button type="button" id="browseBtn">Browse…</button><p class="field-help" id="browseReason"></p><div class="section-label">Recent projects</div>' +
    list +
    '<p class="form-error"></p>'
  var modalBody = $(".modal-body")
  if (!modalBody) return
  modalBody.innerHTML = body
  var canBrowse = !!pickProjectNative || capabilityData.folder_browse === "supported"
  var browse = $("#browseBtn")
  browse.disabled = !canBrowse
  if (!canBrowse) {
    browse.title = "Folder browsing is unavailable on this browser surface. Enter the absolute project path."
    $("#browseReason").textContent = browse.title
  }
  browse.onclick = () =>
    handle.perform(async () => changed(await api("/api/workspace/browse", { method: "POST", body: "{}" })))
  bindAll(
    "[data-project]",
    (el) => {
      $("#projectPathInput").value = el.dataset.project
      handle.form.requestSubmit()
    },
    handle.form,
  )
  $("#projectPathInput").focus()
  if (!r.ok) formError(r.message)
}
var openNewModal = function () {
  modal(
    "New session",
    '<p class="settings-note">This action creates an OpenComms channel. Connect existing sessions or explicitly create a managed agent from Agents.</p><div class="field"><label for="sessionName">Session name</label><input id="sessionName" name="name" type="text" maxlength="64" pattern="[A-Za-z0-9][A-Za-z0-9_\\-]*" required placeholder="feature-review" /><div class="field-help">Letters, digits, hyphens and underscores.</div></div><div class="field"><label for="maxMembers">Maximum members</label><input id="maxMembers" name="max_members" type="number" min="2" max="32" value="8" required /></div><div class="field"><label>Workspace for this session<select name="worktree_agent_id"><option value="">Selected project source tree</option>' +
      Object.keys(capabilityData.agents || {})
        .filter(function (id) {
          return capabilityData.agents[id].worktree !== projectLabel()
        })
        .map(function (id) {
          return '<option value="' + esc(id) + '">' + esc(capabilityData.agents[id].worktree) + "</option>"
        })
        .join("") +
      '</select></label></div><details><summary>Advanced safeguards</summary><div style="height:12px"></div><div class="inline-fields"><div class="field"><label>Rate limit / minute</label><input name="rate_limit" type="number" min="1" max="1000" placeholder="Default 20" /></div><div class="field"><label>Maximum reply hops</label><input name="max_hops" type="number" min="1" max="50" placeholder="Default 4" /></div><div class="field"><label>Runtime budget / minutes</label><input name="runtime_minutes" type="number" min="1" placeholder="Unlimited" /></div><div class="field"><label>Delivered-message budget</label><input name="message_budget" type="number" min="1" placeholder="Unlimited" /></div></div></details><p class="form-error"></p>',
    "Create session",
    async function (fd) {
      var name = String(fd.get("name") || "").trim(),
        max = Number(fd.get("max_members"))
      if (!/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(name)) {
        formError("Use a name beginning with a letter or digit; only letters, digits, - and _ are allowed.")
        return
      }
      if (!Number.isInteger(max) || max < 2 || max > 32) {
        formError("Maximum members must be between 2 and 32.")
        return
      }
      var body = { name: name, max_members: max }
      var worktreeAgent = String(fd.get("worktree_agent_id") || "")
      if (worktreeAgent) body.worktree_agent_id = worktreeAgent
      ;["rate_limit", "max_hops"].forEach(function (k) {
        var v = String(fd.get(k) || "")
        if (v) body[k] = Number(v)
      })
      var budgets = {}
      var rt = Number(fd.get("runtime_minutes")),
        mb = Number(fd.get("message_budget"))
      if (Number.isFinite(rt) && rt > 0) budgets.max_runtime_ms = rt * 60000
      if (Number.isFinite(mb) && mb > 0) budgets.max_delivered_messages = mb
      if (Object.keys(budgets).length) body.budgets = budgets
      var x = await api("/api/sessions", { method: "POST", body: JSON.stringify(body) })
      if (!x.ok) {
        formError(x.message)
        return
      }
      closeModal()
      toast(x.message)
      selectedSessionTab = "live"
      renderRoute("sessions")
    },
  )
  $("#sessionName").focus()
}
var openSaveModal = function (name, channel_id, expected_roster) {
  modal(
    "Save session",
    '<p class="settings-note">Save ends the live session and writes an archive containing the description, final roster, structured summary and retained OpenComms messages. You can resume from this archive later.</p><div class="field"><label for="saveSummary">Structured summary</label><textarea id="saveSummary" name="summary" maxlength="2000" placeholder="Purpose, decisions, completed work, known issues…"></textarea></div><p class="form-error"></p>',
    "Save session",
    async function (fd) {
      var x = await api("/api/sessions/" + encodeURIComponent(name) + "/save", {
        method: "POST",
        body: JSON.stringify({
          channel_id,
          expected_roster,
          expected_lifecycle: "active",
          summary: String(fd.get("summary") || ""),
        }),
      })
      if (!x.ok) {
        formError(x.message)
        return
      }
      closeModal()
      toast(x.message)
      app.detail = null
      renderRoute("sessions")
    },
  )
}
var openResumeModal = function (name, summary, channel_id) {
  modal(
    "Resume saved session",
    '<p class="settings-note">Resume creates a new active OpenComms session linked to the saved archive. It does not reopen or create any provider-native session.</p><div class="notice">Source archive: <strong>' +
      esc(name) +
      "</strong><br>" +
      esc(summary || "No structured summary recorded.") +
      '</div><div class="field" style="margin-top:15px"><label for="resumeName">New session name</label><input id="resumeName" name="new_name" type="text" maxlength="64" placeholder="Leave blank to use the source name" /></div><p class="form-error"></p>',
    "Resume as new",
    async function (fd) {
      var newName = String(fd.get("new_name") || "").trim()
      if (newName && !/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(newName)) {
        formError("Use letters, digits, hyphens and underscores only.")
        return
      }
      var x = await api("/api/sessions/" + encodeURIComponent(channel_id || name) + "/resume", {
        method: "POST",
        body: JSON.stringify({ channel_id, expected_lifecycle: "saved", new_name: newName }),
      })
      if (!x.ok) {
        formError(x.message)
        return
      }
      closeModal()
      toast(x.message)
      app.detail = null
      renderRoute("sessions")
    },
  )
}
var openDeleteModal = function (name, saved, channel_id, expected_roster) {
  modal(
    "Delete session",
    '<p class="settings-note">This permanently removes the ' +
      (saved ? "saved archive" : "live OpenComms session and its retained messages") +
      '. It does not terminate, delete or alter any native provider process.</p><div class="notice" style="border-color:var(--bad)">This action cannot be undone and the session will no longer provide future context.</div><p class="form-error"></p>',
    "Delete permanently",
    async function () {
      var x = await api("/api/sessions/" + encodeURIComponent(saved ? channel_id : name), {
        method: "DELETE",
        body: JSON.stringify({
          channel_id,
          expected_roster,
          expected_lifecycle: saved ? "saved" : "active",
          confirm: true,
        }),
      })
      if (!x.ok) {
        formError(x.message)
        return
      }
      closeModal()
      toast(x.message)
      app.detail = null
      renderRoute("sessions")
    },
  )
}
var openRemoveModal = function (name, id, role, channel_id, expected_roster) {
  modal(
    "Remove agent",
    '<p class="settings-note">Remove <strong>' +
      esc(role) +
      '</strong> from OpenComms? This severs only the channel link. The native provider process continues running.</p><div class="notice">Member: ' +
      esc(id) +
      '</div><p class="form-error"></p>',
    "Remove agent",
    async function () {
      var x = await api("/api/sessions/" + encodeURIComponent(name) + "/members/remove", {
        method: "POST",
        body: JSON.stringify({
          channel_id,
          expected_roster,
          expected_lifecycle: "active",
          target_session_id: id,
          confirm: true,
        }),
      })
      if (!x.ok) {
        formError(x.message)
        return
      }
      closeModal()
      toast(x.message)
      openDetail(name)
    },
  )
}
var openAssignTaskModal = function (agentRows, channels) {
  const workers = taskWorkers(agentRows, channels)
  if (!workers.length) {
    modal(
      "Assign task",
      "<p>No idle or running worker is linked to an active, unpaused channel. Inspect Agents for host and workspace details.</p>",
      "Assign task",
      null,
    )
    return
  }
  modal(
    "Assign task",
    '<p class="settings-note">Send one assignment to the selected member. Acknowledgement confirms receipt. Completion needs evidence and an independent review.</p>' +
      workerPicker(workers) +
      '<label class="field">Title<input id="taskTitle" name="title" maxlength="200" required placeholder="Verify message ordering"></label>' +
      '<label class="field">Task body<textarea id="taskBody" name="task_body" maxlength="90000" required placeholder="What to do, constraints and the expected result"></textarea></label>' +
      '<label class="field">Acceptance criteria · one per line<textarea name="acceptance_criteria" required></textarea></label>' +
      '<div class="inline-fields"><label class="field">Scope<input name="scope" maxlength="4000"></label><label class="field">Review limit<input name="max_review_rounds" type="number" min="1" max="20" value="3" required></label></div>' +
      '<label class="field">Dependencies · one task ID per line<textarea name="dependencies"></textarea></label>' +
      '<label class="field">Advisory file ownership · one path per line<textarea name="ownership"></textarea></label>' +
      '<label class="check"><input type="checkbox" name="allow_ownership_conflict"> I have reviewed and accept any overlapping file ownership.</label><p class="form-error" role="alert"></p>',
    "Assign task",
    async (fd) => {
      const destination = workerTarget(fd, workers)
      if (!destination) return formError("Choose a worker and a channel with a matching workspace.")
      const { channel, ...target } = destination
      const title = fd.get("title").trim(),
        body = fd.get("task_body").trim(),
        criteria = lines(fd.get("acceptance_criteria"))
      if (!title || !body || !criteria.length)
        return formError("Provide a title, a task description and at least one acceptance criterion.")
      const r = await postJson("/api/orchestrator/tasks/assign", {
        ...target,
        task: {
          title,
          body,
          channel,
          allow_ownership_conflict: fd.has("allow_ownership_conflict"),
          acceptance_criteria: criteria,
          scope: String(fd.get("scope") || ""),
          max_review_rounds: Number(fd.get("max_review_rounds")),
          dependencies: lines(fd.get("dependencies")),
          ownership: lines(fd.get("ownership")),
        },
      })
      if (!r.ok) return formError(r.message)
      closeModal()
      toast(r.message)
      resetBoard()
      renderTasks()
    },
  )
  bindWorkerPicker(workers)
}
var openAuditModal = function () {
  modal(
    "Audit log — owner only",
    '<p class="settings-note">The audit log records trust-relevant events (approvals, revocations, denials) in append-only form. Owner-only: the confirm token is required to read it and is never logged.</p><div class="field"><label for="auditToken">Owner confirm token</label><input id="auditToken" name="confirm_token" type="password" autocomplete="off" required placeholder="Enter the owner confirm token" /><div class="field-help">Same token as node approval; available to the local owner in the selected project .opencomms/orchestrator.json under trust.owner_confirm_token; cleared after this action.</div></div><p class="form-error"></p>',
    "Open audit log",
    async function (fd) {
      var token = String(fd.get("confirm_token") || "")
      if (!token) {
        formError("The owner confirm token is required.")
        return
      }
      var x = await api("/api/orchestrator/audit", {
        method: "POST",
        body: JSON.stringify({ confirm_token: token, since: 0 }),
      })
      fd.set("auditToken", "")
      if (!x.ok) {
        formError(x.message)
        return
      }
      closeModal()
      var page = x.data || {}
      var audit = page.audit || []
      var h =
        '<div class="toolbar"><div><h2>Audit log</h2><p>Owner-only, append-only trust event log.</p></div><button id="backActivity">← Activity</button></div><div class="grid" style="grid-template-columns:1fr">'
      if (!audit.length) h += '<div class="empty">No audit events recorded.</div>'
      audit.forEach(function (e) {
        h +=
          '<div class="agent"><div class="agent-row"><div><div class="agent-role">' +
          esc(e.message || e.type || "(event)") +
          '<span class="badge orchestration">' +
          esc(e.type || "event") +
          "</span></div>" +
          (e.agent_id ? '<div class="agent-identity">agent: <code>' + esc(e.agent_id) + "</code></div>" : "") +
          (e.node_id ? '<div class="agent-identity">node: <code>' + esc(e.node_id) + "</code></div>" : "") +
          '</div><div class="agent-actions"><span class="muted">' +
          esc(e.at ? new Date(e.at).toLocaleString() : "") +
          "</span></div></div></div>"
      })
      h += "</div>"
      $("#view").innerHTML = h
      var bb = $("#backActivity")
      if (bb)
        bb.onclick = function () {
          renderActivity()
        }
    },
  )
}
`
