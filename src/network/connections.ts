import { processIsGone } from "../core/project-lock.js"
import { createServer } from "node:net"
import { networkInterfaces } from "node:os"
import { isDeepStrictEqual } from "node:util"
import { checkPolicy, checkProbePolicy, accessFor } from "./access.js"
import { agentAction } from "./agent.js"
import { Authority, authorize } from "./authority.js"
import { API_VERSION, NetworkError, requireThat, type Fields } from "./contract.js"
import { currentPeer, peerView, confirmEnrollment } from "./enrolment.js"
import { logChange, newId, nodeOf, time, type Peer, type State } from "./model.js"
import { Router, connected, offline } from "./router.js"
import { peerAction, discovered, type Discovery } from "./peer.js"
import { NetworkStore } from "./store.js"
import { exchange, SecureListener, type Identity, type Endpoint } from "./transport.js"
import { taskRoute, taskReply, type TaskRoute } from "./task-route.js"

export function hasOwner(s: State) {
  return !!s.listener && !processIsGone(s.listener.pid)
}

/** Only corroborate an OS address-unavailable error. An incomplete interface read never proves absence. */
function missingAddress(host: string) {
  try {
    const addresses = Object.values(networkInterfaces()).flatMap((entries) => entries ?? [])
    const canonical = (ip: string) => (ip.includes(":") ? new URL("http://[" + ip.split("%")[0] + "]/").hostname : ip)
    return addresses.length > 0 && addresses.every((row) => canonical(row.address) !== canonical(host))
  } catch {
    return false
  }
}

/** The owner of the listening socket can close it. A second console cannot take over a running process. */
export class Connections {
  private channel?: { id: string; server: SecureListener; router: Router }
  private readonly rates = new Map<string, { start: number; count: number }>()
  private readonly requests = new Set<AbortController>()
  private opening?: Promise<unknown>
  private closing?: Promise<void>
  private readonly authority: Authority
  constructor(
    private readonly store: NetworkStore,
    private readonly now: () => number,
    private readonly automatic: boolean,
    private readonly elapsed: () => number,
  ) {
    this.authority = new Authority(store.dir)
  }
  view(s: State, now: number) {
    const owned = !!this.channel && s.listener?.id === this.channel.id
    const delayed = new Map<string, number>()
    for (const m of s.messages) {
      if (m.status !== "queued" || m.retry_scope !== "clock") continue
      const to = nodeOf(m.to)
      delayed.set(to, (delayed.get(to) ?? 0) + 1)
    }
    return {
      listening: owned && !!this.channel?.server.active,
      external: !owned && hasOwner(s),
      recovery_id: !owned && s.listener ? s.listener.id : null,
      owned,
      routing_issue: !!this.channel?.router.issue,
      started: s.listener?.started ?? null,
      peers: s.peers.map((p) => ({ ...peerView(p, now), clock_delayed: delayed.get(p.id) ?? 0 })),
    }
  }

  private account(principal: Identity, limit: number, now: number) {
    const key = principal.role + "/" + principal.subject
    for (const [name, bucket] of this.rates)
      if (now >= bucket.start + 60000 || now < bucket.start) this.rates.delete(name)
    const bucket = this.rates.get(key) ?? { start: now, count: 0 }
    requireThat(bucket.count < limit, "limited", "Identity rate exhausted.")
    bucket.count++
    this.rates.set(key, bucket)
  }
  private async call(listener: string, principal: Identity, method: string, params: Fields): Promise<Fields> {
    const result = await this.store.transact((s) => {
      const now = this.now()
      requireThat(s.listener?.id === listener && this.channel?.id === listener, "unavailable", "Listener has stopped.")
      authorize(s, principal, now)
      this.account(principal, s.limits.rate, this.elapsed())
      if (principal.role === "agent") {
        const route = taskRoute(s, principal.subject, method, params, now)
        if (route) {
          const peer = currentPeer(s, nodeOf(route.request.master), now)
          return { route, endpoint: this.authority.outgoing(s, peer, now) }
        }
        return { local: agentAction(s, principal.selector, method, params, now) }
      }
      const local = peerAction(s, principal.subject, method, params, now)
      if (method === "peer.ping" || method === "peer.deliver" || method === "peer.ack")
        local.requests_per_minute = s.limits.rate
      return { local }
    })
    if (result.route) return this.remoteTask(listener, principal, result.route, result.endpoint)
    if (principal.role !== "agent" || method !== "agents.discover") return result.local
    return this.remotePresence(listener, principal, String(result.local.channel), params.details === true)
  }

