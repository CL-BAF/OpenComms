/**
 * A client of the per-user service. Connecting never starts, repairs or writes anything: it reads the
 * discovery hint and the profile's secret (after verifying the folder and files are private), makes the service
 * prove it holds that secret, proves itself in return, and then sends MAC-protected, strictly ordered requests.
 */
import { randomBytes } from "node:crypto"
import { connect, type Socket } from "node:net"
import {
  FrameReader,
  PROTOCOL,
  ServiceError,
  deriveKeys,
  encodeFrame,
  equalMac,
  frameMac,
  hmac,
  transcript,
  type Binding,
  type FailureCode,
} from "./protocol.js"
import { readCredential, readDiscovery, readState, serviceDir } from "./state.js"

export interface ConnectOptions {
  dir?: string
  /** A display label for this client's session. */
  name?: string
  /** Time allowed for the connection and handshake, and for each request. */
  timeoutMs?: number
}

export interface ServiceInfo {
  service_id: string
  generation: number
  incarnation: string
  protocol: number
  session: string
}

const codes = new Set<string>([
  "not_running",
  "already_running",
  "incompatible_protocol",
  "unauthorized",
  "stale_stop",
  "untrusted_path",
  "unsupported_platform",
  "malformed_state",
  "timeout",
  "unavailable",
  "unsupported",
  "bad_request",
  "stale_discovery",
])
const asCode = (value: unknown): FailureCode =>
  typeof value === "string" && codes.has(value) ? (value as FailureCode) : "unavailable"

export class ServiceClient {
  private readonly reader = new FrameReader()
  private readonly frames: unknown[] = []
  private waiter: (() => void) | null = null
  private closed = false
  private seq = 0
  private seqIn = 0
  private busy = false

  private constructor(
    private readonly socket: Socket,
    readonly info: ServiceInfo,
    private readonly binding: Binding,
    private readonly keys: { c2s: Buffer; s2c: Buffer },
    private readonly timeoutMs: number,
  ) {}

