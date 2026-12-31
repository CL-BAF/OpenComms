import { createHash, createHmac, hkdfSync, timingSafeEqual } from "node:crypto"

/**
 * The per-user service protocol: bounded newline-delimited JSON frames, structured
 * failure codes, and the declared operation surface that later stages extend.
 *
 * Nothing here carries a credential. A failure never echoes the request.
 */

/** The protocol versions this build speaks. A client and a service use the highest both support. */
export const PROTOCOL = { min: 1, max: 1 } as const
/** Largest frame accepted in either direction. A longer line closes the connection. */
export const FRAME_LIMIT = 64 * 1024

export type FailureCode =
  | "not_running"
  | "already_running"
  | "incompatible_protocol"
  | "unauthorized"
  | "stale_stop"
  | "untrusted_path"
  | "unsupported_platform"
  | "malformed_state"
  | "timeout"
  | "unavailable"
  | "unsupported"
  | "bad_request"
  | "stale_discovery"
  /** A stop was asked for, but it was not shown to have finished cleanly (an unsettled, failed or unknown outcome). */
  | "incomplete_stop"
  /** Secure access was asked for and cannot be provided here (or an older owner has none). Nothing fell back to v1. */
  | "secure_unavailable"
  /** The secure channel refused this principal or this use of it (a role, a grant, a replay, a limit). */
  | "principal_refused"

/** A stable process exit code per failure, so scripts can tell them apart. */
export const EXIT_CODES: Record<FailureCode, number> = {
  not_running: 10,
  already_running: 11,
  incompatible_protocol: 12,
  unauthorized: 13,
  stale_stop: 14,
  untrusted_path: 15,
  unsupported_platform: 16,
  malformed_state: 17,
  timeout: 18,
  unavailable: 19,
  unsupported: 20,
  bad_request: 21,
  stale_discovery: 22,
  incomplete_stop: 23,
  secure_unavailable: 24,
  principal_refused: 25,
}

export class ServiceError extends Error {
  constructor(
    readonly code: FailureCode,
    message: string,
    readonly detail: Record<string, unknown> = {},
  ) {
    super(message)
    this.name = "ServiceError"
  }
}

/**
 * What every operation declares before it can exist. A new action without a declaration is refused by the
 * contract test. Only operations that work are listed: no placeholder stands in for a later stage.
 */
export interface OperationDeclaration {
  name: string
  /** The thing the operation is about. */
  scope: "service" | "session"
  /** Who must be proven: nobody beyond the authenticated connection, the session, or the service owner. */
  identity: "connection" | "session"
  /** Granted by the service from the proven connection, never claimed by the client. */
  authority: "client" | "owner"
  effect: "read" | "write"
  /** What the operation is checked against so a stale caller is refused. */
  revision: "none" | "service_incarnation"
  retry: "safe" | "never"
}

export const OPERATIONS: readonly OperationDeclaration[] = [
  {
    name: "service.status",
    scope: "service",
    identity: "connection",
    authority: "client",
    effect: "read",
    revision: "none",
    retry: "safe",
  },
  {
    name: "session.attach",
    scope: "session",
    identity: "connection",
    authority: "client",
    effect: "write",
    revision: "none",
    retry: "safe",
  },
  {
    name: "session.detach",
    scope: "session",
    identity: "session",
    authority: "client",
    effect: "write",
    revision: "none",
    retry: "safe",
  },
  {
    name: "service.stop",
    scope: "service",
    identity: "session",
    authority: "owner",
    effect: "write",
    revision: "service_incarnation",
    retry: "never",
  },
]

/** Stable text for a value: object keys sorted, so both sides MAC identical bytes. */
export function canonical(value: unknown): string {
  if (Array.isArray(value)) return "[" + value.map(canonical).join(",") + "]"
  if (value && typeof value === "object")
    return (
      "{" +
      Object.keys(value as Record<string, unknown>)
        .sort()
        .map((key) => JSON.stringify(key) + ":" + canonical((value as Record<string, unknown>)[key]))
        .join(",") +
      "}"
    )
  return JSON.stringify(value) ?? "null"
}

