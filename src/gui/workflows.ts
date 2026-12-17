export const WORKFLOW_SCRIPT = String.raw`
var taskDetailId = null,
  taskFilter = "",
  contextQuery = ""
var lines = function (value) {
  return String(value || "")
    .split(/\r?\n/)
    .map(function (x) {
      return x.trim()
    })
    .filter(Boolean)
}
var openEmergencyModal = function () {
  var isStopped = capabilityData.coordination_stopped
  modal(
    isStopped ? "Resume coordination" : "Emergency coordination stop",
    isStopped
      ? '<p>Resume delivery in the sessions this coordinator paused. Managed agents remain stopped until you explicitly restart them. Sessions already paused before the stop stay paused.</p><p class="form-error"></p>'
      : '<p>Pause OpenComms message delivery across this project. Linked host processes continue running. Queued messages remain stored.</p><label><input type="checkbox" name="interrupt_managed" /> Also interrupt managed agents, including the Lead</label><p>Already accepted prompts may be in flight. Failed host interruptions will be reported.</p><p class="form-error"></p>',
    isStopped ? "Resume delivery" : "Stop coordination",
    async function (fd) {
      var x = await api("/api/emergency-stop", {
        method: "POST",
        body: JSON.stringify({ resume: !!isStopped, interrupt_managed: fd.get("interrupt_managed") === "on" }),
      })
      await loadCapabilities()
      if (!x.ok) {
        formError(x.message + " " + JSON.stringify((x.data && x.data.outcomes) || []))
        return
      }
      closeModal()
      toast(x.message)
      refreshCurrent()
    },
  )
}
var renderContext = async function () {
  var token = viewToken
  var x = await api("/api/orchestrator/context?query=" + encodeURIComponent(contextQuery))
  if (token !== viewToken || app.route !== "context") return
  if (!x.ok) {
    if (refreshQueued) {
      toast(x.message)
      return
    }
    $("#view").innerHTML = unavailable("Project context", x)
    wireRecovery(renderContext)
    return
  }
  var h =
    '<div class="toolbar"><div><h2>Project context</h2><p>Proposals, accepted decisions and verified findings stay in this project.</p></div><button id="addContext">Add record</button><button id="handoffContext">Compact handoff</button></div><form id="contextSearch"><label>Search<input name="query" value="' +
    esc(contextQuery) +
    '" /></label><button>Search</button></form><div class="grid">'
  ;(x.data.records || []).forEach(function (r) {
    h +=
      '<article class="panel"><h3>' +
      esc(r.title) +
      "</h3><p>" +
      esc(r.kind + " · " + r.status) +
      '</p><pre class="context">' +
      esc(r.body) +
      "</pre><p>" +
      esc((r.references || []).join("\n")) +
      "</p></article>"
  })
  h += "</div>"
  $("#view").innerHTML = h
  $("#contextSearch").onsubmit = function (e) {
    e.preventDefault()
    contextQuery = String(new FormData(e.target).get("query") || "")
    renderContext()
  }
  $("#addContext").onclick = openContextModal
  $("#handoffContext").onclick = async function () {
    var r = await api("/api/orchestrator/context/handoff")
    modal(
      "Compact project handoff",
      '<pre class="context">' + esc(r.ok ? JSON.stringify(r.data, null, 2) : r.message) + "</pre>",
      "Close",
      null,
    )
  }
}
var openContextModal = function () {
  modal(
    "Record project context",
    '<div class="field"><label>Kind<select name="kind"><option>proposal</option><option>decision</option><option>constraint</option><option>finding</option><option>question</option><option>rejected</option></select></label></div><div class="field"><label>Status<select name="status"><option>proposed</option><option>accepted</option><option>verified</option><option>open</option><option>rejected</option></select></label></div><div class="field"><label>Title<input name="title" required maxlength="200" /></label></div><div class="field"><label>Record<textarea name="body" required maxlength="8000"></textarea></label></div><div class="field"><label>Evidence references (one per line)<textarea name="references"></textarea></label></div><p class="form-error"></p>',
    "Record",
    async function (fd) {
      var x = await api("/api/orchestrator/context", {
        method: "POST",
        body: JSON.stringify({
          kind: fd.get("kind"),
          status: fd.get("status"),
          title: fd.get("title"),
          body: fd.get("body"),
          references: lines(fd.get("references")),
        }),
      })
      if (!x.ok) {
        formError(x.message)
        return
      }
      closeModal()
      toast(x.message)
      renderContext()
    },
  )
}
`