  /** Connect and authenticate in both directions. Throws a structured failure and leaves nothing behind. */
  static async connect(options: ConnectOptions = {}): Promise<ServiceClient> {
    const dir = options.dir ?? serviceDir()
    const timeoutMs = options.timeoutMs ?? 10_000
    // The folder and files are verified before anything in them is believed.
    const credential = readCredential(dir)
    const discovery = readDiscovery(dir)
    if (!discovery) throw new ServiceError("not_running", "No service is announced for this profile.")
    if (discovery.incarnation !== credential.incarnation)
      throw new ServiceError(
        "stale_discovery",
        "The discovery record and the credential belong to different instances.",
      )
    // A running instance has a durable identity, and it is the one the record names.
    const identity = readState(dir)
    if (identity === "missing" || identity === "malformed")
      throw new ServiceError("malformed_state", "The service's durable identity is missing or damaged.")
    if (identity.service_id !== discovery.service_id || identity.generation !== discovery.generation)
      throw new ServiceError("stale_discovery", "The durable identity does not match the discovery record.")
    const socket = await new Promise<Socket>((resolve, reject) => {
      const attempt = connect({ host: discovery.endpoint.host, port: discovery.endpoint.port })
      const timer = setTimeout(() => {
        attempt.destroy()
        reject(new ServiceError("timeout", "The service did not answer in time."))
      }, timeoutMs)
      attempt.once("connect", () => {
        clearTimeout(timer)
        resolve(attempt)
      })
      attempt.once("error", () => {
        clearTimeout(timer)
        reject(new ServiceError("not_running", "No service answered at the recorded address.", { stale_record: true }))
      })
    })
    const pending = new ServiceClientHandshake(socket, timeoutMs)
    try {
      const clientNonce = randomBytes(16).toString("hex")
      socket.write(
        encodeFrame({
          t: "hello",
          protocol: { min: PROTOCOL.min, max: PROTOCOL.max },
          nonce: clientNonce,
          client: options.name ?? "client",
        }),
      )
      const hello = (await pending.next()) as Record<string, unknown>
      if (hello.ok === false) {
        // Nothing here is authenticated, so nothing is repeated: only a known code and two plain numbers are used.
        const error = (hello.error ?? {}) as { code?: unknown; detail?: { min?: unknown; max?: unknown } }
        if (error.code === "incompatible_protocol") {
          const { min, max } = error.detail ?? {}
          throw new ServiceError(
            "incompatible_protocol",
            "The service does not speak a protocol version this client supports.",
            Number.isSafeInteger(min) && Number.isSafeInteger(max) ? { service_min: min, service_max: max } : {},
          )
        }
        throw new ServiceError("unavailable", "The service refused the connection.")
      }
      // Only a version this client supports is accepted, and it must be one the record said the service speaks.
      const negotiated = hello.protocol
      if (
        !Number.isSafeInteger(negotiated) ||
        (negotiated as number) < PROTOCOL.min ||
        (negotiated as number) > PROTOCOL.max ||
        (negotiated as number) < discovery.protocol.min ||
        (negotiated as number) > discovery.protocol.max
      )
        throw new ServiceError(
          "incompatible_protocol",
          "The service answered with a protocol version this client does not accept.",
        )
      const binding: Binding = {
        protocol: negotiated as number,
        serviceId: String(hello.service_id),
        generation: hello.generation as number,
        incarnation: String(hello.incarnation),
        clientNonce,
        serverNonce: String(hello.nonce),
      }
      // The service must prove it holds the secret before anything about this client is sent.
      if (hello.t !== "hello" || !equalMac(hello.proof, hmac(credential.secret, "server|" + transcript(binding))))
        throw new ServiceError("unauthorized", "The service did not prove it holds this profile's credential.")
      if (
        binding.serviceId !== discovery.service_id ||
        binding.generation !== discovery.generation ||
        binding.incarnation !== discovery.incarnation
      )
        throw new ServiceError(
          "stale_discovery",
          "The service that answered is not the one the discovery record describes.",
        )
      socket.write(
        encodeFrame({
          t: "auth",
          proof: hmac(credential.secret, "client|" + transcript(binding)),
          label: options.name ?? "",
        }),
      )
      const answer = (await pending.next()) as Record<string, unknown>
      const keys = deriveKeys(credential.secret, binding)
      if (
        answer.t !== "auth" ||
        answer.ok !== true ||
        typeof answer.session !== "string" ||
        !equalMac(answer.mac, frameMac(keys.s2c, "s2c", binding, answer.session, 0, "auth", "auth", { ok: true }))
      )
        throw new ServiceError("unauthorized", "The service did not accept this client.")
      const client = new ServiceClient(
        socket,
        {
          service_id: binding.serviceId,
          generation: binding.generation,
          incarnation: binding.incarnation,
          protocol: binding.protocol,
          session: answer.session,
        },
        binding,
        keys,
        timeoutMs,
      )
      pending.handOver(client)
      return client
    } catch (error) {
      socket.destroy()
      throw error instanceof ServiceError
        ? error
        : new ServiceError("unavailable", "The connection to the service failed.")
    }
  }

  /** Called by the handshake once it is finished: from here the client owns the socket's frames. */
  attach(): void {
    this.socket.on("data", (chunk) => this.onData(chunk))
    this.socket.on("close", () => this.onClose())
    this.socket.on("error", () => this.onClose())
  }

  private onData(chunk: Buffer): void {
    try {
      this.frames.push(...this.reader.push(chunk))
      // One reply per request: more than that waiting is a peer that is not following the protocol.
      if (this.frames.length > 1) throw new ServiceError("bad_request", "More replies than requests.")
    } catch {
      this.socket.destroy()
    }
    this.waiter?.()
  }

  private onClose(): void {
    this.closed = true
    this.waiter?.()
  }