const hex = (buffer: Buffer) => buffer.toString("hex")
export const hmac = (key: Buffer | string, text: string): string => hex(createHmac("sha256", key).update(text).digest())
export const digest = (text: string): string => hex(createHash("sha256").update(text).digest())
export function equalMac(a: unknown, b: string): boolean {
  if (typeof a !== "string" || a.length !== b.length) return false
  return timingSafeEqual(Buffer.from(a), Buffer.from(b))
}

/** What both sides agree on once the handshake is over. */
export interface Binding {
  protocol: number
  serviceId: string
  generation: number
  incarnation: string
  clientNonce: string
  serverNonce: string
}

export const transcript = (b: Binding) =>
  [b.protocol, b.serviceId, b.generation, b.incarnation, b.clientNonce, b.serverNonce].join("|")

/** One key per direction, derived from the profile's secret and both fresh nonces with HKDF-SHA-256. */
export function deriveKeys(secret: string, b: Binding): { c2s: Buffer; s2c: Buffer } {
  const okm = Buffer.from(
    hkdfSync(
      "sha256",
      Buffer.from(secret, "utf8"),
      Buffer.from(b.clientNonce + b.serverNonce, "utf8"),
      Buffer.from("oc-svc-v1|keys|" + transcript(b), "utf8"),
      64,
    ),
  )
  return { c2s: okm.subarray(0, 32), s2c: okm.subarray(32, 64) }
}

/** The MAC over one frame, bound to the direction, protocol, instance, session, operation, sequence and payload. */
export function frameMac(
  key: Buffer,
  direction: "c2s" | "s2c",
  b: Binding,
  session: string,
  seq: number,
  id: string,
  op: string,
  payload: unknown,
): string {
  return hmac(
    key,
    ["oc-svc-v1", direction, b.protocol, b.incarnation, session, seq, id, op, digest(canonical(payload))].join("|"),
  )
}

/** Encode one frame. */
export function encodeFrame(value: unknown): string {
  const line = JSON.stringify(value)
  if (Buffer.byteLength(line) > FRAME_LIMIT) throw new ServiceError("bad_request", "The frame is too large.")
  return line + "\n"
}

/** The most frames one read may yield. A peer that sends more than a request or a reply at a time is refused. */
export const MAX_FRAMES_PER_READ = 4

/**
 * Splits a byte stream into frames and refuses an oversize, malformed or over-eager peer instead of buffering it.
 * It works on bytes, so a multi-byte character split across reads is never damaged, and it never holds more than
 * one frame's limit of pending bytes.
 */
export class FrameReader {
  private pending: Buffer = Buffer.alloc(0)
  private readonly decoder = new TextDecoder("utf-8", { fatal: true })

  push(chunk: Buffer | string): unknown[] {
    const bytes = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk
    this.pending = this.pending.length ? Buffer.concat([this.pending, bytes]) : Buffer.from(bytes)
    const frames: unknown[] = []
    for (;;) {
      const end = this.pending.indexOf(0x0a)
      if (end < 0) break
      const line = this.pending.subarray(0, end)
      this.pending = this.pending.subarray(end + 1)
      if (line.length > FRAME_LIMIT) throw new ServiceError("bad_request", "A frame was too large.")
      let text: string
      try {
        text = this.decoder.decode(line)
      } catch {
        throw new ServiceError("bad_request", "A frame was not valid text.")
      }
      if (!text.trim()) continue
      try {
        frames.push(JSON.parse(text))
      } catch {
        throw new ServiceError("bad_request", "A frame was not valid JSON.")
      }
      if (frames.length > MAX_FRAMES_PER_READ) throw new ServiceError("bad_request", "Too many frames at once.")
    }
    if (this.pending.length > FRAME_LIMIT) throw new ServiceError("bad_request", "A frame was too large.")
    return frames
  }
}

/** The highest protocol version both sides support, or null. */
export function negotiate(client: { min: number; max: number }): number | null {
  const high = Math.min(client.max, PROTOCOL.max)
  const low = Math.max(client.min, PROTOCOL.min)
  return high >= low ? high : null
}
