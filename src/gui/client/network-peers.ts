/** Private link setup and health. No credential value or private file contents enter the page. */
export const NETWORK_PEERS = String.raw`
const netFilePath = (s, file) => s.folder + (s.folder.startsWith("/") ? "/" : "\\") + file
function netPeerFile(s, p) {
  return (
    '<div class="net-node-id net-file"><code>' +
    esc(netFilePath(s, p.invitation_file)) +
    "</code>" +
    netCopy(netFilePath(s, p.invitation_file), "invitation path") +
    "</div>"
  )
}
function netPeerNotes(p) {
  return networkPeerNotes(p, p.accept_by ? stamp(p.accept_by) : "", netPeerRecovery)
}
function netPeerRow(s, p) {
  const label = netPeerState(p)
  const counts = s.channels.filter((c) => c.members.some((m) => m.member.endsWith("@" + p.id))).length
  const checkable = p.status !== "expired"
  return (
    '<article class="net-peer" aria-label="' +
    esc(p.id) +
    '"><div class="net-heading"><div class="net-label"><h3>' +
    esc(netEndpoint(p)) +
    "</h3>" +
    netTag(label, p.status === "connected" ? "good" : p.status === "expired" ? "bad" : "warn") +
    "</div>" +
    (checkable ? netButton("check-peer", "Check connection", "refresh", "small", p.id) : "") +
    "</div>" +
    '<div class="net-node-id"><code>' +
    esc(p.id) +
    "</code>" +
    netCopy(p.id, "node ID for " + netEndpoint(p)) +
    "</div>" +
    "<p>" +
    esc(netPeerNotes(p)) +
    "</p>" +
    (p.clock_delayed
      ? netHint("Clock delay · " + p.clock_delayed + " pending. Check both system clocks.", "attention")
      : "") +
    (p.invitation_file
      ? "<p>Transfer only this file to the verified administrator. Keep its contents private.</p>" + netPeerFile(s, p)
      : "") +
    '<details id="netPeer-' +
    esc(p.id) +
    '"><summary id="netPeerInfo-' +
    esc(p.id) +
    '">Health and trust</summary>' +
    netRow("Last contact", p.last_contact ? stamp(p.last_contact) : "No successful outgoing check") +
    netRow("Consecutive failures", p.failures) +
    (p.failures && p.next_attempt && checkable ? netRow("Next attempt", stamp(p.next_attempt)) : "") +
    netRow("Credential expires", stamp(p.expires)) +
    netRow("Channels with remote members", counts) +
    '<div class="net-controls">' +
    (checkable ? netButton("edit-peer", "Change address", "settings", "small", p.id) : "") +
    netButton("revoke-peer", "Disconnect node", "lock", "danger small", p.id) +
    "</div></details></article>"
  )
}
// A native text drag can leave :active set after dragend. Block replacement only
// while this press is selecting a filename, even if the release happens outside the list.
function netReceiptPress(event) {
  if (!event.isPrimary || event.button !== 0) return
  const pane = event.currentTarget
  const { pointerId } = event
  const controller = new AbortController()
  const options = { capture: true, signal: controller.signal }
  pane.dataset.selecting = "true"
  const finish = () => {
    delete pane.dataset.selecting
    controller.abort()
  }
  const release = (e) => {
    if (e.pointerId === pointerId && (e.type !== "pointermove" || !(e.buttons & 1))) finish()
  }
  for (const name of ["pointerup", "pointercancel", "pointermove"]) document.addEventListener(name, release, options)
  document.addEventListener("dragend", finish, options)
  document.addEventListener("pointerdown", finish, options)
  window.addEventListener("blur", finish, { signal: controller.signal })
}
// Preserve only the exact run of filenames, even if new issues appear above it.
// A repair can remove a row or move another file into its old position.
function retainReceiptSelection() {
  const pane = $("#netReceiptIssues")
  const selection = document.getSelection()
  if (!pane || !selection || selection.isCollapsed || selection.rangeCount !== 1) return
  const range = selection.getRangeAt(0)
  const rows = Array.from(pane.children)
  const node = range.startContainer
  const text = node.nodeType === Node.TEXT_NODE
  const first = node === pane ? range.startOffset : rows.indexOf(text ? node.parentElement : node)
  if (!rows[first]) return
  // A triple click ends in front of the next element, so count the selected text instead of looking for its end.
  const start = text ? range.startOffset : 0
  const selected = range.toString()
  if (!selected) return
  let last = first
  let end = start + selected.length
  while (last < rows.length - 1 && end > rows[last].textContent.length) end -= rows[last++].textContent.length
  const names = rows.slice(first, last + 1).map((row) => row.textContent)
  if (names.join("").slice(start, start + selected.length) !== selected) return
  const backwards = selection.anchorNode === range.endContainer && selection.anchorOffset === range.endOffset
  return () => {
    const next = $("#netReceiptIssues")
    if (!next?.getClientRects().length || !selection.isCollapsed) return
    const index = Array.from(next.children).findIndex((row) => row.textContent === names[0])
    if (index < 0 || !names.every((name, i) => next.children[index + i]?.firstChild?.nodeValue === name)) return
    const from = [next.children[index].firstChild, start]
    const to = [next.children[index + names.length - 1].firstChild, end]
    if (backwards) selection.setBaseAndExtent(...to, ...from)
    else selection.setBaseAndExtent(...from, ...to)
  }
}
function netHealth(s) {
  const t = s.traffic
  const issues = s.receipts?.issues || []
  return (
    '<details class="net-audit" id="netDelivery"><summary id="netDeliveryHeading">Delivery health' +
    (s.routing_issue || issues.length ? " · Needs attention" : "") +
    "</summary>" +
    netRow("Pending deliveries", t.pending) +
    netRow("Queued for another node", t.queued) +
    netRow("Waiting for clock alignment", t.clock_delayed) +
    netRow("Waiting for receiver storage", t.deferred) +
    netRow("Acknowledgements to send", t.acknowledgements) +
    netRow("Expired messages", t.expired) +
    netRow("Retained deliveries", t.retained + " of " + t.capacity) +
    netRow("Protected receipts", t.protected_receipts) +
    (s.receipts?.files
      ? netRow(
          "Receipt files inspected",
          s.receipts.checked +
            " of " +
            s.receipts.files +
            (s.receipts.checked < s.receipts.files ? " · More on next refresh" : ""),
        )
      : "") +
    (issues.length
      ? netHint(
          "Could not verify " + plural(issues.length, "receipt file") + ". Keep the original files and check storage.",
          "attention",
        ) +
        '<ul class="net-summary" id="netReceiptIssues" data-scroll="net-receipts" tabindex="0" aria-label="Receipt files that could not be verified">' +
        netDetailRows(issues) +
        "</ul>"
      : "") +
    (s.owned && s.listening && !s.paused ? netButton("sync", "Check delivery queue", "refresh", "small") : "") +
    "</details>"
  )
}
netPanels.set("peers", {
  title: "Nodes",
  count: (s) => s.peers.length,
  guide: (action, s, target) => networkPeerGuide(action, s, target),
  render(s) {
    const loopback = s.host.startsWith("127.") || s.host === "::1"
    const files = s.staged?.files || []
    const staged = s.staged?.unavailable
      ? "Unable to list files. Check your private network folder."
      : files.length
        ? plural(files.length, "unverified invitation file") +
          (s.staged.truncated
            ? " shown. Check the original filename."
            : ". Only accept a file from a verified administrator.")
        : ""
    return (
      '<div class="net-heading net-section"><div><h2>Connected nodes</h2><p>Private links between independently managed computers.</p></div>' +
      '<div class="net-controls">' +
      netButton("invite", "Invite node", "add", files.length ? "" : "primary") +
      netButton("accept", "Accept invitation", "lock", files.length ? "primary" : "") +
      "</div></div>" +
      (loopback
        ? netHint(
            "This listener is local to this computer. To reach another computer, stop the listener, choose a network IP in Settings and start it again.",
          )
        : "") +
      (staged ? netHint(staged, "attention") : "") +
      '<details class="net-folder" id="netFolder"><summary id="netFolderHeading">How to exchange invitations</summary>' +
      "<ol><li>Verify both node IDs, IP addresses and ports with the other administrator.</li>" +
      "<li>Only one side creates an invitation. Transfer the private invitation file over a confidential, authenticated connection.</li>" +
      "<li>Place it in the receiving node’s private folder. Keep its exact filename. Choose Accept invitation and complete the first check within 30 minutes.</li>" +
      "<li>Grant both agents access to the same domain and channel on each node.</li></ol>" +
      '<div class="net-node-id net-file"><code>' +
      esc(s.folder) +
      "</code>" +
      netCopy(s.folder, "private folder path") +
      "</div></details>" +
      (s.peers.length
        ? '<div class="net-list">' + s.peers.map((p) => netPeerRow(s, p)).join("") + "</div>"
        : '<div class="net-empty">' +
          icon("network") +
          "<h3>This node works on its own</h3><p>Connect another node only to exchange messages or coordinate tasks with its approved agents. A link gives no access to projects or tools.</p></div>") +
      netHealth(s)
    )
  },
})
function netPeerDialog(title, content) {
  const box = modal(title, '<div id="netPeerResult">' + content + "</div>", "", null)
  bindAll("[data-net-copy]", (el) => copyText(el.dataset.netCopy, "Path copied"), box.form)
}
for (const method of ["peers.invite", "peers.accept", "peers.configure", "peers.check", "peers.revoke", "node.sync"]) {
  netResults.set(method, {
    valid: (data, s, p) => networkPeerReceipt(method, data, s, p),
    message: (data) =>
      ({
        "peers.invite": "Private invitation created",
        "peers.accept": "Invitation accepted",
        "peers.configure": "Remote address saved",
        "peers.check": data.reachable ? "Node reached" : "Connection not confirmed",
        "peers.revoke": "Trust revoked",
        "node.sync": "Delivery pass finished",
      })[method],
    show: (data, s, p) => {
      if (method === "node.sync") {
        const report = networkSyncReport(s)
        if (report) netPeerDialog(report.title, netDetails(report.lines))
        return
      }
      const peer = s.peers.find((x) => x.id === p.peer)
      if (!peer) return
      if (method === "peers.invite" && peer.invitation_file && data.file === netFilePath(s, peer.invitation_file))
        netPeerDialog(
          "Transfer the invitation",
          "<p>Send this file privately to the verified administrator. Ask them to accept it and check the connection before the deadline.</p>" +
            netDetails(["Recipient · " + peer.id, "First check by " + stamp(data.accept_by)]) +
            netPeerFile(s, peer) +
            netHint(
              "This file contains private credentials. Never paste its contents into an agent prompt or message.",
              "attention",
            ),
        )
      if (method === "peers.accept")
        netPeerDialog(
          "Invitation accepted",
          netDetails([peer.id, netEndpoint(peer)]) +
            "<p>" +
            esc(
              peer.accept_by === null
                ? "Contact verified. Both administrators now need to grant access to the same channel."
                : "Choose Check connection to verify the other node. Both listeners should be running.",
            ) +
            "</p>" +
            netHint("Protect the transferred copy. After verifying the connection, remove any extra copies you made."),
        )
      if (method === "peers.check") {
        if (!currentPeerCheck(peer, data))
          return netPeerDialog(
            "Connection changed",
            "<p>Check the latest address and connection status before trying again.</p>",
          )
        const offset = data.clock_offset_ms
        const ready = data.reachable
        const clock =
          typeof offset === "number"
            ? Math.abs(offset) < 1000
              ? "Within one second"
              : Math.round(Math.abs(offset) / 1000) + " s " + (offset < 0 ? "behind" : "ahead")
            : "Unavailable"
        netPeerDialog(
          ready ? "Connection verified" : "Connection not confirmed",
          netDetails([data.id, netEndpoint(data)]) +
            (ready
              ? netRow("Protocol", "OpenComms v" + data.version) +
                netRow("Remote delivery", data.status === "paused" ? "Paused" : "Available") +
                netRow("Remote clock estimate", clock)
              : "") +
            (ready && typeof offset === "number" && Math.abs(offset) > 60000
              ? netHint("Check both clocks. A difference over one minute may delay delivery.", "attention")
              : "") +
            '<p class="net-footnote">' +
            esc(
              ready
                ? netPeerNotes(peer)
                : "No node with this identity confirmed the connection at this address. " + netPeerRecovery,
            ) +
            "</p>",
        )
      }
    },
  })
}
`
