/** Channel history and review share one cursor implementation. Replies never become controls. */
export const NETWORK_ACTIVITY = String.raw`
function netPageReader(kind, valid, filter) {
  let room = "",
    cursors = []
  const reset = () => {
    room = ""
    cursors = []
  }
  const read = async (s, newest = false) => {
    const channel = netSelectedRoom(s)?.name
    if (!channel) return null
    const previous = !newest && room === channel ? cursors.slice() : []
    const after = previous.at(-1)
    const query = new URLSearchParams({ policy: s.policy, channel, limit: "8" })
    const scope = filter?.()
    if (scope) query.set("filter", scope)
    if (after) query.set("after", after)
    const reply = await api("/api/network/" + kind + "?" + query)
    const data = reply.data
    const ok =
      reply.ok === true &&
      reply.code == null &&
      reply.error == null &&
      reply.outcome == null &&
      Array.isArray(data?.items) &&
      data.items.length <= 8 &&
      (data.next === null || (!!data.next && data.items.at(-1)?.id === data.next && !previous.includes(data.next))) &&
      data.items.every(
        (row) =>
          row?.channel === channel &&
          /^[a-f0-9]{32}$/.test(row.id) &&
          row.provenance === "untrusted_peer" &&
          !previous.includes(row.id),
      ) &&
      new Set(data.items.map((row) => row.id)).size === data.items.length &&
      valid(data, scope)
    if (!ok)
      return {
        channel,
        error:
          reply.code === "snapshot_changed"
            ? "Channel settings changed. Refresh before continuing."
            : after
              ? "This page is unavailable. Start again with the newest records."
              : "The channel data could not be verified. Refresh to try again.",
      }
    // A decision can remove the last match here while newer pages still have
    // work. Restart at the latest page once, without changing a newer query.
    if (after && scope && !data.items.length && scope === filter?.() && channel === netSelectedRoom(s)?.name)
      return read(s, true)
    return { channel, data, previous }
  }
  const controls = (page) => {
    if (page.error)
      return (
        '<div role="alert" class="net-page-error">' +
        netHint(page.error, "attention") +
        '<button type="button" id="netFirstPage" class="small">' +
        icon("refresh") +
        "Refresh</button></div>"
      )
    const older = page.data.next !== null,
      newer = page.previous.length > 0
    if (!older && !newer) return ""
    return (
      '<nav class="net-pager" aria-label="Channel pages">' +
      (newer ? '<button type="button" class="ghost small" id="netFirstPage">Newest</button>' : "") +
      (newer ? '<button type="button" class="small" id="netNewer">Newer</button>' : "") +
      "<span>Page " +
      (page.previous.length + 1) +
      "</span>" +
      (older ? '<button type="button" class="small" id="netOlder">Older</button>' : "") +
      "</nav>"
    )
  }
  const bind = (s, page) => {
    netBindRoom()
    if (!page || page.channel !== netSelectedRoom(s)?.name) return
    room = page.channel
    cursors = page.previous || []
    const move = async (next) => {
      cursors = next
      await netGo(kind)
      if (netTab === kind && document.activeElement === $("#view")) $("#netRoomPanel")?.focus()
    }
    if ($("#netFirstPage")) $("#netFirstPage").onclick = () => move([])
    if ($("#netNewer")) $("#netNewer").onclick = () => move(page.previous.slice(0, -1))
    if ($("#netOlder")) $("#netOlder").onclick = () => move([...page.previous, page.data.next])
  }
  return { read, controls, bind, reset }
}
function netPerson(s, address) {
  const [name, node] = address.split("@")
  return (
    '<bdi title="' +
    esc(address) +
    '">' +
    esc(name) +
    (node !== s.node ? "<span> @ " + esc(node.slice(0, 8)) + "…</span>" : "") +
    "</bdi>"
  )
}
function netPeerReview(value) {
  return networkPeerDisplay(networkBody(value, netFrame), cleanDisplayText, showFormatting)
}
function netPeerText(value, label = "Peer message") {
  const review = netPeerReview(value)
  return (
    '<blockquote class="net-peer-text"><span>' +
    esc(label) +
    (review.hidden ? " · Hidden text" : "") +
    ' · Untrusted</span><div dir="auto">' +
    esc(review.text) +
    "</div></blockquote>"
  )
}
function netMessage(s, m) {
  const level =
    m.status === "acknowledged" ? "good" : m.status === "accepted" ? "info" : m.status === "queued" ? "warn" : "dim"
  return (
    '<article class="net-message" id="netMessage-' +
    esc(m.id) +
    '">' +
    '<div class="net-heading"><h3>' +
    netPerson(s, m.from) +
    " <span>→</span> " +
    netPerson(s, m.to) +
    "</h3><time>" +
    esc(stamp(m.created)) +
    "</time></div>" +
    '<div class="net-label">' +
    netTag(networkDelivery(m.status, m.delay), level) +
    (m.group ? netTag("Group copy") : "") +
    (m.priority === "normal" ? "" : m.priority === "urgent" ? netTag("Urgent", "bad") : netTag("High", "warn")) +
    "</div>" +
    netPeerText(m.framed) +
    '<details id="netReceipt-' +
    esc(m.id) +
    '"><summary id="netDeliveryDetails-' +
    esc(m.id) +
    '">Delivery details</summary>' +
    netRow("From", m.from) +
    netRow("To", m.to) +
    netRow("Message ID", m.id) +
    netRow("Delivery deadline", stamp(m.expires)) +
    "</details></article>"
  )
}
const netHistory = netPageReader("history", (data) =>
  data.items.every(
    (m) =>
      typeof m.from === "string" &&
      typeof m.to === "string" &&
      typeof m.group === "boolean" &&
      ["normal", "high", "urgent"].includes(m.priority) &&
      networkDelivery(m.status, m.delay) !== "Unknown" &&
      networkBody(m.framed, netFrame) !== null,
  ),
)
netPanels.set("history", {
  title: "History",
  ...netHistory,
  render(s, page) {
    const c = netSelectedRoom(s)
    const heading =
      '<div class="net-heading net-section"><div><h2>Message history</h2><p>Deliveries recorded on this node, newest first. Opening a message leaves its acknowledgement unchanged.</p></div></div>'
    if (!c) return heading + netNoRoom()
    const data = page.data
    const list = !data
      ? ""
      : data.items.length
        ? '<div class="net-list net-records">' + data.items.map((m) => netMessage(s, m)).join("") + "</div>"
        : '<div class="net-empty">' +
          icon("message") +
          "<h3>No messages on this page</h3><p>Only messages for this channel appear here. Group messages have one record per recipient.</p></div>"
    return heading + netRoomChooser(s, c, list + netHistory.controls(page))
  },
})
`
