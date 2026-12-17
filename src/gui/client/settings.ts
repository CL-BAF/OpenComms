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
var renderDiagnostics = async function () {
  var token = viewToken
  renderShell()
  var r = await api("/api/diagnostics")
  if (token !== viewToken || app.route !== "settings-diagnostics" || app.detail) return
  if (!r.ok) {
    if (refreshQueued) {
      toast(r.message)
      return
    }
    $("#view").innerHTML = '<div class="empty">' + esc(r.message) + "</div>"
    return
  }
  var d = r.data,
    rows = [
      ["OpenComms version", d.version],
      ["Selected project", d.project || "None selected"],
      ["State file", d.state_file || "Not active"],
      ["State status", d.state_exists ? "Present" : "Not created yet"],
      ["State schema", d.state_schema],
      ["Archive directory", d.archive_directory || "Not active"],
      ["Archive status", d.archive_exists ? "Present" : "Not created yet"],
      ["GUI backend", d.backend],
      ["Loopback port", d.port],
      ["App config", d.app_config],
    ]
  var h =
    '<div class="toolbar"><div><h2>Diagnostics</h2><p>Local health and storage details. Credentials and provider secrets are never included.</p></div><button id="copyDiag">Copy diagnostics</button></div><div class="panel"><div class="diagnostic-list">'
  rows.forEach(function (row) {
    h +=
      '<div class="diagnostic-row"><div class="diagnostic-key">' +
      esc(row[0]) +
      '</div><div class="diagnostic-value">' +
      esc(row[1]) +
      "</div></div>"
  })
  h +=
    '</div></div><div class="panel"><h3>Recent OpenComms errors</h3><div class="context">' +
    esc(
      (d.errors || [])
        .map(function (e) {
          return new Date(e.at).toLocaleString() + "  " + e.message
        })
        .join("\n") || "No recent errors.",
    ) +
    "</div></div>"
  $("#view").innerHTML = h
  $("#copyDiag").onclick = async function () {
    var text = rows
      .map(function (x) {
        return x[0] + ": " + x[1]
      })
      .join("\n")
    try {
      await navigator.clipboard.writeText(text)
      toast("Diagnostics copied")
    } catch (e) {
      toast("Copy failed — select the values manually")
    }
  }
}
var wireSettingsTabs = function () {
  document.querySelectorAll("[data-tab]").forEach(function (el) {
    el.onclick = function () {
      var tab = el.getAttribute("data-tab")
      document.querySelectorAll("[data-tab]").forEach(function (b) {
        b.classList.toggle("active", b === el)
      })
      renderRoute(
        tab === "integrations" ? "settings-integrations" : tab === "diagnostics" ? "settings-diagnostics" : "settings",
      )
    }
  })
}
var renderSettings = function () {
  renderShell()
  $("#view").innerHTML =
    '<div class="tabbar"><button class="active" data-tab="main">General</button><button data-tab="integrations">Integrations</button><button data-tab="diagnostics">Diagnostics</button></div><div id="settingsBody"></div>'
  var body = $("#settingsBody")
  if (!body) return
  body.innerHTML =
    '<div class="panel"><h3>Workspace</h3><p class="settings-note">OpenComms remembers recent and last-selected project directories in the per-user app configuration shown in Diagnostics. Channel state, archives and message history remain project-local.</p><button id="settingsProject">Change current project</button></div><div class="panel" id="updatesStatus"><h3>Updates</h3><p class="settings-note">GUI application updates are unavailable on this surface.</p><p>' +
    esc(
      (capabilityData.updates && capabilityData.updates.recovery) ||
        "Run opencomms update from the CLI after reviewing its target.",
    ) +
    '</p></div><div class="panel"><h3>Security boundary</h3><p class="settings-note">The backend binds to loopback only, validates Host and browser write origins, and never sends provider credentials to this UI.</p></div>'
  $("#settingsProject").onclick = openProjectModal
  wireSettingsTabs()
}
`