  private async remoteTask(listener: string, principal: Identity, route: TaskRoute, endpoint: Endpoint) {
    const controller = new AbortController()
    this.requests.add(controller)
    try {
      const response = await exchange(endpoint, "peer.tasks", route.request, {
        timeoutMs: 5000,
        signal: controller.signal,
      })
      const view = taskReply(route, response)
      try {
        return await this.store.transact((s) => {
          const now = this.now()
          authorize(s, principal, now)
          const current = taskRoute(s, principal.subject, route.request.method, route.request.params, now)
          requireThat(
            this.channel?.id === listener && s.listener?.id === listener && isDeepStrictEqual(route, current),
            "denied",
            "Task permissions changed.",
          )
          connected(currentPeer(s, endpoint.node, now), now, false)
          return view
        })
      } catch (e) {
        if (route.request.method === "tasks.report")
          throw new NetworkError("uncertain", "Local access changed after reporting. Check the saved task.")
        throw e
      }
    } finally {
      this.requests.delete(controller)
    }
  }

  private async remotePresence(listener: string, principal: Identity, channel: string, details: boolean) {
    const state = this.store.snapshot()
    authorize(state, principal, this.now())
    requireThat(
      this.channel?.id === listener && state.listener?.id === listener && !state.paused,
      "paused",
      "Discovery has stopped.",
    )
    const { grant, channel: room } = accessFor(state, channel, principal.subject)
    const found = new Map<string, { row: Discovery; grant: string; peer: Peer }>()
    const controller = new AbortController()
    this.requests.add(controller)
    try {
      await Promise.all(
        state.peers.map(async (p) => {
          const selected = room.grants.filter((g) => nodeOf(g.member) === p.id)
          if (!selected.length || p.accept_by !== null || p.expires <= this.now()) return
          const members = selected.map((g) => g.member)
          try {
            const endpoint = this.authority.outgoing(state, p, this.now())
            const response = await exchange(
              endpoint,
              "peer.discover",
              { requester: principal.subject, channel, members },
              { timeoutMs: 2500, signal: controller.signal },
            )
            if (!discovered(response, members)) return
            for (const row of response.agents) {
              const member = selected.find((g) => g.member === row.address)
              if (member) found.set(row.address, { row, grant: member.id, peer: p })
            }
          } catch {
            // Unreachable nodes reveal no data. Local presence remains available.
          }
        }),
      )
    } finally {
      this.requests.delete(controller)
    }
    return this.store.transact((s) => {
      const now = this.now()
      authorize(s, principal, now)
      const current = accessFor(s, channel, principal.subject)
      requireThat(
        s.listener?.id === listener && this.channel?.id === listener && grant.id === current.grant.id,
        "denied",
        "Membership changed.",
      )
      const latest = agentAction(s, principal.selector, "agents.discover", { channel, details }, now)
      for (const entry of latest.agents as Fields[]) {
        const remote = found.get(String(entry.address))
        if (
          !remote ||
          !current.channel.grants.some((g) => g.id === remote.grant && g.member === entry.address) ||
          !s.peers.some(
            (p) =>
              p.link === remote.peer.link &&
              p.id === remote.peer.id &&
              p.host === remote.peer.host &&
              p.port === remote.peer.port &&
              p.accept_by === null &&
              p.expires > now,
          )
        )
          continue
        if (details) entry.observed = true
        entry.presence = remote.row.presence
        entry.capabilities = remote.row.capabilities
      }
      return latest
    })
  }
  async sync(expected?: string) {
    checkPolicy(this.store.snapshot(), expected)
    requireThat(this.channel, "conflict", "Start this listener first.")
    await this.channel.router.sync()
    requireThat(this.channel && !this.channel.router.issue, "unavailable", "Could not finish queue synchronization.")
    return { synchronized: true }
  }

  /** Keep close() joined to a pending bind, including recovery's temporary reservation. */
  private async trackOpening<T>(work: Promise<T>) {
    this.opening = work
    try {
      return await work
    } finally {
      this.opening = undefined
    }
  }

