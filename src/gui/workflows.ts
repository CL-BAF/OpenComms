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
var openPermissions = async function (id) {
  var x = await api("/api/orchestrator/agents/" + encodeURIComponent(id) + "/permissions")
  if (!x.ok) {
    modal(
      "Host permissions",
      '<p role="alert">' +
        esc(x.message) +
        "</p><p>Review the request directly in the host if this surface is unsupported or disconnected.</p>",
      "Respond",
      null,
    )
    return
  }
  if (x.data && x.data.supported === false) {
    modal(
      "Host permissions",
      '<p role="alert">' +
        esc(x.data.detail || "This host does not expose permission requests on this surface.") +
        "</p><p>Review pending permissions directly in the host.</p>",
      "Respond",
      null,
    )
    return
  }
  var permissions = (x.data && x.data.permissions) || (x.data && x.data.pending) || []
  if (!permissions.length) {
    modal("Host permissions", "<p>No pending requests reported by this host.</p>", "Respond", null)
    return
  }
  var h = "<p>Decisions apply only to this managed host session. Review the tool and requested scope.</p>"
  permissions.forEach(function (p) {
    h +=
      '<div class="panel"><strong>' +
      esc(p.permission_id) +
      '</strong><pre class="context">' +
      esc(JSON.stringify(p.request, null, 2)) +
      '</pre><button type="button" data-permission="' +
      esc(p.permission_id) +
      '" data-response="deny">Deny</button> <button type="button" data-permission="' +
      esc(p.permission_id) +
      '" data-response="allow">Allow</button></div>'
  })
  h += '<p class="form-error"></p>'
  modal("Host permissions", h, "Respond", null)
  document.querySelectorAll("[data-permission]").forEach(function (el) {
    el.onclick = async function () {
      document.querySelectorAll("[data-permission]").forEach(function (b) {
        b.disabled = true
      })
      var r = await api(
        "/api/orchestrator/agents/" +
          encodeURIComponent(id) +
          "/permissions/" +
          encodeURIComponent(el.getAttribute("data-permission")),
        { method: "POST", body: JSON.stringify({ response: el.getAttribute("data-response") }) },
      )
      if (!r.ok) {
        formError(r.message)
        document.querySelectorAll("[data-permission]").forEach(function (b) {
          b.disabled = false
        })
        return
      }
      closeModal()
      toast(r.message)
    }
  })
}
var renderApprovals = async function () {
  var token = viewToken
  var x = await api("/api/orchestrator/agents")
  if (token !== viewToken || app.route !== "approvals") return
  if (!x.ok) {
    if (refreshQueued) {
      toast(x.message)
      return
    }
    $("#view").innerHTML = unavailable("Host approvals", x)
    wireRecovery(renderApprovals)
    return
  }
  var agents = x.data.agents || [],
    rows = []
  for (var i = 0; i < agents.length; i += 4) {
    var chunk = await Promise.all(
      agents.slice(i, i + 4).map(async function (a) {
        var r = await api("/api/orchestrator/agents/" + encodeURIComponent(a.id) + "/permissions")
        return { agent: a, result: r }
      }),
    )
    if (token !== viewToken || app.route !== "approvals") return
    rows = rows.concat(chunk)
  }
  $("#view").innerHTML =
    '<div class="toolbar"><div><h2>Host approval inbox</h2><p>Requests reported by managed hosts. Linked sessions handle permissions directly in their host.</p></div><button id="refreshApprovals">Refresh</button></div><div class="grid">' +
    (rows
      .map(function (row) {
        var a = row.agent,
          r = row.result,
          data = r.data || {},
          pending = data.permissions || data.pending || []
        var text = !r.ok
          ? r.message
          : data.supported === false
            ? data.detail || "Permission visibility unsupported; use the host."
            : pending.length + " pending requests"
        return (
          '<article class="panel"><h3>' +
          esc(a.name) +
          "</h3><p>" +
          esc(a.host + " · " + (a.model || "model unknown")) +
          "</p><p>" +
          esc(text) +
          '</p><button data-approval-agent="' +
          esc(a.id) +
          '" ' +
          (!r.ok || data.supported === false || !pending.length ? "disabled" : "") +
          ">Review requests</button></article>"
        )
      })
      .join("") || '<p class="empty">No managed agents. Permission decisions remain in the linked host.</p>') +
    "</div>"
  $("#refreshApprovals").onclick = renderApprovals
  document.querySelectorAll("[data-approval-agent]").forEach(function (el) {
    el.onclick = function () {
      openPermissions(el.getAttribute("data-approval-agent"))
    }
  })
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
