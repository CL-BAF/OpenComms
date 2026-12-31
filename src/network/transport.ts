/** A fresh authenticated TLS connection carries one challenge, one bounded call and one result. */
import { constants } from "node:crypto"
import type { Socket } from "node:net"
import { connect, createServer, type Server, type TLSSocket } from "node:tls"
import { encodeFrame, FrameReader } from "../service/protocol.js"
import {
  API_VERSION,
  NetworkError,
  PROTOCOL_NAME,
  range,
  record,
  requireThat,
  selectVersion,
  type Fields,
} from "./contract.js"
import { host, id, newId, port, shape, token } from "./model.js"
import { secret, type AgentFile } from "./private.js"

const cipher = "TLS_AES_128_GCM_SHA256"
const settings = {
  minVersion: "TLSv1.3" as const,
  maxVersion: "TLSv1.3" as const,
  ciphers: cipher,
  secureOptions: constants.SSL_OP_NO_TICKET,
  ALPNProtocols: [PROTOCOL_NAME],
}
export type Identity = { role: "agent" | "peer"; selector: string; node: string; subject: string }
export type Key = Identity & { key: string }
export type Endpoint = Key & { host: string; port: number }
export type Handler = (identity: Identity, method: string, params: Fields) => Promise<Fields>

const protectedSocket = (s: TLSSocket) =>
  s.getProtocol() === "TLSv1.3" && s.getCipher().name === cipher && s.alpnProtocol === PROTOCOL_NAME
const protocol = (v: unknown): v is typeof PROTOCOL_NAME => v === PROTOCOL_NAME
const request = shape({
  protocol,
  challenge: id,
  version: (v): v is number => Number.isSafeInteger(v),
  method: token(/^[a-z][a-z.]{1,47}$/),
  params: record,
})
const errors = {
  invalid: "Invalid arguments. Check the method and values.",
  not_found: "The requested record was not found.",
  denied: "The requested operation was denied.",
  conflict: "The request conflicts with current state.",
  expired: "The credential or message has expired.",
  clock_skew: "The delivery is dated more than a minute ahead. Check both node clocks.",
  unavailable: "The messaging node is unavailable.",
  incompatible: "The nodes have no compatible protocol.",
  limited: "Rate limit reached. Wait before retrying.",
  paused: "The operator paused delivery.",
  capacity: "Delivery capacity is exhausted.",
  storage: "Private messaging state could not be verified.",
  uncertain: "Delivery could not be confirmed. Check before retrying.",
} satisfies Record<NetworkError["code"], string>
const failure = (code: NetworkError["code"]) => new NetworkError(code, errors[code])

export class SecureListener {
  private admission = { at: 0, count: 0 }
  private readonly server: Server
  private readonly bindings = new WeakMap<TLSSocket, Identity>()
  private readonly sockets = new Set<Socket>()
  private enabled = false
  constructor(
    resolve: (selector: string) => Key | null,
    private readonly handler: Handler,
  ) {
    this.server = createServer(
      {
        ...settings,
        handshakeTimeout: 5000,
        pskCallback: (socket: TLSSocket, selector: string) => {
          if (!this.enabled || !id(selector)) return null
          try {
            const match = resolve(selector)
            if (!match || match.selector !== selector || !secret(match.key)) return null
            const { key, ...identity } = match
            this.bindings.set(socket, identity)
            return Buffer.from(key, "hex")
          } catch {
            return null
          }
        },
      },
      (socket) => this.accept(socket),
    )
    this.server.maxConnections = 32
    this.server.on("connection", (socket) => {
      const now = performance.now()
      if (now - this.admission.at >= 1000 || now < this.admission.at) this.admission = { at: now, count: 0 }
      if (++this.admission.count > 128) {
        socket.destroy()
        return
      }
      this.sockets.add(socket)
      socket.once("close", () => this.sockets.delete(socket))
      socket.on("error", () => socket.destroy())
    })
    this.server.on("tlsClientError", (_err, socket) => socket.destroy())
  }
  get active() {
    return this.enabled && this.server.listening
  }
  async listen(ip: string, number: number) {
    requireThat(host(ip) && port(number), "invalid", "Choose a valid listener address.")
    await new Promise<void>((resolve, reject) => {
      const fail = () =>
        reject(new NetworkError("unavailable", "Unable to bind the configured address. Check the IP and port."))
      this.server.once("error", fail)
      this.server.listen({ host: ip, port: number, exclusive: true, backlog: 32 }, () => {
        this.server.off("error", fail)
        this.server.on("error", () => {
          this.enabled = false
        })
        this.enabled = true
        resolve()
      })
    })
  }
  async close() {
    this.enabled = false
    const stopped = this.server.listening
      ? new Promise<void>((resolve) => this.server.close(() => resolve()))
      : Promise.resolve()
    for (const socket of this.sockets) socket.destroy()
    await stopped
  }
  private accept(socket: TLSSocket) {
    socket.on("error", () => socket.destroy())
    const principal = this.bindings.get(socket)
    this.bindings.delete(socket)
    if (!this.active || !principal || !protectedSocket(socket)) {
      socket.destroy()
      return
    }
    const challenge = newId()
    const timer = setTimeout(() => socket.destroy(), 10000)
    socket.once("close", () => clearTimeout(timer))
    const reader = new FrameReader()
    const reply = (payload: Fields) => {
      if (socket.destroyed) return
      try {
        socket.end(encodeFrame({ protocol: PROTOCOL_NAME, version: API_VERSION, challenge, ...payload }))
      } catch {
        socket.destroy()
      }
    }
    let used = false
    socket.on("data", (chunk: Buffer) => {
      if (used) return
      try {
        const frames = reader.push(chunk)
        if (!frames.length) return
        used = true
        socket.pause()
        const frame = frames[0]
        requireThat(
          frames.length === 1 && request(frame) && frame.challenge === challenge,
          "denied",
          "Invalid challenge or request.",
        )
        selectVersion({ min: frame.version, max: frame.version })
        if (!this.active) throw failure("unavailable")
        void this.handler(principal, frame.method, frame.params)
          .then((data) => reply({ ok: true, data }))
          .catch((e) => {
            reply({ ok: false, code: e instanceof NetworkError ? e.code : "unavailable" })
          })
      } catch (e) {
        used = true
        reply({ ok: false, code: e instanceof NetworkError ? e.code : "invalid" })
      }
    })
    socket.write(
      encodeFrame({
        protocol: PROTOCOL_NAME,
        range,
        challenge,
        node: principal.node,
        subject: principal.subject,
        role: principal.role,
      }),
    )
  }
}

