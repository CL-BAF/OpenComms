import { opendirSync } from "node:fs"
import { join } from "node:path"
import { withdraw } from "./access.js"
import { day, INVITATION, NetworkError, requireThat, type Fields, type Operation } from "./contract.js"
import {
  host,
  id,
  linkValid,
  logChange,
  MAX_PEERS,
  newId,
  newKey,
  nodeOf,
  shape,
  time,
  type Checked,
  type Peer,
  type State,
} from "./model.js"
import { createProtected, readProtected, secret } from "./private.js"

const keyPair = shape({ selector: id, key: secret })
export const invitation = shape({
  protocol: (v): v is "opencomms.peering.v1" => v === "opencomms.peering.v1",
  link: id,
  issuer: id,
  recipient: id,
  created: time,
  accept_by: time,
  expires: time,
  forward: keyPair,
  reverse: keyPair,
})
export type Invitation = Checked<typeof invitation>
export const linkFile = (dir: string, link: string) => join(dir, "link-" + link + ".json")
const newDirection = () => ({ selector: newId(), key: newKey() })

function checkedFile(file: string): Invitation {
  try {
    const data = readProtected(file)
    requireThat(
      invitation(data) &&
        data.issuer !== data.recipient &&
        data.forward.key !== data.reverse.key &&
        data.forward.selector !== data.reverse.selector &&
        data.created < data.accept_by &&
        data.accept_by <= data.created + 30 * 60000 &&
        data.expires > data.accept_by &&
        data.expires <= data.created + 365 * day,
      "denied",
      "Invalid invitation.",
    )
    return data
  } catch {
    throw new NetworkError(
      "denied",
      "Cannot verify the private invitation or link. Check its contents, location and permissions.",
    )
  }
}
export function readInvitation(dir: string, file: string) {
  requireThat(INVITATION.test(file), "invalid", "Only an invitation filename is accepted.")
  const data = checkedFile(join(dir, file))
  requireThat(file === "invite-" + data.link + ".json", "denied", "Invitation identity mismatch.")
  return data
}

/** A bounded list of filenames for the local operator. Never open, follow, validate or
 * trust a candidate during discovery. Only explicit acceptance reads the selected file. */
export function stagedInvitations(s: State, dir: string) {
  const consumed = new Set(s.invitations)
  const files: string[] = []
  try {
    const folder = opendirSync(dir)
    try {
      for (let i = 0; i < 8192; i++) {
        const entry = folder.readSync()
        if (!entry) return { files: files.sort(), truncated: false, unavailable: false }
        if (
          !INVITATION.test(entry.name) ||
          !entry.isFile() ||
          entry.isSymbolicLink() ||
          consumed.has(entry.name.slice(7, -5))
        )
          continue
        if (files.length === MAX_PEERS) break
        files.push(entry.name)
      }
      return { files: files.sort(), truncated: true, unavailable: false }
    } finally {
      folder.closeSync()
    }
  } catch {
    return { files: [], truncated: false, unavailable: true }
  }
}

export function peerKeys(dir: string, node: string, p: Peer) {
  const data = checkedFile(linkFile(dir, p.link))
  const own = data.issuer === node
  const incoming = own ? data.reverse : data.forward
  const outgoing = own ? data.forward : data.reverse
  requireThat(
    data.link === p.link &&
      data.expires === p.expires &&
      (p.accept_by === null || data.accept_by === p.accept_by) &&
      (own ? data.recipient === p.id : data.recipient === node && data.issuer === p.id) &&
      p.incoming === incoming.selector &&
      p.outgoing === outgoing.selector,
    "denied",
    "Link identity mismatch.",
  )
  return { incoming, outgoing }
}

export function currentPeer(s: State, peer: string, now: number) {
  const p = s.peers.find((n) => n.id === peer)
  requireThat(p, "denied", "Node is not enrolled.")
  requireThat(linkValid(p, now), "expired", "Invitation or peer credential expired. Revoke it and enroll a fresh link.")
  return p
}

/** Only an authenticated peer.ping exchange completes enrollment. Changing the address never extends it. */
export function confirmEnrollment(s: State, p: Peer, now: number) {
  if (p.accept_by === null) return
  requireThat(linkValid(p, now), "expired", "The enrollment window closed.")
  p.accept_by = null
  logChange(s, now, "peers.confirm", p.id + " first authenticated contact")
}

