/** Public, provider-free agent SDK. Operator operations have a separate, local-only entry point. */
import { setTimeout as delay } from "node:timers/promises"
import {
  isAgentMethod,
  MAX_RECIPIENT_QUEUE,
  NetworkError,
  PRIORITIES,
  record,
  requireThat,
  validate,
  type AgentMethod,
  type ParametersFor,
  type Priority,
} from "./network/contract.js"
import { host, port, MAX_MESSAGES, newId } from "./network/model.js"
import { readAgentFile } from "./network/private.js"
import { checkedReply, type NetworkMessage, type ResponseFor } from "./network/responses.js"
import { agentEndpoint, exchange, type Endpoint } from "./network/transport.js"

export {
  AGENT_METHODS,
  API_VERSION,
  DEFAULT_PORT,
  MAX_TEXT,
  NetworkError,
  NOTIFICATIONS,
  PRIORITIES,
  PROTOCOL_NAME,
  isAgentMethod,
  schema,
  type AgentMethod,
  type Fields,
  type Notifications,
  type ParametersFor,
  type Priority,
} from "./network/contract.js"
export type { NetworkMessage, NetworkTask, ResponseFor } from "./network/responses.js"
export * from "./integrations/network-adapter.js"

/** Use one operation ID per logical send or delegation. Keep the same ID and arguments across retries. */
export const operationId = (): string => newId()

export interface ClientOptions {
  /** Absolute path to an owner-protected agent credential. Do not pass the key itself. */
  credential: string
  /** Optional routing override. The node, agent and credential are still pinned to the file. */
  endpoint?: { host: string; port: number }
  timeoutMs?: number
}
export interface CallOptions {
  signal?: AbortSignal
  timeoutMs?: number
}
export interface WatchOptions {
  channel?: string
  /** By default, filter according to each subscription's notification threshold. */
  alerts?: boolean
  intervalMs?: number
  signal?: AbortSignal
  /** Opt in to refreshing this identity's presence while watching. */
  presence?: "ready" | "busy"
  connection?: (
    event: { state: "connected" } | { state: "retrying"; code: NetworkError["code"]; delayMs: number },
  ) => void
}
type Request<M extends AgentMethod> =
  {} extends ParametersFor<M>
    ? [params?: ParametersFor<M>, options?: CallOptions]
    : [params: ParametersFor<M>, options?: CallOptions]

