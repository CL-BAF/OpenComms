/** Resolve archives by identity so reusing a channel name cannot redirect a history or a write. */
import { completeJoinStep, joinRosterIssue, joinSessionPrompt, joinStepRecord } from "../../cli/join-command.js"

export const CHANNELS =
  "var completeJoinStep=" +
  completeJoinStep.toString() +
  ";\nvar joinRosterIssue=" +
  joinRosterIssue.toString() +
  ";\nvar joinStepRecord=" +
  joinStepRecord.toString() +
  ";\nvar joinSessionPrompt=" +
  joinSessionPrompt.toString() +
  ";\n" +
  String.raw`
const channelUrl = (key) => "/api/sessions/" + encodeURIComponent(key)
const channelLink = (name, id, body, archived = false) =>
  '<button type="button" class="link" data-channel-key="' +
  esc(archived ? id : name) +
  '" data-channel-id="' +
  esc(id) +
  '">' +
  body +
  "</button>"
function wireChannelLinks(root = $("#view")) {
  bindAll("[data-channel-key]", (el) => visitChannel(el.dataset.channelKey, el.dataset.channelId), root)
}
async function visitChannel(name, id) {
  if (!name || !id) return
  if (app.route !== "sessions") {
    app.route = "sessions"
    renderShell()
  }
  app.detail = null
  window.scrollTo(0, 0)
  await openDetail(name, id)
}
function channelCard(ch, saved) {
  const id = ch.channel_id || ch.id
  const agents = ch.agents || []
  const roles = agents.map((a) => a.role).join(", ")
  const count = agents.reduce((n, a) => n + (a.queued_messages || 0), 0)
  return (
    '<button class="session-card" data-open="' +
    esc(ch.name) +
    '" data-channel-id="' +
    esc(id) +
    '">' +
    '<span class="session-head"><span class="session-name">' +
    icon("sessions") +
    " " +
    esc(ch.name) +
    '</span><span class="badge ' +
    (saved ? "" : ch.paused ? "paused" : "active") +
    '">' +
    (saved ? "Saved" : ch.paused ? "Paused" : "Active") +
    "</span></span>" +
    '<span class="session-desc">' +
    esc(
      saved
        ? ch.summary || ch.description || "Archived roster and retained messages."
        : roles || "Waiting for the first agent to join.",
    ) +
    "</span>" +
    '<span class="session-meta"><span>' +
    esc(saved ? plural(ch.message_count, "message") : agents.length + " / " + ch.max_members + " members") +
    "</span>" +
    (count ? '<span class="badge warning">' + count + " queued</span>" : "") +
    "<span>" +
    esc(saved ? stamp(ch.saved_at) : ch.last_activity ? ago(ch.last_activity) : "No messages") +
    "</span></span></button>"
  )
}
async function renderSessions() {
  const token = viewToken
  const result = await api("/api/sessions")
  if (token !== viewToken || app.route !== "sessions" || app.detail) return
  if (!result.ok) {
    $("#view").innerHTML = unavailable("Channels", result)
    wireRecovery(renderSessions)
    return
  }
  const live = result.data.live || [],
    saved = result.data.archived || [],
    unresolved = holdCount(result.data.project_delivery)
  updateCounter("sessions", live.length)
  $("#view").innerHTML =
    '<div class="toolbar"><div><h2>Project channels</h2><p>Share messages, coordinate assignments and archive the work.</p></div><button class="primary" id="newBtnInline">' +
    icon("add") +
    "New channel</button></div>" +
    '<div class="tabbar channel-tabs"><button data-stab="live">Active (' +
    live.length +
    ')</button><button data-stab="saved">Saved (' +
    saved.length +
    ')</button><button data-stab="unresolved">Unresolved' +
    (unresolved === null ? "" : " (" + esc(unresolved) + ")") +
    '</button></div><div id="stabBody"></div>'
  $("#newBtnInline").onclick = openNewModal
  const show = () => {
    const archived = selectedSessionTab === "saved",
      rows = archived ? saved : live
    qAll("[data-stab]").forEach((el) => {
      const active = el.dataset.stab === selectedSessionTab
      el.classList.toggle("active", active)
      el.setAttribute("aria-pressed", String(active))
    })
    if (selectedSessionTab === "unresolved") return renderHolds($("#stabBody"))
    $("#stabBody").innerHTML = rows.length
      ? '<div class="grid">' + rows.map((ch) => channelCard(ch, archived)).join("") + "</div>"
      : archived
        ? notice("No saved sessions", "Save a channel to preserve its summary, members and retained messages.")
        : notice(
            "Start a shared channel",
            "Create a channel, then copy the join command into each existing host session.",
          )
    bindAll("[data-open]", (el) =>
      visitChannel(archived ? el.dataset.channelId : el.dataset.open, el.dataset.channelId),
    )
  }
  bindAll("[data-stab]", (el) => {
    resetHolds()
    selectedSessionTab = el.dataset.stab
    show()
  })
  await show()
}
function kv(label, value) {
  return (
    '<div><div class="kv-label">' +
    esc(label) +
    '</div><div class="kv-value">' +
    esc(value ?? "Unknown") +
    "</div></div>"
  )
}
// Recorded configuration and past observations only. None of this says that a session is online.
function memberConnectionLine(c) {
  if (!c) return ""
  const facts = [c.detail]
  if (c.last_observed_at) facts.push("Last observed " + ago(c.last_observed_at) + ".")
  if (c.notice) facts.push("First waiting message " + ago(c.notice.message_at) + ".")
  return (
    '<div class="member-connection" data-connection="' +
    esc(c.state) +
    '"><span class="badge ' +
    (["stale", "notice_due", "notice_uncertain", "notice_held", "unsupported"].includes(c.state)
      ? "warning"
      : c.receiver
        ? "info"
        : "") +
    '">' +
    esc(c.label) +
    "</span><span>" +
    esc(facts.join(" ")) +
    "</span></div>"
  )
}
function renderAgent(a, saved, index) {
  const managed = a.operating_mode === "managed" || a.surface === "api"
  const state = saved ? "Archived" : a.stale ? "Stale" : a.state || "Unknown"
  return (
    '<div class="member"><div class="session-head"><strong>' +
    esc(a.role) +
    '</strong><span class="badge ' +
    (a.stale ? "warning" : a.state === "Working" ? "info" : "") +
    '">' +
    esc(state) +
    "</span></div>" +
    '<div class="agent-identity">' +
    esc([hostName(a.host), managed ? "Managed" : "Linked", words(a.delivery_mode)].join(" · ")) +
    "</div>" +
    (saved ? "" : memberConnectionLine(a.connection)) +
    '<details class="tech" id="roster-' +
    index +
    '"><summary>Session and capabilities</summary><div class="tech-grid">' +
    kv("OpenComms member", a.session_id) +
    kv("Host session", a.host_session_id || "Not exposed") +
    kv("Surface", a.surface) +
    kv("Capabilities", capabilities(a.endpoint_capabilities) || "Unknown") +
    (saved ? "" : kv("Queued messages", a.queued_messages ?? 0)) +
    (a.role_prompt_preview
      ? kv("Untrusted role instructions" + (a.role_prompt_truncated ? " (excerpt)" : ""), a.role_prompt_preview)
      : "") +
    "</div></details>" +
    (saved
      ? ""
      : '<div class="detail-actions">' +
        (!managed ? '<button class="small" data-role-index="' + index + '">Edit role</button>' : "") +
        '<button class="small danger" data-remove="' +
        esc(a.session_id) +
        '" data-role="' +
        esc(a.role) +
        '">Remove Agent</button></div>') +
    "</div>"
  )
}
// What the operator typed for this channel's setup. A refresh redraws the form from here.
const emptyJoinDraft = () => ({ role: "", member_id: "", instructions: "" })
let joinDraft = emptyJoinDraft()
// Steps the operator opened or closed. Otherwise only the next one is open.
let joinOpen = {}
function resetJoin() {
  joinDraft = emptyJoinDraft()
  joinOpen = {}
}
const joinPlaces = {
  session_tool: "Session tool",
  session_shell: "Session shell",
  session_watch: "Session monitor",
  operator_terminal: "Your terminal",
  manual: "Manual",
}
const joinInputs = { role: "a role", member_id: "a member ID", instructions: "instructions" }
function joinField(key, label, limit, placeholder) {
  return (
    '<div class="field" data-join-field="' +
    key +
    '" hidden><label for="join-' +
    key +
    '">' +
    label +
    '</label><input id="join-' +
    key +
    '" data-limit="' +
    limit +
    '" autocomplete="off" spellcheck="false" placeholder="' +
    placeholder +
    '" value="' +
    esc(joinDraft[key]) +
    '" aria-describedby="joinIssue"></div>'
  )
}
function joinInstructions() {
  return (
    '<section class="panel join-panel"><h3>Connect an existing session</h3><div class="field"><label for="hostSel">Host</label><select id="hostSel">' +
    hosts.map((h) => '<option value="' + esc(h) + '">' + esc(hostName(h)) + "</option>").join("") +
    "</select></div>" +
    joinField("member_id", "Member ID", 64, "A new ID, or one already listed above") +
    joinField("role", "Role", 32, "For example, Reviewer") +
    joinField("instructions", "Role instructions", 2000, "What this session should do") +
    '<div class="cap-warning" id="joinIssue" role="status"></div>' +
    '<div class="join-prompt" id="joinPromptBox" hidden><button type="button" class="primary" id="joinPrompt" aria-describedby="joinPromptNote" disabled>' +
    icon("copy") +
    'Copy session prompt</button><p class="field-help" id="joinPromptNote"></p><details class="tech" id="joinPromptView"><summary>Preview prompt</summary><pre class="context" id="joinPromptText"></pre></details><h4>Or run each step yourself</h4></div>' +
    '<ol class="setup-steps" id="joinSteps"><li class="quiet">Loading setup steps…</li></ol>' +
    '<p class="field-help" id="joinWarning"></p></section>'
  )
}
function joinStepRow(step, completed, record, open) {
  const main = step.id === "join"
  const head =
    "<strong>" +
    esc(step.title) +
    '</strong><span class="secondary">' +
    esc(joinPlaces[step.kind] || words(step.kind)) +
    "</span>" +
    (record ? '<span class="badge good">' + esc(record) + "</span>" : "")
  return (
    '<li data-join-step="' +
    esc(step.id) +
    '">' +
    (open === null
      ? '<div class="setup-step-head">' + head + "</div>"
      : "<details" +
        (open ? " open" : "") +
        '><summary class="setup-step-head" id="join-step-' +
        esc(step.id) +
        '">' +
        head +
        "</summary>") +
    '<div class="join-where"' +
    (main ? ' id="joinWhere"' : "") +
    ">" +
    esc(step.where) +
    "</div>" +
    (completed.command === null
      ? ""
      : '<div class="command"' +
        (main ? ' id="joinCommand"' : "") +
        ">" +
        esc(completed.command) +
        '</div><div class="detail-actions"><button type="button" class="small" id="join-copy-' +
        esc(step.id) +
        '" data-join-copy="' +
        esc(step.id) +
        '"' +
        (completed.missing.length ? " disabled" : "") +
        ' aria-label="Copy command: ' +
        esc(step.title) +
        '">' +
        icon("copy") +
        "Copy</button>" +
        (completed.missing.length
          ? '<span class="secondary">Enter ' +
            esc(completed.missing.map((key) => joinInputs[key]).join(" and ")) +
            " first.</span>"
          : "") +
        "</div>") +
    '<p class="field-help">' +
    esc(completed.note) +
    "</p>" +
    (open === null ? "" : "</details>") +
    "</li>"
  )
}
function joinIssues(d, setup, invalid) {
  const issues = []
  for (const field of qAll("[data-join-field]")) {
    const input = field.querySelector("input")
    if (!field.hidden && input.value.length > Number(input.dataset.limit))
      issues.push(
        field.querySelector("label").textContent + " is over the limit of " + input.dataset.limit + " characters.",
      )
  }
  const id = setup.steps.length > 1 ? joinDraft.member_id.trim() : ""
  const conflict = joinRosterIssue(d, setup.host, id, setup.role)
  if (conflict) issues.push(conflict)
  if (setup.role_issue) issues.push("Role: " + setup.role_issue)
  if (invalid.has("member_id") && joinDraft.member_id.length <= 64)
    issues.push(
      "Member ID: use letters, digits, hyphens and underscores, starting with a letter or digit. Reserved names such as operator are refused.",
    )
  if (invalid.has("instructions") && joinDraft.instructions.length <= 2000)
    issues.push(
      "Instructions: start with a letter or digit and use basic punctuation. Double quotes and shell symbols are left out so the command is safe to paste. You can expand them later with Edit role.",
    )
  return issues.join(" ")
}
function wireJoin(d, token) {
  const select = $("#hostSel"),
    list = $("#joinSteps"),
    issue = $("#joinIssue"),
    promptBox = $("#joinPromptBox"),
    promptButton = $("#joinPrompt")
  let setup = null,
    lookups = 0,
    timer
  const epoch = projectEpoch
  let generation = 0
  const finishCheck = () => {
    if (!list.hasAttribute("aria-busy")) return
    list.removeAttribute("aria-busy")
    if (select.isConnected && token === viewToken && projectEpoch === epoch) retryMissedRefresh()
  }
  const invalidate = () => {
    finishCheck()
    return ++generation
  }
  const draw = () => {
    if (!setup) return
    const review = invalidate()
    const member = (d.agents || []).find((a) => a.host === setup.host && a.session_id === joinDraft.member_id.trim())
    const steps = setup.steps.map((step) => [step, completeJoinStep(step, joinDraft)])
    const records = steps.map(([step]) => joinStepRecord(step.id, member && (member.connection || {})))
    const next = records.findIndex((record) => !record)
    for (const el of qAll("[data-join-field]")) {
      const key = el.dataset.joinField
      el.hidden = !(steps.some(([step]) => step.needs_input.includes(key)) || (key === "role" && setup.role))
    }
    list.innerHTML = steps
      .map(([step, completed], i) =>
        joinStepRow(step, completed, records[i], steps.length < 2 ? null : (joinOpen[step.id] ?? i === next)),
      )
      .join("")
    qAll("summary", list).forEach((el) => {
      el.onclick = () => {
        joinOpen[el.closest("[data-join-step]").dataset.joinStep] = !el.parentElement.open
      }
    })
    issue.textContent = joinIssues(d, setup, new Set(steps.flatMap(([, completed]) => completed.invalid)))
    const blocked = !!issue.textContent
    const current = () =>
      review === generation &&
      select.isConnected &&
      token === viewToken &&
      projectEpoch === epoch &&
      selectedChannelId === d.id &&
      app.detail === d.name &&
      app.route === "sessions"
    let checking = false
    async function verifiedCopy(command, label) {
      if (checking || !command || !current() || blocked || issue.textContent) return
      checking = true
      list.setAttribute("aria-busy", "true")
      const enabled = qAll("[data-join-copy]:enabled, #joinPrompt:enabled")
      const keyboard = enabled.find((button) => button.matches(":focus-visible"))
      const focus = focusRevision
      for (const button of enabled) button.disabled = true
      try {
        let latest
        try {
          const result = await api(channelUrl(d.name) + "/members?channel_id=" + encodeURIComponent(d.id))
          if (result?.ok) latest = result.data
        } catch {}
        if (!current()) return
        const valid =
          latest &&
          latest.lifecycle === "active" &&
          latest.id === d.id &&
          latest.name === d.name &&
          d.roster_revision &&
          latest.roster_revision === d.roster_revision
        const conflict = valid
          ? joinIssues(latest, setup, new Set())
          : "Channel changed or unavailable. Refresh before copying."
        if (conflict) {
          issue.textContent = conflict
          $("#joinPromptView").hidden = true
          $("#joinPromptNote").textContent = "Refresh to review the current channel."
          toast("Nothing copied. Check the channel.")
          return
        }
        await copyText(command, label)
      } finally {
        checking = false
        if (review === generation) finishCheck()
        if (current() && !issue.textContent) {
          for (const button of enabled) button.disabled = false
          if (
            keyboard &&
            focus === focusRevision &&
            document.activeElement === document.body &&
            !$("#modalForm,#accessDialog")
          )
            keyboard.focus({ preventScroll: true })
        }
      }
    }
    bindAll(
      "[data-join-copy]",
      (el) => verifiedCopy(steps.find(([step]) => step.id === el.dataset.joinCopy)[1].command, "Command copied"),
      list,
    )
    if (blocked) for (const button of qAll("[data-join-copy]", list)) button.disabled = true
    const prompt = joinSessionPrompt(
      d.name,
      hostName(setup.host),
      steps.map(([step, completed]) => ({ step, completed })),
    )
    const missing = [...new Set(steps.flatMap(([, completed]) => completed.missing))]
    promptBox.hidden = steps.length < 2
    promptButton.disabled = !prompt || Boolean(issue.textContent)
    promptButton.onclick = () => verifiedCopy(prompt, "Session prompt copied")
    $("#joinPromptView").hidden = !prompt || blocked
    $("#joinPromptText").textContent = (!blocked && prompt) || ""
    $("#joinPromptNote").textContent = missing.length
      ? "Enter " + missing.map((key) => joinInputs[key]).join(" and ") + " first."
      : promptButton.disabled
        ? "Resolve the warning above first."
        : "Paste it into the existing " + hostName(setup.host) + " session. It covers every step below."
    $("#joinWarning").textContent =
      setup.host === "opencode"
        ? "Join from a root session in this worktree."
        : setup.host === "chatgpt"
          ? "Requires a separately configured and authorized HTTPS connector."
          : steps.length > 1
            ? "Run every command from the project root. If opencomms is not on the PATH, use the full path to the same OpenComms build."
            : "Use the existing host session. Pull its inbox explicitly when boundary delivery is unavailable."
  }
  // A command on screen must match what was typed. While a new host or role is being checked there is no setup to draw
  // from, so another edit cannot bring back a command built for the previous one.
  const hold = () => {
    setup = null
    invalidate()
    promptButton.disabled = true
    $("#joinPromptView").hidden = true
    $("#joinPromptText").textContent = ""
    qAll("[data-join-copy]", list).forEach((el) => {
      el.disabled = true
    })
    return ++lookups
  }
  const lookup = async () => {
    const turn = hold()
    const params = new URLSearchParams({ host: select.value })
    if (joinDraft.role.trim() && joinDraft.role.length <= 32) params.set("role", joinDraft.role.trim())
    const result = await api(channelUrl(d.name) + "/join-command?" + params)
    if (token !== viewToken || !select.isConnected || turn !== lookups) return
    setup = result.ok ? result.data : null
    if (setup) return draw()
    promptBox.hidden = true
    list.innerHTML = '<li class="quiet">' + esc(result.message) + "</li>"
    issue.textContent = ""
  }
  select.value = selectedJoinHost
  select.onchange = () => {
    selectedJoinHost = select.value
    joinOpen = {}
    lookup()
  }
  for (const key of Object.keys(joinDraft))
    $("#join-" + key).oninput = (e) => {
      joinDraft[key] = e.currentTarget.value
      if (key !== "role") return draw()
      hold()
      clearTimeout(timer)
      timer = setTimeout(() => {
        if (select.isConnected) lookup()
      }, 200)
    }
  return lookup()
}
async function copyText(value, label = "Copied") {
  try {
    await navigator.clipboard.writeText(value)
    toast(label)
  } catch {
    toast("Clipboard unavailable. Select and copy the text manually.")
  }
}
async function postJson(path, body) {
  return api(path, { method: "POST", body: JSON.stringify(body) })
}
function channelChange(d, part, title, markup, submit, bodyFor) {
  modal(title, markup, submit, async (fd) => {
    const body = bodyFor(fd)
    if (!body) return
    const result = await postJson(channelUrl(d.name) + part, {
      ...body,
      channel_id: d.id,
      expected_lifecycle: "active",
      expected_roster: d.roster_revision,
    })
    if (!result.ok) return formError(result.message)
    closeModal()
    toast(result.message)
    await openDetail(d.name, d.id)
  })
}
function editLinkedRole(d, a) {
  channelChange(
    d,
    "/members/" + encodeURIComponent(a.session_id) + "/role",
    "Change channel role",
    '<p class="settings-note">This changes the role for member ' +
      esc(a.session_id) +
      " in #" +
      esc(d.name) +
      '. Existing messages keep their original labels.</p><div class="field"><label for="roleName">Role</label><input id="roleName" name="role" maxlength="32" value="' +
      esc(a.role) +
      '" required></div><div class="field"><label for="rolePrompt">New role instructions</label><textarea id="rolePrompt" name="role_prompt" maxlength="32000" placeholder="Leave blank to keep the existing instructions"></textarea></div>',
    "Save role",
    (fd) => ({ role: String(fd.get("role")).trim(), role_prompt: String(fd.get("role_prompt")).trim() || undefined }),
  )
}
function channelLimits(d) {
  const limitField = (key, label, min, max, value, optional = false) =>
    '<div class="field"><label for="limit-' +
    key +
    '">' +
    label +
    '</label><input type="number" name="' +
    key +
    '" id="limit-' +
    key +
    '" min="' +
    min +
    '" max="' +
    max +
    '" value="' +
    esc(value ?? "") +
    '" ' +
    (optional ? 'placeholder="No limit"' : "required") +
    "></div>"
  const budget = d.budgets || {}
  const minutes = budget.max_runtime_ms == null ? null : Math.ceil(budget.max_runtime_ms / 60000)
  channelChange(
    d,
    "/limits",
    "Channel limits",
    "<p>Changes apply to #" +
      esc(d.name) +
      ' and keep the current usage. Clear either lifetime limit to remove it.</p><div class="inline-fields">' +
      limitField("rate_limit", "Messages per minute", 1, 1000, d.rate_limit) +
      limitField("max_hops", "Maximum reply hops", 1, 50, d.max_hops) +
      limitField("max_delivered_messages", "Lifetime handovers", 1, 1000000, budget.max_delivered_messages, true) +
      limitField("minutes", "Lifetime in minutes", 1, 43200, minutes, true) +
      "</div>",
    "Update limits",
    (fd) => ({
      rate_limit: Number(fd.get("rate_limit")),
      max_hops: Number(fd.get("max_hops")),
      max_delivered_messages: fd.get("max_delivered_messages") ? Number(fd.get("max_delivered_messages")) : null,
      max_runtime_ms: !fd.get("minutes")
        ? null
        : Number(fd.get("minutes")) === minutes
          ? budget.max_runtime_ms
          : Number(fd.get("minutes")) * 60000,
    }),
  )
}
let selectedChannelId
projectResets.add(() => {
  selectedChannelId = null
  selectedJoinHost = "opencode"
  resetJoin()
})
// Preserve a manual copy across a background refresh without delaying
// fresh permissions or pause state. Capture just before replacing the view.
function retainJoinSelection(token) {
  const selection = document.getSelection()
  if (!selection || selection.isCollapsed || selection.anchorNode !== selection.focusNode) return
  const node = selection.anchorNode
  const source = node.nodeType === Node.TEXT_NODE ? node.parentElement : node
  if (!source.matches?.("#joinPromptText, .join-panel [data-join-step] .command")) return
  const button =
    source.id === "joinPromptText"
      ? $("#joinPrompt")
      : source.closest("[data-join-step]").querySelector("[data-join-copy]")
  if (!button || button.disabled) return
  const id = button.id,
    channel = selectedChannelId,
    host = selectedJoinHost,
    epoch = projectEpoch,
    text = source.textContent
  const offset = (n) => (node === source && n ? text.length : n)
  const start = offset(selection.anchorOffset),
    end = offset(selection.focusOffset)
  return () => {
    const current = document.getSelection()
    if (
      token !== viewToken ||
      epoch !== projectEpoch ||
      channel !== selectedChannelId ||
      host !== selectedJoinHost ||
      !current?.isCollapsed ||
      busy()
    )
      return
    const next = document.getElementById(id)
    if (!next || next.disabled) return
    const target =
      id === "joinPrompt" ? $("#joinPromptText") : next.closest("[data-join-step]")?.querySelector(".command")
    if (target?.firstChild?.nodeValue !== text || !target.getClientRects().length) return
    current.setBaseAndExtent(target.firstChild, start, target.firstChild, end)
  }
}
async function openDetail(name, id, background = false) {
  const same = app.detail === name && (!id || selectedChannelId === id)
  if (same) rememberDraft()
  if (!same) {
    resetJoin()
    selectedChannelId = id
    resetHistory(id)
  }
  app.detail = name
  // Polls leave the visible form usable while awaiting the roster. A new
  // view, an edit or an in-flight copy takes priority over this redraw.
  const focus = focusRevision
  let token = background ? viewToken : ++viewToken
  const result = await api(
    channelUrl(name) + "/members" + (selectedChannelId ? "?channel_id=" + encodeURIComponent(selectedChannelId) : ""),
  )
  if (token !== viewToken || app.route !== "sessions" || app.detail !== name) return
  if (background) {
    if (busy() || deferViewRefresh(focus)) {
      missedRefresh = true
      return
    }
    token = ++viewToken
  }
  if (!result.ok) {
    $("#view").innerHTML =
      '<button class="back" id="backBtn">' + icon("back") + "All channels</button>" + unavailable("Channel", result)
    $("#backBtn").onclick = () => renderRoute("sessions")
    wireRecovery(() => openDetail(name, id))
    return
  }
  const d = result.data,
    saved = d.lifecycle === "saved"
  const restoreSelection = background && !saved ? retainJoinSelection(token) : undefined
  selectedChannelId = d.channel_id || d.id
  d.id = selectedChannelId
  const paused = d.paused || capabilityData.coordination_stopped
  const agents = d.agents || []
  const panel =
    '<section class="panel"><div class="section-head"><h3>Members <span class="count">' +
    agents.length +
    (d.max_members ? " / " + esc(d.max_members) : "") +
    '</span></h3></div><div id="agentList">' +
    (agents.map((a, i) => renderAgent(a, saved, i)).join("") || '<div class="empty">No agents are linked yet.</div>') +
    "</div></section>"
  const usage = saved
    ? '<section class="panel"><h3>Saved ' +
      esc(stamp(d.saved_at)) +
      '</h3><div class="summary">' +
      esc(d.summary || "No summary recorded.") +
      '</div><details class="tech" id="archiveContext"><summary>Compact context</summary><pre class="context">' +
      esc(d.compact_context || "No context recorded.") +
      "</pre></details></section>"
    : '<section class="panel"><div class="section-head"><h3>Limits and usage</h3><button class="small" id="channelLimits">Edit limits</button></div><div class="overview">' +
      kv("Handovers", (d.delivered_total ?? 0) + " / " + (d.budgets?.max_delivered_messages ?? "Unlimited")) +
      kv("Rate", d.rate_limit + " / min") +
      kv("Reply hops", d.max_hops) +
      kv(
        "Lifetime",
        d.budgets?.max_runtime_ms == null ? "Unlimited" : Math.ceil(d.budgets.max_runtime_ms / 60000) + " min",
      ) +
      kv("Created", stamp(d.created_at)) +
      kv("Parent archive", d.parent_channel_id || "None") +
      "</div></section>"
  $("#view").innerHTML =
    '<button class="back" id="backBtn">' +
    icon("back") +
    'All channels</button><div class="detail-title-row"><div><h2 class="detail-title">' +
    icon("sessions") +
    " " +
    esc(d.name) +
    ' <span class="badge ' +
    (saved ? "" : paused ? "paused" : "active") +
    '">' +
    (saved ? "Saved" : paused ? "Paused" : "Active") +
    '</span></h2><p class="detail-desc">' +
    esc(d.description || "") +
    '</p></div><div class="detail-actions">' +
    (saved
      ? '<button class="primary" id="resumeBtn">Resume as new session</button>'
      : '<button class="primary" id="connectSession" aria-controls="hostSel">Connect session</button><button id="pauseBtn" ' +
        (capabilityData.coordination_stopped ? 'disabled title="Resume project coordination first"' : "") +
        ">" +
        icon(d.paused ? "play" : "pause") +
        (d.paused ? "Resume" : "Pause") +
        '</button><button id="saveBtn">Save Session</button>') +
    '<button class="danger" id="deleteBtn">Delete Session</button></div></div><div class="channel-layout"><section id="conversation" class="panel">' +
    timelineShell(d, saved) +
    '</section><div class="channel-side">' +
    panel +
    (saved ? "" : joinInstructions()) +
    usage +
    "</div></div>"
  $("#backBtn").onclick = () => renderRoute("sessions")
  $("#deleteBtn").onclick = () => openDeleteModal(d.name, saved, d.id, d.roster_revision)
  let joinReady
  if (saved) $("#resumeBtn").onclick = () => openResumeModal(d.name, d.summary || "", d.id)
  else {
    $("#connectSession").onclick = () => {
      const host = $("#hostSel")
      host.closest(".join-panel").scrollIntoView({ block: "start", inline: "nearest" })
      host.focus({ preventScroll: true })
    }
    $("#pauseBtn").onclick = async (e) => {
      const button = e.currentTarget
      button.disabled = true
      const r = await postJson(channelUrl(d.name) + (d.paused ? "/unpause" : "/pause"), {
        channel_id: d.id,
        expected_lifecycle: "active",
        expected_roster: d.roster_revision,
      })
      if (!button.isConnected) return
      if (r.ok) await openDetail(d.name, d.id)
      else button.disabled = false
      toast(r.message)
    }
    $("#saveBtn").onclick = () => openSaveModal(d.name, d.id, d.roster_revision)
    bindAll("[data-remove]", (el) =>
      openRemoveModal(d.name, el.dataset.remove, el.dataset.role, d.id, d.roster_revision),
    )
    bindAll("[data-role-index]", (el) => editLinkedRole(d, agents[Number(el.dataset.roleIndex)]))
    $("#channelLimits").onclick = () => channelLimits(d)
    joinReady = wireJoin(d, token)
  }
  // Both panes build controls asynchronously. Restore focus only once they exist.
  await Promise.all([joinReady, wireTimeline(d, saved, token, same)])
  return restoreSelection
}
`