type PeerChange = Operation<"peers.invite" | "peers.accept" | "peers.configure" | "peers.revoke">
export function changePeer(s: State, dir: string, op: PeerChange, now: number, imported?: Invitation): Fields {
  const node = op.params.peer
  requireThat(node !== s.id, "denied", "A node cannot enroll itself.")
  const existing = s.peers.find((p) => p.id === node)
  if (op.method === "peers.revoke") {
    requireThat(existing, "not_found", "Node is not enrolled.")
    for (const c of s.channels) for (const g of c.grants) if (nodeOf(g.member) === node) withdraw(s, c, g.member, now)
    s.peers = s.peers.filter((p) => p.id !== node)
    logChange(s, now, op.method, node + " and all memberships")
    return { revoked: true, peer: node }
  }
  const { host: ip, port } = op.params
  const canonical = (value: string) => (value.includes(":") ? new URL("http://[" + value + "]/").hostname : value)
  requireThat(
    host(ip) && !(canonical(s.host) === canonical(ip) && s.port === port),
    "invalid",
    "Choose a different, specific peer IP and port.",
  )
  if (op.method === "peers.configure") {
    const p = currentPeer(s, node, now)
    Object.assign(p, { host: ip, port, last_contact: 0, next_attempt: 0, failures: 0 })
    logChange(s, now, op.method, node + " " + ip + " " + port)
    return { peer: node, host: ip, port }
  }
  requireThat(!existing, "conflict", "A link already exists. Revoke it before re-enrollment.")
  requireThat(s.peers.length < MAX_PEERS && s.invitations.length < 4096, "capacity", "Peer enrollment limit reached.")
  const data: Invitation | undefined =
    op.method === "peers.invite"
      ? {
          protocol: "opencomms.peering.v1",
          link: newId(),
          issuer: s.id,
          recipient: node,
          created: now,
          accept_by: now + 30 * 60000,
          expires: now + (op.params.days ?? 30) * day,
          forward: newDirection(),
          reverse: newDirection(),
        }
      : imported
  requireThat(
    data && (op.method === "peers.invite" || (data.issuer === node && data.recipient === s.id)),
    "denied",
    "The invitation does not name this exact pair of nodes.",
  )
  requireThat(
    data.created <= now + 60000 && data.accept_by > now,
    "expired",
    "Invitation expired or clocks differ. Create a fresh invitation.",
  )
  requireThat(!s.invitations.includes(data.link), "conflict", "This invitation has already been used.")
  const own = data.issuer === s.id
  const file = join(dir, "invite-" + data.link + ".json")
  createProtected(linkFile(dir, data.link), data)
  if (own) createProtected(file, data)
  s.invitations.push(data.link)
  s.peers.push({
    id: node,
    direction: own ? "invited" : "accepted",
    host: ip,
    port,
    link: data.link,
    accept_by: data.accept_by,
    expires: data.expires,
    incoming: own ? data.reverse.selector : data.forward.selector,
    outgoing: own ? data.forward.selector : data.reverse.selector,
    last_contact: 0,
    next_attempt: 0,
    failures: 0,
    remote_paused: false,
  })
  logChange(s, now, op.method, node + " " + ip + " " + port + " until " + data.expires)
  return {
    peer: node,
    expires: data.expires,
    accept_by: data.accept_by,
    pending: true,
    ...(own ? { file } : { accepted: true }),
  }
}

export function peerView(p: Peer, now: number) {
  const reachable = p.last_contact > 0 && now >= p.last_contact && now - p.last_contact <= 90000 && p.failures === 0
  const status = !linkValid(p, now)
    ? "expired"
    : p.accept_by !== null
      ? "pending"
      : reachable
        ? p.remote_paused
          ? "paused"
          : "connected"
        : p.failures
          ? "retrying"
          : p.last_contact
            ? "stale"
            : "unconfirmed"
  return {
    id: p.id,
    direction: p.direction ?? null,
    invitation_file: p.direction === "invited" && status === "pending" ? "invite-" + p.link + ".json" : null,
    host: p.host,
    port: p.port,
    expires: p.expires,
    accept_by: p.accept_by,
    last_contact: p.last_contact || null,
    failures: p.failures,
    next_attempt: p.next_attempt || null,
    status,
  }
}