export class OpenCommsClient {
  readonly agent: string
  readonly node: string
  readonly expires: number
  #endpoint?: Endpoint
  readonly #closed = new AbortController()
  readonly #timeout: number
  constructor(options: ClientOptions) {
    requireThat(
      record(options) && typeof options.credential === "string",
      "invalid",
      "Choose an agent credential file.",
    )
    const { credential, endpoint, timeoutMs = 10000 } = options
    requireThat(!endpoint || (host(endpoint.host) && port(endpoint.port)), "invalid", "Check the endpoint IP and port.")
    requireThat(
      Number.isSafeInteger(timeoutMs) && timeoutMs >= 50 && timeoutMs <= 60000,
      "invalid",
      "Use a timeout from 50 to 60000 milliseconds.",
    )
    const file = readAgentFile(credential)
    this.#endpoint = agentEndpoint(file)
    if (endpoint) {
      this.#endpoint.host = endpoint.host
      this.#endpoint.port = endpoint.port
    }
    this.#timeout = timeoutMs
    this.agent = file.agent
    this.node = file.node
    this.expires = file.expires
  }
  /** One authenticated request. No automatic replay of writes. */
  async call<M extends AgentMethod>(method: M, ...[input, options = {}]: Request<M>): Promise<ResponseFor<M>> {
    requireThat(isAgentMethod(method), "denied", "Unknown agent method.")
    requireThat(input === undefined || record(input), "invalid", "Expected a parameter object.")
    const params = { ...input }
    validate(method, params)
    const endpoint = this.#endpoint
    requireThat(endpoint, "unavailable", "The client is closed.")
    requireThat(this.expires > Date.now(), "expired", "Request a new credential from the operator.")
    const signal = options.signal ? AbortSignal.any([this.#closed.signal, options.signal]) : this.#closed.signal
    const result = await exchange(endpoint, method, params, { timeoutMs: options.timeoutMs ?? this.#timeout, signal })
    return checkedReply(method, params, result, endpoint.subject, endpoint.node)
  }
  /**
   * Poll all unread pages, yielding each matching ID once during this watch. A new watch sees
   * unacknowledged messages again. Reconnect on a transient interruption. Never acknowledge automatically.
   */
  async *watch(options: WatchOptions = {}): AsyncGenerator<NetworkMessage, void, void> {
    const { intervalMs = 3000, channel, alerts = true, presence, connection } = options
    requireThat(
      Number.isSafeInteger(intervalMs) && intervalMs >= 250 && intervalMs <= 60000,
      "invalid",
      "Choose an interval from 250 to 60000 milliseconds.",
    )
    const signal = options.signal ? AbortSignal.any([this.#closed.signal, options.signal]) : this.#closed.signal
    const seen = new Map<string, Priority>()
    const active = new Map<string, Priority>()
    const prune = (pending: Set<string> | Map<string, Priority>, minimum = 0) => {
      for (const [id, priority] of seen) {
        if (!pending.has(id) && (!minimum || PRIORITIES.indexOf(priority) >= minimum)) seen.delete(id)
      }
    }
    type Scan = "normal" | "index" | "legacy"
    const pageSize = 50
    const budget = 2 * MAX_MESSAGES
    let scan: Scan = "normal"
    let after: string | null = null
    let cursorChecks = 0
    // At capacity, even a stream of muted urgent mail can hide lower priorities
    // from cleanup. Check an existing ID as a cursor in the same inbox. A valid
    // cursor stays remembered, even if it has no more results. Never emit this page.
    const checkCursor = async () => {
      const [id, priority] = seen.entries().next().value!
      try {
        await this.call(
          "messages.inbox",
          { ...(channel !== undefined ? { channel } : {}), alerts: true, after: id, limit: 1 },
          { signal },
        )
        // Rotate the still-valid ID so the next attempt checks another one.
        seen.delete(id)
        seen.set(id, priority)
      } catch (error) {
        if (!(error instanceof NetworkError && error.code === "invalid")) throw error
        // All fields are valid on v1. Only the supplied cursor has retired.
        seen.delete(id)
      }
    }
    // A filtered scan cannot distinguish a muted delivery from an acknowledgement.
    // At the message store's capacity, refresh the remembered IDs. An interrupted
    // cleanup on an older node can wait for a visible scan if there is room.
    // Never discard an ID just because we did not reach its page.
    const restart = (): Scan => {
      if (scan === "legacy" && after) {
        // Older inboxes return urgent first and append within each priority.
        // A cut pass covered every higher priority. After a full queue's worth
        // at the last priority it also passed every original item of that rank.
        // Lower priorities may still be waiting beyond the cursor.
        const last = active.get(after)
        if (last) {
          let count = 0
          for (const priority of active.values()) if (priority === last) count++
          prune(active, PRIORITIES.indexOf(last) + (count < MAX_RECIPIENT_QUEUE ? 1 : 0))
        }
      }
      if (scan === "legacy" && seen.size >= budget) cursorChecks = pageSize
      active.clear()
      after = null
      if (seen.size < MAX_MESSAGES || (scan === "legacy" && seen.size < budget)) return "normal"
      // A listener can be upgraded between two successful reads. Ask once at
      // the start of each cleanup, before fetching unfiltered bodies or checking cursors.
      return "index"
    }
    let retry = 0,
      nextRefresh = 0,
      connected = false,
      reading = false
    const refreshInterval = 40000
    const remaining = (deadline: number) => Math.max(0, Math.ceil(deadline - performance.now()))
    const renew = async () => {
      if (!presence) return
      // The node can record the status well before its reply arrives.
      const started = performance.now()
      await this.call("presence.set", { status: presence }, { signal })
      nextRefresh = started + refreshInterval
    }
    while (!signal.aborted) {
      let wait = intervalMs
      let pollAt: number | undefined
      try {
        while (!signal.aborted) {
          // Renew between successful pages, even on a long scan. Retry an interrupted
          // page before spending another request on presence at a rate-limited node.
          if (!reading && presence && performance.now() >= nextRefresh) await renew()
          reading = true
          if (cursorChecks && scan === "legacy") {
            await checkCursor()
            reading = false
            cursorChecks--
            if (seen.size < budget) {
              cursorChecks = 0
              scan = "normal"
            }
            continue
          }
          const page: ResponseFor<"messages.inbox"> = await this.call(
            "messages.inbox",
            {
              alerts: scan === "legacy" ? false : alerts,
              ...(scan === "index" ? { include_pending_ids: true } : {}),
              limit: pageSize,
              ...(channel !== undefined ? { channel } : {}),
              ...(after ? { after } : {}),
            },
            { signal },
          )
          reading = false
          if (page.pending_ids) {
            cursorChecks = 0
            prune(new Set(page.pending_ids))
            scan = "normal"
          }
          if (!connected) {
            connected = true
            connection?.({ state: "connected" })
          }
          for (const item of page.items) {
            if (signal.aborted) return
            requireThat(!active.has(item.id), "incompatible", "Repeated inbox page.")
            active.set(item.id, item.priority)
            if (scan === "legacy" || seen.has(item.id)) continue
            seen.set(item.id, item.priority)
            yield item
          }
          requireThat(!page.next || page.next !== after, "incompatible", "Non-advancing inbox cursor.")
          after = page.next
          if (!after || active.size >= MAX_MESSAGES || (scan !== "legacy" && seen.size >= budget)) break
        }
        if (signal.aborted) return
        const cleanup = scan === "legacy"
        // With a complete unfiltered scan we can also drop IDs beyond the busy priority.
        if (!after && (cleanup || !alerts)) prune(active)
        scan = restart()
        retry = 0
        if (cleanup) {
          if (scan === "normal") continue
          // At the memory limit, report the delay and retry cleanup. Completing
          // the last visible page can take us up to 49 IDs over the threshold.
          connected = false
          connection?.({ state: "retrying", code: "capacity", delayMs: wait })
        }
        // A slow scan followed by a long poll delay can exceed the 90-second lease.
        // Allow up to 30 seconds past the usual refresh time, leaving 20 seconds
        // for network and scheduling delays. Keep the original inbox schedule.
        if (presence) {
          pollAt = performance.now() + wait
          if (pollAt >= nextRefresh + 30000) {
            const beforeRenewal = remaining(nextRefresh)
            if (beforeRenewal > 0) await delay(beforeRenewal, undefined, { signal })
            await renew()
            wait = Math.min(wait, remaining(pollAt))
          }
        }
      } catch (error) {
        if (signal.aborted) return
        // Earlier v1 nodes reject the optional field. Check the same authorized inbox
        // without the alert filter for this cleanup. Never yield from that scan.
        if (reading && scan === "index" && error instanceof NetworkError && error.code === "invalid") {
          scan = "legacy"
          continue
        }
        // A concurrent acknowledgement and history rollover can retire the previous cursor.
        if (
          !(error instanceof NetworkError) ||
          (!(reading && after && error.code === "invalid") &&
            !["unavailable", "uncertain", "limited", "paused"].includes(error.code))
        )
          throw error
        // Start over when the cursor retires. Preserve IDs the scan could not verify.
        if (error.code === "invalid") {
          scan = restart()
          reading = false
        }
        // A replacement listener might support the ID list. Keep a pending cursor
        // intact and avoid repeated probes until a page has succeeded again.
        if (error.code === "unavailable" || error.code === "uncertain") {
          if (cursorChecks || (connected && scan === "legacy" && !after)) scan = "index"
          cursorChecks = 0
        }
        connected = false
        if (error.code !== "limited" && error.code !== "invalid") nextRefresh = 0
        wait = Math.min(60000, Math.max(intervalMs, 500 * 2 ** Math.min(retry++, 7)))
        // A failed renewal partway through the delay must not restart the whole interval.
        if (pollAt !== undefined) wait = Math.min(wait, remaining(pollAt))
        connection?.({ state: "retrying", code: error.code, delayMs: wait })
      }
      if (!signal.aborted)
        await delay(wait, undefined, { signal }).catch((e) => {
          if (!signal.aborted) throw e
        })
    }
  }
  /** Cancel outstanding reads and discard the in-memory connection. Previously sent writes may still commit. */
  close(): void {
    this.#closed.abort()
    this.#endpoint = undefined
  }
}
