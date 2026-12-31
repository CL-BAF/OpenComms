import { accessFor, eligible } from "./access.js"
import { Authority } from "./authority.js"
import { API_VERSION, NetworkError, PRIORITIES, requireThat, type Fields } from "./contract.js"
import { expireMessages, pending } from "./messages.js"
import { MAX_MESSAGES, nodeOf, linkValid, type Message, type Peer, type State } from "./model.js"
import { confirmEnrollment } from "./enrolment.js"
import { ack, delivery } from "./peer.js"
import { NetworkStore } from "./store.js"
import { exchange } from "./transport.js"
import { LinkBudget } from "./pacing.js"

export function delayFor(failures: number) {
  return Math.round(Math.min(60000, 1000 * 2 ** Math.min(6, Math.max(failures - 1, 0))) * (0.8 + Math.random() * 0.2))
}
export function offline(p: Peer, now: number) {
  p.failures = Math.min(10000, p.failures + 1)
  p.next_attempt = now + delayFor(p.failures)
}
export function connected(p: Peer, now: number, paused = false) {
  p.last_contact = now
  p.next_attempt = now + 30000
  p.failures = 0
  p.remote_paused = paused
}
const crossing = (m: Message, p: Peer) =>
  (m.status === "queued" && nodeOf(m.to) === p.id) || (m.ack_pending && nodeOf(m.from) === p.id)
interface Turn {
  last: number
  current: number
}
// A correction can leave future-dated rows which have never been tried. They still get
// turns, but spending the entire link budget on them cannot help a current sender.
const deferredDelivery = (m: Message, now: number) => !!m.retry_scope || m.created > now + 60000
function score(m: Message, turn: Turn | undefined, now: number) {
  if (m.ack_pending) return PRIORITIES.length * 2
  const retryTurn = (turn?.current ?? 0) >= 3
  return PRIORITIES.indexOf(m.priority) + (retryTurn === deferredDelivery(m, now) ? PRIORITIES.length : 0)
}
const mailbox = (m: Message) => (m.ack_pending ? m.from : m.to)
// Backoff never schedules a delay over one minute. A longer remaining delay after a
// restart means the system clock changed. Never apply this rule to a credential or TTL.
const retryHeld = (m: Message, now: number) => m.attempts > 0 && m.retry_at > now && m.retry_at - now <= 60000
const peerHeld = (p: Peer, now: number) => p.next_attempt > now && p.next_attempt - now <= (p.failures ? 60000 : 30000)
function due(s: State, p: Peer, now: number, turns: ReadonlyMap<string, Turn>) {
  if (p.accept_by !== null || p.expires <= now || (p.failures && peerHeld(p, now))) return
  const candidates = s.messages.filter((m) => m.expires > now && crossing(m, p))
  // The durable head retry holds the whole mailbox, including newly queued messages and after
  // a restart. Acknowledgements do not take up an inbox slot and can always make progress.
  const held = new Set(candidates.filter((m) => !m.ack_pending && !m.retry_scope && retryHeld(m, now)).map((m) => m.to))
  let selected: Message | undefined
  let oldest = Infinity
  let best = -1
  for (const m of candidates) {
    if (retryHeld(m, now) || (!m.ack_pending && (held.has(m.to) || !eligible(s, m.from, now)))) continue
    const turn = turns.get(mailbox(m))
    const last = turn?.last ?? 0
    const rank = score(m, turn, now)
    if (
      !selected ||
      last < oldest ||
      (last === oldest &&
        (rank > best ||
          (rank === best && deferredDelivery(m, now) && !m.ack_pending && m.attempts < selected.attempts)))
    ) {
      selected = m
      oldest = last
      best = rank
    }
  }
  return selected
}
function allowed(s: State, m: Message, now: number) {
  try {
    const src = accessFor(s, m.channel, m.from, !m.ack_pending)
    const dest = accessFor(s, m.channel, m.to)
    return (
      m.source === src.grant.id &&
      m.destination === dest.grant.id &&
      (m.ack_pending || (eligible(s, m.from, now) && eligible(s, m.to, now)))
    )
  } catch {
    return false
  }
}
const terminal = new Set(["denied", "invalid", "conflict", "expired", "not_found"])

