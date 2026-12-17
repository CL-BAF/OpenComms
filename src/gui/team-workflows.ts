/** Saved team plans never spawn until the operator chooses and submits an entry. */
export const TEAM_WORKFLOW_SCRIPT = String.raw`
var renderTemplates = async function () {
  var token = viewToken
  var x = await api("/api/orchestrator/team-templates")
  if (token !== viewToken || app.route !== "team-templates") return
  if (!x.ok) {
    if (refreshQueued) {
      toast(x.message)
      return
    }
    $("#view").innerHTML = unavailable("Team templates", x)
    wireRecovery(renderTemplates)
    return
  }
  var templates = x.data.templates || []
  $("#view").innerHTML =
    '<div class="toolbar"><div><h2>Saved team templates</h2><p>Project-local plans. Saving never starts agents or broadens host permissions.</p></div><button id="newTemplate">Save a template</button><button id="templateBack">Team</button></div><div class="grid">' +
    (templates
      .map(function (t) {
        return (
          '<article class="panel"><h3>' +
          esc(t.name) +
          "</h3><p>" +
          esc(t.description) +
          "</p>" +
          t.entries
            .map(function (e) {
              return "<p>" + esc(e.role + " · " + e.host + " · " + (e.model || "host-selected model")) + "</p>"
            })
            .join("") +
          "<p>Channel budgets: " +
          esc(JSON.stringify(t.budgets)) +
          '</p><button data-template-edit="' +
          esc(t.id) +
          '">Edit</button> <button data-template-apply="' +
          esc(t.id) +
          '">Choose sessions / launch</button> <button class="danger" data-template-delete="' +
          esc(t.id) +
          '">Delete template</button></article>'
        )
      })
      .join("") ||
      '<p class="empty">No templates saved. Record roles, prompts and requirements before applying a plan.</p>') +
    "</div>"
  $("#newTemplate").onclick = function () {
    openTemplateEditor(null)
  }
  $("#templateBack").onclick = function () {
    renderRoute("team")
  }
  document.querySelectorAll("[data-template-edit]").forEach(function (el) {
    el.onclick = function () {
      openTemplateEditor(
        templates.find(function (t) {
          return t.id === el.getAttribute("data-template-edit")
        }),
      )
    }
  })
  document.querySelectorAll("[data-template-apply]").forEach(function (el) {
    el.onclick = function () {
      openTemplateApply(
        templates.find(function (t) {
          return t.id === el.getAttribute("data-template-apply")
        }),
      )
    }
  })
  document.querySelectorAll("[data-template-delete]").forEach(function (el) {
    el.onclick = function () {
      var t = templates.find(function (t) {
        return t.id === el.getAttribute("data-template-delete")
      })
      modal(
        "Delete saved template",
        "<p>Remove " +
          esc(t.name) +
          '? Existing agents, tasks, channels and archives remain.</p><p class="form-error"></p>',
        "Delete template",
        async function () {
          var r = await api("/api/orchestrator/team-templates/" + encodeURIComponent(t.id), {
            method: "DELETE",
            body: JSON.stringify({ expected_revision: t.revision }),
          })
          if (!r.ok) {
            formError(r.message)
            return
          }
          closeModal()
          renderTemplates()
        },
      )
    }
  })
}
var openTemplateEditor = function (t) {
  var entries = t
    ? t.entries
    : [
        {
          entry_id: "worker",
          role: "Worker",
          role_prompt: "",
          host: "opencode",
          runtime: "opencode",
          model: null,
          required_capabilities: ["push", "status"],
        },
      ]
  var b = (t && t.budgets) || {}
  modal(
    t ? "Edit team template" : "Save team template",
    '<div class="field"><label>Name<input name="name" required maxlength="100" value="' +
      esc((t && t.name) || "") +
      '" /></label></div><div class="field"><label>Description<textarea name="description" maxlength="1000">' +
      esc((t && t.description) || "") +
      '</textarea></label></div><div class="field"><label>Roles, prompts, models and capability requirements<textarea name="entries" required rows="14">' +
      esc(JSON.stringify(entries, null, 2)) +
      '</textarea></label><p class="field-help">One to eight entries. Each needs a unique entry_id, role, role_prompt, host, runtime, model (or null), and required_capabilities. Runtime creation checks requirements before launching.</p></div><div class="field"><label>Channel runtime budget (minutes)<input name="runtime_minutes" type="number" min="1" value="' +
      esc(b.max_runtime_ms ? b.max_runtime_ms / 60000 : "") +
      '" /></label></div><div class="field"><label>Delivered-message budget<input name="message_budget" type="number" min="1" value="' +
      esc(b.max_delivered_messages || "") +
      '" /></label></div><div class="field"><label>Maximum review rounds<input name="review_budget" type="number" min="1" max="20" value="' +
      esc(b.max_review_rounds || 3) +
      '" /></label></div><p class="form-error"></p>',
    "Save plan",
    async function (fd) {
      var entries
      try {
        entries = JSON.parse(String(fd.get("entries")))
      } catch (e) {
        formError("Entries must be a valid JSON array.")
        return
      }
      var body = {
        name: String(fd.get("name")),
        description: String(fd.get("description") || ""),
        entries: entries,
        budgets: {
          max_runtime_ms: fd.get("runtime_minutes") ? Number(fd.get("runtime_minutes")) * 60000 : null,
          max_delivered_messages: fd.get("message_budget") ? Number(fd.get("message_budget")) : null,
          max_review_rounds: Number(fd.get("review_budget")),
        },
      }
      if (t) {
        body.id = t.id
        body.expected_revision = t.revision
      }
      var r = await api("/api/orchestrator/team-templates", { method: "POST", body: JSON.stringify(body) })
      if (!r.ok) {
        formError(r.message)
        return
      }
      closeModal()
      toast(r.message)
      renderTemplates()
    },
  )
}
var openTemplateApply = function (t) {
  modal(
    "Apply one team entry",
    '<p>Choose an entry and operating mode. Repeat for each role you authorize. Runtime and message budgets apply when creating a channel; use the review-round limit in Assign Task. Saving a template does not change existing budgets.</p><div class="field"><label>Role<select name="entry_id">' +
      t.entries
        .map(function (e) {
          return '<option value="' + esc(e.entry_id) + '">' + esc(e.role) + "</option>"
        })
        .join("") +
      '</select></label></div><div class="field"><label>Operating mode<select name="mode"><option value="linked">Prepare linking an existing host session</option><option value="managed">Launch a managed agent</option></select></label></div><div class="field"><label>OpenComms session name<input name="channel" required maxlength="64" /></label></div><label><input type="checkbox" name="create_channel" /> Create this OpenComms session with the template budgets</label><div class="field"><label>Managed agent name (for launch)<input name="name" maxlength="64" /></label></div><label><input type="checkbox" name="isolated_worktree" ' +
      (isolationAllowed() ? "" : 'disabled title="' + esc(isolationReason()) + '"') +
      ' /> Launch in a new isolated Git worktree (managed only)</label><p class="field-help">' +
      (isolationAllowed() ? "" : esc(isolationReason()) + " ") +
      'Isolated worktrees need their own matching OpenComms session; link it after creation from Team. Linked sessions keep their identities, model and workspace.</p><p class="form-error"></p>',
    "Prepare / launch selected entry",
    async function (fd) {
      var entry = t.entries.find(function (e) {
          return e.entry_id === fd.get("entry_id")
        }),
        channel = String(fd.get("channel") || "").trim(),
        mode = String(fd.get("mode")),
        isolated = fd.get("isolated_worktree") === "on"
      if (mode === "linked" && isolated) {
        formError("Isolated worktrees apply only to explicitly managed launches.")
        return
      }
      if (mode === "managed" && !String(fd.get("name") || "").trim()) {
        formError("Name the managed agent before launch.")
        return
      }
      if (fd.get("create_channel") === "on") {
        if (isolated) {
          formError("Launch first, then create a session scoped to its managed worktree from New Session.")
          return
        }
        var created = await api("/api/sessions", {
          method: "POST",
          body: JSON.stringify({
            name: channel,
            budgets: {
              max_runtime_ms: t.budgets.max_runtime_ms,
              max_delivered_messages: t.budgets.max_delivered_messages,
            },
          }),
        })
        if (!created.ok) {
          formError(created.message)
          return
        }
        var box = $('[name="create_channel"]')
        if (box) box.checked = false
        toast("Session created with template budgets. A launch retry will reuse it.")
      }
      if (mode === "linked") {
        var join = await api(
          "/api/sessions/" + encodeURIComponent(channel) + "/join-command?host=" + encodeURIComponent(entry.host),
        )
        if (!join.ok) {
          formError(join.message)
          return
        }
        closeModal()
        modal(
          "Link existing session",
          "<p>In the existing " +
            esc(entry.host) +
            " session, use the join command and select role " +
            esc(entry.role) +
            '. No host session has been created or replaced.</p><pre class="context">' +
            esc(join.data.command) +
            '</pre><p>Role prompt</p><pre class="context">' +
            esc(entry.role_prompt) +
            "</pre><p>Required capabilities: " +
            esc(entry.required_capabilities.join(", ") || "None") +
            ". Check these against the endpoint before assigning work.</p>",
          "Close",
          null,
        )
        return
      }
      var launch = await api("/api/orchestrator/agents/create", {
        method: "POST",
        body: JSON.stringify({
          name: String(fd.get("name")),
          role: entry.role,
          role_prompt: entry.role_prompt,
          host: entry.host,
          runtime: entry.runtime,
          model: entry.model,
          required_capabilities: entry.required_capabilities,
          isolated_worktree: isolated,
        }),
      })
      if (!launch.ok) {
        formError(launch.message)
        return
      }
      closeModal()
      toast(launch.message + " Link the existing new host identity from Team.")
      renderRoute("team")
    },
  )
}
var openTaskReassign = async function (t) {
  var x = await api("/api/orchestrator/agents")
  if (!x.ok) {
    toast(x.message)
    return
  }
  var agents = (x.data.agents || []).filter(function (a) {
    return a.id !== t.agent_id && ["idle", "running"].includes(a.status) && (a.channel_ids || []).length
  })
  if (!agents.length) {
    modal(
      "Reassign work",
      "<p>No linked, active replacement worker is available. Create or resume one and link it to the matching worktree first.</p>",
      "Reassign",
      null,
    )
    return
  }
  modal(
    "Explicit task handoff",
    '<p>Preserve task evidence, history and acceptance criteria. Inspect the old host before handoff; running or uncertain in-flight work cannot be replayed automatically.</p><div class="field"><label>Replacement worker<select name="agent_id">' +
      agents
        .map(function (a) {
          return '<option value="' + esc(a.id) + '">' + esc(a.name) + "</option>"
        })
        .join("") +
      '</select></label></div><div class="field"><label>Channel<input name="channel" required value="' +
      esc(t.channel) +
      '" /></label></div><div class="field"><label>Reason and handoff context<textarea name="reason" required maxlength="2000"></textarea></label></div><label><input type="checkbox" name="handoff_confirmed" /> I confirmed the previous owner stopped this work and authorize this handoff</label><label><input type="checkbox" name="allow_ownership_conflict" /> Explicitly accept reported advisory file-ownership conflicts</label><p class="form-error"></p>',
    "Reassign with context",
    async function (fd) {
      var r = await api("/api/orchestrator/tasks/" + encodeURIComponent(t.task_id) + "/reassign", {
        method: "POST",
        body: JSON.stringify({
          agent_id: String(fd.get("agent_id")),
          channel: String(fd.get("channel")),
          expected_revision: t.revision,
          reason: String(fd.get("reason")),
          handoff_confirmed: fd.get("handoff_confirmed") === "on",
          allow_ownership_conflict: fd.get("allow_ownership_conflict") === "on",
        }),
      })
      if (!r.ok) {
        formError(r.message)
        return
      }
      closeModal()
      toast(r.message)
      openTaskDetail(t.task_id)
    },
  )
}
`
