/** Operator links only. A path may be copied explicitly, credential bytes never enter this view. */
import { join } from "node:path"
import type { NetworkPeer, SetupReady } from "../gui/network-guide.js"
import {
  NETWORK_PEER_RECOVERY,
  networkPeerGuide,
  networkPeerState,
  networkPeerNotes,
  networkSyncReport,
  currentPeerCheck,
} from "../gui/network-peers.js"
import type { Action } from "./actions.js"
import type { Fields } from "./backend.js"
import { date } from "./data.js"
import { guidedAction } from "./network-change.js"
import type { Row } from "./rows.js"
import { hiddenPath, readablePath as readable } from "./text.js"

const here = "node:local"
export const peerRowId = (id: string) => "peer:" + id
const peerFor = (s: SetupReady, row?: Row) => s.peers.find((p) => peerRowId(p.id) === row?.id)
const endpoint = (p: { host: string; port: number }) =>
  (p.host.includes(":") ? "[" + p.host + "]" : p.host) + ":" + p.port
function pathOf(s: SetupReady, p: NetworkPeer) {
  return p.direction === "invited" &&
    p.status === "pending" &&
    Number.isSafeInteger(p.accept_by) &&
    p.invitation_file &&
    /^invite-[a-f0-9]{32}\.json$/.test(p.invitation_file)
    ? join(s.folder, p.invitation_file)
    : undefined
}
const pathHelp = "P copies the path only. Never paste invitation contents into a message or prompt."

export function peerRows(s: SetupReady): Row[] {
  const local = s.host.startsWith("127.") || s.host === "::1"
  const staged = s.staged
  const files = staged.unavailable
    ? "Check folder permissions."
    : staged.files.length
      ? staged.files.length + (staged.truncated ? "+" : "") + " unverified file(s) · I to accept"
      : "N invite · I accept"
  const intro: Row = {
    id: here,
    title: "This node · " + s.name,
    subtitle: files,
    badge: local ? "Local only" : s.listening ? "Listening" : "Stopped",
    value: {},
    details: () => [
      "This node · " + s.name,
      s.node,
      "D copies this ID.",
      endpoint(s),
      ...(local
        ? ["Local connections only. For other computers, stop the listener in Setup and choose a reachable IP."]
        : []),
      ...(!s.listening ? ["Start listening with 0 then L before the first check."] : []),
      "",
      "Connecting two computers",
      "1. Verify both IDs and addresses separately with the other administrator.",
      "2. One side presses N to invite. Transfer the file through a private authenticated connection.",
      "3. The other side places the file here with its original name and presses I to accept.",
      "4. Check the connection with C within 30 minutes. Grant the participants access on both nodes in Channels.",
      "",
      ...(readable(s.folder) ? ["Private folder · P copies the path", s.folder] : ["Private folder", hiddenPath]),
      ...(staged.unavailable
        ? ["Cannot list invitations. Check the folder."]
        : staged.files.length
          ? [
              "Unverified invitations",
              ...staged.files,
              ...(staged.truncated ? ["Only the first filenames are shown."] : []),
            ]
          : []),
      "",
      "Choose a peer to check or disconnect it.",
      "S checks due deliveries when this terminal owns the listener.",
    ],
  }
  return [
    intro,
    ...s.peers.map((p): Row => {
      const label = networkPeerState(p)
      const path = pathOf(s, p)
      const rooms = s.channels.filter((c) => c.members.some((m) => m.member.endsWith("@" + p.id))).map((c) => c.name)
      return {
        id: peerRowId(p.id),
        title: endpoint(p),
        subtitle: p.id,
        badge: label,
        value: { peer: p.id },
        details: () => [
          label + " · " + endpoint(p),
          p.id,
          "D copies this node ID.",
          "",
          networkPeerNotes(p, date(p.accept_by), NETWORK_PEER_RECOVERY),
          ...(path
            ? readable(path)
              ? ["", "Transfer only this file to the verified administrator.", path, pathHelp]
              : ["", hiddenPath]
            : []),
          ...(p.clock_delayed
            ? ["Delayed by clock differences · " + p.clock_delayed + ". Check both system clocks."]
            : []),
          "",
          "Last contact · " + date(p.last_contact, "No successful outgoing check"),
          "Consecutive failures · " + p.failures,
          ...(p.failures && p.next_attempt && p.status !== "expired" ? ["Next attempt · " + date(p.next_attempt)] : []),
          "Credential expires · " + date(p.expires),
          "Channels with remote members · " + rooms.length,
          ...rooms,
          "",
          ...(p.status !== "expired" ? ["C checks this connection. E changes the address."] : []),
          "X disconnects this node and removes its grants here.",
        ],
      }
    }),
  ]
}