/**
 * One job per peer per pass. The durable row, rather than an in-memory retry, owns outstanding work.
 * All responses are matched against the still-current listener, link and message under the writer lease.
 */
export class Router {
  private timer?: NodeJS.Timeout
  private running?: Promise<void>
  private readonly abort = new AbortController()
  private problem = false
  private lastRevision: string | null = null
  // Serve the least recently attempted recipient. Within a mailbox, give deferred
  // deliveries a turn after three current deliveries. Either lane can use all idle turns.
  private readonly turns = new Map<string, Turn>()
  private readonly budgets = new Map<string, LinkBudget>()
  private sequence = 0
  private wakeAt = 0
  private lastPassAt = 0
  constructor(
    private readonly store: NetworkStore,
    private readonly listener: string,
    private readonly authority: Authority,
    private readonly now: () => number,
    private readonly elapsed: () => number,
  ) {}
  get issue() {
    return this.problem
  }
  start() {
    this.timer = setInterval(() => {
      void this.sync().catch(() => {
        this.problem = true
      })
    }, 400)
    this.timer.unref()
  }
  async close() {
    if (this.timer) clearInterval(this.timer)
    this.abort.abort()
    await this.running?.catch(() => {})
  }
  sync() {
    if (!this.running)
      this.running = this.pass().finally(() => {
        this.running = undefined
      })
    return this.running
  }
  private async pass() {
    const now = this.now()
    const tick = this.elapsed()
    const revision = this.store.revision()
    if (
      !this.problem &&
      revision &&
      this.lastRevision === revision &&
      now >= this.lastPassAt &&
      now - this.lastPassAt < 30000 &&
      tick < this.wakeAt
    )
      return
    const state = this.store.snapshot()
    if (state.listener?.id !== this.listener || this.abort.signal.aborted) return
    this.problem = false
    this.lastRevision = revision
    this.lastPassAt = now
    this.wakeAt = tick + 30000
    const wakeFor = (deadline: number) => {
      this.wakeAt = Math.min(this.wakeAt, tick + (deadline - now))
    }
    if (state.paused) return
    if (this.turns.size > MAX_MESSAGES) {
      const live = new Set(state.messages.filter((m) => m.ack_pending || m.status === "queued").map(mailbox))
      for (const recipient of this.turns.keys()) if (!live.has(recipient)) this.turns.delete(recipient)
    }
    if (state.messages.some((m) => (pending(m) || m.ack_pending) && m.expires <= now)) {
      await this.store.transact((s) => {
        if (s.listener?.id === this.listener) expireMessages(s, now)
      })
    }
    for (const m of state.messages) {
      if (pending(m) || m.ack_pending) wakeFor(m.expires)
      if ((m.status === "queued" || m.ack_pending) && retryHeld(m, now)) wakeFor(m.retry_at)
    }
    for (const link of this.budgets.keys()) if (!state.peers.some((p) => p.link === link)) this.budgets.delete(link)
    const jobs = state.peers
      .filter((p) => {
        if (!linkValid(p, now)) return false
        const ready = this.budgets.get(p.link)?.readyAt() ?? 0
        if (ready > tick) {
          this.wakeAt = Math.min(this.wakeAt, ready)
          return false
        }
        if (!peerHeld(p, now)) return true
        wakeFor(p.next_attempt)
        return !!due(state, p, now, this.turns)
      })
      .sort((a, b) => a.next_attempt - b.next_attempt)
    const selected = jobs.slice(0, 8)
    if (jobs.length > selected.length) this.wakeAt = 0
    await Promise.all(
      selected.map(async (p) => {
        try {
          await this.route(p.id)
        } catch {
          this.problem = true
        }
      }),
    )
  }
  private async route(node: string) {
    const s = this.store.snapshot()
    const peer = s.peers.find((p) => p.id === node)
    const now = this.now()
    if (this.abort.signal.aborted || s.paused || s.listener?.id !== this.listener || !peer || !linkValid(peer, now))
      return
    const m = due(s, peer, now, this.turns)
    if (!m && peerHeld(peer, now)) return
    if (m) {
      const box = mailbox(m)
      const current = this.turns.get(box)?.current ?? 0
      this.turns.set(box, {
        last: ++this.sequence,
        current: m.ack_pending ? current : deferredDelivery(m, now) ? 0 : Math.min(3, current + 1),
      })
    }
    const confirm = m?.ack_pending === true
    const method = !m ? "peer.ping" : confirm ? "peer.ack" : "peer.deliver"
    const params = !m ? {} : confirm ? ack(m) : delivery(m)
    let result: Fields | undefined, code: NetworkError["code"] | undefined
    let attempted = false
    const tick = this.elapsed()
    try {
      if (m) requireThat(allowed(s, m, now), "denied", "Route is no longer authorized.")
      const endpoint = this.authority.outgoing(s, peer, now)
      attempted = true
      const reply = await exchange(endpoint, method, params, { timeoutMs: 5000, signal: this.abort.signal })
      if (!m)
        requireThat(
          reply.node === node && reply.version === API_VERSION && typeof reply.paused === "boolean",
          "incompatible",
          "Incompatible peer.",
        )
      else
        requireThat(
          reply.id === m.id && (reply.status === "acknowledged" || (!confirm && reply.status === "accepted")),
          "uncertain",
          "No matching receipt.",
        )
      result = reply
    } catch (e) {
      code = e instanceof NetworkError ? e.code : "unavailable"
    }
    if (this.abort.signal.aborted) return
    if (attempted) {
      const budget = this.budgets.get(peer.link) ?? new LinkBudget()
      budget.record(tick, result?.requests_per_minute)
      this.budgets.set(peer.link, budget)
    }
    await this.store.transact((state) => {
      const p = state.peers.find((n) => n.id === node)
      if (
        !p ||
        p.link !== peer.link ||
        p.host !== peer.host ||
        p.port !== peer.port ||
        state.listener?.id !== this.listener
      )
        return
      const at = this.now()
      if (!linkValid(p, at)) return
      const permanent = !!code && terminal.has(code)
      // An authenticated storage refusal can be specific to one ID. The link and the
      // rest of the destination mailbox remain usable. Local credential failures differ.
      const skew = attempted && method === "peer.deliver" && code === "clock_skew"
      const deferred = skew || (attempted && code === "storage")
      if (result) {
        if (!m) confirmEnrollment(state, p, at)
        connected(p, at, result.paused === true)
      } else if ((code === "capacity" || deferred) && m) connected(p, at)
      else if (!permanent || !m) {
        offline(p, at)
        if (code === "paused") p.remote_paused = true
        if (code === "limited") p.next_attempt = at + 60000
      }
      if (!m) return
      const row = state.messages.find((x) => x.id === m.id)
      if (
        !row ||
        !crossing(row, p) ||
        row.ack_pending !== confirm ||
        row.destination !== m.destination ||
        row.source !== m.source
      )
        return
      row.attempts++
      delete row.retry_scope
      if (row.expires <= at) {
        row.ack_pending = false
        if (pending(row)) row.status = "expired"
      } else if (result) {
        if (confirm) row.ack_pending = false
        else row.status = result.status === "acknowledged" ? "acknowledged" : "accepted"
      } else if (permanent) {
        if (confirm) row.ack_pending = false
        else row.status = "refused"
      } else {
        if (deferred) row.retry_scope = skew ? "clock" : "delivery"
        row.retry_at = code === "capacity" || deferred ? at + delayFor(row.attempts) : p.next_attempt
      }
    })
  }
}
