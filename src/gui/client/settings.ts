export const SETTINGS = String.raw`
function settingsTabs(current) {
  const state = (key) => ' aria-pressed="' + (key === current) + '" class="' + (key === current ? "active" : "") + '"'
  return (
    '<div class="tabbar" aria-label="Settings">' +
    '<button type="button" data-tab="main"' +
    state("main") +
    ">General</button>" +
    '<button type="button" data-tab="integrations"' +
    state("integrations") +
    ">Integrations</button>" +
    '<button type="button" data-tab="diagnostics"' +
    state("diagnostics") +
    ">Diagnostics</button></div>"
  )
}
function wireSettingsTabs() {
  bindAll("[data-tab]", (el) =>
    renderRoute(
      { integrations: "settings-integrations", diagnostics: "settings-diagnostics" }[el.dataset.tab] || "settings",
    ),
  )
}
function renderSettings() {
  renderShell()
  const check = (key, label, hint) =>
    '<label class="pref-toggle"><input type="checkbox" name="' +
    key +
    '" ' +
    (prefs[key] ? "checked" : "") +
    "><span><strong>" +
    label +
    "</strong><small>" +
    hint +
    "</small></span></label>"
  const speeds = [
    [1500, "1.5 seconds"],
    [2500, "2.5 seconds"],
    [5000, "5 seconds"],
    [15000, "15 seconds"],
    [0, "Manual refresh"],
  ]
  const refreshHint = invokeNative
    ? "The desktop checks for changes at this interval while visible."
    : "The browser receives local events. Shorter intervals group fewer events per refresh."
  const updateText =
    capabilityData.updates?.recovery ||
    "Check the package source and use the documented installation procedure to upgrade."
  $("#view").innerHTML =
    settingsTabs("main") +
    '<div class="toolbar"><div><h2>Settings</h2><p>Display preferences stay with this browser or desktop profile.</p></div></div>' +
    '<div class="health-layout" id="settingsBody"><form id="displayPreferences" class="panel"><h3>Display</h3>' +
    check("contrast", "Higher contrast", "Increase text and border contrast.") +
    check("compact", "Compact layout", "Reduce spacing in lists and panels.") +
    '<label>Refresh interval<select name="refresh">' +
    speeds
      .map(
        ([value, label]) =>
          '<option value="' + value + '" ' + (value === prefs.refresh ? "selected" : "") + ">" + label + "</option>",
      )
      .join("") +
    "</select></label>" +
    '<p class="secondary">' +
    refreshHint +
    " Manual refresh leaves coordination running.</p>" +
    '<div class="section-head"><button type="reset" class="ghost">Restore defaults</button><span id="displayResult" role="status"></span></div></form>' +
    '<section class="panel"><h3>Project</h3><p class="selected-project mono">' +
    esc(app.workspace?.current_project || "No project selected") +
    "</p><p>Recent folders are stored in the app profile. Channel history, tasks and archives stay with the selected project.</p>" +
    '<button id="settingsProject">Choose project</button><h3>Coordination limits</h3><p>Set channel budgets, maximum hops and send rates in a channel. Review scheduler limits in Workflows.</p>' +
    '<div class="detail-actions">' +
    jump("sessions", "Channels") +
    jump("workflows", "Workflows") +
    "</div></section>" +
    '<section class="panel" id="updatesStatus"><h3>Updates</h3><p class="settings-note">GUI application updates are unavailable on this surface.</p><p>' +
    esc(updateText) +
    "</p></section>" +
    '<section class="panel"><h3>Local access</h3><p>' +
    (invokeNative
      ? "The native shell uses a local sidecar and named operations."
      : "The browser session uses an authenticated loopback connection.") +
    ' Integration trust and model permissions remain with the host.</p><div class="detail-actions">' +
    jump("settings-integrations", "Integration setup") +
    jump("settings-diagnostics", "Local diagnostics") +
    "</div></section></div>"
  const form = $("#displayPreferences")
  function apply() {
    const data = new FormData(form)
    prefs.contrast = data.has("contrast")
    prefs.compact = data.has("compact")
    const value = Number(data.get("refresh"))
    if (speeds.some((s) => s[0] === value)) prefs.refresh = value
    applyDisplay()
    consoleLink.configureRefresh()
    try {
      localStorage.setItem("opencomms.display", JSON.stringify(prefs))
      $("#displayResult").textContent = "Saved on this device."
    } catch {
      $("#displayResult").textContent = "Storage unavailable. Applied for this session."
    }
  }
  form.onchange = apply
  form.onsubmit = (e) => e.preventDefault()
  form.onreset = (e) => {
    e.preventDefault()
    form.elements.contrast.checked = false
    form.elements.compact.checked = false
    form.elements.refresh.value = "2500"
    apply()
  }
  $("#settingsProject").onclick = openProjectModal
  wireSettingsTabs()
  wireJumps()
}
`
