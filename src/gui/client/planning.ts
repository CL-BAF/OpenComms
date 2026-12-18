export const PLANNING = String.raw`
const schedulerPath = "/api/orchestrator/scheduler"
function openScheduler(settings) {
  if (typeof settings.policy_revision !== "string" || !/^[a-f0-9]{64}$/.test(settings.policy_revision))
    return toast("Refresh the scheduling policy and check the coordinator version before changing it.")
  const field = (key, title, min, max) =>
    '<label class="field">' +
    title +
    '<input type="number" name="' +
    key +
    '" min="' +
    min +
    '" max="' +
    max +
    '" required value="' +
    esc(settings[key]) +
    '"></label>'
  modal(
    "Scheduling policy",
    "<p>Automatic scheduling assigns ready plans to eligible idle agents while a coordinator is running. It never creates provider sessions. Existing agents may consume quota.</p>" +
      '<label class="check"><input type="checkbox" name="enabled" ' +
      (settings.enabled ? "checked" : "") +
      "> Enable automatic scheduling</label>" +
      '<label class="check"><input type="checkbox" name="paused" ' +
      (settings.paused ? "checked" : "") +
      "> Keep scheduling paused</label>" +
      '<div class="inline-fields">' +
      field("concurrency", "Concurrent tasks", 1, 64) +
      field("max_attempts", "Attempt limit", 1, 5) +
      "</div>" +
      field("retry_base_ms", "Initial retry delay in milliseconds", 5000, 60000) +
      '<label class="check"><input type="checkbox" name="fallback" ' +
      (settings.fallback ? "checked" : "") +
      "> Allow fallback to another eligible worker</label>" +
      '<p class="muted">Fallback is limited to unstarted, undelivered plans. A worker with evidence, prior attempts or an uncertain outcome requires operator review.</p><p class="form-error" role="alert"></p>',
    "Apply policy",
    async (fd) => {
      const body = {
        expected_policy: settings.policy_revision,
        enabled: fd.has("enabled"),
        paused: fd.has("paused"),
        fallback: fd.has("fallback"),
        concurrency: Number(fd.get("concurrency")),
        retry_base_ms: Number(fd.get("retry_base_ms")),
        max_attempts: Number(fd.get("max_attempts")),
      }
      const result = await api(schedulerPath, { method: "POST", body: JSON.stringify(body) })
      if (!result.ok && result.code === "snapshot_changed") {
        const form = $("#modalForm")
        if (form) form.dataset.requiresRefresh = "true"
        formError("Scheduling policy changed. Close this form and review the latest policy before applying changes.")
        return renderPlanning()
      }
      if (!result.ok) return formError(result.message)
      closeModal()
      toast(result.message)
      renderPlanning()
    },
  )
}
function selectChannel(channels) {
  return (
    '<label class="field">Channel<select required name="channel"><option value="">Choose an active channel</option>' +
    channels
      .map((c) => '<option value="' + esc(c.name) + '">' + esc(c.name) + (c.paused ? " · paused" : "") + "</option>")
      .join("") +
    "</select></label>"
  )
}
const listField = (name, label, hint = "One per line") =>
  '<label class="field">' +
  esc(label) +
  '<textarea rows="2" name="' +
  name +
  '" placeholder="' +
  esc(hint) +
  '" maxlength="16000"></textarea></label>'
// Preserve an explicit choice only for the same named stage. Edits can
// insert, remove or reorder stages, including identical labels.
function bindStageRoles() {
  const stages = $("#workflowStages")
  const panel = $("#stageRolePanel")
  const grid = $("#stageRoleGrid")
  const review = $("#stageRoleReview")
  const summary = $("#stageRoleCount")
  const roleInputs = () => [...grid.querySelectorAll("input")]
  let previous = []
  const count = () => {
    const specified = roleInputs().filter((input) => input.value.trim()).length
    summary.textContent = specified ? specified + " of " + previous.length + " specified" : "Optional"
  }
  const render = () => {
    const names = lines(stages.value)
    if (JSON.stringify(names) === JSON.stringify(previous)) return
    const remembered = new Map()
    for (const [i, input] of roleInputs().entries()) {
      const key = previous[i]
      const saved = remembered.get(key) || []
      saved.push(input.value)
      remembered.set(key, saved)
    }
    if (!review.hidden || roleInputs().some((input) => input.value.trim())) {
      review.hidden = false
      review.querySelector("input").checked = false
      panel.open = true
    }
    previous = names
    grid.replaceChildren()
    if (names.length > 16) grid.textContent = "Keep at most 16 stages."
    else
      for (const [i, name] of names.entries()) {
        const label = document.createElement("label")
        label.className = "field"
        label.textContent = i + 1 + ". " + name
        const input = document.createElement("input")
        input.name = "stage_role"
        input.maxLength = 32
        input.placeholder = "Any eligible role"
        input.value = remembered.get(name)?.shift() || ""
        input.oninput = count
        label.append(input)
        grid.append(label)
      }
    count()
  }
  stages.oninput = render
  render()
  return render
}
async function openPlan(workflow = false) {
  const token = viewToken
  const [sessions, templates, allTasks] = await Promise.all([
    api("/api/sessions"),
    workflow ? api("/api/orchestrator/workflows") : Promise.resolve({ ok: true }),
    readTaskIndex(),
  ])
  if (token !== viewToken) return
  const failure = [sessions, templates, allTasks].find((x) => !x.ok)
  if (failure) {
    toast(failure.message)
    return
  }
  const channels = (sessions.data.live || []).filter((c) => c.lifecycle === "active" && c.id)
  if (!channels.length) {
    modal(
      "Create a channel first",
      "<p>Each plan belongs to a live channel in the selected project. Create one before planning work.</p>",
      "Create channel",
      () => {
        closeModal()
        openNewModal()
      },
    )
    return
  }
  const choices = templates.data?.templates || []
  const tasks = allTasks.data?.tasks || []
  let body = '<p class="muted">Planning records work locally. An enabled scheduler may assign eligible tasks.</p>'
  if (workflow)
    body +=
      '<label class="field">Template<select name="template" id="workflowTemplate">' +
      choices.map((t) => '<option value="' + esc(t.id) + '">' + esc(t.name) + "</option>").join("") +
      '</select></label><label class="field">Stages · one per line<textarea name="stages" rows="4" id="workflowStages" required maxlength="1616"></textarea></label>' +
      '<details class="stage-roles" id="stageRolePanel"><summary>Stage roles <span id="stageRoleCount" class="muted"></span></summary>' +
      '<p class="muted">Use a different worker for Review, Verify, Validate and Retest. Channel roles are unique. Leave roles blank to allow any eligible worker.</p>' +
      '<div id="stageRoleGrid"></div><label id="stageRoleReview" class="check" hidden><input name="roles_reviewed" type="checkbox">I checked the roles after editing the stages.</label></details>'
  body +=
    '<div class="inline-fields">' +
    selectChannel(channels) +
    '<label class="field">Priority · 0 to 100<input type="number" name="priority" min="0" max="100" required value="50"></label></div>' +
    '<label class="field">Description<textarea id="planDescription" name="description" rows="3" required maxlength="16000" placeholder="Describe the work and the expected result"></textarea></label>' +
    listField("acceptance_criteria", "Acceptance criteria") +
    listField("ownership", "Paths to own", "Project-relative files or directories") +
    '<details class="form-extra"><summary>Dependencies and agent selection</summary>' +
    (tasks.length
      ? '<label class="field">Dependencies · all must be verified<select name="dependencies" multiple size="4">' +
        tasks
          .map(
            (t) =>
              '<option value="' +
              esc(t.task_id) +
              '">' +
              esc(t.title) +
              " · " +
              esc(words(t.execution_state)) +
              "</option>",
          )
          .join("") +
        "</select></label>"
      : '<p class="muted">No existing tasks to depend on.</p>') +
    '<div class="inline-fields">' +
    (workflow ? "" : '<label class="field">Required role<input name="required_role" maxlength="32"></label>') +
    '<label class="field">Required model<input name="required_model" maxlength="256"></label></div>' +
    listField("required_capabilities", "Required capabilities", "Exact capability names, one per line") +
    listField("preferred_agents", "Preferred agents", "Agent IDs, in preference order") +
    '</details><p class="form-error" role="alert"></p>'
  modal(workflow ? "Create workflow" : "Plan a task", body, workflow ? "Create workflow" : "Save plan", async (fd) => {
    const args = {
      channel: fd.get("channel"),
      channel_id: channels.find((c) => c.name === fd.get("channel"))?.id,
      description: fd.get("description"),
      priority: Number(fd.get("priority")),
      dependencies: fd.getAll("dependencies"),
    }
    if (!args.channel_id) return formError("Choose an active channel before planning.")
    for (const key of ["required_role", "required_model"]) if (fd.get(key)?.trim()) args[key] = fd.get(key).trim()
    for (const key of ["acceptance_criteria", "ownership", "required_capabilities", "preferred_agents"])
      args[key] = lines(fd.get(key))
    if (workflow) {
      args.template = fd.get("template")
      args.stages = lines(fd.get("stages"))
      const roles = fd.getAll("stage_role").map((role) => role.trim() || null)
      if (!args.stages.length || args.stages.length > 16 || roles.length !== args.stages.length)
        return formError("Choose 1–16 stages and check the role list.")
      if (!$("#stageRoleReview").hidden && !fd.has("roles_reviewed")) {
        $("#stageRolePanel").open = true
        return formError("Check the roles for the edited stages and confirm your selection under Stage roles.")
      }
      if (roles.some(Boolean)) args.stage_roles = roles
    }
    const r = await api(workflow ? "/api/orchestrator/workflows" : "/api/orchestrator/tasks/plan", {
      method: "POST",
      body: JSON.stringify(args),
    })
    if (!r.ok) {
      formError(r.message)
      return
    }
    closeModal()
    toast(r.message)
    resetBoard()
    renderRoute(workflow ? "workflows" : "tasks")
  })
  if (workflow) {
    const updateRoles = bindStageRoles()
    const select = $("#workflowTemplate")
    select.onchange = () => {
      $("#workflowStages").value = choices.find((t) => t.id === select.value)?.stages.join("\n") || ""
      updateRoles()
    }
    select.onchange()
  }
}
function runSchedule(entry, agents) {
  const copy = entry
    ? "Assign <strong>" +
      esc(entry.title) +
      "</strong> using the current task revision. This still requires an eligible worker, ownership clearance and verified dependencies."
    : "Evaluate the queue now. This may dispatch ready plans to existing agents within the current concurrency limit."
  modal(
    entry ? "Choose a worker" : "Run scheduling",
    "<p>" +
      copy +
      "</p>" +
      (entry
        ? '<label class="field">Agent<select name="agent" required><option value="">Choose an eligible worker</option>' +
          agents
            .filter((a) => entry.manual_agents?.includes(a.id) && a.identity_revision)
            .map(
              (a) =>
                '<option value="' +
                esc(a.id) +
                '">' +
                esc(a.name) +
                " · " +
                esc(a.role) +
                " · " +
                esc(a.status) +
                "</option>",
            )
            .join("") +
          "</select></label>"
        : "") +
      '<p class="form-error" role="alert"></p>',
    entry ? "Assign" : "Run now",
    async (fd) => {
      const worker = entry ? agents.find((a) => a.id === fd.get("agent")) : null
      if (entry && !worker?.identity_revision)
        return formError("Choose a current worker. Refresh the roster if no worker is available.")
      const result = await api("/api/orchestrator/tasks/schedule", {
        method: "POST",
        body: JSON.stringify(
          entry
            ? {
                task_id: entry.task_id,
                expected_revision: entry.revision,
                agent_id: worker.id,
                expected_agent: worker.identity_revision,
              }
            : {},
        ),
      })
      if (!result.ok) return formError(result.message)
      closeModal()
      toast(result.message)
      renderPlanning()
    },
  )
}
async function renderPlanning() {
  const token = viewToken
  const [policy, workflows, roster] = await Promise.all([
    api(schedulerPath),
    api("/api/orchestrator/workflows"),
    api("/api/orchestrator/agents"),
  ])
  if (token !== viewToken || app.route !== "workflows") return
  if (!policy.ok || !workflows.ok) {
    $("#view").innerHTML = unavailable("Scheduling", !policy.ok ? policy : workflows)
    wireRecovery(renderPlanning)
    return
  }
  const s = policy.data,
    w = workflows.data,
    agents = roster.data?.agents || []
  const active = s.controller_active === true && s.enabled && !s.paused && !s.emergency_stopped && !s.dispatch_hold
  const idle = agents.filter((a) => dispatchAvailability(a, s) === "idle")
  const entries = s.ready.concat(s.blocked)
  const blocked = new Set(s.blocked.map((entry) => entry.task_id))
  let h =
    '<div class="toolbar"><div><h2>Scheduling</h2><p>Plan work and release stages after verification.</p></div><div class="detail-actions"><button id="queuePlan">Plan a task</button><button id="newWorkflow" class="primary">' +
    icon("add") +
    "New workflow</button></div></div>"
  h +=
    '<section class="panel scheduler"><div class="section-head"><h3>' +
    icon("workflows") +
    "Automatic dispatch</h3>" +
    statePill(queueState(s)) +
    '<div class="grow"></div><button id="policyButton">' +
    icon("settings") +
    "Policy</button>"
  if (s.enabled)
    h +=
      '<button id="schedulePause" ' +
      (s.emergency_stopped || (s.paused && s.controller_active !== true) ? "disabled" : "") +
      ">" +
      icon(s.paused ? "play" : "pause") +
      (s.paused ? "Resume" : "Pause") +
      "</button>"
  if (active) h += '<button id="scheduleRun">Run now</button>'
  h +=
    '</div><div class="inline-stats"><span>In progress <b>' +
    esc(s.active) +
    " / " +
    esc(s.concurrency) +
    "</b></span><span>Idle workers <b>" +
    (s.controller_active === true && roster.ok ? idle.length : "Unknown") +
    "</b></span><span>Ready <b>" +
    s.ready.length +
    "</b></span><span>Blocked <b>" +
    s.blocked.length +
    "</b></span><span>Fallback <b>" +
    (s.fallback ? "On" : "Off") +
    "</b></span><span>Attempt limit <b>" +
    esc(s.max_attempts) +
    "</b></span></div>"
  if (s.dispatch_hold)
    h +=
      '<p class="notice" id="dispatchHold">' +
      esc(s.dispatch_hold.reason) +
      " " +
      taskRef(s.dispatch_hold.task_id, "Review interrupted assignment") +
      "</p>"
  else if (!roster.ok || s.controller_active !== true)
    h +=
      '<p class="notice">Current worker availability could not be verified. Check the project coordinator and refresh.</p>'
  else if (active && !idle.length)
    h +=
      '<p class="muted">Waiting for a managed worker with a current idle observation. Check dispatch availability in Agents.</p>'
  else if (!active)
    h +=
      '<p class="muted">' +
      (s.emergency_stopped
        ? "Resume project coordination before scheduling."
        : s.enabled
          ? "The queue is paused. Active tasks continue."
          : "Plans stay in the queue until you enable scheduling in Policy.") +
      "</p>"
  h +=
    '</section><section class="panel"><div class="section-head"><h3>Workflow runs</h3><span class="count">' +
    w.workflows.length +
    "</span></div>"
  h +=
    w.workflows
      .map(
        (flow) =>
          '<div class="flow-row"><div class="flow-info"><div class="eyebrow">' +
          esc(flow.template) +
          " / " +
          esc(flow.channel) +
          "</div><strong>" +
          esc(flow.description) +
          '</strong></div><ol class="stages">' +
          flow.stages
            .map(
              (stage, i) =>
                '<li><button class="stage" data-task-ref="' +
                esc(stage.task_id) +
                '"><span class="stage-index">' +
                (i + 1) +
                '</span><span class="stage-identity"><span class="stage-label">' +
                esc(stage.name) +
                "</span>" +
                (stage.required_role
                  ? '<small class="stage-role">Role · ' + esc(stage.required_role) + "</small>"
                  : "") +
                "</span>" +
                statePill(
                  stage.execution_state === "ready"
                    ? blocked.has(stage.task_id)
                      ? "Blocked"
                      : "Planned"
                    : stage.execution_state,
                ) +
                "</button></li>",
            )
            .join("") +
          "</ol></div>",
      )
      .join("") ||
    notice("No workflow runs", "Choose a template and tailor the stages to your project. Each stage becomes a task.")
  h +=
    '</section><section class="panel"><div class="section-head"><h3>Dispatch queue</h3><span class="count">' +
    entries.length +
    "</span></div>"
  h +=
    entries
      .map(
        (entry, i) =>
          '<div class="data-row"><span class="badge">P' +
          esc(entry.priority) +
          '</span><div class="grow">' +
          taskRef(entry.task_id, entry.title) +
          '<div class="muted">' +
          esc(entry.channel) +
          " · " +
          esc(entry.reason || plural(entry.eligible_agents.length, "eligible worker")) +
          "</div></div>" +
          (active && idle.some((a) => a.identity_revision && entry.manual_agents?.includes(a.id))
            ? '<button data-override="' + i + '">Select worker</button>'
            : "") +
          "</div>",
      )
      .join("") || '<p class="muted">No tasks waiting for dispatch.</p>'
  $("#view").innerHTML = h + "</section>"
  $("#queuePlan").onclick = () => openPlan()
  $("#newWorkflow").onclick = () => openPlan(true)
  $("#policyButton").onclick = () => openScheduler(s)
  if ($("#scheduleRun")) $("#scheduleRun").onclick = () => runSchedule(null, agents)
  if ($("#schedulePause"))
    $("#schedulePause").onclick = async () => {
      if (s.paused) {
        openScheduler({ ...s, paused: false })
        return
      }
      const r = await api(schedulerPath, { method: "POST", body: JSON.stringify({ paused: true }) })
      toast(r.message)
      if (r.ok) renderPlanning()
    }
  bindAll("[data-override]", (button) => runSchedule(entries[Number(button.dataset.override)], idle))
  wireTaskRefs()
}
`
