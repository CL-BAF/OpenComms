export const DIAGNOSTICS = String.raw`
function observedDuration(ms) {
  if (!Number.isFinite(ms) || ms < 0) return "Unknown"
  if (ms < 1000) return ms + " ms"
  if (ms < 60000) return (ms / 1000).toFixed(1) + " s"
  if (ms < 3600000) return Math.floor(ms / 60000) + " min"
  if (ms < 86400000) return Math.floor(ms / 3600000) + " h"
  return Math.floor(ms / 86400000) + " d"
}
function queueOverview(report) {
  const q = report.queues || {}
  const stat = (label, value, detail = "") =>
    '<div><span class="secondary">' +
    esc(label) +
    "</span><strong>" +
    esc(value) +
    "</strong><small>" +
    esc(detail) +
    "</small></div>"
  const item = (key, label, age = q["oldest_" + key + "_ms"]) =>
    stat(
      label,
      q.available ? displayCount(q[key]) : "Unknown",
      q.available && q[key] > 0 ? "Oldest · " + observedDuration(age) : "",
    )
  const timing = (label, series) =>
    stat(
      label,
      observedDuration(series?.p95),
      series?.samples ? plural(series.samples, "sample") + " · P95" : "No samples",
    )
  return (
    '<div id="queueStats" class="queue-stats" data-scroll="queue-stats" role="group" aria-label="Delivery timing and queue counts" tabindex="0">' +
    item("pending", "Queued") +
    item("in_flight", "In flight") +
    item("uncertain", "Uncertain") +
    stat(
      "Retries pending",
      q.available ? displayCount(q.retry_pending) : "Unknown",
      q.available ? displayCount(q.retried) + " retried" : "",
    ) +
    timing("Queue wait", report.queue_wait_ms) +
    timing("Handover", report.handover_ms) +
    timing("Total delivery", report.delivery_ms) +
    "</div>"
  )
}
async function openDiagnosticExport() {
  const { form } = modal("Diagnostic export", '<p role="status">Preparing local report…</p>', "", null)
  const r = await api("/api/diagnostics/export?limit=500")
  if (!form.isConnected) return
  if (!r.ok) return modal("Diagnostic export", '<p role="alert">' + esc(cleanDisplayLine(r.message)) + "</p>", "", null)
  const text = JSON.stringify(r.data, null, 2)
  modal(
    "Diagnostic export",
    "<p>Local snapshot with project-specific references. It excludes message bodies, provider credentials and the project path. Review before sharing.</p>" +
      "<p>" +
      esc(stamp(r.data.generated_at)) +
      " · " +
      esc(plural(r.data.events.length, "event")) +
      " · " +
      esc(plural(r.data.errors.length, "error")) +
      (r.data.summary?.events_truncated ? " · Older entries omitted" : "") +
      "</p>" +
      '<label for="diagnosticJson">Report JSON</label><textarea readonly rows="12" id="diagnosticJson" class="mono" spellcheck="false"></textarea>' +
      '<button type="button" id="copyReport">Copy diagnostics</button>',
    "",
    null,
  )
  const box = $("#diagnosticJson")
  box.value = text
  $("#copyReport").onclick = () => {
    box.focus()
    box.select()
    copyText(text, "Diagnostic report copied")
  }
}

async function renderDiagnostics() {
  const token = viewToken
  const [basic, exported] = await Promise.all([
    api("/api/diagnostics"),
    app.workspace?.current_project ? api("/api/diagnostics/export?limit=20") : null,
  ])
  if (token !== viewToken || app.route !== "settings-diagnostics" || app.detail) return
  if (!basic.ok) {
    $("#view").innerHTML = unavailable("Diagnostics", basic)
    wireRecovery(renderDiagnostics)
    return
  }
  const d = basic.data,
    report = exported?.ok ? exported.data : null
  const health = report?.health,
    summary = report?.summary,
    q = report?.queues
  const healthRows = [
    ["Coordinator", words(d.backend)],
    [
      "Delivery",
      health?.coordination_stopped == null ? "Unknown" : health.coordination_stopped ? "Emergency stop" : "Enabled",
    ],
    ["Channel state", health ? words(health.state) : "Unknown"],
    ["Task journal", health ? words(health.orchestrator) : "Unknown"],
    ["Diagnostic log", health ? words(health.log) : "Unknown"],
    ["Retained envelopes", q?.available ? displayCount(q.retained) : "Unknown"],
    ["Accepted handovers", q?.available ? displayCount(q.delivered) : "Unknown"],
    ["Failed", q?.available ? displayCount(q.failed) : "Unknown"],
    ["Excluded timestamps", displayCount(summary?.invalid_timestamps)],
  ]
  const files = [
    ["OpenComms version", d.version],
    ["Selected project", d.project || "None selected"],
    ["State file", d.state_file || "Not active"],
    ["State status", d.state_exists ? "Present" : "Not created yet"],
    ["State schema", d.state_schema],
    ["Archive directory", d.archive_directory || "Not active"],
    ["Archive status", d.archive_exists ? "Present" : "Not created yet"],
    ["Loopback port", d.port ?? "No HTTP listener"],
    ["App config", d.app_config],
  ]
  const rows = (entries) =>
    '<dl class="health-data">' +
    entries
      .map(([key, v]) => "<div><dt>" + esc(key) + "</dt><dd>" + esc(cleanDisplayLine(v)) + "</dd></div>")
      .join("") +
    "</dl>"
  const issues = exported && !exported.ok ? '<p role="alert" class="log-warning">' + esc(exported.message) + "</p>" : ""
  $("#view").innerHTML =
    settingsTabs("diagnostics") +
    '<div class="toolbar"><div><h2>Diagnostics</h2><p>Retained local observations. Provider balances and token use are unknown.</p></div><div class="detail-actions"><button id="openLogs">' +
    icon("activity") +
    'Activity</button><button id="copyDiag" ' +
    (!report ? "disabled" : "") +
    ">Export report</button></div></div>" +
    issues +
    (report ? queueOverview(report) : "") +
    '<p class="secondary">Queue wait measures the first recorded attempt. Handover measures the final attempt through transport acceptance. Total delivery starts when queued. These timings do not measure model execution.</p>' +
    '<div class="health-layout"><section class="panel"><h3>Local health</h3>' +
    rows(healthRows) +
    "</section>" +
    '<section class="panel"><h3>Local paths and version</h3><p class="secondary">Paths stay outside the shareable report.</p>' +
    rows(files) +
    "</section></div>" +
    '<section class="panel"><div class="section-head"><h3>Recent errors</h3><button type="button" class="link" id="viewErrors">Inspect errors' +
    icon("arrow") +
    "</button></div>" +
    ((report?.errors || [])
      .slice(0, 6)
      .map((e) => eventRow(e))
      .join("") ||
      '<p class="secondary">' + (report ? "No errors in the retained report." : "No report available.") + "</p>") +
    "</section>"
  wireSettingsTabs()
  $("#copyDiag").onclick = () => openDiagnosticExport()
  $("#openLogs").onclick = () => renderRoute("activity")
  $("#viewErrors").onclick = () => {
    clearActivity()
    logTab = "errors"
    renderRoute("activity")
  }
}

function openAuditModal() {
  modal(
    "Owner audit",
    "<p>Read the retained project journal with an owner confirmation. This local ring can drop older entries as it fills. The token is cleared on submission.</p>" +
      '<label>Owner confirm token<input name="confirm_token" id="auditToken" type="password" autocomplete="off" required></label>' +
      '<p class="secondary">Use the owner token for the selected project. Never send it through a channel or put it in evidence.</p>',
    "Open audit log",
    async (fd) => {
      const secret = String(fd.get("confirm_token") || "")
      $("#auditToken").value = ""
      fd.delete("confirm_token")
      if (!secret) return formError("The owner confirm token is required.")
      const items = []
      let since = 0,
        end = null,
        prior = 0
      for (let step = 0; step < 5; step++) {
        const reply = await postJson("/api/orchestrator/audit", { confirm_token: secret, since })
        if (!reply.ok) return formError(reply.message)
        const page = reply.data
        if (page.reset || (since && page.omitted))
          return formError("The journal changed during the read. Open it again.")
        if (end == null) {
          end = page.latest
          prior = page.omitted || 0
        }
        items.push(...(page.audit || []).filter((row) => row.seq <= end))
        if (!page.has_more || page.cursor >= end) break
        if (page.cursor <= since) return formError("Audit cursor did not advance. Check Diagnostics.")
        since = page.cursor
      }
      modal(
        "Owner audit",
        "<p>Retained project journal · " +
          items.length +
          (items.length === 1 ? " entry" : " entries") +
          (prior ? " · " + esc(prior) + " older entries omitted" : "") +
          "</p>" +
          (items
            .reverse()
            .map((row) => eventRow(row, true))
            .join("") || "<p>No entries recorded.</p>"),
        "",
        null,
      )
      bindAll("#modalForm [data-task-ref]", (el) => {
        closeModal()
        openTaskFromAnywhere(el.dataset.taskRef)
      })
    },
  )
}
`
