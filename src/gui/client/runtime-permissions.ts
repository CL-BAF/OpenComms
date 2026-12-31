/** Native runtime permission controls. Host permissions have a separate protocol. */
export const RUNTIME_PERMISSIONS = String.raw`
const rtPermissionText = (value, json = false) => showFormatting(cleanDisplayLine(value), json ? "json" : true)
const rtPermissionVisible = (value, max) =>
  typeof value === "string" &&
  !!value &&
  value.length <= max &&
  value === value.trim() &&
  !rtHidden(value) &&
  showFormatting(cleanDisplayLine(value)) === value &&
  !/\p{Cs}/u.test(value)
function rtReadableProject(project) {
  return rtPermissionVisible(project, 4096) && rtPermissionVisible(showFormatting(project, true), 4096)
}
function rtRestrictionProject(project) {
  return rtPermissionRestrictionPath(project, rtPermissionVisible, showFormatting, rtHidden)
}
function rtPolicyProjectFact(project) {
  return rtReadableProject(project) ? ["Project", project] : ["Project (JSON)", rtRestrictionProject(project)]
}
function rtCanWithdraw(policy, entry) {
  const grant = policy.grants.includes(entry)
  return (
    (grant || (policy.rules.includes(entry) && entry.effect === "allow")) &&
    rtPermissionEntryVisible(entry, grant, rtPermissionVisible)
  )
}
function rtPermissionFacts(facts) {
  return (
    '<dl class="rt-facts rt-perm-facts">' +
    facts
      .map(([key, value]) => {
        const wide = key === "Arguments" && value.length > 400 ? ' class="rt-full-line"' : ""
        const shown = rtPermissionText(value, key === "Arguments" || key.endsWith(" (JSON)"))
        const body = wide
          ? permissionLines(shown)
              .map((line) => esc(line))
              .join("<br>")
          : esc(shown)
        return "<dt" + wide + ">" + esc(key) + "</dt><dd" + wide + '><bdi dir="ltr">' + body + "</bdi></dd>"
      })
      .join("") +
    "</dl>"
  )
}
function rtPermissionCard(req, compact) {
  return (
    '<div class="perm-card" data-rt-perm="' +
    esc(req.id) +
    '"><div class="perm-meta"><strong>' +
    esc(rtPermissionText(req.agent_name || req.agent_id)) +
    "</strong> requests <strong>" +
    esc(rtPermissionText(req.tool)) +
    "</strong></div>" +
    (compact ? "" : '<p class="perm-meta">' + esc(rtPermissionText(req.consequences)) + "</p>") +
    (req.review_required === true ? '<p class="perm-meta">Open the review to read the full file change.</p>' : "") +
    '<div class="permission-buttons"><button type="button" class="danger" data-rt-decide="deny">Deny</button>' +
    '<button type="button" data-rt-review>Review request…</button></div></div>'
  )
}
function rtPermissionTarget() {
  return { project: runtimeSnap?.project, epoch: projectEpoch, policy: runtimeSnap?.permissions }
}
function rtKnownPolicy(policy) {
  return (
    rtPermissionSnapshotKnown(policy) &&
    typeof policy.policy_revision === "string" &&
    /^[0-9a-f]{64}$/.test(policy.policy_revision)
  )
}
function rtWirePermissionActions(root) {
  const origin = rtPermissionTarget()
  const changes = rtPermissionRecovery(origin.policy, rtPermissionVisible)
  const link = root.querySelector("[data-rt-policy-link]")
  if (link) link.onclick = () => renderRoute("runtime-permissions")
  for (const card of root.querySelectorAll("[data-rt-perm]")) {
    if (changes.blocked) {
      card.querySelectorAll("button").forEach((button) => (button.disabled = true))
      continue
    }
    if (!rtReadableProject(origin.project)) {
      const review = card.querySelector("[data-rt-review]")
      review.disabled = true
      review.title = "The project path contains hidden text. Only denial is available."
    }
    const req = rtPending().find((r) => r.id === card.dataset.rtPerm)
    const current = () =>
      origin.epoch === projectEpoch &&
      req &&
      origin.project === runtimeSnap?.project &&
      JSON.stringify(req) === JSON.stringify(rtPending().find((r) => r.id === req.id))
    const fresh = () => card.isConnected && current() && !$("#modalForm")
    card.querySelector("[data-rt-review]").onclick = async () => {
      if (!fresh()) return toast("Refresh the current permission requests.")
      if (req.review_required !== true || req.incomplete !== true) return rtReviewPermission(origin, req)
      const { form } = modal("Review permission", '<p role="status">Loading the complete file change…</p>')
      const result = await api("/api/runtime/permissions", {
        method: "POST",
        body: JSON.stringify({ action: "review", request_id: req.id }),
      }).catch(() => null)
      if (!form.isConnected) return
      const full = await completePermissionReview(result, origin.project, req)
      if (!form.isConnected) return
      if (!current() || !full)
        return modal(
          "Request unavailable",
          "<p>Could not verify the complete file change. Refresh the pending requests. You can deny the call or ask for a smaller change.</p>",
        )
      rtReviewPermission(origin, req, full)
    }
    const deny = card.querySelector("[data-rt-decide]")
    deny.onclick = async () => {
      if (!fresh()) return toast("Refresh the current permission requests.")
      deny.disabled = true
      try {
        await rtApplyPermission(origin, { action: "decide", decision: "deny", request_id: req.id }, req)
      } finally {
        deny.disabled = false
      }
    }
  }
}

function rtPolicyNotice(policy, link = false) {
  if (!policy || (!policy.storage_unverified && !policy.unsaved_policy && !policy.recording_issue)) return ""
  const changes = rtPermissionRecovery(policy, rtPermissionVisible)
  return (
    '<div class="rt-policy-note"><p>' +
    esc(changes.message || "A permission record or notification may be incomplete.") +
    "</p>" +
    (link ? '<button class="small" type="button" data-rt-policy-link>Check permissions</button>' : "") +
    "</div>"
  )
}

async function rtApplyPermission(origin, body, previous, form) {
  const same = () => origin.epoch === projectEpoch && (!form || form.isConnected)
  const stop = (message) => {
    if (!form || !same()) return toast(message)
    form.dataset.requiresRefresh = "true"
    formError(message)
  }
  if (!same()) return stop("The project changed. Nothing was sent.")
  const latest = await api("/api/runtime").catch(() => null)
  const view = latest?.ok && latest.data
  const perms = view?.permissions
  if (!rtKnownPolicy(perms))
    return stop("Could not check the current permissions. Nothing was sent. Close and refresh.")
  const recovery = rtPermissionRecovery(perms, rtPermissionVisible)
  if (recovery.blocked) return stop(recovery.message + " Nothing was sent.")
  const before = body.action === "decide" ? perms.pending : [...perms.grants, ...perms.rules]
  const targets = previous && before.filter((item) => item?.id === previous.id)
  if (
    !same() ||
    view?.available !== true ||
    typeof origin.project !== "string" ||
    !origin.project ||
    view.project !== origin.project ||
    (previous && (targets.length !== 1 || JSON.stringify(previous) !== JSON.stringify(targets[0])))
  ) {
    return stop("The project or permission changed or could not be checked. Nothing was sent. Close and refresh.")
  }
  if (
    (body.action === "save_policy" && !recovery.pending) ||
    JSON.stringify(perms.unsaved_policy) !== JSON.stringify(origin.policy?.unsaved_policy)
  )
    return stop("Unsaved restrictions changed. Nothing was sent. Close and refresh before reviewing again.")
  if (!rtReadableProject(origin.project)) {
    const denial = body.action === "decide" && body.decision === "deny" && previous && body.request_id === previous.id
    const withdrawal =
      body.action === "revoke" && previous && body.id === previous.id && rtCanWithdraw(perms, targets[0])
    const saving = body.action === "save_policy" && recovery.pending
    if (!denial && (!rtRestrictionProject(origin.project) || !(saving || withdrawal)))
      return stop("The project path cannot be shown safely. Nothing was sent.")
  }
  if (body.action !== "decide" && perms.policy_revision !== body.expected_policy)
    return stop(
      body.action === "rule"
        ? "Rules or grants changed. Nothing was sent. Go back to review the current policy."
        : "Rules or grants changed. Nothing was sent. Close and refresh before reviewing again.",
    )
  const result = await api("/api/runtime/permissions", { method: "POST", body: JSON.stringify(body) }).catch(() => null)
  if (!same()) return toast("Check permission history in the previous project. Nothing was repeated.")
  if (!rtPermissionReceipt(result, body, previous)) {
    const outcome = rtPermissionFailure(result, body)
    if (outcome === "refused") return stop(rtPermissionText(result.message || "The permission change was refused."))
    // A lost response must never leave a resubmittable form or a Back
    // action that recreates the same policy draft.
    if (form) {
      form.dataset.requiresRefresh = "true"
      const cancel = form.querySelector("#modalCancel")
      cancel.textContent = "Close"
      cancel.onclick = () => closeModal()
    }
    const fresh = await api("/api/runtime").catch(() => null)
    if (!same()) return toast("Check permission history in the previous project. Nothing was repeated.")
    const after = fresh?.ok === true && fresh.data?.project === origin.project ? fresh.data : null
    const message =
      outcome === "active_only"
        ? "Restriction active only in this session. Check storage and review unsaved changes before restarting."
        : outcome === "session_revoked"
          ? "Session grant withdrawn. The permission record could not be saved."
          : "Permission change unconfirmed. " +
            rtPermissionObservation(after, origin.project, body, previous, rtPermissionReceipt) +
            " Nothing was repeated."
    if (after && rtKnownPolicy(after.permissions)) {
      runtimeSnap = after
      updateCounter("runtime-permissions", rtPending().length)
      if (app.route === "runtime-permissions") await renderRuntimePermissions(fresh)
      else rtRenderPanels()
    }
    if (!form && same() && !$("#modalForm")) {
      modal("Check permission outcome", "<p>" + esc(message) + "</p>")
      return
    }
    return stop(message)
  }
  if (form) closeModal()
  toast(
    body.action === "save_policy"
      ? "Active policy saved."
      : body.action === "revoke"
        ? "Revoked."
        : body.action === "rule"
          ? "Rule added."
          : body.decision === "deny"
            ? "Denied."
            : "Approved.",
  )
  if (app.route === "runtime-permissions") return renderRuntimePermissions()
  await rtLoad()
  if (origin.epoch === projectEpoch) rtRenderPanels()
}
function rtReviewPermission(origin, req, full) {
  const details = runtimePermissionReview(full?.request ?? req, cleanDisplayLine, showFormatting, rtHidden)
  const facts = rtPermissionFacts([["Project", origin.project], ...details.facts])
  if (details.issue || !rtReadableProject(origin.project)) {
    return modal(
      "Request unavailable",
      "<p>" + esc(details.issue || "The project path is hidden. Verify its identity before deciding.") + "</p>",
    )
  }
  const canSave = typeof req.binding === "string" && /^[a-f0-9]{32}$/.test(req.binding)
  const sessionLabel = sessionGrantLabel(req.category)
  const choices = canSave
    ? '<option value="scope">Scope for this session</option><option value="session">' +
      sessionLabel +
      ' this session</option><option value="persistent">Persistent rule for this agent</option>'
    : ""
  const { form } = modal(
    "Review permission",
    '<p class="muted">Request details are untrusted. Review the effects before allowing this call.</p>' +
      rtPolicyNotice(origin.policy) +
      facts +
      '<label>Allow<select name="decision"><option value="once">This call only</option>' +
      choices +
      "</select></label>" +
      '<label id="rtScopeLabel" hidden>Scope pattern<textarea name="scope" rows="2" spellcheck="false"></textarea><span class="field-help">Use an exact value or end a prefix with *. Up to 2,000 characters.</span></label>' +
      '<label id="rtDurationLabel" hidden>Limit in minutes<input name="minutes" type="text" inputmode="numeric" placeholder="Until session ends"><span class="field-help">Optional, from 1 to 10,080 minutes. Ends sooner if the agent stops.</span></label>' +
      '<div id="rtGrantEffect" role="status"></div><label class="check"><input name="reviewed" type="checkbox"> I reviewed this access</label>',
    "Allow call",
    async (fd) => {
      const decision = fd.get("decision")
      const body = { action: "decide", request_id: req.id, decision }
      if (full) body.review_id = full.review_id
      if (!["once", "scope", "session", "persistent"].includes(decision)) return formError("Select a decision.")
      if (decision === "scope" || decision === "persistent") {
        const scope = fd.get("scope")
        if (!rtPermissionVisible(scope, 2000))
          return formError("Enter a fully visible scope of 1 to 2,000 characters without surrounding whitespace.")
        if (scope === "*" && req.category === "execute") return formError("Enter a specific command or command prefix.")
        const issue = rtFileScopeIssue(req.tool, scope)
        if (issue) return formError(issue)
        body.scope = scope
      }
      const minutes = fd.get("minutes")
      if (minutes && ["scope", "session"].includes(decision)) {
        if (!/^[1-9][0-9]{0,4}$/.test(minutes) || Number(minutes) > 10080)
          return formError("Enter whole minutes from 1 through 10,080 or leave the time limit empty.")
        body.duration_ms = Number(minutes) * 60000
      }
      if (!fd.has("reviewed")) return formError("Review this access and check the box before approving.")
      await rtApplyPermission(origin, body, req, form)
    },
  )
  const pick = form.elements.decision,
    pattern = form.elements.scope,
    minutes = form.elements.minutes
  pattern.value = req.scope.endsWith("*") ? "" : req.scope
  const describe = () => {
    const choice = pick.value
    const scoped = ["scope", "persistent"].includes(choice)
    const timed = ["scope", "session"].includes(choice)
    $("#rtScopeLabel").hidden = !scoped
    $("#rtDurationLabel").hidden = !timed
    form.elements.reviewed.checked = false
    const effect =
      scoped && !rtPermissionVisible(pattern.value, 2000)
        ? "Enter a scope to review."
        : permissionEffect(choice, req.category, req.scope, scoped ? pattern.value : undefined)
    const values = [["Access", effect]]
    if (scoped && rtPermissionVisible(pattern.value, 2000)) values.push(["Pattern", pattern.value])
    if (timed)
      values.push(["Ends", minutes.value ? "After " + minutes.value + " minutes or at session end" : "At session end"])
    $("#rtGrantEffect").innerHTML = rtPermissionFacts(values)
    form.querySelector("[type=submit]").textContent =
      choice === "once"
        ? "Allow once"
        : choice === "persistent"
          ? "Save rule"
          : choice === "session"
            ? "Allow " + sessionLabel.toLowerCase()
            : "Allow scope"
  }
  form.dataset.rtPermission = "true"
  describe()
  form.querySelector("#modalCancel").focus({ preventScroll: true })
  const changed = reviewPages(form)
  pick.onchange =
    pattern.oninput =
    minutes.oninput =
      () => {
        describe()
        changed(pick.parentElement)
      }
}

function rtRuleSummary(item) {
  const rule = !!item.effect
  const agent = rule ? item.agent : item.agent_id
  const values = [
    ["Agent", agent === "*" ? "* · every agent" : agent],
    ["Tool", item.tool === "*" ? "* · every tool" : item.tool],
    ["Scope", item.scope],
    ["Access", rule ? item.effect : item.kind],
  ]
  if (!rule) values.push(["Ends", item.expires_at ? stamp(item.expires_at) : "At session end"])
  else {
    if (item.origin === "decision") values.push(["Applies to", "The approved agent context"])
    else if (item.origin === "operator" || item.effect !== "allow")
      values.push(["Applies to", "All matching contexts in this project"])
    else values.push(["Applies to", "Inactive · unverified origin"])
    if (item.note) values.push(["Note", item.note])
  }
  return values
}
function rtPolicyEntries(policy, item) {
  // Scope, context binding and validity still depend on the future call.
  // Show other entries for this agent and tool without claiming they all apply.
  const shares = (left, right) => left === "*" || right === "*" || left === right
  const entries = [...policy.grants, ...policy.rules].filter(
    (entry) => shares(item.agent, entry.agent ?? entry.agent_id) && shares(item.tool, entry.tool),
  )
  if (!entries.length) return ""
  return (
    "<h3>Check existing access</h3><p>These entries share the agent and tool. Compare their scopes and contexts.</p>" +
    entries
      .map((entry) =>
        rtPermissionFacts([
          [entry.effect ? "Rule" : "Grant", entry.id],
          ...rtRuleSummary(entry).filter(([key]) => key !== "Note"),
        ]),
      )
      .join("")
  )
}
function rtPermissionPolicy(origin, item, adding) {
  if (!rtKnownPolicy(origin.policy) || origin.epoch !== projectEpoch)
    return toast("Refresh to check the current policy.")
  if (
    !rtReadableProject(origin.project) &&
    (adding || !rtRestrictionProject(origin.project) || !rtCanWithdraw(origin.policy, item))
  )
    return toast("The project path cannot be shown safely. This change is unavailable.")
  const rule = !!item.effect
  const advice = permissionPolicyAdvice(item.effect, item.tool)
  const message = adding
    ? advice.result + " This rule stays in this project across restarts."
    : ["deny", "ask"].includes(item.effect)
      ? "Removing this policy can allow calls under another rule, grant or profile."
      : "Matching calls will follow the remaining policy."
  const body = adding ? { action: "rule", ...item } : { action: "revoke", id: item.id }
  body.expected_policy = origin.policy.policy_revision
  const { form } = modal(
    adding ? "Review policy rule" : rule ? "Revoke this rule?" : "Revoke this grant?",
    rtPolicyNotice(origin.policy) +
      rtPermissionFacts([
        rtPolicyProjectFact(origin.project),
        ...rtRuleSummary(adding ? { ...item, origin: "operator" } : item),
      ]) +
      (adding ? "<p>" + esc(advice.scope) + "</p><p>" + esc(advice.order) + "</p>" : "") +
      '<p class="field-help">' +
      esc(message) +
      "</p>" +
      (adding ? rtPolicyEntries(origin.policy, item) : "") +
      '<label class="check"><input type="checkbox" name="reviewed"> I reviewed this change</label>',
    adding ? "Save rule" : "Revoke",
    async (fd) => {
      if (!fd.has("reviewed")) return formError("Review the policy and check the box first.")
      await rtApplyPermission(origin, body, adding ? null : item, form)
    },
  )
  const cancel = form.querySelector("#modalCancel")
  if (adding) {
    cancel.textContent = "Back"
    cancel.onclick = async () => {
      if (form.dataset.requiresRefresh !== "true") return rtAddRule(origin, item)
      cancel.disabled = true
      const latest = await rtLoad()
      if (!form.isConnected) return
      cancel.disabled = false
      if (
        !latest.ok ||
        origin.epoch !== projectEpoch ||
        latest.data?.project !== origin.project ||
        !latest.data.available ||
        !rtKnownPolicy(latest.data.permissions)
      )
        return formError("Cannot verify the current policy. Close and refresh.")
      rtAddRule(rtPermissionTarget(), item)
    }
  }
  cancel.focus({ preventScroll: true })
  reviewPages(form)
}
function rtAddRule(origin, draft) {
  if (origin.epoch !== projectEpoch || !rtReadableProject(origin.project))
    return toast("Check the current project's identity before changing policy.")
  const { form } = modal(
    "New policy rule",
    "<p>Applies across matching agent contexts in this project. Enter * explicitly to match all agents or tools.</p>" +
      '<label>Effect<select name="effect"><option value="ask">Ask</option><option value="deny">Deny</option><option value="allow">Allow</option></select></label>' +
      '<label>Agent ID<input name="agent" placeholder="master or an agent ID"></label>' +
      '<label>Tool<input name="tool" placeholder="For example, write_file"></label>' +
      '<label>Scope<textarea name="scope" aria-describedby="rtScopeHelp" rows="2" spellcheck="false"></textarea></label>' +
      '<p id="rtScopeHelp" class="field-help"></p>' +
      '<p class="field-help">For files use a workspace-relative path like docs/report.txt or docs/*. File rules do not limit programs run by a command.</p>' +
      '<label>Note (optional)<input name="note"></label>',
    "Review rule",
    (fd) => {
      const item = { effect: fd.get("effect") }
      if (!["ask", "allow", "deny"].includes(item.effect)) return formError("Select an effect.")
      for (const [key, label, max] of [
        ["agent", "Agent ID", 64],
        ["tool", "Tool", 120],
        ["scope", "Scope", 2000],
        ["note", "Note", 200],
      ]) {
        const value = fd.get(key)
        if (key === "note" && value === "") continue
        if (!rtPermissionVisible(value, max)) {
          formError(label + " must be visible and contain 1 to " + max + " characters, with no surrounding whitespace.")
          return form.elements[key]
        }
        item[key] = value
      }
      if (item.effect === "allow" && ["*", "run_command"].includes(item.tool) && item.scope === "*")
        return formError("Select a specific tool or a command scope. Allow cannot cover every command.")
      const issue = rtFileScopeIssue(item.tool, item.scope)
      if (issue) {
        formError(issue)
        return form.elements.scope
      }
      rtPermissionPolicy(origin, item, true)
    },
  )
  form.dataset.rtRuleForm = "true"
  if (draft) {
    for (const key of ["effect", "agent", "tool", "scope", "note"]) form.elements[key].value = draft[key] ?? ""
    form.dataset.edited = "true"
  }
  const describe = () => {
    const effect = form.elements.effect.value
    form.elements.scope.placeholder = effect === "deny" ? "Text anywhere or *" : "Exact value or prefix*"
    form.querySelector("#rtScopeHelp").textContent = permissionPolicyAdvice(effect, form.elements.tool.value).scope
  }
  form.elements.effect.onchange = describe
  form.elements.tool.oninput = describe
  describe()
}
function rtPermissionTable(rows, headings) {
  return (
    '<div class="table-wrap"><table class="rt-table"><thead><tr>' +
    headings.map((label) => "<th>" + label + "</th>").join("") +
    "</tr></thead><tbody>" +
    rows.join("") +
    "</tbody></table></div>"
  )
}
function rtPermissionRows(items) {
  return rtPermissionTable(
    items.map((item) => {
      const agent = item.agent_id || item.agent
      const name = agent === "*" ? "Every agent" : rtAgentName(agent)
      const status = item.effect
        ? item.effect === "allow" && !item.origin
          ? "Inactive"
          : words(item.effect)
        : item.expires_at
          ? stamp(item.expires_at)
          : "Session"
      return (
        "<tr><td><bdi>" +
        esc(rtPermissionText(name)) +
        "</bdi>" +
        (name === agent ? "" : "<br><small>" + esc(rtPermissionText(agent)) + "</small>") +
        "</td><td><bdi>" +
        esc(rtPermissionText(item.tool)) +
        '</bdi></td><td><bdi class="rt-scope">' +
        esc(rtPermissionText(item.scope)) +
        "</bdi>" +
        (item.note ? "<br><small>" + esc(rtPermissionText(item.note)) + "</small>" : "") +
        "</td><td>" +
        esc(rtPermissionText(status)) +
        '</td><td><button class="small" data-rt-revoke="' +
        esc(item.id) +
        '">Revoke…</button></td></tr>'
      )
    }),
    ["Agent", "Tool", "Scope", items[0].effect ? "Effect" : "Ends", ""],
  )
}
function rtReviewSavePolicy(origin, changes) {
  if (
    !changes.pending ||
    origin.epoch !== projectEpoch ||
    (!rtReadableProject(origin.project) && !rtRestrictionProject(origin.project))
  )
    return toast("Refresh the project to review its unsaved policy.")
  const entries = (title, items) =>
    !items.length
      ? ""
      : '<h3 class="rt-policy-section">' +
        esc(title) +
        "</h3>" +
        items.map((item) => rtPermissionFacts([["Rule", item.id], ...rtRuleSummary(item)])).join("")
  const { form } = modal(
    "Save active restrictions?",
    rtPermissionFacts([rtPolicyProjectFact(origin.project)]) +
      "<p>Keep these changes after restart. Current grants and decisions stay as they are.</p>" +
      entries("Save these restrictions", changes.active) +
      entries("Remove these saved allow rules", changes.stored) +
      '<label class="check"><input type="checkbox" name="reviewed"> I reviewed these restrictions</label>',
    "Save policy",
    async (fd) => {
      if (!fd.has("reviewed")) return formError("Review the restrictions and check the box first.")
      await rtApplyPermission(
        origin,
        { action: "save_policy", expected_policy: origin.policy.policy_revision },
        null,
        form,
      )
    },
  )
  form.querySelector("#modalCancel").focus({ preventScroll: true })
  reviewPages(form)
}
function rtPermissionWarning(policy, changes, active) {
  const issue =
    policy.recording_issue === true
      ? "<p>A permission record or notification may be incomplete. Check the decision history and project storage.</p>"
      : ""
  if (!changes.message && !issue) return ""
  const title = changes.blocked
    ? "Permission storage unavailable"
    : changes.pending
      ? "Unsaved restrictions"
      : "Check permission records"
  return (
    '<section class="panel-block rt-policy-warning" role="alert"><h3>' +
    esc(title) +
    "</h3>" +
    (changes.message ? "<p>" + esc(changes.message) + "</p>" : "") +
    issue +
    (changes.pending && active ? '<button type="button" id="rtSavePolicy">Review and save…</button>' : "") +
    "</section>"
  )
}
async function renderRuntimePermissions(recovered) {
  const token = viewToken,
    epoch = projectEpoch
  runtimeLoop++
  const r = recovered?.data === runtimeSnap && recovered?.ok === true ? recovered : await rtLoad()
  if (token !== viewToken || epoch !== projectEpoch || app.route !== "runtime-permissions") return
  if (!r.ok) {
    if (refreshQueued) return toast(r.message)
    $("#view").innerHTML = unavailable("Runtime permissions", r)
    wireRecovery(renderRuntimePermissions)
    return
  }
  if (rtRenderWithheld(r.data)) return
  const origin = rtPermissionTarget()
  const facts = rtFacts(r.data)
  const perms = r.data?.permissions || {}
  if (r.data?.available !== true || !rtKnownPolicy(perms)) {
    $("#view").innerHTML =
      '<div class="toolbar"><h2>Runtime permissions</h2><button id="rtPermRefresh">Refresh</button></div>' +
      '<div class="panel-block"><h3>' +
      esc(
        facts.kind === "active" ? "Permission status unavailable" : rtStatusTitle[facts.kind] || "Runtime unavailable",
      ) +
      "</h3><p>Pending requests, active grants, rules and decisions are unknown. Refresh when the runtime is available.</p>" +
      (facts.kind === "idle"
        ? facts.configured
          ? '<p>Review the project and any queued work in Chat before starting.</p><button type="button" id="rtPermissionSetup">Open Chat</button>'
          : '<p>Choose a provider and master model first.</p><button type="button" id="rtPermissionSetup">Open runtime settings</button>'
        : "") +
      "</div>"
    $("#rtPermRefresh").onclick = () => renderRuntimePermissions()
    const setup = $("#rtPermissionSetup")
    if (setup) setup.onclick = () => renderRoute(facts.configured ? "chat" : "runtime-settings")
    return
  }
  const list = (key) => (Array.isArray(perms[key]) ? perms[key] : [])
  const pending = list("pending"),
    history = list("history"),
    grants = list("grants"),
    rules = list("rules")
  const changes = rtPermissionRecovery(perms, rtPermissionVisible)
  const active = facts.kind === "active" && !changes.blocked
  const limited = !rtReadableProject(origin.project)
  const canRestrict = limited && !!rtRestrictionProject(origin.project)
  $("#view").innerHTML =
    '<div class="toolbar"><div><h2>Runtime permissions</h2><p>' +
    esc(
      changes.blocked
        ? "Last loaded policy · access cannot be verified"
        : pending.length + " waiting · " + plural(grants.length, "active grant") + " · " + plural(rules.length, "rule"),
    ) +
    '</p></div><button id="rtPermRefresh">Refresh</button></div><div class="rt-settings">' +
    rtPermissionWarning(perms, changes, active) +
    (active && limited
      ? '<div class="rt-policy-note"><p>' +
        (canRestrict
          ? "The project path contains hidden characters. You can deny requests, withdraw grants or Allow rules, and save active restrictions."
          : "The project path cannot be shown safely. Only denial is available. Verify the selected project.") +
        "</p></div>"
      : "") +
    (active || changes.blocked
      ? ""
      : '<p class="muted">' +
        esc(rtStatusTitle[facts.kind] || "The runtime is unavailable") +
        ". Changes require an active runtime.</p>") +
    '<div class="panel-block"><h3>Pending requests</h3>' +
    (pending.length
      ? pending.map((req) => rtPermissionCard(req, false)).join("")
      : '<p class="muted">Nothing is waiting for a decision.</p>') +
    '</div><div class="panel-block"><h3>' +
    (changes.blocked ? "Last loaded grants" : "Active grants") +
    "</h3>" +
    (grants.length
      ? rtPermissionRows(grants)
      : changes.blocked
        ? '<p class="muted">No grants in this snapshot.</p>'
        : '<p class="muted">No standing grants.</p>') +
    '</div><div class="panel-block"><div class="toolbar"><h3>' +
    (changes.blocked ? "Last loaded rules" : "Policy rules") +
    "</h3>" +
    (active ? '<button id="rtAddRule">New rule…</button>' : "") +
    "</div>" +
    '<p class="field-help">' +
    esc(permissionPolicyAdvice().order) +
    "</p>" +
    (rules.length
      ? rtPermissionRows(rules)
      : changes.blocked
        ? '<p class="muted">No rules in this snapshot.</p>'
        : '<p class="muted">No custom rules.</p>') +
    '</div><div class="panel-block"><h3>Decision history</h3>' +
    (history.length
      ? '<label class="rt-decision-find">Find a decision<input id="rtDecisionQuery" type="search" placeholder="Request ID, agent, tool or scope"></label><p class="field-help" id="rtDecisionCount" role="status"></p><div id="rtDecisionHistory">' +
        rtPermissionTable(
          history.map((h) => {
            const d = h.decision
            return (
              "<tr><td>" +
              esc(stamp(d?.at || h.created_at)) +
              "<details><summary>Request ID</summary><code>" +
              esc(rtPermissionText(h.id)) +
              "</code></details>" +
              "</td><td>" +
              esc(rtPermissionText(h.agent_id)) +
              "</td><td>" +
              esc(rtPermissionText(h.tool)) +
              '</td><td><bdi class="rt-scope">' +
              esc(rtPermissionText(d?.scope ?? h.scope)) +
              "</bdi></td><td>" +
              esc(words(h.status)) +
              "</td><td>" +
              (d
                ? esc(words(d.kind) + " · " + words(d.by) + (d.expires_at ? " · until " + stamp(d.expires_at) : ""))
                : "—") +
              "</td></tr>"
            )
          }),
          ["When", "Agent", "Tool", "Scope", "Status", "Decision"],
        ) +
        "</div>"
      : '<p class="muted">No decisions recorded yet.</p>') +
    "</div></div>"
  $("#rtPermRefresh").onclick = () => renderRuntimePermissions()
  const find = $("#rtDecisionQuery")
  if (find) {
    const rows = qAll("#rtDecisionHistory tbody tr", $("#view"))
    const keys = history.map((h) =>
      [h.id, h.agent_id, h.tool, h.scope, h.decision?.scope, h.status, h.decision?.kind].join(" ").toLowerCase(),
    )
    find.oninput = () => {
      const query = find.value.trim().toLowerCase()
      let visible = 0
      rows.forEach((row, i) => {
        row.hidden = !keys[i].includes(query)
        if (!row.hidden) visible++
      })
      $("#rtDecisionCount").textContent = visible + " of " + plural(history.length, "recent decision")
    }
    find.oninput()
  }
  if (!active) {
    qAll("[data-rt-revoke], [data-rt-perm] button", $("#view")).forEach((button) => (button.disabled = true))
    return
  }
  if (limited) {
    $("#rtAddRule").disabled = true
    if ($("#rtSavePolicy")) $("#rtSavePolicy").disabled = !canRestrict
    qAll("[data-rt-revoke]", $("#view")).forEach((button) => {
      const item = [...grants, ...rules].find((entry) => entry.id === button.dataset.rtRevoke)
      button.disabled = !canRestrict || !item || !rtCanWithdraw(perms, item)
    })
  }
  $("#rtAddRule").onclick = () => rtAddRule(origin)
  if ($("#rtSavePolicy")) $("#rtSavePolicy").onclick = () => rtReviewSavePolicy(origin, changes)
  bindAll(
    "[data-rt-revoke]",
    (el) => {
      const previous = [...grants, ...rules].find((item) => item.id === el.dataset.rtRevoke)
      if (previous) rtPermissionPolicy(origin, previous, false)
    },
    $("#view"),
  )
  rtWirePermissionActions($("#view"))
}
`
