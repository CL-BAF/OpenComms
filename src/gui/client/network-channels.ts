/** Channel membership and operator history shared by the browser and desktop. */
export const NETWORK_CHANNELS = String.raw`
let netRoom = ""
const netSelectedRoom = (s) => s.channels.find((c) => c.name === netRoom) || s.channels[0]
const netDetectPicker = typeof CSS !== "undefined" && CSS.supports("selector(select:open)")
const netRoomPickerOpen = () => netDetectPicker && !!$("#netRoom")?.matches(":open")
function netRoomChooser(s, c, content, label) {
  return (
    '<label class="net-room-chooser" for="netRoom">Channel<select id="netRoom">' +
    netOptions(
      s.channels.map((room) => [room.name, label ? label(room) : room.name]),
      c.name,
    ) +
    '</select></label><section id="netRoomPanel" tabindex="-1" aria-label="' +
    esc(c.name) +
    '">' +
    content +
    "</section>"
  )
}
function netBindRoom() {
  const select = $("#netRoom")
  if (!select) return
  select.onchange = async () => {
    // Leave the selector available for arrow keys. Remove old controls before the next read,
    // and reject any earlier response arriving after the operator chose a different room.
    netRoom = select.value
    const token = ++viewToken
    const panel = $("#netRoomPanel")
    panel.setAttribute("aria-label", netRoom)
    panel.innerHTML = '<p role="status" class="loading">Loading channel…</p>'
    if (!netDetectPicker) panel.focus({ preventScroll: true })
    await display("network", false)
    // If the operator opened another dialog the refresh was intentionally skipped.
    if (token === viewToken && panel.isConnected)
      panel.innerHTML = netHint("Channel changed. Refresh to view this channel.")
  }
}
function netNoRoom() {
  return (
    '<div class="net-empty">' +
    icon("lock") +
    '<h3>No channel yet</h3><p>Create a channel to connect agents. Each channel has its own membership, history and coordinator.</p><button type="button" class="primary" id="netOpenMembership">Set up a channel</button></div>'
  )
}
function netMembershipLog(s) {
  const recent = Array.isArray(s.changes) && s.audit.some((entry, i) => s.changes[i]?.ordinal !== s.audit_total - i)
  const history = (id, title, rows, label) =>
    '<details class="net-audit" id="' +
    id +
    '"><summary id="' +
    id +
    'Summary">' +
    title +
    "</summary>" +
    '<p class="net-footnote">' +
    esc(label) +
    " Newest first.</p>" +
    '<ol data-scroll="' +
    id +
    '" tabindex="0" id="' +
    id +
    'Log" aria-label="' +
    title +
    '">' +
    rows
      .map(
        (entry) =>
          "<li><time>" +
          esc(stamp(entry.at)) +
          '</time><div><strong title="' +
          esc(entry.action) +
          '">' +
          esc(networkAuditTitle(entry.action)) +
          "</strong><code>" +
          esc(entry.detail.replace(/ until (\d{13})$/, (_, ms) => " until " + stamp(Number(ms)))) +
          "</code></div></li>",
      )
      .join("") +
    "</ol></details>"
  const changes = s.changes || s.audit
  return (
    history(
      "netAudit",
      "Permission and setup history",
      changes,
      "Showing " + changes.length + " of " + (s.changes_retained ?? s.audit_total) + " retained changes.",
    ) +
    (recent
      ? history(
          "netEvents",
          "Recent node events",
          s.audit,
          "Latest " + s.audit.length + " of " + s.audit_total + " events, including automatic activity.",
        )
      : "")
  )
}
const netAlertName = (value) =>
  ({ all: "All messages", high: "High and urgent", urgent: "Urgent only", off: "Off" })[value] || "Unknown"
function netMemberRow(s, c, m) {
  const a = s.agents.find((x) => x.address === m.member)
  const [name, node] = m.member.split("@")
  const remote = s.peers.find((x) => x.id === node)
  const active = a?.status === "active"
  const writer = m.access === "write"
  const change = networkChannelGuide("change-access", s, c.name, m.member)
  return (
    '<article class="net-member" aria-label="' +
    esc(m.member) +
    '"><div class="net-heading"><div class="net-label"><h3>' +
    esc(name) +
    "</h3>" +
    netTag(writer ? "Read and send" : "Read only", writer ? "good" : "dim") +
    (m.member === c.master ? netTag("Coordinator", "info") : "") +
    (a
      ? active
        ? ""
        : netTag(a.status, "warn")
      : netTag("Remote node · " + (remote?.status || "unknown"), remote?.status === "connected" ? "info" : "warn")) +
    '</div><div class="net-controls">' +
    (change ? netButton("change-access", change.title, "", "small", m.member) : "") +
    (a ? netButton("member-alerts", "Alerts", "", "small", m.member) : "") +
    netButton("remove-member", "Remove", "", "small ghost danger", m.member) +
    "</div></div>" +
    '<div class="net-node-id"><code>' +
    esc(m.member) +
    "</code></div><p>" +
    (a
      ? "Local · " + esc(words(a.presence)) + " · Alerts · " + esc(netAlertName(m.notifications))
      : "Check presence with agents.discover as a channel member. Alerts are managed on the remote node") +
    " · Added " +
    esc(stamp(m.since)) +
    "</p></article>"
  )
}
function netMemberControls(s, c) {
  const local = !!networkChannelGuide("add-local", s, c.name),
    remote = !!networkChannelGuide("add-remote", s, c.name)
  const full = c.members.length >= c.limit
  const intro = !c.members.length
    ? "No access yet. Add each sender and recipient separately."
    : !c.members.some((m) => m.access === "write")
      ? "Only receiving is enabled. Choose Allow sending for at least one member."
      : c.members.length === 1
        ? "Add a second member to start a conversation."
        : "Members see messages they send or receive. Grant access on both nodes for remote conversations."
  return (
    '<div class="net-heading net-section"><div><h3>Members · ' +
    c.members.length +
    " of " +
    c.limit +
    "</h3><p>" +
    esc(full ? "Member limit reached. " + intro : intro) +
    "</p></div>" +
    '<div class="net-controls">' +
    (local ? netButton("add-local", "Add local agent", "add", c.members.length ? "" : "primary") : "") +
    (remote ? netButton("add-remote", "Add remote agent", "network") : "") +
    (!full && !local
      ? '<button id="netMoreAgents" type="button" class="small">' + icon("team") + "Manage agents</button>"
      : "") +
    "</div></div>" +
    (c.members.length
      ? '<div class="net-list">' + c.members.map((m) => netMemberRow(s, c, m)).join("") + "</div>"
      : "") +
    (!full && !local && !remote && c.members.length < 2
      ? netHint("Register another local agent or connect a remote node to add more members.")
      : "")
  )
}
netPanels.set("channels", {
  title: "Channels",
  count: (s) => s.channels.length,
  reset: () => {
    netRoom = ""
  },
  guide: (action, s, target) => networkChannelGuide(action, s, netSelectedRoom(s)?.name, target),
  render(s) {
    const c = netSelectedRoom(s)
    const title =
      '<div class="net-heading net-section"><div><h2>Channel access</h2><p>Each domain and channel has a separate member list.</p></div>' +
      netButton("new-channel", "Create channel", "add", c ? "" : "primary") +
      "</div>"
    return (
      title +
      (c
        ? netRoomChooser(s, c, netMemberControls(s, c))
        : '<div class="net-empty">' +
          icon("lock") +
          "<h3>Start with a private channel</h3><p>Choose a name like studio/dev. Add a writer and a recipient to begin. No one is added automatically.</p></div>") +
      netMembershipLog(s)
    )
  },
  bind() {
    netBindRoom()
    const link = $("#netMoreAgents")
    if (link) link.onclick = () => netGo("agents")
  },
})
netResults.set("channels.create", {
  message: (data) => "Created " + data.channel + ". Choose who can participate.",
  beforeRefresh: (data) => {
    netRoom = data.channel
    return "channels"
  },
})
netResults.set("permissions.grant", {
  message: (data) => (data.access === "read" ? "Read-only access saved" : "Read and send access saved"),
})
netResults.set("permissions.revoke", {
  message: () => "Channel access removed",
})
netResults.set("permissions.notify", {
  message: () => "Agent alerts saved",
})
`
