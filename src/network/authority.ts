import { basename, join } from "node:path"
import { documentRevision } from "../core/atomic-file.js"
import { PrivateFileChecks } from "../service/state.js"
import { agentBySelector } from "./access.js"
import { NetworkError, requireThat } from "./contract.js"
import { currentPeer, linkFile, peerKeys } from "./enrolment.js"
import { linkValid, localAddress, type Peer, type State } from "./model.js"
import { fileName, readAgentFile } from "./private.js"
import type { Endpoint, Identity, Key } from "./transport.js"

/** A cache of inspected file versions only. A current state grant is required on every connection and operation. */
export class Authority {
  private readonly cache = new Map<string, { at: number; revision: string; name: string; data: Key }>()
  // A refusal or incomplete inspection invalidates every key loaded from
  // the affected file, including both directions of a peer link.
  private readonly checks = new PrivateFileChecks((name) => {
    for (const [selector, entry] of this.cache) if (entry.name === name) this.cache.delete(selector)
  })
  constructor(private readonly dir: string) {}
  clear() {
    this.checks.clear()
    this.cache.clear()
  }
  private key(selector: string, file: string, read: () => Key, adjacent: () => string[]) {
    try {
      const revision = documentRevision(file, 4096, true)
      requireThat(revision, "denied", "Credential is unavailable.")
      const cached = this.cache.get(selector)
      const at = performance.now()
      if (cached && cached.revision === revision && cached.at <= at && at - cached.at < 30000) return cached.data
      const name = basename(file)
      const checked = this.checks.prepare(this.dir, name, adjacent)
      const data = read()
      requireThat(
        data.selector === selector && revision === documentRevision(file, 4096, true),
        "denied",
        "Credential changed during inspection.",
      )
      if (this.cache.size >= 256) this.cache.clear()
      this.cache.set(selector, { revision, at: Math.min(at, checked), name, data })
      return data
    } catch (error) {
      if (error instanceof NetworkError) throw error
      // Both revision reads and the permission check can fail before a key is usable.
      // Treat these as credential refusals so the router cannot retry them as outages.
      throw new NetworkError(
        "denied",
        "Cannot verify a private credential or peer link. Check the file, owner and access permissions.",
      )
    }
  }
  private links(s: State, now: number) {
    return s.peers.filter((p) => linkValid(p, now)).map((p) => basename(linkFile(this.dir, p.link)))
  }
  incoming(s: State, selector: string, now: number): Key {
    const p = s.peers.find((p) => p.incoming === selector)
    if (p) {
      currentPeer(s, p.id, now)
      return this.key(
        selector,
        linkFile(this.dir, p.link),
        () => ({
          ...peerKeys(this.dir, s.id, p).incoming,
          role: "peer",
          node: s.id,
          subject: p.id,
        }),
        () => this.links(s, now),
      )
    }
    const agent = agentBySelector(s, selector, now)
    const file = join(this.dir, fileName(selector))
    return this.key(
      selector,
      file,
      () => {
        const c = readAgentFile(file)
        requireThat(
          c.node === s.id && c.agent === localAddress(s.id, agent.name) && agent.credential?.expires === c.expires,
          "denied",
          "The agent file belongs to another registration.",
        )
        return { selector, key: c.key, role: "agent", node: s.id, subject: c.agent }
      },
      () =>
        s.agents.flatMap((a) => (a.credential && a.credential.expires > now ? [fileName(a.credential.selector)] : [])),
    )
  }
  outgoing(s: State, p: Peer, now: number): Endpoint {
    const current = currentPeer(s, p.id, now)
    requireThat(current.link === p.link, "denied", "Peer changed during connection.")
    const key = this.key(
      current.outgoing,
      linkFile(this.dir, current.link),
      () => ({
        ...peerKeys(this.dir, s.id, current).outgoing,
        role: "peer",
        node: current.id,
        subject: s.id,
      }),
      () => this.links(s, now),
    )
    return { ...key, host: current.host, port: current.port }
  }
}

export function authorize(s: State, binding: Identity, now: number) {
  requireThat(s.id === binding.node, "denied", "Different node.")
  if (binding.role === "peer") {
    requireThat(currentPeer(s, binding.subject, now).incoming === binding.selector, "denied", "Peer link revoked.")
  } else {
    const agent = agentBySelector(s, binding.selector, now)
    requireThat(localAddress(s.id, agent.name) === binding.subject, "denied", "Agent registration changed.")
  }
}
