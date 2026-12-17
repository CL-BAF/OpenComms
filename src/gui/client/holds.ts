/** The project delivery index contains operator metadata only. A verified outcome never implies a retry. */
export const HOLDS = String.raw`
let heldPages = [],
  heldRead = 0
function resetHolds() {
  heldPages = []
  ++heldRead
}
projectResets.add(resetHolds)
function visitHolds() {
  resetHolds()
  selectedSessionTab = "unresolved"
  return renderRoute("sessions")
}
function holdCount(totals) {
  if (!totals) return null
  const counts = [totals.in_flight ?? 0, totals.uncertain ?? 0]
  return counts.every((n) => Number.isSafeInteger(n) && n >= 0) ? counts[0] + counts[1] : null
}
function validHoldRows(rows) {
  const seen = new Set()
  const id = (value, pattern) => value === null || (typeof value === "string" && pattern.test(value))
  return rows.every((m) => {
    if (
      !m ||
      !id(m.message_id, /^ocm_[a-f0-9]{32}$/) ||
      !id(m.channel_id, /^chn_[a-f0-9]{32}$/) ||
      !id(m.correlation_id, /^cor_[a-f0-9]{32}$/) ||
      seen.has(m.message_id) ||
      !["uncertain", "in_flight"].includes(m.delivery_status) ||
      !["active", "saved", "deleted", "missing"].includes(m.channel_lifecycle) ||
      !Number.isSafeInteger(m.attempts) ||
      m.attempts < 0 ||
      !Number.isFinite(m.timestamp) ||
      typeof m.reason !== "string" ||
      !(m.retry_blocker === null || typeof m.retry_blocker === "string")
    )
      return false
    if (m.message_id) seen.add(m.message_id)
    return true
  })
}
async function readHolds(cursor) {
  const params = new URLSearchParams({ limit: "25" })
  if (cursor) params.set("before_id", cursor)
  const result = await api(channelUrl("@unresolved") + "/messages?" + params)
  if (!result.ok) return result
  const page = result.data
  if (
    !Array.isArray(page?.messages) ||
    !Number.isSafeInteger(page.total) ||
    page.total < page.messages.length ||
    page.messages.length > 25 ||
    (!cursor && page.total && !page.messages.length) ||
    !validHoldRows(page.messages) ||
    (page.next_before_id !== null &&
      (typeof page.next_before_id !== "string" ||
        !/^(ocm|hold)_[a-f0-9]{32}$/.test(page.next_before_id) ||
        !page.messages.length ||
        heldPages.includes(page.next_before_id) ||
        (page.messages.at(-1).message_id && page.next_before_id !== page.messages.at(-1).message_id)))
  )
    return { ok: false, message: "Incomplete delivery list. Refresh before recording any decisions." }
  return result
}
function holdDecisions(m) {
  if (
    !allowed("delivery_resolve") ||
    !/^ocm_[a-f0-9]{32}$/.test(m.message_id) ||
    !Number.isSafeInteger(m.attempts) ||
    m.attempts < 0 ||
    !Array.isArray(m.allowed_decisions) ||
    !(m.delivery_status === "uncertain" || (m.delivery_status === "in_flight" && m.owner_lost === true))
  )
    return []
  return ["accepted", "reject"].filter((choice) => m.allowed_decisions.includes(choice))
}
function holdKey(m) {
  return JSON.stringify([
    m.message_id,
    m.channel_id,
    m.correlation_id,
    m.timestamp,
    m.delivery_started_at,
    m.delivery_status,
    m.attempts,
    m.channel_lifecycle,
    m.provenance,
    m.retry_blocker,
  ])
}
function holdRow(m) {
  const choices = holdDecisions(m)
  const origin =
    m.provenance === "operator" ? "Local operator" : m.provenance === "notice" ? "System notice" : "Untrusted peer"
  return (
    '<li class="held-row"><div class="held-status">' +
    deliveryBadge(m.delivery_status) +
    "<span>" +
    esc(origin) +
    '</span></div><div class="held-record"><div class="held-id">' +
    esc(m.message_id || "Message ID withheld") +
    "</div>" +
    "<p>" +
    esc(m.reason) +
    '</p><details class="tech"' +
    (m.message_id ? ' id="hold-info-' + esc(m.message_id) + '"' : "") +
    '><summary>Delivery details</summary><div class="tech-grid">' +
    kv("Channel ID", m.channel_id || "Withheld") +
    kv("Correlation", m.correlation_id || "Withheld") +
    kv("Original channel", words(m.channel_lifecycle)) +
    kv("Created", stamp(m.timestamp)) +
    "</div>" +
    (m.retry_blocker ? '<p class="muted">' + esc(m.retry_blocker) + "</p>" : "") +
    "</details></div>" +
    '<div class="held-time"><span>' +
    esc(stamp(m.delivery_started_at || m.timestamp)) +
    '</span><span class="muted">' +
    esc(plural(m.attempts, "attempt")) +
    " · " +
    esc(m.channel_lifecycle === "missing" ? "Channel missing" : words(m.channel_lifecycle)) +
    "</span></div>" +
    (choices.length
      ? '<button class="small" data-hold-key="' +
        esc(m.message_id + "-" + m.attempts) +
        '" data-hold="' +
        esc(m.message_id) +
        '" aria-label="Review outcome for ' +
        esc(m.message_id) +
        '">Review</button>'
      : '<span class="muted">' +
        (!m.message_id ? "Withheld" : m.owner_lost === false ? "Waiting" : "Read only") +
        "</span>") +
    "</li>"
  )
}
async function renderHolds(root, focusResults = false) {
  const read = ++heldRead,
    token = viewToken,
    epoch = projectEpoch,
    cursor = heldPages.at(-1)
  const current = () =>
    root.isConnected &&
    read === heldRead &&
    token === viewToken &&
    projectEpoch === epoch &&
    selectedSessionTab === "unresolved" &&
    !app.detail &&
    app.route === "sessions"
  const focus = (selector) => {
    if (focusResults && current() && document.activeElement === document.body) root.querySelector(selector)?.focus()
  }
  root.innerHTML = '<p class="loading" role="status">Reading delivery records…</p>'
  const result = await readHolds(cursor)
  if (!current()) return
  if (!result.ok) {
    root.innerHTML = unavailable("Unresolved deliveries", result)
    wireRecovery(() => {
      resetHolds()
      return renderHolds(root, true)
    })
    focus("[data-retry]")
    return
  }
  const { messages, total, next_before_id: next } = result.data
  const page = heldPages.length + 1
  $('[data-stab="unresolved"]').textContent = "Unresolved (" + total + ")"
  root.innerHTML =
    '<section class="panel held" aria-labelledby="holdsTitle"><div class="section-head"><h3 id="holdsTitle" tabindex="-1">Unresolved deliveries</h3><span class="count">' +
    esc(total) +
    "</span></div>" +
    '<p class="muted">All retained in-flight and uncertain deliveries in this project. Check the original host before recording an outcome. Message contents stay hidden.</p>' +
    (allowed("delivery_resolve") ? "" : '<p class="notice">' + esc(capabilityReason("delivery_resolve")) + "</p>") +
    (messages.length
      ? '<ul class="held-list">' + messages.map(holdRow).join("") + "</ul>"
      : cursor && total
        ? notice("No older deliveries remain on hold", "Choose Newer to review the remaining deliveries.")
        : notice("No unresolved deliveries", "There are no deliveries on hold in this view.")) +
    (cursor || next
      ? '<div class="page-controls"><button id="holdsNewer" ' +
        (!cursor ? "disabled" : "") +
        ">Newer</button><span>Page " +
        page +
        " · " +
        esc(total) +
        ' total</span><button id="holdsOlder" ' +
        (!next ? "disabled" : "") +
        ">Older</button></div>"
      : "") +
    "</section>"
  bindAll(
    "[data-hold]",
    (button) => {
      const m = messages.find((item) => item.message_id === button.dataset.hold)
      if (!current() || !m || !holdDecisions(m).length) return
      resolveHandover(null, m, async (decision) => {
        if (!current()) return false
        const refreshed = await readHolds(cursor)
        if (!current() || !refreshed.ok) return false
        const exact = refreshed.data.messages.filter((item) => item.message_id === m.message_id)
        return exact.length === 1 && holdKey(exact[0]) === holdKey(m) && holdDecisions(exact[0]).includes(decision)
      })
    },
    root,
  )
  const pageTo = async (older) => {
    if (!current() || (older ? !next : !cursor)) return
    if (older) heldPages.push(next)
    else heldPages.pop()
    await renderHolds(root, true)
  }
  bindAll("#holdsOlder", () => pageTo(true), root)
  bindAll("#holdsNewer", () => pageTo(false), root)
  focus("#holdsTitle")
}
`