  /** Process IDs can be reused. Check the exact configured endpoint while updating its ownership record. */
  async recover(id: string, expected?: string) {
    requireThat(
      !this.opening && !this.closing && !this.channel,
      "conflict",
      "Stop this console's active listener normally.",
    )
    return this.trackOpening(this.reserve(id, expected))
  }
  private async reserve(id: string, expected?: string) {
    const reservation = createServer({ pauseOnConnect: true }, (socket) => socket.destroy())
    let missing = false
    try {
      const status = await this.store.lockedSnapshot()
      checkPolicy(status, expected)
      requireThat(status.listener?.id === id, "conflict", "The ownership record changed. Refresh before recovery.")
      await new Promise<void>((resolve, reject) => {
        reservation.once("error", (error: NodeJS.ErrnoException) => {
          if (error.code === "EADDRNOTAVAIL" && missingAddress(status.host)) {
            missing = true
            resolve()
          } else
            reject(
              new NetworkError("conflict", "The configured endpoint is occupied or unavailable. Nothing was reset."),
            )
        })
        reservation.listen({ host: status.host, port: status.port, exclusive: true }, resolve)
      })
      await this.store.transact((s) => {
        checkPolicy(s, expected)
        requireThat(
          s.listener?.id === id && s.host === status.host && s.port === status.port,
          "conflict",
          "Listener changed during recovery.",
        )
        requireThat(!missing || missingAddress(s.host), "conflict", "The interface changed. Check the endpoint again.")
        s.listener = null
        logChange(
          s,
          this.now(),
          "node.recover",
          missing
            ? "Cleared a stale listener for a missing local address " + s.host
            : "Cleared a stale listener after reserving its exact endpoint",
        )
      })
      return { recovered: true, listening: false, address_missing: missing }
    } finally {
      if (reservation.listening) await new Promise<void>((resolve) => reservation.close(() => resolve()))
    }
  }
  async start(expected?: string) {
    requireThat(!this.opening && !this.closing && !this.channel, "conflict", "Listener is already running or changing.")
    return this.trackOpening(this.listen(expected))
  }
  private async listen(expected?: string) {
    let server: SecureListener | undefined
    try {
      const initial = await this.store.lockedSnapshot()
      checkPolicy(initial, expected)
      requireThat(!hasOwner(initial), "conflict", "The node is already running in another process.")
      const listener = newId()
      // A complete history read belongs only to a new file version. Unknown selectors do not force
      // the listener to deserialize the same profile once per attempted handshake.
      let cached: { version: string; at: number; index: State } | undefined
      server = new SecureListener(
        (selector) => {
          if (this.channel?.id !== listener) return null
          const version = this.store.revision()
          if (!version) return null
          const at = this.elapsed()
          if (!cached || cached.version !== version || at < cached.at || at - cached.at > 30000) {
            const s = this.store.snapshot()
            if (s.listener?.id !== listener || this.store.revision() !== version) return null
            cached = {
              version,
              at,
              index: { ...s, channels: [], messages: [], receipts: [], archives: [], audit: [], tasks: [] },
            }
          }
          return this.authority.incoming(cached.index, selector, this.now())
        },
        (identity, method, params) => this.call(listener, identity, method, params),
      )
      await server.listen(initial.host, initial.port)
      await this.store.transact((s) => {
        checkPolicy(s, expected)
        requireThat(
          !hasOwner(s) && s.id === initial.id && s.host === initial.host && s.port === initial.port,
          "conflict",
          "Another listener or configuration is active.",
        )
        s.listener = { id: listener, pid: process.pid, started: this.now() }
        logChange(s, this.now(), "node.start", s.host + " " + s.port)
      })
      const router = new Router(this.store, listener, this.authority, this.now, this.elapsed)
      this.channel = { id: listener, server, router }
      if (this.automatic) router.start()
      return { node: initial.id, listening: true, host: initial.host, port: initial.port }
    } catch (e) {
      await server?.close()
      throw e
    }
  }
  async stop(expected?: string) {
    requireThat(!this.opening && !this.closing, "conflict", "Listener is changing.")
    requireThat(this.channel, "conflict", "Stop the listener from the process that started it.")
    if (expected !== undefined) checkPolicy(this.store.snapshot(), expected)
    await this.close()
    return { listening: false }
  }
  close(): Promise<void> {
    return (this.closing ??= this.drain().finally(() => {
      this.closing = undefined
    }))
  }
  private async drain() {
    // The initiating caller gets any bind error. All closers share the actual shutdown result.
    if (this.opening) await this.opening.catch(() => {})
    const channel = this.channel
    if (!channel) return
    this.channel = undefined
    for (const request of this.requests) request.abort()
    await Promise.all([channel.server.close(), channel.router.close()])
    this.authority.clear()
    await this.store.transact((s) => {
      if (s.listener?.id !== channel.id) return
      s.listener = null
      logChange(s, this.now(), "node.stop", s.name)
    })
  }

  async checkPeer(node: string, expected?: string) {
    const before = await this.store.lockedSnapshot()
    checkProbePolicy(before, expected)
    const peer = currentPeer(before, node, this.now())
    let response: Fields | undefined
    try {
      const endpoint = this.authority.outgoing(before, peer, this.now())
      const reply = await exchange(endpoint, "peer.ping", {})
      requireThat(
        reply.node === node && reply.version === API_VERSION && typeof reply.paused === "boolean",
        "incompatible",
        "Unexpected node reply.",
      )
      response = reply
    } catch (e) {
      if (!(e instanceof NetworkError)) throw e
    }
    return this.store.transact((s) => {
      const now = this.now()
      const p = currentPeer(s, node, now)
      requireThat(
        p.link === peer.link && p.host === peer.host && p.port === peer.port,
        "conflict",
        "Connection changed during check.",
      )
      if (response) {
        confirmEnrollment(s, p, now)
        connected(p, now, response.paused === true)
      } else offline(p, now)
      // Diagnostic only. A remote clock must never determine local eligibility, pacing or expiry.
      const offset = time(response?.time) ? response.time - now : null
      return {
        ...peerView(p, now),
        reachable: !!response,
        version: response ? API_VERSION : null,
        clock_offset_ms: offset,
      }
    })
  }
}
