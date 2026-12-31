/** Operator-owned actions for a specific node. The offline console embeds the same pure functions as the TUI. */
import type { Fields } from "../network/contract.js"
import type { NetworkField, NetworkGuide, NetworkPeer, SetupReady } from "./network-guide.js"

export const NETWORK_PEER_RECOVERY =
  "Check both listeners, the address, port, invitation deadline and access to the local link file. Ask the other administrator whether they disconnected this node. If so, choose Disconnect node here before using a new invitation."

export function networkPeerState(peer: NetworkPeer) {
  const labels: Record<string, string> = {
    pending: "Awaiting verification",
    expired: "Expired",
    connected: "Connected",
    paused: "Remote paused",
    stale: "Last check overdue",
    retrying: "Retrying",
    unconfirmed: "Check required",
  }
  return Object.hasOwn(labels, peer.status) ? labels[peer.status]! : "Unknown"
}

export function networkPeerNotes(p: NetworkPeer, deadline: string, recovery: string) {
  if (p.status === "expired")
    return "Disconnect and create a new invitation. An expired connection cannot deliver messages."
  if (p.status === "pending")
    return (
      (p.direction === "invited" ? "The other administrator must accept the private file. " : "") +
      "Complete the first authenticated check by " +
      deadline +
      "."
    )
  if (p.status === "paused") return "This peer is reachable but has paused delivery."
  if (p.status === "connected") return "Review the channel membership on both nodes before sending."
  if (p.status === "retrying") return recovery
  return "Check this connection again before relying on delivery."
}

/** Report the current status after a pass. A pass may legitimately skip links in backoff. */
export function networkSyncReport(s: SetupReady) {
  const waiting = s.peers.filter((p) => p.status !== "connected" && p.status !== "paused").length
  const paused = s.peers.filter((p) => p.status === "paused").length
  const traffic = s.traffic
  if (!s.paused && !s.routing_issue && !waiting && !paused && traffic && !traffic.queued && !traffic.acknowledgements)
    return
  return {
    title: "Delivery needs attention",
    lines: [
      "The queue check finished. Some deliveries or connections may still be waiting.",
      ...(s.paused ? ["This node is paused."] : []),
      ...(s.routing_issue ? ["Check local storage and network settings."] : []),
      "Nodes awaiting a connection · " + waiting,
      "Remote nodes paused · " + paused,
      ...(traffic
        ? ["Queued messages · " + traffic.queued, "Pending acknowledgements · " + traffic.acknowledgements]
        : ["Queue totals unavailable."]),
      "Check each connection in Nodes and individual deliveries in History. Retry delays and rate limits still apply.",
    ],
  }
}

