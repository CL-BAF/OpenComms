export const SETTINGS = String.raw`
var renderIntegrations = async function () {
  var token = viewToken
  renderShell()
  var r = await api("/api/integrations")
  if (token !== viewToken || (app.route !== "settings-integrations" && app.route !== "settings") || app.detail) return
  if (!r.ok) {
    if (refreshQueued) {
      toast(r.message)
      return
    }
    $("#view").innerHTML = '<div class="empty">' + esc(r.message) + "</div>"
    return
  }
  var data = r.data || {}
  var hosts = data.hosts || []
  var h =
    '<div class="tabbar"><button data-tab="main">General</button><button class="active" data-tab="integrations">Integrations</button><button data-tab="diagnostics">Diagnostics</button></div><div class="toolbar"><div><h2>Integrations</h2><p>Project integrations for ' +
    esc(data.project || "the selected project") +
    ' — honest lifecycle status (detect / install / update / repair / verify / uninstall).</p></div></div><div class="panel"><div class="integration-list">'
  var statusMeta = { installed: ["✓", "ok"], absent: ["–", "dim"], outdated: ["△", "warn"], broken: ["✗", "bad"] }
  hosts.forEach(function (x) {
    var m = statusMeta[x.status] || ["?", "dim"]
    var stage = x.onboarding || {}
    var stages =
      '<p class="muted">Application: ' +
      esc(stage.application || "unknown") +
      " · Configuration: " +
      esc(stage.configuration || "unknown") +
      " · Connection: " +
      esc(stage.connection || "unknown") +
      " · Round trip: " +
      esc(stage.round_trip || "unverified") +
      '</p><p class="field-help">' +
      esc(stage.detail || "") +
      "</p>"
    var badges =
      stages +
      (x.issues || [])
        .map(function (i) {
          return '<div class="muted" style="font-size:11px">' + esc(i) + "</div>"
        })
        .join("")
    var buttons = ""
    ;["install", "update", "repair", "verify", "uninstall"].forEach(function (act) {
      if (!(x.actions && x.actions[act])) return
      buttons +=
        '<button class="small" data-iact="' +
        act +
        '" data-ihost="' +
        esc(x.id) +
        '">' +
        esc(act === "verify" ? "Check configuration" : act.charAt(0).toUpperCase() + act.slice(1)) +
        "</button> "
    })
    h +=
      '<div class="integration-row"><div><div class="integration-name"><span style="color:var(--' +
      m[1] +
      ';margin-right:6px)">' +
      m[0] +
      "</span>" +
      esc(x.name) +
      '</div><div class="muted">' +
      esc(x.status) +
      (x.installedVersion ? " · v" + esc(x.installedVersion) : "") +
      " · current v" +
      esc(data.currentVersion || "?") +
      "</div>" +
      badges +
      '</div><div class="integration-detail">' +
      buttons +
      "</div></div>"
  })
  h +=
    '</div></div><div class="notice">Actions run through the backend integration manager only (read → validate → merge → atomic write). Uninstall removes only OpenComms-owned entries; project state and member pins are never removed. Absent integrations are never installed automatically.</div>'
  $("#view").innerHTML = h
  wireSettingsTabs()
  document.querySelectorAll("[data-iact]").forEach(function (el) {
    el.onclick = async function () {
      var host = el.getAttribute("data-ihost"),
        act = el.getAttribute("data-iact")
      if (!host || !act) return
      el.disabled = true
      var x = await api("/api/integrations/" + encodeURIComponent(host) + "/" + encodeURIComponent(act), {
        method: "POST",
        body: "{}",
      })
      toast(
        x.ok
          ? x.actions && x.actions[0]
            ? x.actions[0]
            : x.message || act + " completed"
          : x.message || (x.warnings && x.warnings[0]) || act + " failed",
      )
      renderIntegrations()
    }
  })
}

function settingsTabs(current) {
  return (
    '<div class="tabbar" aria-label="Settings">' +
    [
      ["main", "General"],
      ["integrations", "Integrations"],
      ["diagnostics", "Diagnostics"],
    ]
      .map(
        ([key, label]) =>
          '<button type="button" data-tab="' +
          key +
          '" aria-pressed="' +
          (key === current) +
          '" class="' +
          (key === current ? "active" : "") +
          '">' +
          label +
          "</button>",
      )
      .join("") +
    "</div>"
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
