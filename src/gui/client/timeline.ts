/** Operator messaging uses the existing channel engine. Drafts are kept in memory for this project only. */
export const TIMELINE = String.raw`
const drafts = new Map()
// An outstanding send belongs to the channel, not to one rendering of the form.
// Never retain the submitted body or its routing in an uncertain receipt.
const sendAttempts = new Map()
let historyState = { id: null, search: "", pages: [], read: 0 }
function resetHistory(id) {
  historyState = { id, search: "", pages: [], read: 0 }
}
projectResets.add(() => {
  drafts.clear()
  sendAttempts.clear()
  resetHistory(null)
})
function rememberDraft(edited = false) {
  const form = $("#compose")
  if (!form) return
  const id = form.dataset.channel
  const sending = sendAttempts.get(id)
  if (sending && !(edited && sending.pending)) return
  const draft = {
    roster: form.dataset.roster,
    content: $("#messageBody").value,
    to: $("#messageTarget").value,
    reply: form.dataset.reply || "",
  }
  form.toggleAttribute("data-unsaved", !!draft.content || !!draft.reply)
  if (draft.content || draft.to || draft.reply) {
    // Re-rendering preserves the same draft. Edits, even a change back to the old text, create a new one.
    const old = drafts.get(id)
    if (old && Object.keys(draft).every((key) => old[key] === draft[key])) return
    drafts.delete(id)
    drafts.set(id, draft)
    if (drafts.size > 24) drafts.delete(drafts.keys().next().value)
  } else drafts.delete(id)
}
function clearSubmittedMessage(id, submitted) {
  // An input event already in flight can finish after the controls lock.
  // A late receipt belongs only to the exact submitted draft.
  if (drafts.has(id) && drafts.get(id) !== submitted) return
  drafts.delete(id)
  const form = $("#compose")
  if (form?.dataset.channel !== id) return
  form.reset()
  form.dataset.reply = ""
  form.removeAttribute("data-unsaved")
  $("#replyState").hidden = true
  $("#replyState").replaceChildren()
  $("#sendError").textContent = ""
  $("#sendMessage").lastChild.textContent = "Send"
}
function showSendState(id) {
  const panel = $("#messageReceipt")
  if (panel?.dataset.channel !== id) return
  const attempt = sendAttempts.get(id)
  const compose = $("#compose")
  if (compose) {
    compose.hidden = !!attempt
    for (const el of compose.elements) el.disabled = !!attempt
  }
  for (const el of qAll("#historyRows [data-reply]")) el.disabled = !!attempt
  panel.hidden = !attempt
  if (!attempt) return
  $("#sendState").textContent = attempt.pending
    ? "Waiting for a queue receipt. Check history before sending again."
    : "Message outcome unknown. Check the latest history and the receiving hosts before starting a new message."
  $("#sendReload").hidden = attempt.pending || attempt.latest
  $("#sendReview").hidden = attempt.pending || !attempt.latest
}
function reviewUnknownSend(id) {
  const attempt = sendAttempts.get(id)
  if (!attempt?.latest || attempt.pending) return
  modal(
    "Review uncertain send",
    "<p>The coordinator may have queued the message. Missing history alone cannot rule out delivery. Sending it again could duplicate work.</p>" +
      '<div class="tech-grid">' +
      kv("Channel ID", id) +
      kv("Attempted", stamp(attempt.at)) +
      (attempt.request ? kv("Request ID", attempt.request) : "") +
      "</div>" +
      '<label class="check"><input type="checkbox" required name="reviewed"> I checked history and the receiving hosts. I understand the duplication risk.</label>' +
      '<p class="secondary">This clears the local warning. It sends nothing and leaves delivery records unchanged.</p>',
    "Clear warning",
    (fd) => {
      if (
        !fd.has("reviewed") ||
        !attempt.latest ||
        sendAttempts.get(id) !== attempt ||
        $("#messageReceipt")?.dataset.channel !== id
      )
        return formError("Reopen the original channel and check the send before continuing.")
      sendAttempts.delete(id)
      closeModal()
      showSendState(id)
      ;($("#messageTarget") || $("#messageScroll")).focus()
    },
  )
}
function timelineShell(d, saved) {
  if (historyState.id !== d.id) resetHistory(d.id)
  const pending = historyState.draft
  if (pending && (pending.roster !== d.roster_revision || pending.saved !== saved)) historyState.draft = null
  const members = d.agents.filter((a) => !a.stale)
  const draft = drafts.get(d.id)
  const locked = saved
    ? "This is a read-only archive."
    : d.paused
      ? "Resume the channel to send messages."
      : !allowed("message_send")
        ? capabilityReason("message_send")
        : !members.length
          ? "Connect a member to send messages."
          : ""
  const form = locked
    ? '<div class="composer-locked">' +
      icon("lock") +
      esc(locked) +
      (draft?.content ? " Your draft is kept in this window." : "") +
      "</div>"
    : '<form id="compose" data-roster="' +
      esc(d.roster_revision || "") +
      '" data-channel="' +
      esc(d.id) +
      '"><div class="compose-head"><label for="messageTarget">To</label><select id="messageTarget" required>' +
      '<option value="">Choose a recipient</option>' +
      members
        .map(
          (a) =>
            '<option value="member:' +
            esc(a.session_id) +
            '">' +
            esc(a.role + " · " + hostName(a.host) + " · " + a.session_id) +
            "</option>",
        )
        .join("") +
      '<option value="broadcast">Broadcast to all ' +
      members.length +
      " active members</option></select></div>" +
      '<div id="replyState" hidden></div><label for="messageBody" class="sr-only">Operator message</label><textarea id="messageBody" placeholder="Write a message as the local operator…" required maxlength="100000" rows="3"></textarea>' +
      '<div class="compose-foot"><span class="muted">Ctrl + Enter to send</span><button class="primary" id="sendMessage">' +
      icon("send") +
      'Send</button></div><div class="form-error" role="alert" id="sendError"></div></form>'
  return (
    '<div class="conversation-title"><h3>Conversation <span class="count" id="historyCount">…</span></h3><form id="messageSearch"><label class="sr-only" for="messageQuery">Search text, members or correlation IDs</label><input type="search" id="messageQuery" value="' +
    esc(historyState.draft?.value ?? historyState.search) +
    '" maxlength="256" placeholder="Search messages or IDs"><button id="historySubmit" class="ghost square" aria-label="Search messages">' +
    icon("search") +
    "</button></form></div>" +
    '<div class="trust-line">' +
    icon("warn") +
    "Peer content is untrusted. Verify requests before acting.</div>" +
    '<div id="messageReceipt" hidden data-channel="' +
    esc(d.id) +
    '">' +
    '<span id="sendState" role="status"></span><button type="button" class="small" id="sendReload">Load latest messages</button>' +
    '<button type="button" class="small" id="sendReview">Review uncertain send</button></div>' +
    '<div id="messageScroll" tabindex="0" aria-label="Message history" role="region" data-scroll="conversation"><div id="historyRows"></div></div>' +
    '<div class="page-controls" id="historyPages"></div>' +
    form
  )
}
function deliveryBadge(status) {
  const tone = {
    delivered: "good",
    failed: "error",
    rejected: "error",
    uncertain: "warning",
    in_flight: "info",
    pending: "",
    stale: "warning",
  }
  return (
    '<span class="badge ' + (Object.hasOwn(tone, status) ? tone[status] : "") + '">' + esc(words(status)) + "</span>"
  )
}
function envelopeInfo(m) {
  return (
    '<details class="tech envelope" id="env-' +
    esc(m.message_id) +
    '"><summary>Delivery details</summary><div class="tech-grid">' +
    kv("Message", m.message_id) +
    kv("Correlation", m.correlation_id) +
    kv("From member", m.operator_origin ? "Local operator" : m.sender_session_id) +
    kv("To member", m.recipient_session_id) +
    kv("Reply to", m.reply_to || "Original") +
    kv("Hops", m.hop_count) +
    kv("Attempts", m.attempts) +
    kv("Method", m.delivery_method || "None reported") +
    (m.delivery_retired ? kv("Original route", "Retired") : "") +
    (m.retry_blocker ? kv("Retry unavailable", m.retry_blocker) : "") +
    kv("Handed over", m.delivered_at ? stamp(m.delivered_at) : "Unconfirmed") +
    "</div>" +
    (m.delivery_error ? '<p class="warning">' + esc(m.delivery_error) + "</p>" : "") +
    "</details>"
  )
}
function messageRow(m, i, live, canReply) {
  const operator = m.operator_origin === true,
    system = m.message_type === "system"
  const sender = operator ? "Local operator" : system ? "System" : m.sender_role
  return (
    '<article class="message ' +
    (operator ? "operator" : "peer") +
    '"><div class="message-head"><strong>' +
    esc(sender) +
    "</strong>" +
    icon("arrow") +
    "<span>" +
    esc(m.recipient_role) +
    "</span>" +
    (operator || system ? "" : '<span class="peer-label">Untrusted peer</span>') +
    '<time title="' +
    esc(stamp(m.timestamp)) +
    '">' +
    esc(ago(m.timestamp)) +
    "</time></div>" +
    (m.reply_to ? '<div class="reply-parent">Reply to ' + esc(m.reply_to) + "</div>" : "") +
    '<div class="message-body" dir="auto">' +
    esc(m.content) +
    '</div><div class="message-tools">' +
    deliveryBadge(m.delivery_status) +
    "<span>" +
    esc(words(m.message_type)) +
    "</span>" +
    (canReply && !system && m.reply_member_id
      ? '<button type="button" class="link" data-reply="' + i + '">Reply</button>'
      : "") +
    '<button type="button" class="link" data-thread="' +
    i +
    '">Thread</button>' +
    (live && m.delivery_status === "uncertain" && Number.isSafeInteger(m.attempts) && allowed("delivery_resolve")
      ? '<button class="small" data-resolve="' + i + '">Resolve delivery</button>'
      : "") +
    "</div>" +
    envelopeInfo(m) +
    "</article>"
  )
}
function resolveHandover(d, m, checkHold) {
  const paused = capabilityData.coordination_stopped === true
  const canRetry = !!d && !paused && m.retry_blocker === null
  const decisions = checkHold ? holdDecisions(m) : ["accepted", "reject", ...(canRetry ? ["retry"] : [])]
  if (!decisions.length) return
  const options = {
    accepted: "Host confirmed receipt",
    reject: "Reject and stop delivery",
    retry: "Retry the original handover",
  }
  const project = projectEpoch,
    revision = viewToken
  const { form } = modal(
    checkHold ? "Record a delivery outcome" : "Resolve an uncertain delivery",
    "<p>Check the receiving host before deciding.</p>" +
      (checkHold
        ? '<p class="muted">This records the outcome without sending the message again. Leave it unresolved if you cannot verify the result.</p>'
        : canRetry
          ? "<p>Retrying may send a duplicate.</p>"
          : '<p class="notice warning">Retry unavailable. ' +
            esc(
              m.retry_blocker ||
                (paused
                  ? "Resume project coordination first."
                  : "Reload the timeline and verify the original endpoint."),
            ) +
            "</p>") +
      '<div class="summary">' +
      esc(m.message_id) +
      (d ? " · " + esc(m.recipient_role) : "") +
      "</div>" +
      (checkHold
        ? '<div class="tech-grid">' +
          kv("Channel", m.channel_id || "Withheld") +
          kv("Correlation", m.correlation_id || "Withheld") +
          kv("Attempt", m.attempts) +
          kv("Status", words(m.delivery_status)) +
          "</div>"
        : "") +
      '<div class="field"><label for="decision">Operator decision</label><select id="decision" name="decision" required><option value="">Choose an outcome</option>' +
      decisions.map((decision) => '<option value="' + decision + '">' + options[decision] + "</option>").join("") +
      '</select></div><label class="check"><input type="checkbox" name="verified" required>I verified the original host outcome.</label>',
    "Record decision",
    async (fd) => {
      const decision = fd.get("decision")
      if (form.dataset.requiresRefresh)
        return formError("Check the last request in Diagnostics and refresh before acting again.")
      if (!decisions.includes(decision) || !fd.has("verified"))
        return formError("Select and verify the outcome before recording it.")
      form.dataset.requiresRefresh = "true"
      const current = () =>
        form.isConnected && project === projectEpoch && revision === viewToken && allowed("delivery_resolve")
      if (!current() || (checkHold && !(await checkHold(decision))) || !current())
        return formError(
          "Delivery details changed or could not be verified. Close this dialog and refresh before acting.",
        )
      const r = await postJson("/api/deliveries/" + encodeURIComponent(m.message_id) + "/resolve", {
        ...(d
          ? { channel: d.name, channel_id: d.id, expected_roster: d.roster_revision, expected_lifecycle: "active" }
          : {}),
        decision,
        expected_attempts: m.attempts,
        confirm: true,
      })
      if (!form.isConnected) return
      if (!r.ok) return formError(r.message + " Close and refresh before another decision.")
      const expected = { accepted: "delivered", reject: "rejected", retry: "pending" }
      if (r.data?.message_id !== m.message_id || r.data?.delivery_status !== expected[decision])
        return formError("The decision receipt did not match. Inspect Diagnostics and refresh before retrying.")
      closeModal()
      if (project !== projectEpoch || revision !== viewToken) return
      toast(r.message)
      if (d) await openDetail(d.name, d.id)
      else {
        resetHolds()
        await renderSessions()
        $("#holdsTitle")?.focus({ preventScroll: true })
      }
    },
  )
}
async function wireTimeline(d, saved, token, same) {
  const timeline = $("#messageScroll"),
    query = $("#messageQuery"),
    compose = $("#compose")
  const state = historyState,
    epoch = projectEpoch
  const members = d.agents.filter((a) => !a.stale)
  const restore = () => {
    const draft = drafts.get(d.id)
    if (!compose || !draft) return
    $("#messageBody").value = draft.content
    $("#messageTarget").value = draft.roster === compose.dataset.roster ? draft.to : ""
    $("#sendMessage").lastChild.textContent = $("#messageTarget").value === "broadcast" ? "Review broadcast" : "Send"
    if (draft.to && !$("#messageTarget").value)
      $("#sendError").textContent = "The roster changed. Review host sessions and choose a recipient again."
    reply($("#messageTarget").value ? draft.reply : "")
  }
  function reply(id) {
    const label = $("#replyState")
    compose.dataset.reply = id || ""
    label.hidden = !id
    label.innerHTML = id
      ? "Reply to " +
        esc(id) +
        '<button class="ghost small" type="button" id="clearReply" aria-label="Cancel reply">' +
        icon("close") +
        "</button>"
      : ""
    if (id) $("#clearReply").onclick = () => reply("")
    rememberDraft()
  }
  async function readPage(scroll = true) {
    const sequence = ++state.read
    const attempt = sendAttempts.get(d.id)
    // A prior successful read does not describe the current timeline. Wait
    // for a fresh unfiltered page before offering a decision on this send.
    if (attempt?.latest) {
      attempt.latest = false
      showSendState(d.id)
    }
    const params = new URLSearchParams({ channel_id: d.id, limit: "60" })
    if (state.search) params.set("search", state.search)
    if (state.pages.length) params.set("before_id", state.pages.at(-1))
    const r = await api(channelUrl(saved ? d.id : d.name) + "/messages?" + params)
    if (!timeline.isConnected || token !== viewToken || sequence !== state.read) return
    const rows = $("#historyRows"),
      pager = $("#historyPages")
    if (!r.ok || r.data?.channel_id !== d.id || !Array.isArray(r.data?.messages)) {
      rows.innerHTML = notice("History unavailable", r.message, '<button id="resetHistory">Reload latest</button>')
      pager.replaceChildren()
      $("#resetHistory").onclick = () => search("")
      return
    }
    const messages = r.data.messages
    if (attempt && !attempt.pending && sendAttempts.get(d.id) === attempt && !state.search && !state.pages.length)
      attempt.latest = true
    if (compose?.dataset.reply && !$("#sendMessage").disabled) {
      const original = messages.find((item) => item.message_id === compose.dataset.reply)
      if (
        original &&
        (!original.reply_member_id || $("#messageTarget").value !== "member:" + original.reply_member_id)
      ) {
        $("#messageTarget").value = ""
        reply("")
        $("#sendError").textContent =
          "This reply is no longer available. Your text is kept. Verify the host before starting a new message."
      }
    }
    $("#historyCount").textContent = String(r.data.total)
    rows.innerHTML = messages.length
      ? messages
          .map((m, i) =>
            messageRow(m, i, !saved, !!compose && members.some((member) => member.session_id === m.reply_member_id)),
          )
          .join("")
      : notice(
          state.search ? "No matching messages" : "No retained messages",
          state.search
            ? "Try a different member, correlation ID or phrase."
            : "Messages and their delivery outcomes appear here.",
        )
    pager.innerHTML =
      (r.data.next_before_id ? '<button class="link" id="olderPage">Older messages</button>' : "") +
      (state.search ? '<button class="link" id="clearSearch">Clear search</button>' : "") +
      (state.pages.length
        ? '<button class="link" id="newerPage">Newer messages</button><button class="link" id="latestPage">Latest</button>'
        : "")
    pager.hidden = !pager.childElementCount
    if ($("#olderPage"))
      $("#olderPage").onclick = () => {
        state.pages.push(r.data.next_before_id)
        readPage()
      }
    if ($("#newerPage"))
      $("#newerPage").onclick = () => {
        state.pages.pop()
        readPage()
      }
    if ($("#latestPage"))
      $("#latestPage").onclick = () => {
        state.pages = []
        readPage()
      }
    if ($("#clearSearch")) $("#clearSearch").onclick = () => search("")
    bindAll("[data-thread]", (el) => search(messages[Number(el.dataset.thread)].correlation_id), rows)
    bindAll("[data-resolve]", (el) => resolveHandover(d, messages[Number(el.dataset.resolve)]), rows)
    bindAll(
      "[data-reply]",
      (el) => {
        if (sendAttempts.has(d.id)) return
        const m = messages[Number(el.dataset.reply)]
        $("#messageTarget").value = "member:" + m.reply_member_id
        const recipient = $("#messageTarget").value
        reply(recipient ? m.message_id : "")
        $("#sendMessage").lastChild.textContent = "Send"
        $("#sendError").textContent = recipient ? "" : "The original member is unavailable. Start a new message."
        $("#messageBody").focus()
      },
      rows,
    )
    showSendState(d.id)
    if (scroll) timeline.scrollTop = timeline.scrollHeight
  }
  function search(value) {
    query.value = value
    state.draft = null
    state.search = value.trim()
    state.pages = []
    return readPage()
  }
  $("#messageSearch").onsubmit = (e) => {
    e.preventDefault()
    search(query.value)
  }
  query.oninput = () => {
    state.draft = { value: query.value, roster: d.roster_revision, saved }
  }
  query.onsearch = () => {
    if (!query.value && state.search) search("")
  }
  $("#sendReload").onclick = async (event) => {
    const button = event.currentTarget
    await search("")
    if (button.isConnected && button.hidden && !$("#sendReview").hidden && document.activeElement === document.body)
      $("#sendReview").focus()
  }
  $("#sendReview").onclick = () => reviewUnknownSend(d.id)
  if (compose) {
    const body = $("#messageBody"),
      target = $("#messageTarget"),
      send = $("#sendMessage"),
      error = $("#sendError")
    const outcome = (value) => {
      error.textContent = value
    }
    compose.oninput = () => {
      if (!compose.isConnected || epoch !== projectEpoch) return
      rememberDraft(true)
      outcome("")
    }
    target.onchange = () => {
      if (compose.dataset.reply) reply("")
      else rememberDraft()
      send.lastChild.textContent = target.value === "broadcast" ? "Review broadcast" : "Send"
    }
    body.onkeydown = (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key === "Enter" && !e.isComposing) {
        e.preventDefault()
        compose.requestSubmit()
      }
    }
    const submit = async (payload, broadcast) => {
      if (sendAttempts.has(d.id) || !compose.isConnected || epoch !== projectEpoch) return
      rememberDraft()
      const submitted = drafts.get(d.id)
      const attempt = { at: Date.now(), pending: true }
      sendAttempts.set(d.id, attempt)
      showSendState(d.id)
      outcome("")
      let result
      try {
        result = await postJson(channelUrl(d.name) + "/messages", payload)
      } catch {
        result = null
      }
      if (projectEpoch !== epoch || sendAttempts.get(d.id) !== attempt) return
      const outcomeUnknown = result?.outcome === "unknown" || result?.outcome === "uncertain"
      const refused =
        result?.ok === false &&
        (result.outcome === "not_executed" || (!outcomeUnknown && result.data?.queued === false))
      if (refused) {
        sendAttempts.delete(d.id)
        showSendState(d.id)
        if (broadcast) formError(result.message)
        else if (compose.isConnected) outcome(result.message)
        else toast(result.message)
        return
      }
      const queued =
        result?.ok === true &&
        result.outcome !== "not_executed" &&
        !outcomeUnknown &&
        matchesQueueReceipt(payload, result.data)
      if (queued) sendAttempts.delete(d.id)
      else
        sendAttempts.set(d.id, {
          at: attempt.at,
          pending: false,
          latest: false,
          request:
            typeof result?.request_id === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(result.request_id)
              ? cleanDisplayLine(result.request_id)
              : "",
        })
      clearSubmittedMessage(d.id, submitted)
      showSendState(d.id)
      if (broadcast) closeModal()
      toast(
        queued
          ? "Queued for " + plural(result.data.recipients.length, "member") + ". Check delivery in the timeline."
          : "Message outcome unknown for #" + d.name + ". Inspect history before sending again.",
      )
      if (compose.isConnected) await search("")
      else if ($("#messageReceipt")?.dataset.channel === d.id) await refreshCurrent(true)
    }
    compose.onsubmit = (e) => {
      e.preventDefault()
      if (sendAttempts.has(d.id) || !target.value) return
      if (!body.value.trim()) return outcome("Write a message before sending.")
      const payload = {
        content: body.value,
        channel_id: d.id,
        expected_roster: d.roster_revision,
        expected_lifecycle: "active",
        reply_to: compose.dataset.reply || undefined,
      }
      if (target.value !== "broadcast") return submit({ ...payload, to: target.value.slice("member:".length) }, false)
      modal(
        "Broadcast to #" + d.name,
        '<p>Every active member below will receive a separate copy. Delivery may cause host activity.</p><ul class="target-list">' +
          members.map((a) => "<li>" + esc(a.role + " · " + a.session_id) + "</li>").join("") +
          '</ul><div class="summary">' +
          esc(payload.content) +
          "</div>",
        "Broadcast",
        () => submit({ ...payload, broadcast: true, expected_recipients: members.map((a) => a.session_id) }, true),
      )
    }
    restore()
  }
  showSendState(d.id)
  await readPage(!same || !refreshQueued)
}
`
