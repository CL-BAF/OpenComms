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
  let pending = false,
    reviewing = false
  form.dataset.operationId = requestId()
  // Capture prefilled values after the caller populates the controls. Keep
  // operator edits solely in the original form, including after a refusal.
  const initial = new WeakMap(),
    touched = new Set()
  const editable = (el) =>
    onSubmit &&
    el.name &&
    el.matches("input,textarea,select") &&
    !el.matches('input[type="hidden"],input[type="password"],input[type="search"],#projectPathInput') &&
    !["decision", "verified", "reviewed", "confirm", "confirm_token", "allow_ownership_conflict"].includes(el.name)
  const value = (el) => (el.type === "checkbox" || el.type === "radio" ? el.checked : el.value)
  queueMicrotask(() => {
    for (const el of form.elements) if (editable(el)) initial.set(el, value(el))
  })
  const track = (e) => {
    if (editable(e.target)) touched.add(e.target)
  }
  form.addEventListener("input", track)
  form.addEventListener("change", track)
  const dirty = () => form.dataset.edited === "true" || Array.from(touched).some((el) => initial.get(el) !== value(el))
  const close = () => {
    if (pending || reviewing || !form.isConnected) return
    if (!dirty()) return closeModal()
    const before = document.activeElement,
      scroll = dialog.scrollTop,
      heading = dialog.querySelector(".modal-head"),
      prompt = document.createElement("div")
    reviewing = true
    form.hidden = heading.hidden = true
    prompt.innerHTML =
      '<div class="modal-head"><h2 id="discardTitle">Discard edits?</h2></div>' +
      '<div class="modal-body"><p id="discardHint">Closing this form will lose your unsaved edits. Check the outcome of any earlier submission separately.</p></div>' +
      '<div class="modal-foot"><button type="button" class="primary" id="modalKeep">' +
      (form.dataset.requiresRefresh === "true" ? "Review form" : "Keep editing") +
      '</button><button type="button" class="danger" id="modalDiscard">Discard edits</button></div>'
    dialog.append(prompt)
    dialog.setAttribute("role", "alertdialog")
    dialog.setAttribute("aria-labelledby", "discardTitle")
    dialog.setAttribute("aria-describedby", "discardHint")
    const keep = $("#modalKeep")
    keep.onclick = () => {
      if (!prompt.isConnected) return
      reviewing = false
      prompt.remove()
      dialog.setAttribute("role", "dialog")
      dialog.setAttribute("aria-labelledby", "modalTitle")
      dialog.removeAttribute("aria-describedby")
      form.hidden = heading.hidden = false
      dialog.scrollTop = scroll
      const target =
        dialog.contains(before) && !before.disabled && before.getClientRects().length ? before : $("#modalCancel")
      target.focus({ preventScroll: true })
    }
    $("#modalDiscard").onclick = () => {
      if (prompt.isConnected) closeModal()
    }
    keep.focus()
  }
  $("#modalClose").onclick = close
  $("#modalCancel").onclick = close
  $("#modalBackdrop").onmousedown = (e) => {
    if (e.target === e.currentTarget) e.preventDefault()
  }
  $("#modalBackdrop").onclick = (e) => {
    if (e.target === e.currentTarget) close()
  }
  const perform = async (fn) => {
    // A disabled submit button alone does not prevent form.requestSubmit().
    if (pending || reviewing || !fn || !form.isConnected || form.dataset.requiresRefresh === "true") return
    pending = true
    // Capture FormData before locking the controls. Keep the reviewed
    // inputs unchanged across asynchronous checks and the eventual write.
    const enabled = Array.from(dialog.querySelectorAll("button:enabled,input:enabled,select:enabled,textarea:enabled"))
    enabled.forEach((b) => (b.disabled = true))
    form.setAttribute("aria-busy", "true")
    $("#modalPending").textContent = "Working…"
    formError("")
    let restoreFocus
    try {
      restoreFocus = await fn()
    } catch {
      if (form.isConnected) formError("The operation failed. Check its outcome and Diagnostics before retrying.")
    } finally {
      pending = false
      if (form.isConnected) {
        form.removeAttribute("aria-busy")
        for (const control of enabled) {
          if (form.dataset.requiresRefresh !== "true" || control.matches("#modalCancel,#modalClose"))
            control.disabled = false
        }
        $("#modalPending").textContent = ""
        // A failed picker may ask for focus on the editable path. Move
        // focus only after enabling the controls on this same form.
        if (restoreFocus?.isConnected && form.contains(restoreFocus)) restoreFocus.focus()
        else if (document.activeElement === document.body) $("#modalCancel").focus({ preventScroll: true })
      }
    }
  }
  // A review can replace the draft under the pointer between the clicks of one double-click.
  // Keyboard and assistive activations have detail 0 and still work on the first press.
  form.querySelector('[type="submit"]').addEventListener("click", (e) => {
    if (e.detail > 1) e.preventDefault()
  })
  form.onsubmit = function (e) {
    e.preventDefault()
    if (reviewing || !onSubmit) return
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
    if (e.key === "Enter" && e.repeat && !e.isComposing && !e.target.matches("textarea,[contenteditable]"))
      e.preventDefault()
    if (e.key === "Escape" && !e.isComposing) {
      e.preventDefault()
      if (!e.repeat) {
        if (reviewing) $("#modalKeep").click()
        else close()
      }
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
// The modal footer stays visible while the review scrolls underneath it.
// Offer approval only after the entire review has been on screen, in order. Keep
// the navigation button separate so the last page turn cannot submit the decision.
function reviewPages(form) {
  const dialog = form.closest(".modal"),
    body = form.querySelector(".modal-body")
  // formError appends validation feedback underneath the actual review.
  // A missing check mark must not erase the pages the user already read.
  const endOfReview = document.createElement("span")
  endOfReview.setAttribute("aria-hidden", "true")
  endOfReview.style.display = "block"
  body.append(endOfReview)
  const reviewHeight = (rect) => Math.max(0, endOfReview.getBoundingClientRect().top - rect.top)
  const head = dialog.querySelector(".modal-head"),
    foot = form.querySelector(".modal-foot")
  const submit = form.querySelector("[type=submit]")
  const next = document.createElement("button")
  next.id = "reviewNext"
  next.type = "button"
  next.className = "primary"
  submit.before(next)
  let through = 0,
    layout = ""
  const measure = () => {
    if (!form.isConnected || !endOfReview.isConnected || form.dataset.requiresRefresh === "true") {
      next.hidden = true
      return false
    }
    const rect = body.getBoundingClientRect()
    const start = Math.max(0, head.getBoundingClientRect().bottom - rect.top)
    const height = reviewHeight(rect)
    const end = Math.min(height, foot.getBoundingClientRect().top - rect.top)
    const size = rect.width + "x" + height
    if (layout !== size) {
      through = 0
      layout = size
    }
    const gap = start > through + 1
    if (!gap) through = Math.max(through, end)
    const done = height > 0 && through >= height - 1
    const focused = document.activeElement === next
    next.hidden = done
    submit.hidden = !done
    const label = gap ? "Show skipped text" : "Review next"
    if (next.textContent !== label) next.textContent = label
    if (done && focused) form.querySelector("#modalCancel").focus({ preventScroll: true })
    return done
  }
  const advance = () => {
    if (measure()) return
    dialog.scrollTop = Math.max(0, through - 20)
    measure()
  }
  next.onclick = advance
  dialog.addEventListener("scroll", measure)
  const observer = new ResizeObserver(() => {
    if (!form.isConnected) return observer.disconnect()
    measure()
  })
  observer.observe(dialog)
  observer.observe(body)
  form.addEventListener(
    "submit",
    (e) => {
      if (!measure()) {
        e.preventDefault()
        e.stopImmediatePropagation()
      }
    },
    true,
  )
  // A double-click or held Enter on the page button cannot also approve.
  submit.addEventListener("click", (e) => {
    if (e.detail > 1) e.preventDefault()
  })
  dialog.addEventListener("keydown", (e) => {
    if (e.repeat && (e.key === "Enter" || e.key === " ")) e.preventDefault()
  })
  measure()
  // A decision form can change its fields below the request. Keep the
  // unchanged facts on record while requiring the new effect to be seen.
  return (changed) => {
    const rect = body.getBoundingClientRect()
    const prefix = Math.max(0, changed.getBoundingClientRect().top - rect.top)
    through = layout.startsWith(rect.width + "x") ? Math.min(through, prefix) : 0
    layout = rect.width + "x" + reviewHeight(rect)
    measure()
  }
}

var openProjectModal = async function () {
  if (projectModalPending) return
  projectModalPending = true
  const changed = async (x) => {
    if (!handle.form.isConnected || consoleLink.closed) return
    if (x.outcome === "uncertain" || x.outcome === "unknown" || (x.ok && !x.data?.current_project)) {
      closeModal()
      consoleLink.unconfirmedSelection()
      return
    }
    if (!x.ok) {
      formError(x.message || "Select an existing project.")
      if (x.outcome === "not_executed") return $("#projectPathInput")
      return
    }
    ++projectEpoch
    ++viewToken
    capabilityData = {}
    closeModal()
    $("#view").replaceChildren()
    await consoleLink.selected(x, app.route)
    if (!$("#accessDialog")) toast(x.message)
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
`
