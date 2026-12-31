/** User-scoped node controls. Never derive a network identity from a selected project. */
export const NETWORK = String.raw`
const netPanels = new Map()
const netResults = new Map()
let netSnapshot = null,
  netTab = "agents",
  netIdentity = null
const netEndpoint = (s) => (s.host.includes(":") ? "[" + s.host + "]" : s.host) + ":" + s.port
const netOptions = (pairs, value) =>
  pairs
    .map(
      ([key, label]) =>
        '<option value="' + esc(key) + '"' + (key === value ? " selected" : "") + ">" + esc(label) + "</option>",
    )
    .join("")
function netButton(action, label, symbol = "", style = "", target = "", extra = "") {
  return (
    '<button type="button" class="' +
    style +
    '" id="net-' +
    esc(action + (target ? "-" + target : "")) +
    '" data-net-action="' +
    esc(action) +
    '" data-target="' +
    esc(target) +
    '"' +
    extra +
    ">" +
    (symbol ? icon(symbol) : "") +
    esc(label) +
    "</button>"
  )
}
const netTag = (label, level = "dim") => '<span class="net-tag net-' + level + '">' + esc(label) + "</span>"
function netCopy(value, label) {
  return (
    '<button type="button" class="ghost small" data-net-copy="' +
    esc(value) +
    '" aria-label="' +
    esc("Copy " + label) +
    '">' +
    icon("copy") +
    "Copy</button>"
  )
}
function netRow(label, value) {
  return '<div class="net-row"><span>' + esc(label) + "</span><strong>" + esc(value) + "</strong></div>"
}
const netDetailRows = (lines) => lines.map((line) => "<li>" + esc(line) + "</li>").join("")
const netDetails = (lines) => '<ul class="net-summary">' + netDetailRows(lines) + "</ul>"
const netHint = (text, kind = "") =>
  '<div class="net-hint ' + kind + '">' + icon(kind ? "warn" : "lock") + "<span>" + esc(text) + "</span></div>"
const netGo = (tab) => {
  netTab = tab
  return renderRoute("network")
}
function netField(guide, f, draft) {
  const rule = networkMethods[guide.method].fields[f.key]
  const value = draft?.[f.key] ?? f.value
  const attrs =
    ' id="nf-' +
    esc(f.key) +
    '" name="' +
    esc(f.key) +
    '"' +
    (f.optional ? "" : " required") +
    (f.help ? ' aria-describedby="nh-' + esc(f.key) + '"' : "")
  const type = rule.type === "integer" ? ' inputmode="numeric"' : ""
  return (
    '<div class="field"><label for="nf-' +
    esc(f.key) +
    '">' +
    esc(f.label) +
    (f.optional ? " (optional)" : "") +
    "</label>" +
    (f.options
      ? "<select" + attrs + ">" + netOptions(f.options, value) + "</select>"
      : '<input autocomplete="off" autocapitalize="off" spellcheck="false"' +
        attrs +
        type +
        ' value="' +
        esc(value) +
        '" placeholder="' +
        esc(f.example || "") +
        '">') +
    (f.help ? '<small class="field-help" id="nh-' + esc(f.key) + '">' + esc(f.help) + "</small>" : "") +
    "</div>"
  )
}
function netFailure(form, r) {
  const code = r.data?.network_code
  const unsure =
    r.outcome === "uncertain" ||
    r.outcome === "unknown" ||
    code === "uncertain" ||
    r.code === "outcome_uncertain" ||
    (r.outcome !== "not_executed" && !code)
  if (unsure || code === "conflict" || code === "storage" || code === "not_found") {
    form.dataset.requiresRefresh = "true"
    delete form.dataset.edited
    const close = $("#modalCancel")
    close.textContent = "Refresh network"
    close.onclick = () => {
      closeModal()
      netGo(netTab)
    }
    const send = form.querySelector("button[type=submit]")
    send.hidden = true
  }
  formError(
    (unsure ? "The result is unclear. Check the current state before trying again. " : "") +
      (r.message || "Refresh the network view."),
  )
}
function netChange(s, action, target = "", page) {
  const guide =
    (s.initialized && netPanels.get(netTab)?.guide?.(action, s, target, page)) || networkGuide(action, s, target)
  if (!guide) return toast("The selection changed. Refresh the network and try again.")
  const edit = (draft) => {
    if (!guide.fields.length) return review({})
    const handle = modal(
      guide.title,
      '<p class="net-intro">' +
        esc(guide.description) +
        "</p>" +
        guide.fields.map((f) => netField(guide, f, draft)).join("") +
        '<p class="form-error"></p>',
      "Review",
      (fd) => review(Object.fromEntries(fd), handle.form),
    )
    handle.form.noValidate = true
    if (draft) handle.form.dataset.edited = "true"
  }
  const review = (values, form) => {
    const plan = networkReview(guide, values, networkMethods[guide.method])
    if (plan.error) {
      formError(plan.error)
      return form?.elements.namedItem(plan.key)
    }
    const exact = plan.params
    const confirm = modal(
      guide.fields.length ? "Review · " + guide.title : guide.title,
      '<p class="net-intro">' +
        esc(guide.description) +
        "</p>" +
        netDetails(plan.lines) +
        (guide.evidence
          ?.map((item) => netPeerText(item.framed, item.label + (item.at !== undefined ? " · " + stamp(item.at) : "")))
          .join("") || "") +
        (guide.caution ? netHint(guide.caution, "attention") : "") +
        '<p class="form-error"></p>',
      guide.submit,
      async () => {
        const result = await postJson("/api/network", {
          policy: s.policy,
          method: guide.method,
          params: { ...exact, confirm: true },
        })
        if (!confirm.form.isConnected || consoleLink.closed) return
        if (!result.ok) return netFailure(confirm.form, result)
        if (result.ok !== true || result.error != null || result.code != null || result.outcome != null)
          return netFailure(confirm.form, {
            outcome: "uncertain",
            message: "The reply contained conflicting status information.",
          })
        const handler = netResults.get(guide.method)
        const valid = handler?.valid
          ? handler.valid(result.data, s, exact)
          : networkReceipt(guide.method, result.data, s, exact)
        if (!valid)
          return netFailure(confirm.form, {
            outcome: "uncertain",
            message: "The reply did not identify the saved change.",
          })
        closeModal()
        const message =
          handler?.message?.(result.data, exact) ||
          {
            create: "Node created. Start the listener when you’re ready.",
            start: "Listener started",
            stop: "Listener stopped",
            pause: "Network paused",
            resume: "Network resumed",
            settings: "Network settings saved",
            recover: "Reservation cleared",
            finish: "Setup completed",
            register: "Agent registered",
            rotate: "Credential issued",
            revoke: "Agent revoked",
          }[action] ||
          "Network updated"
        toast(message)
        if (app.route !== "network") return
        const next = handler?.beforeRefresh?.(result.data, exact)
        await netGo(next || netTab)
        const updated = netSnapshot
        if (
          app.route !== "network" ||
          !updated?.initialized ||
          updated.node !== s.node ||
          $("#modalForm") ||
          $("#accessDialog")
        )
          return
        if (action === "register" || action === "rotate") {
          const account = updated.agents.find(
            (a) => a.address === result.data.agent && a.status === "active" && a.expires === result.data.expires,
          )
          if (account) netProfile(updated, account)
        }
        handler?.show?.(result.data, updated, exact)
      },
    )
    if (guide.danger) confirm.form.querySelector("[type=submit]").className = "danger"
    if (guide.method === "tasks.decide" && exact.decision !== "cancel") reviewPages(confirm.form)
    if (guide.fields.length) {
      confirm.form.dataset.edited = "true"
      const back = document.createElement("button")
      back.id = "netBack"
      back.type = "button"
      back.textContent = "Back"
      back.onclick = () => edit(values)
      $("#modalCancel").before(back)
    }
  }
  edit()
}
function netWelcome(s) {
  if (s.pending_setup)
    return (
      '<div class="net-card"><div class="net-emblem">' +
      icon("refresh") +
      "</div><h2>Finish setting up " +
      esc(s.name) +
      "</h2><p>The saved node needs one more step before you can use it.</p>" +
      netButton("finish", "Review setup", "arrow", "primary") +
      "</div>"
    )
  return (
    '<div class="net-welcome"><section class="net-hero"><div class="net-emblem">' +
    icon("network") +
    "</div><h2>Connect agents across projects</h2><p>Give each agent its own address and choose which channels it can use. Start on this computer and link other machines when you need them.</p>" +
    netButton("create", "Set up this computer", "arrow", "primary") +
    '<div class="net-local">' +
    icon("lock") +
    "Private by default · No cloud account</div></section>" +
    '<section class="net-tutorial"><h3>How setup works</h3><ol>' +
    "<li><div><strong>Create your node</strong><p>Name this computer and start its listener.</p></div></li>" +
    "<li><div><strong>Connect your agents</strong><p>Copy settings for your app, editor or terminal.</p></div></li>" +
    "<li><div><strong>Open a channel</strong><p>Choose who can read and who can send messages.</p></div></li></ol></section></div>"
  )
}
function netHeading(s) {
  const listener = networkListener(s)
  const control = listener.action
    ? netButton(
        listener.action,
        listener.button,
        listener.action === "start" ? "play" : listener.action === "stop" ? "stop" : "refresh",
        listener.action === "start" ? "primary" : "",
      )
    : ""
  const trouble = s.paused
    ? netHint(
        "This node is paused. Delivery and new task work are suspended. Other processes may still be running.",
        "attention",
      )
    : s.routing_issue
      ? netHint("A routing pass could not finish. Check the node and queue health.", "attention")
      : s.external
        ? netHint(
            "Another process owns this address. Manage the listener there. Use an agent identity check to confirm it is reachable.",
          )
        : ""
  return (
    '<header class="net-overview"><div class="net-heading"><div class="net-brand"><div class="net-emblem">' +
    icon("network") +
    '</div><div><div class="net-label"><h2>' +
    esc(s.name) +
    "</h2>" +
    netTag(listener.label, listener.level) +
    "</div><code>" +
    esc(netEndpoint(s)) +
    '</code></div></div><div class="net-controls">' +
    control +
    netButton("settings", "Settings", "settings") +
    netButton(
      s.paused ? "resume" : "pause",
      s.paused ? "Resume network" : "Pause network",
      s.paused ? "play" : "pause",
      s.paused ? "primary" : "ghost",
    ) +
    '</div></div><div class="net-node-id">Node ID <code>' +
    esc(s.node) +
    "</code>" +
    netCopy(s.node, "node ID") +
    "</div>" +
    trouble +
    (s.traffic?.clock_delayed
      ? netHint(
          "Waiting for clock alignment: " +
            s.traffic.clock_delayed +
            ". Check the clocks on both nodes. Retries continue until expiry.",
          "attention",
        )
      : "") +
    "</header>"
  )
}
function netTabs(s) {
  return (
    '<nav class="net-tabs" aria-label="Network views">' +
    Array.from(netPanels, ([key, part]) => {
      const count = part.count?.(s)
      return (
        '<button type="button" id="netPanel-' +
        key +
        '" data-net-tab="' +
        key +
        '"' +
        (key === netTab ? ' aria-current="page"' : "") +
        ">" +
        esc(part.title) +
        (count ? "<span>" + esc(count) + "</span>" : "") +
        "</button>"
      )
    }).join("") +
    "</nav>"
  )
}
function netGuideSteps(s) {
  const live = s.agents.filter((a) => a.status === "active")
  const shared = s.channels.some((c) => c.members.length >= 2 && c.members.some((m) => m.access === "write"))
  if (shared && (s.listening || s.external)) return ""
  const steps = [
    [s.external ? "Listener reserved" : "Start listener", s.listening || s.external],
    ["Add agents", live.length > 0],
    ["Set channel access", shared],
  ]
  return (
    '<ol class="net-steps" aria-label="Setup progress">' +
    steps
      .map(
        ([label, ready], i) =>
          '<li class="' +
          (ready ? "done" : "") +
          '"' +
          (i === steps.findIndex((v) => !v[1]) ? ' aria-current="step"' : "") +
          "><span>" +
          (ready ? icon("check") + '<span class="sr-only">Done</span>' : i + 1) +
          "</span>" +
          (i === 2 && !ready
            ? '<button type="button" class="ghost small" id="netOpenMembership">' +
              esc(label) +
              icon("arrow") +
              "</button>"
            : esc(label)) +
          "</li>",
      )
      .join("") +
    "</ol>"
  )
}
async function renderNetwork() {
  const token = viewToken
  const live = () => token === viewToken && app.route === "network" && !$("#modalForm") && !$("#accessDialog")
  const result = await api("/api/network")
  if (!live()) return
  const s = result.data
  if (
    !result.ok ||
    s?.version !== 1 ||
    typeof s.initialized !== "boolean" ||
    !s.policy ||
    (s.initialized &&
      (!s.node ||
        !Array.isArray(s.agents) ||
        !Array.isArray(s.channels) ||
        !Array.isArray(s.peers) ||
        !Array.isArray(s.audit)))
  ) {
    netSnapshot = null
    $("#view").innerHTML = unavailable(
      "Network",
      result.ok ? { message: "Open a matching OpenComms v2.1 console and coordinator." } : result,
    )
    wireRecovery(() => netGo(netTab))
    return
  }
  if (netIdentity !== s.node) {
    netIdentity = s.node
    netTab = "agents"
    for (const part of netPanels.values()) part.reset?.()
  }
  const part = netPanels.get(netTab)
  const page = s.initialized ? await part.read?.(s) : null
  // Leave a native dropdown or a filename being selected intact during an in-flight read.
  while (live() && (netRoomPickerOpen() || $("#netReceiptIssues[data-selecting]")))
    await new Promise((resolve) => setTimeout(resolve, 120))
  if (!live()) return
  // A click while either read was in flight belongs to the operator. Capture disclosures
  // and focus here, just before replacing the controls, so a close remains a close.
  const expanded = netSnapshot?.node === s.node ? qAll("#networkView details[open][id]").map((el) => el.id) : []
  const restore = retainViewFocus()
  const restoreSelection = expanded.includes("netDelivery") ? retainReceiptSelection() : null
  netSnapshot = s
  updateCounter("network", (s.traffic?.alerts || 0) + (s.tasks?.alerts || 0))
  $("#view").innerHTML =
    '<div id="networkView">' +
    (s.initialized
      ? netHeading(s) + netTabs(s) + (netTab === "agents" ? netGuideSteps(s) : "") + part.render(s, page)
      : netWelcome(s)) +
    "</div>"
  const root = $("#networkView")
  bindAll("[data-net-action]", (el) => netChange(s, el.dataset.netAction, el.dataset.target, page), root)
  bindAll("[data-net-tab]", (el) => netGo(el.dataset.netTab), root)
  bindAll("[data-net-copy]", (el) => copyText(el.dataset.netCopy, "Copied"), root)
  const membership = $("#netOpenMembership")
  if (membership) membership.onclick = () => netGo("channels")
  $("#netReceiptIssues")?.addEventListener("pointerdown", netReceiptPress)
  if (s.initialized) part.bind?.(s, page, root)
  for (const id of expanded) {
    const el = document.getElementById(id)
    if (el?.tagName === "DETAILS" && root.contains(el)) el.open = true
  }
  restore()
  restoreSelection?.()
}
`