export interface CallOptions {
  timeoutMs?: number
  signal?: AbortSignal
  versions?: { min: number; max: number }
}
export function agentEndpoint(c: AgentFile): Endpoint {
  return { node: c.node, subject: c.agent, role: "agent", selector: c.selector, key: c.key, host: c.host, port: c.port }
}
export async function exchange(
  endpoint: Endpoint,
  method: string,
  params: Fields,
  options: CallOptions = {},
): Promise<Fields> {
  requireThat(
    host(endpoint.host) && port(endpoint.port) && id(endpoint.selector) && id(endpoint.node) && secret(endpoint.key),
    "invalid",
    "Invalid connection parameters.",
  )
  const versions = options.versions ?? range
  const timeout = options.timeoutMs ?? 10000
  requireThat(!options.signal?.aborted, "unavailable", "Connection cancelled.")
  requireThat(
    Number.isSafeInteger(timeout) && timeout >= 50 && timeout <= 60000,
    "invalid",
    "Invalid connection deadline.",
  )
  return new Promise((resolve, reject) => {
    let offered = false,
      done = false,
      sent = false
    const socket = connect({
      ...settings,
      host: endpoint.host,
      port: endpoint.port,
      // A certificate-based handshake is refused below. This connection expects external PSK authentication.
      checkServerIdentity: () => undefined,
      pskCallback: () => {
        offered = true
        return { identity: endpoint.selector, psk: Buffer.from(endpoint.key, "hex") }
      },
    })
    const fail = (e?: unknown) => {
      if (done) return
      done = true
      clearTimeout(timer)
      socket.destroy()
      reject(e instanceof NetworkError ? e : failure(sent ? "uncertain" : "unavailable"))
    }
    const timer = setTimeout(() => fail(), timeout)
    const abort = () => fail()
    options.signal?.addEventListener("abort", abort, { once: true })
    socket.once("close", () => options.signal?.removeEventListener("abort", abort))
    socket.on("error", fail)
    socket.once("close", () => fail())
    const reader = new FrameReader()
    let challenge: string | undefined
    socket.on("data", (chunk: Buffer) => {
      if (done) return
      try {
        const frames = reader.push(chunk)
        if (!frames.length) return
        const frame = frames[0]
        requireThat(
          frames.length === 1 && record(frame) && frame.protocol === PROTOCOL_NAME,
          sent ? "uncertain" : "incompatible",
          "Unexpected network frame.",
        )
        if (!sent) {
          requireThat(
            offered &&
              protectedSocket(socket) &&
              Object.keys(socket.getPeerCertificate()).length === 0 &&
              frame.node === endpoint.node &&
              frame.subject === endpoint.subject &&
              frame.role === endpoint.role &&
              id(frame.challenge),
            "denied",
            "Unexpected node or session identity.",
          )
          const version = selectVersion(frame.range)
          requireThat(selectVersion(versions) === version, "incompatible", "No compatible protocol.")
          challenge = frame.challenge
          const line = encodeFrame({ protocol: PROTOCOL_NAME, version, challenge, method, params })
          sent = true
          socket.write(line)
          return
        }
        // A v1 reply has exactly one outcome (data or code). A malformed response can follow a
        // committed write, so callers must reconcile it instead of treating it as a refusal.
        requireThat(
          frame.challenge === challenge && frame.version === API_VERSION && Object.keys(frame).length === 5,
          "uncertain",
          "Unmatched response.",
        )
        if (frame.ok === false && frame.code === "capacity" && method === "tasks.delegate")
          throw new NetworkError(
            "capacity",
            "Task capacity reached. Close open assignments or ask the operator to check node storage.",
          )
        if (frame.ok === false && typeof frame.code === "string" && Object.hasOwn(errors, frame.code))
          throw failure(frame.code as NetworkError["code"])
        requireThat(frame.ok === true && record(frame.data), "uncertain", "Invalid response.")
        done = true
        clearTimeout(timer)
        socket.destroy()
        resolve(frame.data)
      } catch (e) {
        fail(e)
      }
    })
  })
}
