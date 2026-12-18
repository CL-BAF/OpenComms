/** Managed lifecycle actions always target the reviewed session. No implicit replacements. */
export const AGENT_SETUP = String.raw`
function runtimeHints(rows) {
  return rows
    .map(
      (r) =>
        '<div class="digest-row"><div><strong>' +
        esc(hostName(r.runtime)) +
        '</strong><div class="secondary">' +
        esc(r.detail || "Check the executable path and configuration.") +
        "</div></div></div>",
    )
    .join("")
}
async function openCreateAgentModal() {
  const token = viewToken,
    epoch = projectEpoch
  const nodes = await api("/api/orchestrator/nodes")
  if (epoch !== projectEpoch || token !== viewToken) return
  const localNode = nodes.data?.nodes?.find((n) => n.kind === "local")
  if (!localNode) return toast(nodes.message || "Local node unavailable. Open Diagnostics.")
  const rt = await api("/api/orchestrator/nodes/" + encodeURIComponent(localNode.id) + "/runtimes")
  if (epoch !== projectEpoch || token !== viewToken || $("#modalForm")) return
  const rows = Array.isArray(rt.data) ? rt.data : []
  const runtimes = rt.ok ? rows.filter((r) => r.available) : []
  if (!runtimes.length) {
    modal(
      "Create agent",
      "<p>" +
        esc(rt.message || "No configured managed runtime is available.") +
        "</p>" +
        runtimeHints(rows) +
        '<p class="settings-note">Install OpenCode, configure a supported ACP command, or set the native executable for a managed Codex App Server. Existing sessions can join from Channels.</p><button type="button" id="setupProviders">Review integrations</button>',
      "Create agent",
      null,
    )
    $("#setupProviders").onclick = () => {
      closeModal()
      renderRoute("settings-integrations")
    }
    return
  }
  modal(
    "Create a managed agent",
    "<p>Launch a separate host session in the selected workspace. The host keeps its permission policy and may charge for use.</p>" +
      '<div class="field"><label for="agentName">Name</label><input id="agentName" name="name" required maxlength="200" placeholder="Documentation engineer"></div>' +
      '<div class="inline-fields"><label class="field">Role<input name="role" required maxlength="32" pattern="[A-Za-z][A-Za-z0-9 _\\-]*" placeholder="Editor"></label>' +
      '<label class="field">Runtime<select name="host" id="agentHost">' +
      runtimes.map((r) => '<option value="' + esc(r.runtime) + '">' + esc(hostName(r.runtime)) + "</option>").join("") +
      "</select></label></div>" +
      '<div id="agentModelPicker"></div>' +
      '<label class="field">Role instructions<textarea name="role_prompt" rows="4" required maxlength="16000"></textarea></label>' +
      '<label class="check"><input name="isolated_worktree" type="checkbox" ' +
      (isolationAllowed() ? "" : 'disabled title="' + esc(isolationReason()) + '"') +
      "> Use a new Git worktree at the current HEAD</label>" +
      '<p class="field-help">' +
      (isolationAllowed()
        ? "Uncommitted changes stay in this folder. Link the agent to a channel in its own worktree."
        : esc(isolationReason())) +
      "</p>" +
      '<label class="check"><input required type="checkbox"> I authorise launching this managed session.</label>',
    "Launch agent",
    async (fd) => {
      const runtime = runtimes.find((r) => r.runtime === fd.get("host"))
      if (!runtime) return formError("Choose an available runtime.")
      const body = {
        name: String(fd.get("name")).trim(),
        role: String(fd.get("role")).trim(),
        role_prompt: String(fd.get("role_prompt")).trim(),
        host: runtime.runtime,
        isolated_worktree: fd.get("isolated_worktree") === "on",
      }
      const model = String(fd.get("model") || "").trim()
      if (runtime.requires_model && !model) return formError("Enter a provider/model pin.")
      if (model) body.model = model
      const result = await postJson("/api/orchestrator/agents/create", body)
      if (!result.ok) return formError(result.message)
      closeModal()
      toast(result.message)
      await renderRoute("team")
    },
  )
  function modelPicker() {
    const runtime = runtimes.find((r) => r.runtime === $("#agentHost").value)
    const options = (runtime.providers || []).flatMap((p) => p.models || [])
    const picker = $("#agentModelPicker")
    picker.innerHTML =
      runtime.runtime === "acp"
        ? '<p class="settings-note" id="agentModel">The configured ACP host selects its model.</p>'
        : '<label class="field">' +
          (runtime.requires_model ? "Provider/model pin" : "Codex model ID (optional)") +
          '<input id="agentModel" name="model" maxlength="256" autocomplete="off" list="configuredModels" ' +
          (runtime.requires_model ? 'required placeholder="provider/model"' : 'placeholder="Use host configuration"') +
          "></label>" +
          '<datalist id="configuredModels">' +
          options.map((m) => '<option value="' + esc(m) + '"></option>').join("") +
          '</datalist><p class="field-help">' +
          (runtime.requires_model
            ? "Specify a model your provider supports. A configured pin does not verify access."
            : "Use a native model ID without a provider prefix.") +
          "</p>"
    if (runtime.requires_model && options.length === 1) $("#agentModel").value = options[0]
  }
  $("#agentHost").onchange = modelPicker
  modelPicker()
}
function openAgentLinkModal(a, channels) {
  const eligible = channels.filter(
    (c) =>
      c.worktree === a.worktree && !(c.agents || []).some((m) => m.session_id === (a.member_id || a.host_session_id)),
  )
  if (!eligible.length) return toast("Create a channel in the agent’s workspace first.")
  modal(
    "Link managed agent",
    "<p>Connect " +
      esc(a.name) +
      " as " +
      esc(a.role) +
      ' to a channel in the same workspace.</p><div class="tech-grid">' +
      kv("Managed agent", a.id) +
      kv("Host session", a.host_session_id) +
      kv("Workspace", a.worktree) +
      "</div>" +
      '<label class="field">Channel<select name="channel" required><option value="">Choose a channel</option>' +
      eligible.map((c) => '<option value="' + esc(c.id) + '">' + esc("#" + c.name) + "</option>").join("") +
      "</select></label>",
    "Link agent",
    async (fd) => {
      const c = eligible.find((c) => c.id === fd.get("channel"))
      if (!c) return formError("Choose a channel in this worktree.")
      const r = await postJson("/api/orchestrator/agents/link", {
        agent_id: a.id,
        expected_agent: a.identity_revision,
        channel: c.name,
        channel_id: c.id,
        expected_roster: c.roster_revision,
      })
      if (!r.ok) return formError(r.message)
      closeModal()
      toast(r.message)
      await renderRoute("team")
    },
  )
}
function confirmLifecycle(a, kind) {
  const stop = kind === "stop"
  const label = stop ? "Stop agent" : "Resume session"
  modal(
    label,
    "<p>" +
      esc(
        stop
          ? "Ask the managed host to stop this agent. Work already accepted may have side effects. The agent record stays in the project."
          : "Resume this specific managed session. A new host process may be required. Replacing a missing session requires separate approval.",
      ) +
      '</p><div class="tech-grid">' +
      kv("Agent", a.name) +
      kv("Managed ID", a.id) +
      kv("Host session", a.host_session_id) +
      kv("Workspace", a.worktree) +
      "</div>",
    label,
    async () => {
      const r = await postJson("/api/orchestrator/agents/" + kind, {
        agent_id: a.id,
        expected_agent: a.identity_revision,
        ...(stop ? {} : { allow_replacement: false }),
      })
      if (!r.ok) return formError(r.message)
      closeModal()
      toast(r.message)
      await renderRoute("team")
    },
  )
}
`
