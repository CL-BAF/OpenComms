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
var openAgentLinkModal = function (id) {
  modal(
    "Link managed agent",
    '<p>This links the existing managed host identity to an OpenComms session. Create the session first; the workspace and role must match.</p><div class="field"><label>Session name<input name="channel" required maxlength="64" /></label></div><p class="form-error"></p>',
    "Link agent",
    async function (fd) {
      var x = await api("/api/orchestrator/agents/link", {
        method: "POST",
        body: JSON.stringify({ agent_id: id, channel: String(fd.get("channel") || "").trim() }),
      })
      if (!x.ok) {
        formError(x.message)
        return
      }
      closeModal()
      toast(x.message)
      renderTeam()
    },
  )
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
var openTaskDetail = async function (id) {
  taskDetailId = id
  var token = ++viewToken
  var x = await api("/api/orchestrator/tasks/" + encodeURIComponent(id))
  if (token !== viewToken || app.route !== "tasks" || taskDetailId !== id) return
  if (!x.ok) {
    toast(x.message)
    return
  }
  var t = x.data.task
  var h =
    '<div class="toolbar"><div><button id="taskBack">← Tasks</button><h2>' +
    esc(t.title) +
    "</h2><p>Execution: " +
    esc(t.execution_state) +
    " · Delivery: " +
    esc(t.delivery_state) +
    '</p></div><button id="taskUpdate">Update execution / review</button><button id="taskReassign">Explicit handoff</button></div><section class="panel"><h3>Assignment</h3><p>Owner: ' +
    esc(t.owner || "Unknown") +
    " · Scope: " +
    esc(t.scope || "Not recorded") +
    "</p><p>Blocker: " +
    esc(t.blocker || "None reported") +
    '</p><pre class="context">' +
    esc(t.body) +
    "</pre><p>Dependencies: " +
    esc((t.dependencies || []).join(", ") || "None") +
    "</p><p>Advisory file ownership: " +
    esc((t.ownership || []).join(", ") || "None") +
    "</p><p>Review rounds: " +
    t.review_rounds +
    " / " +
    t.max_review_rounds +
    '</p></section><section class="panel"><h3>Acceptance and evidence</h3>' +
    (t.acceptance_criteria || [])
      .map(function (c) {
        var evidence = (t.evidence || []).filter(function (e) {
          return e.criterion === c
        })
        return (
          '<div class="agent"><strong>' +
          esc(c) +
          "</strong>" +
          evidence
            .map(function (e) {
              return (
                "<p>" +
                esc((e.passed ? "Passing" : "Failing") + " · " + e.kind + " · " + e.summary) +
                "</p><code>" +
                esc(e.reference) +
                "</code>"
              )
            })
            .join("") +
          "</div>"
        )
      })
      .join("") +
    "<p>Artifacts: " +
    esc((t.artifacts || []).join(", ") || "None recorded") +
    '</p></section><section class="panel"><h3>Review</h3><pre class="context">' +
    esc(t.review ? JSON.stringify(t.review, null, 2) : "No review recorded") +
    '</pre></section><section class="panel"><h3>Related conversation</h3>' +
    ((x.data.messages || [])
      .map(function (m) {
        return (
          "<details><summary>" +
          esc(m.message_type + " · " + m.delivery_status + " · " + m.message_id) +
          '</summary><pre class="context">' +
          esc(m.content) +
          "</pre></details>"
        )
      })
      .join("") || "<p>No retained related messages.</p>") +
    "</section>"
  $("#view").innerHTML = h
  $("#taskBack").onclick = function () {
    taskDetailId = null
    renderRoute("tasks")
  }
  $("#taskUpdate").onclick = function () {
    openTaskTransition(t)
  }
  $("#taskReassign").onclick = function () {
    openTaskReassign(t)
  }
}
var openTaskTransition = function (t) {
  var transitions = {
    ready: ["assigned", "cancelled"],
    assigned: ["running", "blocked", "failed", "cancelled"],
    running: ["blocked", "review", "failed", "cancelled"],
    blocked: ["running", "failed", "cancelled"],
    review: ["verified_complete", "running", "failed", "cancelled"],
  }
  var next = transitions[t.execution_state] || []
  if (!next.length) {
    modal(
      "Task outcome",
      "<p>This task has a terminal outcome. Scope new work in another assignment.</p>",
      "Update",
      null,
    )
    return
  }
  var h =
    '<p>Only allowed backend transitions are offered. A completion report alone does not verify work.</p><div class="field"><label>Next execution state<select name="state">' +
    next
      .map(function (s) {
        return '<option value="' + s + '">' + s + "</option>"
      })
      .join("") +
    '</select></label></div><div class="field"><label>Actionable blocker<textarea name="blocker" maxlength="4000">' +
    esc(t.blocker || "") +
    '</textarea></label></div><div class="field"><label>Acceptance criteria (one per line)<textarea name="criteria">' +
    esc((t.acceptance_criteria || []).join("\n")) +
    "</textarea></label></div>"
  ;(t.acceptance_criteria || []).forEach(function (c, i) {
    var e =
      (t.evidence || []).find(function (v) {
        return v.criterion === c
      }) || {}
    h +=
      '<fieldset class="panel"><legend>' +
      esc(c) +
      '</legend><label>Evidence type<select name="kind_' +
      i +
      '"><option value="behavior">Behavior observation</option><option value="check">Check result</option><option value="review">Review</option></select></label><div class="field"><label>Reference (test command, log or artifact)<input name="reference_' +
      i +
      '" value="' +
      esc(e.reference || "") +
      '" maxlength="4000" /></label></div><div class="field"><label>What this evidence demonstrates<textarea name="summary_' +
      i +
      '">' +
      esc(e.summary || "") +
      '</textarea></label></div><label><input type="checkbox" name="passed_' +
      i +
      '" ' +
      (e.passed ? "checked" : "") +
      " /> This criterion passed</label></fieldset>"
  })
  h +=
    '<div class="field"><label>Artifact references (one per line)<textarea name="artifacts">' +
    esc((t.artifacts || []).join("\n")) +
    '</textarea></label></div><div class="field"><label>Independent reviewer<input name="reviewer" maxlength="200" value="' +
    esc((t.review && t.review.reviewer) || "") +
    '" /></label></div><div class="field"><label>Review outcome<select name="review_outcome"><option value="accepted">Accepted</option><option value="changes_requested">Specific corrections requested</option></select></label></div><div class="field"><label>Review feedback<textarea name="review_summary">' +
    esc((t.review && t.review.summary) || "") +
    '</textarea></label></div><p class="form-error"></p>'
  modal("Update task execution", h, "Record outcome", async function (fd) {
    var evidence = []
    ;(t.acceptance_criteria || []).forEach(function (c, i) {
      var ref = String(fd.get("reference_" + i) || "").trim()
      if (ref)
        evidence.push({
          criterion: c,
          kind: String(fd.get("kind_" + i)),
          reference: ref,
          summary: String(fd.get("summary_" + i) || ""),
          passed: fd.get("passed_" + i) === "on",
        })
    })
    var body = {
      state: String(fd.get("state")),
      actor_id: "operator",
      expected_revision: t.revision,
      blocker: String(fd.get("blocker") || ""),
      acceptance_criteria: lines(fd.get("criteria")),
      evidence: evidence,
      artifacts: lines(fd.get("artifacts")),
    }
    var reviewer = String(fd.get("reviewer") || "").trim()
    if (reviewer)
      body.review = {
        reviewer: reviewer,
        outcome: String(fd.get("review_outcome")),
        summary: String(fd.get("review_summary") || ""),
      }
    var x = await api("/api/orchestrator/tasks/" + encodeURIComponent(t.task_id) + "/transition", {
      method: "POST",
      body: JSON.stringify(body),
    })
    if (!x.ok) {
      formError(x.message)
      return
    }
    closeModal()
    toast(x.message)
    openTaskDetail(t.task_id)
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