export function networkPeerGuide(action: string, s: SetupReady, target = ""): NetworkGuide | null {
  const other = s.peers.find((p) => p.id === target)
  const peer: NetworkField = {
    key: "peer",
    label: "Other node ID",
    value: "",
    example: "32 lowercase hexadecimal digits",
    help: "Verify the ID with the other administrator through a separate trusted channel.",
    localNode: s.node,
    exclude: s.peers.map((p) => p.id),
    excludeError:
      "This node already has a link here. Use Change remote address for a move. To use a new invitation, choose Disconnect node first.",
  }
  const endpoint: NetworkField[] = [
    {
      key: "host",
      label: "Other node IP address",
      value: other?.host ?? "",
      example: "192.0.2.12",
      help: "Enter an IPv4 or IPv6 address. Use 127.0.0.1 only for another listener on this computer.",
    },
    {
      key: "port",
      label: "Other node port",
      value: String(other?.port ?? s.port),
      help: "Use the listening port shown on the other node.",
    },
  ]
  const here = "This node · " + s.name + " (" + s.node + ")"
  const avoid = { host: s.host, port: s.port }
  if (action === "invite" || action === "accept") {
    const invite = action === "invite"
    // The full filename is reviewed when accepting. A file in the folder establishes no identity.
    const file: NetworkField = {
      key: "file",
      label: "Invitation filename",
      value: "",
      example: "invite-…json",
      help: "Use only the original filename. Place the private file in " + s.folder + " before accepting.",
    }
    if (!invite && s.staged.files.length && !s.staged.truncated && !s.staged.unavailable)
      file.options = [
        ["", "Choose an unverified file"],
        ...s.staged.files.map((name): [string, string] => [name, name]),
      ]
    return {
      method: invite ? "peers.invite" : "peers.accept",
      title: invite ? "Invite node" : "Accept invitation",
      submit: invite ? "Create invitation" : "Accept invitation",
      description: invite
        ? "Create a private connection file for one verified node. Deliver it privately and complete the first connection within 30 minutes."
        : "Check the sender’s ID and address independently. This saves the connection and allows authenticated checks with that node.",
      fields: [
        peer,
        ...endpoint,
        invite
          ? {
              key: "days",
              label: "Connection lifetime in days",
              value: "30",
              help: "Choose 1 to 365 days. The first connection still has a 30-minute deadline.",
            }
          : file,
      ],
      fixed: {},
      details: [here],
      avoid,
      caution:
        "The invitation contains private credentials. Never paste it into a prompt or a message. Channel access requires a separate grant on both nodes.",
    }
  }
  if (action === "sync" && s.owned && s.listening && !s.paused)
    return {
      method: "node.sync",
      title: "Check delivery queue",
      submit: "Run delivery pass",
      fixed: {},
      fields: [],
      details: [here],
      description:
        "Try due deliveries, acknowledgements and node checks now. Existing retry delays and rate limits still apply.",
    }
  if (!other) return null
  const fixed = { peer: other.id }
  const details = [here, "Other node · " + other.id, "Current address · " + other.host + " · port " + other.port]
  if (action === "revoke-peer") {
    const count = s.channels.reduce((n, c) => n + c.members.filter((m) => m.member.endsWith("@" + other.id)).length, 0)
    return {
      method: "peers.revoke",
      title: "Disconnect node",
      submit: "Revoke trust",
      fixed,
      fields: [],
      danger: true,
      details: [...details, "Channel memberships removed on this node · " + count],
      description:
        "Invalidate this link and remove its remote members. Cancel their pending deliveries and unfinished assignments here. Reconnecting requires a new invitation.",
      caution:
        "This cannot recall messages or stop work already received on the other node. Ask its administrator to revoke the connection there too.",
    }
  }
  if (other.status === "expired") return null
  if (action === "check-peer")
    return {
      method: "peers.check",
      title: "Check connection",
      submit: "Check now",
      fixed,
      fields: [],
      details,
      description:
        other.accept_by !== null
          ? "Contact this exact address. A successful authenticated exchange completes enrollment. No channel access is added."
          : "Contact this node over the encrypted link and check its identity, protocol version and clock.",
    }
  if (action === "edit-peer")
    return {
      method: "peers.configure",
      title: "Change remote address",
      submit: "Save address",
      fixed,
      details,
      fields: endpoint,
      avoid,
      description:
        "Keep the enrolled identity and existing permissions. Use the updated IP address and port for future connections.",
      caution: "Verify the new address with the other administrator before saving.",
    }
  return null
}

/** A successful operation has to identify what changed. A completed check may still be unreachable. */
export function networkPeerReceipt(method: string, data: Fields | undefined, s: SetupReady, p: Fields): boolean {
  if (!data || typeof data !== "object" || Array.isArray(data) || data.error != null || data.outcome != null)
    return false
  if (method === "node.sync") return data.synchronized === true
  if (method === "peers.check") {
    const peer = s.peers.find((v) => v.id === p.peer)
    if (
      !peer ||
      data.id !== p.peer ||
      data.host !== peer.host ||
      data.port !== peer.port ||
      data.expires !== peer.expires ||
      data.direction !== peer.direction
    )
      return false
    return data.reachable === true
      ? data.version === 1 &&
          data.accept_by === null &&
          (data.status === "connected" || data.status === "paused") &&
          (data.clock_offset_ms === null || Number.isSafeInteger(data.clock_offset_ms))
      : data.reachable === false && data.version === null && (data.status === "pending" || data.status === "retrying")
  }
  if (data.peer !== p.peer) return false
  if (method === "peers.revoke") return data.revoked === true
  if (method === "peers.configure") return data.host === p.host && data.port === p.port
  if (
    data.pending !== true ||
    typeof data.accept_by !== "number" ||
    !Number.isSafeInteger(data.accept_by) ||
    typeof data.expires !== "number" ||
    !Number.isSafeInteger(data.expires) ||
    data.accept_by >= data.expires
  )
    return false
  if (method === "peers.accept") return data.accepted === true && data.file === undefined
  return (
    method === "peers.invite" &&
    data.accepted === undefined &&
    typeof data.file === "string" &&
    data.file.startsWith(s.folder) &&
    /^[\\/]invite-[a-f0-9]{32}\.json$/.test(data.file.slice(s.folder.length))
  )
}

/** A connection may be changed in another console between a completed check and the redraw. */
export function currentPeerCheck(peer: NetworkPeer, data: Fields) {
  return (
    data.id === peer.id &&
    data.host === peer.host &&
    data.port === peer.port &&
    data.expires === peer.expires &&
    data.direction === peer.direction &&
    data.status === peer.status &&
    data.accept_by === peer.accept_by
  )
}
