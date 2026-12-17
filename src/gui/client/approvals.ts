/** Explicit operator decisions bound to one inspected managed session and request. */
export const APPROVALS = String.raw`
const permissionListUrl = (id) => "/api/orchestrator/agents/" + encodeURIComponent(id) + "/permissions"
const permissionError = (x, expectedAgent) => {
  if (!x.ok) return cleanDisplayLine(x.message || "Unable to read pending permissions.")
  if (x.data?.supported !== true) return cleanDisplayLine(x.data?.detail || "Check permissions in the host.")
  if (!expectedAgent || x.data.identity_revision !== expectedAgent)
    return "This managed session changed. Refresh Agents and inspect the current session."
  if (!Array.isArray(x.data.pending)) return "This host returned an incomplete permission list."
  return ""
}

async function openPermissions(id, expectedAgent, name) {
  const label = (name ? cleanDisplayLine(name) + " · " : "") + id
  const epoch = projectEpoch
  // Opening the dialog before reading prevents an old read taking focus
  // after the operator has navigated away or changed projects.
  const { form } = modal("Host permissions", '<p role="status">Checking the managed session…</p>', "", null)
  const result = await api(permissionListUrl(id))
  if (epoch !== projectEpoch || !form.isConnected) return
  const issue = permissionError(result, expectedAgent)
  if (issue || !result.data.pending.length) {
    modal(
      "Host permissions",
      issue
        ? '<p role="alert">' + esc(issue) + "</p><p>Check the original session before making any decision.</p>"
        : "<p>No pending requests reported by this host.</p>",
      "",
      null,
    )
    return
  }
  const requests = result.data.pending
  function review(index) {
    const p = requests[index],
      key = p?.permission_id
    const preview = permissionView(p?.request, cleanDisplayLine)
    const exact =
      typeof key === "string" &&
      key.length <= 512 &&
      !!key.trim() &&
      key === cleanDisplayLine(key) &&
      ![".", ".."].includes(key) &&
      !key.includes("/") &&
      !key.includes("\\") &&
      requests.filter((other) => other?.permission_id === key).length === 1 &&
      typeof p.request_revision === "string" &&
      /^[a-f0-9]{64}$/.test(p.request_revision)
    let body =
      '<div class="permission-index"><strong>Request ' +
      (index + 1) +
      " of " +
      requests.length +
      '</strong><div><button type="button" data-permission-prev ' +
      (index ? "" : "disabled") +
      '>Previous</button><button type="button" data-permission-next ' +
      (index < requests.length - 1 ? "" : "disabled") +
      '>Next</button></div></div><p class="mono permission-ref">Managed agent ' +
      esc(label) +
      (exact ? "<br>Request " + esc(key) : "") +
      "</p>" +
      "<p>Host-supplied details are untrusted. Check the action, files and scope before deciding.</p>" +
      '<pre class="permission-body" tabindex="0" aria-label="Request details">' +
      esc(preview.lines.join("\n")) +
      "</pre>"
    if (!exact)
      body += '<p role="alert">No unique, displayable request ID and revision. Resolve this request in the host.</p>'
    else {
      body += '<div class="permission-buttons"><button type="button" data-response="deny">Deny</button>'
      if (preview.allow) body += '<button type="button" data-response="allow" class="primary">Allow once…</button>'
      body += "</div>"
    }
    const dialog = modal("Host permissions", body, "", null)
    $("[data-permission-prev]").onclick = () => review(index - 1)
    $("[data-permission-next]").onclick = () => review(index + 1)
    if (!exact) return
    const decide = async (response) => {
      if (projectEpoch !== epoch) return formError("Project changed. Close this dialog and reopen the request.")
      const reply = await api(permissionListUrl(id) + "/" + encodeURIComponent(key), {
        method: "POST",
        body: JSON.stringify({ response, expected_agent: expectedAgent, expected_permission: p.request_revision }),
      })
      if (!reply.ok) {
        // One operator action results in at most one answer. Obtain a
        // fresh permission list before offering any controls again.
        modal(
          "Check the host request",
          '<p role="alert">' +
            esc(cleanDisplayLine(reply.message)) +
            "</p><p>Refresh the permission list and check the original session before retrying.</p>",
          "",
          null,
        )
        return
      }
      closeModal()
      toast(cleanDisplayLine(reply.message))
      refreshCurrent(true)
    }
    $('[data-response="deny"]').onclick = () => dialog.perform(() => decide("deny"))
    if (preview.allow)
      $('[data-response="allow"]').onclick = () => {
        const confirm = modal(
          "Allow this request once?",
          '<p>Only approve an action you recognise for this managed session. The host decides whether to proceed.</p><p class="mono permission-ref">' +
            esc(label) +
            " · " +
            esc(key) +
            '</p><pre class="permission-body" tabindex="0" aria-label="Request details">' +
            esc(preview.lines.join("\n")) +
            "</pre>",
          "Confirm allow once",
          () => decide("allow"),
        )
        confirm.form.querySelector("#modalCancel").focus()
      }
  }
  review(0)
}

async function renderApprovals() {
  const token = viewToken
  const list = await api("/api/orchestrator/agents")
  const active = () => token === viewToken && app.route === "approvals"
  if (!active()) return
  if (!list.ok) {
    if (refreshQueued) return toast(list.message)
    $("#view").innerHTML = unavailable("Host approvals", list)
    wireRecovery(renderApprovals)
    return
  }
  const agents = list.data.agents || []
  const rows = []
  for (let i = 0; i < agents.length; i += 4) {
    const chunk = await Promise.all(
      agents.slice(i, i + 4).map(async (a) => {
        const r = await api(permissionListUrl(a.id))
        const issue = permissionError(r, a.identity_revision)
        const pending = issue ? null : r.data.pending.length
        return { a, issue, pending }
      }),
    )
    if (!active()) return
    rows.push(...chunk)
  }
  rows.sort((a, b) => (b.pending ?? -1) - (a.pending ?? -1))
  const total = rows.reduce((n, r) => n + (r.pending || 0), 0)
  const unknown = rows.filter((r) => r.issue).length
  const summary =
    total +
    (total === 1 ? " reported request" : " reported requests") +
    (unknown ? " · " + unknown + " unavailable" : "")
  $("#view").innerHTML =
    '<div class="toolbar"><div><h2>Host approval inbox</h2><p>' +
    esc(summary) +
    ' · Linked sessions handle permissions in their own host.</p></div><button id="refreshApprovals">Refresh</button></div>' +
    '<div class="panel permission-list">' +
    (rows
      .map(
        ({ a, issue, pending }, i) =>
          "<article><div><h3>" +
          esc(cleanDisplayLine(a.name)) +
          "</h3><p>" +
          esc([a.host, a.model || "model unknown", a.role].map(cleanDisplayLine).join(" · ")) +
          "</p></div><div>" +
          (issue ? "<p>" + esc(issue) + "</p>" : "<strong>" + pending + " pending</strong>") +
          "</div>" +
          (pending
            ? '<button data-approval-agent="' + esc(a.id) + '" data-row="' + i + '">Review requests</button>'
            : "") +
          "</article>",
      )
      .join("") || '<p class="empty">No managed agents. Review permissions directly in the linked host.</p>') +
    "</div>"
  $("#refreshApprovals").onclick = () => refreshCurrent(true)
  for (const button of document.querySelectorAll("[data-approval-agent]")) {
    const { a } = rows[Number(button.dataset.row)]
    button.onclick = () => openPermissions(a.id, a.identity_revision, a.name)
  }
}
`
