/** Project files, managed runtimes and manual profiles have different setup and evidence. */
export const INTEGRATIONS = String.raw`
const integrationKinds = [
  ["files", "Project files"],
  ["managed", "Managed runtimes"],
  ["profile", "Manual profiles"],
]
const setupVerbs = {
  install: "Install",
  update: "Update",
  repair: "Repair",
  verify: "Check configuration",
  uninstall: "Uninstall",
}
const setupSteps = [
  ["configuration_detected", "Configuration", "Detected", "Absent"],
  ["configuration_validated", "File validation", "Passed", "Needs attention"],
  ["runtime_reachable", "Runtime", "Reachable", "Unavailable"],
  ["authentication_verified", "Authentication", "Verified", "Failed"],
  ["model_communication_verified", "Model response", "Verified", "Failed"],
  ["capabilities_verified", "Operations", "Observed", "Unverified"],
]
let setupGroup = "files",
  setupSelection = "",
  setupRead = 0,
  setupNotice = null
const memberDrafts = new Map()
projectResets.add(() => {
  memberDrafts.clear()
  setupGroup = "files"
  setupSelection = ""
  setupRead++
  setupNotice = null
})
function setupStage(value) {
  return String(value || "unknown").replaceAll("_", " ")
}
function integrationChoice(row, host) {
  const stage = host?.onboarding
  const selected = setupSelection === row.id
  const line = (title, value) => "<span>" + esc(title) + ": <b>" + esc(setupStage(value)) + "</b></span>"
  const summary = stage
    ? line("Application", stage.application) +
      line("Configuration", stage.configuration) +
      line("Connection", stage.connection) +
      line("Round trip", stage.round_trip)
    : (row.project_preparation
        ? line("Local profile", row.project_preparation.status)
        : line("Application", row.application)) +
      line(
        "Runtime",
        row.stages.runtime_reachable === true
          ? "reachable"
          : row.stages.runtime_reachable === false
            ? "unavailable"
            : "unknown",
      )
  const state = host ? host.status : row.mode
  return (
    '<button type="button" class="integration-row setup-choice" id="pick-' +
    esc(row.id) +
    '" aria-controls="setupGuide" aria-pressed="' +
    selected +
    '" data-connector="' +
    esc(row.id) +
    '"><span class="setup-label">' +
    esc(row.name) +
    '<small class="setup-' +
    esc(state) +
    '">' +
    esc(state) +
    '</small></span><span class="setup-stages">' +
    summary +
    "</span></button>"
  )
}
function setupObservations(row) {
  const local = row.project_preparation
  const preparation = local
    ? '<dl id="projectPreparation" class="setup-caps" aria-label="Local profile preparation">' +
      [
        ["Local files", local.status],
        ["Member pin", local.member],
        ["Server file", local.server],
      ]
        .map(([label, value]) => "<div><dt>" + label + "</dt><dd>" + esc(setupStage(value)) + "</dd></div>")
        .join("") +
      '</dl><p class="setup-info">Local checks cover this client type. Confirm the exact member separately. Editor checks are shown below.</p>'
    : ""
  const tiles = setupSteps
    .map(([key, label, positive, negative]) => {
      const state = row.stages[key]
      const status = state === true ? "verified" : state === false ? "negative" : "unknown"
      const display = state === true ? positive : state === false ? negative : "Unknown"
      return "<div><dt>" + esc(label) + '</dt><dd class="observed-' + status + '">' + esc(display) + "</dd></div>"
    })
    .join("")
  const list = (values) => (values.length ? values.map((value) => esc(setupStage(value))).join(" · ") : "None observed")
  return (
    preparation +
    '<dl class="setup-evidence">' +
    tiles +
    '</dl><dl class="setup-caps"><div><dt>Supported</dt><dd>' +
    list(row.supported_capabilities) +
    "</dd></div><div><dt>Verified here</dt><dd>" +
    list(row.verified_capabilities) +
    "</dd></div></dl>" +
    (row.observed_at ? '<p class="muted">Observed ' + esc(stamp(row.observed_at)) + "</p>" : "")
  )
}
function setupMember(row, host) {
  const nativeId =
    row.mode === "linked" && host?.id === row.host && (host.requires_member || host.actions?.verify)
      ? row.host === "claude-code"
        ? "CLAUDE_CODE_SESSION_ID"
        : row.host === "codex"
          ? "CODEX_THREAD_ID"
          : ""
      : ""
  const guidance = nativeId
    ? '<p class="setup-trust" id="memberBindingHelp">Registration alone can leave a member unbound. File checks cannot confirm session identity. ' +
      (host.requires_member
        ? "To bind the member, select the option below. "
        : "If unbound, repeat the original install-member command with the same member ID and add <code>--bind-current</code>. ") +
      "Run the binding command only in the intended session’s approved shell at the project root. If the host does not supply <code>" +
      nativeId +
      "</code>, stop and check the original session. Never guess an ID. Use <code>opencomms doctor</code> and verify a targeted reply in both sessions.</p>"
    : ""
  if (row.mode !== "profile" && !host?.requires_member) return guidance
  const local = row.project_preparation
  if (local?.status === "review_required")
    return '<p class="setup-trust" id="profileReview">Inspect the files and member pins with <code>opencomms doctor</code>. Preserve local edits before preparing another command.</p>'
  const hint =
    local?.status === "ready"
      ? "Enter the exact registered member ID to export this profile. To prepare another member, register its distinct ID first."
      : local?.member === "registered"
        ? "Use the original member ID to repair the local server, then export the profile."
        : "Use a new member name here. Keep the provider conversation ID separate. Run the command in the selected project after reviewing the files."
  return (
    '<div class="setup-command"><label>OpenComms member ID<input id="memberExample" maxlength="64" autocomplete="off" placeholder="Choose a distinct member ID" aria-describedby="memberInfo"></label>' +
    '<p id="memberInfo">' +
    esc(hint) +
    "</p>" +
    guidance +
    (nativeId
      ? '<label class="check"><input type="checkbox" id="bindCurrent" aria-describedby="memberBindingHelp"> Bind to this existing session (--bind-current)</label>'
      : "") +
    '<pre id="preparedCommand" tabindex="0">Enter a member ID to prepare the command.</pre><button type="button" class="small" id="copySetup" disabled>Copy command</button></div>'
  )
}
function wireSetupMember(row) {
  const input = $("#memberExample")
  if (!input) {
    memberDrafts.delete(row.id)
    return
  }
  const binding = $("#bindCurrent"),
    draft = memberDrafts.get(row.id),
    output = $("#preparedCommand"),
    copy = $("#copySetup")
  function prepare() {
    const member = input.value
    const bind = !!binding?.checked
    memberDrafts.set(row.id, { member, bind })
    const ok =
      /^[a-zA-Z0-9][A-Za-z0-9_-]{0,63}$/.test(member) &&
      !Object.hasOwn(Object.prototype, member) &&
      member !== "prototype" &&
      !/^(?:operator(?:$|-node_)|(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$)/i.test(member)
    copy.disabled = !ok
    input.setAttribute("aria-invalid", String(member !== "" && !ok))
    if (!ok) {
      output.textContent = member
        ? "Use an unreserved name. Start with a letter or number and use letters, numbers, dashes and underscores only."
        : "Enter a member ID to prepare the command."
      return
    }
    const command = "opencomms install-member --host " + row.host + " --id " + member
    output.textContent =
      row.mode === "profile"
        ? (row.project_preparation?.status === "ready" ? "" : command + " --with-mcp\n") +
          "opencomms mcp-profile " +
          row.host +
          " --id " +
          member
        : command + (bind ? " --bind-current" : "")
  }
  if (binding) {
    binding.checked = !!draft?.bind
    binding.onchange = prepare
  }
  input.value = draft?.member || ""
  input.oninput = prepare
  prepare()
  copy.onclick = () => copyText(output.textContent, "Setup command copied")
}

function setupGuide(row, host, project) {
  const actions = Object.entries(setupVerbs).filter(([verb]) => host?.actions?.[verb] === true)
  const buttons = actions
    .map(
      ([verb, name]) =>
        '<button type="button" class="' +
        (verb === "uninstall" ? "ghost" : verb === "verify" ? "" : "primary") +
        '" id="integration-' +
        verb +
        '" data-iact="' +
        verb +
        '" data-ihost="' +
        esc(host.id) +
        '">' +
        esc(name) +
        "</button>",
    )
    .join("")
  const label = host
    ? (host.installedVersion ? "Files v" + host.installedVersion : "Version unknown") +
      " · Current v" +
      host.currentVersion
    : setupStage(row.mode)
  const guide = row.guidance.slice()
  let detail = row.detail
  if (host && guide[0] && detail.startsWith(guide[0])) {
    detail = detail.slice(guide[0].length).trim()
    if (row.stages.configuration_validated === true) guide.shift()
  }
  if (host?.requires_member)
    guide[0] = "Register a distinct project member. Prepare the command below and check the configuration again."
  if (
    row.mode === "profile" &&
    !["ready", "review_required", "repair_required"].includes(row.project_preparation?.status)
  )
    guide[0] = "Prepare the server, member pin and profile with the commands below."
  const concerns = (host?.requires_member ? [] : host?.issues || [])
    .map((reason) => "<li>" + esc(reason) + "</li>")
    .join("")
  const note =
    setupNotice?.id === row.id
      ? '<p class="setup-change" id="setupChange" role="status">Last action · ' + esc(setupNotice.message) + "</p>"
      : ""
  return (
    '<section id="setupGuide" tabindex="-1" aria-labelledby="setupName" class="panel">' +
    '<div class="setup-heading"><div><h3 id="setupName">' +
    esc(row.name) +
    "</h3><p>" +
    esc(row.transport) +
    "</p></div><small>" +
    esc(label) +
    "</small></div>" +
    note +
    setupObservations(row) +
    '<div class="setup-block"><h4>Before you begin</h4>' +
    row.requirements.map((item) => "<p>" + esc(item) + "</p>").join("") +
    '<p class="setup-trust">' +
    esc(row.trust) +
    "</p></div>" +
    '<div class="setup-block"><h4>Next steps</h4>' +
    (concerns ? '<ul class="setup-issues">' + concerns + "</ul>" : "") +
    "<ol>" +
    guide.map((s) => "<li>" + esc(s) + "</li>").join("") +
    "</ol>" +
    setupMember(row, host) +
    (buttons ? '<div class="detail-actions">' + buttons + "</div>" : "") +
    "</div>" +
    '<p class="setup-info">' +
    esc(detail) +
    "</p>" +
    '<details id="setupReference"><summary>Provider reference and project</summary><p>' +
    esc(row.documentation) +
    "</p><p>" +
    esc(project) +
    "</p></details></section>"
  )
}

function reviewSetupAction(host, verb, project) {
  const label = setupVerbs[verb]
  if (!label || !host?.actions?.[verb]) return
  const verify = verb === "verify",
    removal = verb === "uninstall"
  const notes = verify
    ? "Checks the current local configuration and generated files. Sign-in and a model reply require separate verification."
    : removal
      ? "Remove the OpenComms entries owned by this integration. Other settings, project history and member pins are retained."
      : "Write the selected project’s integration files. The host may run the resulting commands when it trusts this project. Preserve any manual edits before proceeding."
  const dialog = modal(
    label + " · " + host.name,
    "<p>" +
      esc(notes) +
      '</p><div class="tech-grid">' +
      kv("Project", project) +
      kv("Transport", host.verification.transport) +
      kv("Current state", host.status) +
      kv("Recorded version", host.installedVersion || "Unknown") +
      kv("Build", host.currentVersion) +
      '</div><p class="setup-trust">' +
      esc(host.verification.trust) +
      "</p>",
    label,
    async () => {
      const result = await postJson("/api/integrations/" + encodeURIComponent(host.id) + "/" + verb, {
        expected: { status: host.status, installed_version: host.installedVersion },
      })
      if (!dialog.form.isConnected) return
      if (!result.ok) return formError(cleanDisplayLine(result.message))
      const count = Array.isArray(result.changedFiles) ? result.changedFiles.length : null
      const message = verify
        ? "Local configuration checks passed. Authentication and a model reply remain unverified."
        : (removal
            ? "Removal completed. Project history and member pins were retained."
            : "Project files prepared. Review next steps before enabling host access.") +
          (count !== null ? " " + plural(count, "file") + " changed." : "")
      setupNotice = { id: host.id, message }
      closeModal()
      await renderIntegrations()
    },
  )
  if (removal) $("#modalCancel").focus()
}

function drawIntegrations(data, moveFocus = false) {
  const hostById = new Map(data.hosts.map((host) => [host.id, host]))
  const group = (row) => (hostById.has(row.id) ? "files" : row.mode)
  const rows = data.connectors.filter((row) => group(row) === setupGroup)
  const selected = rows.find((row) => row.id === setupSelection) || rows[0]
  setupSelection = selected?.id || ""
  const options = integrationKinds
    .map(
      ([key, label]) =>
        '<button type="button" aria-pressed="' +
        (key === setupGroup) +
        '" data-setup-mode="' +
        key +
        '" id="integration-mode-' +
        key +
        '" class="' +
        (key === setupGroup ? "active" : "") +
        '">' +
        esc(label) +
        " <span>" +
        data.connectors.filter((row) => group(row) === key).length +
        "</span></button>",
    )
    .join("")
  $("#view").innerHTML =
    settingsTabs("integrations") +
    '<div class="toolbar"><div><h2>Integrations</h2><p>Review setup for ' +
    esc(data.project) +
    '. Local checks never start a provider.</p></div><button id="recheckIntegrations">' +
    icon("refresh") +
    "Check again</button></div>" +
    (data.metadata_issue ? '<p class="log-warning" role="alert">' + esc(data.metadata_issue) + "</p>" : "") +
    '<div class="tabbar setup-modes" data-scroll="setup-category" aria-label="Integration types">' +
    options +
    "</div>" +
    '<div class="setup-split"><div class="setup-choices" data-scroll="setup-options" aria-label="Choose a connector" role="group">' +
    rows.map((row) => integrationChoice(row, hostById.get(row.id))).join("") +
    "</div>" +
    (selected
      ? setupGuide(selected, hostById.get(selected.id), data.project)
      : notice("No integrations", "This build provides no entries in this category.")) +
    "</div>"
  wireSettingsTabs()
  bindAll("[data-connector]", (el) => {
    setupSelection = el.dataset.connector
    drawIntegrations(data, true)
  })
  bindAll("[data-setup-mode]", (el) => {
    setupGroup = el.dataset.setupMode
    drawIntegrations(data)
    const category = document.getElementById(el.id)
    category?.focus({ preventScroll: true })
    category?.scrollIntoView({ block: "nearest", inline: "nearest" })
  })
  bindAll("[data-iact]", (el) => reviewSetupAction(hostById.get(el.dataset.ihost), el.dataset.iact, data.project))
  $("#recheckIntegrations").onclick = () => refreshCurrent(true)
  if (selected) {
    wireSetupMember(selected)
    if (moveFocus) {
      const narrow = window.matchMedia("(max-width:1080px)").matches
      const choice = document.getElementById("pick-" + selected.id)
      if (narrow) choice.scrollIntoView({ block: "nearest", inline: "start" })
      const target = narrow ? $("#setupGuide") : choice
      target.focus({ preventScroll: true })
      if (narrow) target.scrollIntoView({ block: "start" })
    }
  }
}
async function renderIntegrations() {
  const token = viewToken,
    read = ++setupRead
  const r = await api("/api/integrations")
  if (token !== viewToken || read !== setupRead || app.route !== "settings-integrations" || $("#modalForm")) return
  if (!r.ok || !Array.isArray(r.data?.hosts) || !Array.isArray(r.data.connectors)) {
    $("#view").innerHTML = settingsTabs("integrations") + unavailable("Integrations", r)
    wireSettingsTabs()
    wireRecovery(renderIntegrations)
    return
  }
  drawIntegrations(r.data)
}
`