export function peerActions(s: SetupReady, row?: Row) {
  const peer = peerFor(s, row)
  const guide = (action: string, key: string) => guidedAction(s, networkPeerGuide(action, s, peer?.id), key)
  const actions: Action[] = []
  if (peer) actions.push(...guide("check-peer", "c"), ...guide("edit-peer", "e"), ...guide("revoke-peer", "x"))
  // Invitation forms always describe a new target, even if a different peer is highlighted.
  actions.push(
    ...guidedAction(s, networkPeerGuide("invite", s), "n"),
    ...guidedAction(s, networkPeerGuide("accept", s), "i"),
  )
  if (peer || row?.id === here) actions.push({ title: "Copy node ID", local: "copyNode", key: "d" })
  const path = row?.id === here ? s.folder : peer && pathOf(s, peer)
  if (path)
    actions.push({
      title: !readable(path) ? "Path hidden" : peer ? "Copy invitation path" : "Copy folder path",
      local: "copyNodePath",
      key: "p",
    })
  actions.push(...guide("sync", "s"))
  return actions
}

/** Compare with a fresh operator snapshot immediately before the explicit clipboard action. */
export function nodeCopy(s: SetupReady, row: Row, path: boolean) {
  const peer = peerFor(s, row)
  const text = path ? (row.id === here ? s.folder : peer && pathOf(s, peer)) : row.id === here ? s.node : peer?.id
  return text && (path ? readable(text) : /^[a-f0-9]{32}$/.test(text)) ? text : undefined
}

/** Only the current link may provide an invitation path, even if it was confirmed in the meantime. */
export function peerFollowup(method: string, data: Fields, s: SetupReady) {
  if (method === "node.sync") return networkSyncReport(s)
  const peer = s.peers.find((p) => p.id === (method === "peers.check" ? data.id : data.peer))
  if (!peer) return
  const details = [peer.id, endpoint(peer)]
  if (method === "peers.check") {
    if (!currentPeerCheck(peer, data))
      return {
        title: "Connection changed",
        lines: ["Check the latest address and connection status before trying again."],
      }
    const offset = data.clock_offset_ms
    const ready = data.reachable === true
    return {
      title: ready ? "Connection verified" : "Connection not confirmed",
      lines: [
        ...details,
        "",
        ...(ready
          ? [
              "Protocol · OpenComms v" + data.version,
              "Remote delivery · " + (data.status === "paused" ? "Paused" : "Available"),
              "Remote clock offset · " + (typeof offset === "number" ? offset + " ms" : "Unavailable"),
              ...(typeof offset === "number" && Math.abs(offset) > 60000
                ? ["The difference exceeds one minute. Check both clocks before sending."]
                : []),
              "",
              "Review channel membership on both nodes before sending.",
            ]
          : [NETWORK_PEER_RECOVERY]),
      ],
    }
  }
  if (peer.status !== "pending") return
  if (method === "peers.invite" && pathOf(s, peer) === data.file)
    return {
      title: "Transfer the invitation",
      lines: [
        ...details,
        "First check by " + date(peer.accept_by),
        "",
        "Send this file privately to the verified administrator.",
        ...(readable(String(data.file))
          ? [String(data.file), "", "Press Esc to return to Nodes, then P to copy the path only."]
          : [hiddenPath]),
        "Never paste invitation contents into a message or prompt.",
      ],
    }
  if (method === "peers.accept")
    return {
      title: "Invitation accepted",
      lines: [
        ...details,
        "First check by " + date(peer.accept_by),
        "",
        "Start both listeners. Press Esc, then C to check the connection. Grant channel access only after verification.",
      ],
    }
}