  private async receive(): Promise<Record<string, unknown>> {
    const until = Date.now() + this.timeoutMs
    for (;;) {
      const frame = this.frames.shift()
      if (frame) return frame as Record<string, unknown>
      if (this.closed) throw new ServiceError("unavailable", "The service closed the connection.")
      const left = until - Date.now()
      if (left <= 0) throw new ServiceError("timeout", "The service did not answer in time.")
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, left)
        this.waiter = () => {
          clearTimeout(timer)
          resolve()
        }
      })
      this.waiter = null
    }
  }

  /** One operation. Requests are strictly ordered, and the reply must prove it answers exactly this request. */
  async call(op: string, args: Record<string, unknown> = {}): Promise<unknown> {
    if (this.busy) throw new ServiceError("bad_request", "One request at a time on a connection.")
    this.busy = true
    try {
      const id = randomBytes(8).toString("hex")
      const seq = ++this.seq
      this.socket.write(
        encodeFrame({
          t: "req",
          id,
          seq,
          op,
          args,
          mac: frameMac(this.keys.c2s, "c2s", this.binding, this.info.session, seq, id, op, args),
        }),
      )
      const reply = await this.receive()
      const payload = reply.ok === true ? { ok: true, result: reply.result ?? null } : { ok: false, error: reply.error }
      this.seqIn++
      if (
        reply.t !== "res" ||
        reply.id !== id ||
        reply.seq !== this.seqIn ||
        !equalMac(
          reply.mac,
          frameMac(this.keys.s2c, "s2c", this.binding, this.info.session, this.seqIn, id, op, payload),
        )
      ) {
        this.socket.destroy()
        throw new ServiceError("unauthorized", "A reply did not carry a valid proof and was discarded.")
      }
      if (reply.ok !== true) {
        const error = (reply.error ?? {}) as { code?: unknown; message?: unknown; detail?: Record<string, unknown> }
        throw new ServiceError(asCode(error.code), String(error.message ?? "The operation failed."), error.detail ?? {})
      }
      return reply.result
    } catch (error) {
      // A call that timed out or failed in the middle leaves the sequence unknown: end the connection.
      if (error instanceof ServiceError && (error.code === "timeout" || error.code === "unavailable")) this.close()
      throw error
    } finally {
      this.busy = false
    }
  }

  close(): void {
    this.closed = true
    this.frames.length = 0
    this.socket.destroy()
    this.waiter?.()
  }
}

/** Reads the handshake frames, then passes the socket on to the client so no frame is lost between the two. */
class ServiceClientHandshake {
  private readonly reader = new FrameReader()
  private readonly frames: unknown[] = []
  private waiter: (() => void) | null = null
  private ended = false
  private readonly onData = (chunk: Buffer) => {
    try {
      this.frames.push(...this.reader.push(chunk))
      if (this.frames.length > 1) throw new ServiceError("bad_request", "More answers than questions.")
    } catch {
      this.socket.destroy()
    }
    this.waiter?.()
  }
  private readonly onEnd = () => {
    this.ended = true
    this.waiter?.()
  }

  constructor(
    private readonly socket: Socket,
    private readonly timeoutMs: number,
  ) {
    socket.on("data", this.onData)
    socket.once("close", this.onEnd)
    socket.once("error", this.onEnd)
  }

  async next(): Promise<unknown> {
    const until = Date.now() + this.timeoutMs
    for (;;) {
      const frame = this.frames.shift()
      if (frame !== undefined) return frame
      if (this.ended) throw new ServiceError("unavailable", "The service closed the connection during the handshake.")
      const left = until - Date.now()
      if (left <= 0) throw new ServiceError("timeout", "The service did not answer in time.")
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, left)
        this.waiter = () => {
          clearTimeout(timer)
          resolve()
        }
      })
      this.waiter = null
    }
  }

  handOver(client: ServiceClient): void {
    this.socket.off("data", this.onData)
    this.socket.off("close", this.onEnd)
    this.socket.off("error", this.onEnd)
    client.attach()
  }
}
