/**
 * Who may use the secure (v2) channel of ONE service incarnation, held in memory only (OC21-A27).
 *
 * Nothing here is stored: a restart, a stop or a lost election ends every grant, and nothing is revived from an older
 * record. The operator has one credential per incarnation (created by the owner, handed over through a private file in
 * the service folder, never through the v1 channel). Clients are given a grant by the operator over an authenticated v2
 * session, exactly once, and a grant is separate from the stable client id it was issued for: rotating, revoking or
 * letting it expire leaves the id, and the connection order that belongs to the id only ever goes up.
 *
 * Keys are 32 random bytes from the platform's CSPRNG. There is no derivation, no private construction and no
 * signature here: the standard TLS 1.3 handshake does all of the authentication. Time is read from a monotonic clock, so
 * a wall clock set backwards cannot lengthen a grant.
 */
import { randomBytes } from "node:crypto"
import { ServiceError } from "./protocol.js"

export const CLIENT_LIFETIME_DEFAULT_MS = 8 * 3600_000
export const CLIENT_LIFETIME_MAX_MS = 24 * 3600_000
/** Bounds on state that lives for an incarnation. */
export const MAX_ACTIVE_GRANTS = 64
export const MAX_CLIENT_IDS = 128
export const MAX_ISSUE_OPERATIONS = 512
export const MAX_REVOKE_OPERATIONS = 512
/** Grants that have ended are remembered (without their keys) this many at a time, so that "already ended" stays accurate. */
export const MAX_ENDED_GRANTS = 256
export const MAX_SCOPE_ITEMS = 8

const SELECTOR = /^[0-9a-f]{32}$/
const CLIENT_ID = /^[A-Za-z0-9_-]{8,64}$/
const OPERATION_ID = /^[A-Za-z0-9_-]{16,64}$/
export const SCOPES = ["status", "workspace", "agent_report", "agent_discover", "project_observe"] as const
export type Scope = (typeof SCOPES)[number]

export type Role = "operator" | "client"

export interface Principal {
  role: Role
  /** The public selector the TLS handshake named. Not a secret. */
  selector: string
  /** Operators have none. */
  client_id: string | null
}

interface Grant {
  selector: string
  psk: Buffer
  client_id: string
  scope: Scope[]
  expires_at: number
  revoked: boolean
}

export interface IssuedGrant {
  grant_id: string
  client_id: string
  /** Shown exactly once, to the operator who asked, and never stored in a readable form after this. */
  key: string
  scope: Scope[]
  lifetime_ms: number
}

export class SecureAuthority {
  private readonly grants = new Map<string, Grant>()
  /** Selectors of grants that ended, oldest first, bounded. */
  private readonly ended = new Map<string, true>()
  private readonly byClient = new Map<string, string>()
  /** Per stable client id, for the whole incarnation: the last connection order handed out. */
  private readonly orders = new Map<string, number>()
  private operatorOrder = 0
  private readonly issued = new Set<string>()
  private readonly revoked = new Set<string>()
  private closed = false

  constructor(
    readonly operator: { selector: string; psk: Buffer },
    private readonly mono: () => number = () => Number(process.hrtime.bigint() / 1_000_000n),
    /**
     * The scopes this service can grant at all. A status-only owner (the default) refuses "workspace", alone or mixed with
     * another scope, before anything is issued or replaced; only an owner that explicitly enabled the workspace port offers it.
     */
    private readonly grantable: readonly Scope[] = ["status"],
  ) {}

  /** Everything ends: no grant survives, and nothing can be issued again. */
  close(): void {
    this.closed = true
    for (const selector of [...this.grants.keys()]) this.drop(selector)
  }

  private grantFor(selector: string): Grant | null {
    const grant = this.grants.get(selector)
    if (!grant) return null
    if (this.mono() >= grant.expires_at) {
      this.drop(selector) // it expired on the monotonic clock; it is gone, not paused
      return null
    }
    return grant
  }

  /** The key for a handshake identity, or null: unknown, revoked, expired or malformed all look the same to the peer. */
  keyFor(identity: string): Buffer | null {
    if (this.closed || !SELECTOR.test(identity)) return null
    if (identity === this.operator.selector) return this.operator.psk
    return this.grantFor(identity)?.psk ?? null
  }

  /** Who a handshake identity is right now, or null. */
  principalOf(identity: string): Principal | null {
    if (this.closed || !SELECTOR.test(identity)) return null
    if (identity === this.operator.selector) return { role: "operator", selector: identity, client_id: null }
    const grant = this.grantFor(identity)
    return grant ? { role: "client", selector: identity, client_id: grant.client_id } : null
  }

  /** Whether this principal is still good, judged now. Asked before every effect. */
  valid(principal: Principal): boolean {
    if (this.closed) return false
    if (principal.role === "operator") return principal.selector === this.operator.selector
    return this.grantFor(principal.selector) !== null
  }

  /** The next connection order for the principal's stable id. It only ever goes up within the incarnation. */
  connect(principal: Principal): number {
    if (principal.role === "operator") return ++this.operatorOrder
    const id = principal.client_id!
    const next = (this.orders.get(id) ?? 0) + 1
    this.orders.set(id, next)
    return next
  }

  /** A client connection is current only while it is the newest one of its stable id. The operator has no such rule. */
  current(principal: Principal, order: number): boolean {
    if (principal.role === "operator") return true
    return this.orders.get(principal.client_id!) === order
  }

  /**
   * Issue a grant for a stable client id. One-shot per context: the operation id is remembered for the whole incarnation
   * (never evicted), so replaying it can never disclose a key again, and a full budget refuses new issues instead of
   * forgetting old ones.
   */
  issue(
    context: string,
    input: { operation_id: unknown; client_id: unknown; lifetime_ms: unknown; scope: unknown },
  ): IssuedGrant {
    if (this.closed) throw new ServiceError("principal_refused", "The service is not accepting grants.")
    if (typeof input.operation_id !== "string" || !OPERATION_ID.test(input.operation_id))
      throw new ServiceError("bad_request", "A valid operation_id is required.")
    if (typeof input.client_id !== "string" || !CLIENT_ID.test(input.client_id))
      throw new ServiceError("bad_request", "A valid client_id is required.")
    const lifetime =
      input.lifetime_ms === undefined
        ? CLIENT_LIFETIME_DEFAULT_MS
        : Number.isSafeInteger(input.lifetime_ms) && (input.lifetime_ms as number) >= 1000
          ? Math.min(input.lifetime_ms as number, CLIENT_LIFETIME_MAX_MS)
          : -1
    if (lifetime < 0) throw new ServiceError("bad_request", "The lifetime must be a whole number of milliseconds.")
    // The scope is always explicit: nothing is granted by default, and a scope added later is an opt-in change.
    const scope = input.scope
    if (
      !Array.isArray(scope) ||
      scope.length === 0 ||
      scope.length > MAX_SCOPE_ITEMS ||
      !scope.every((item) => typeof item === "string" && (this.grantable as readonly string[]).includes(item)) ||
      new Set(scope).size !== scope.length
    )
      throw new ServiceError("bad_request", "Name each scope to grant once, from the scopes this service can grant.")
    // Agent discovery is only ever meaningful together with workspace access (and a current registration grant): never alone.
    if (scope.includes("agent_discover") && !scope.includes("workspace"))
      throw new ServiceError("bad_request", "Agent discovery needs workspace access in the same grant.")
    // Observing a project is a passive view and only ever meaningful with workspace access and a current registration grant.
    if (scope.includes("project_observe") && !scope.includes("workspace"))
      throw new ServiceError("bad_request", "Project observation needs workspace access in the same grant.")
    const key = context + "|" + input.operation_id
    if (this.issued.has(key))
      throw new ServiceError("principal_refused", "That operation was already used. No key is shown twice.", {
        reason: "replay",
      })
    if (this.issued.size >= MAX_ISSUE_OPERATIONS)
      throw new ServiceError("principal_refused", "No more grants can be issued by this service instance.", {
        reason: "limit",
      })
    if (!this.orders.has(input.client_id) && this.orders.size >= MAX_CLIENT_IDS)
      throw new ServiceError("principal_refused", "No more clients can be known to this service instance.", {
        reason: "limit",
      })
    let active = 0
    for (const grant of this.grants.values()) if (this.grantFor(grant.selector)) active++
    const previous = this.byClient.get(input.client_id)
    if (active - (previous ? 1 : 0) >= MAX_ACTIVE_GRANTS)
      throw new ServiceError("principal_refused", "Too many grants are active.", { reason: "limit" })
    this.issued.add(key) // remembered before anything is shown: an interrupted issue is never repeated
    if (previous) this.drop(previous) // rotation: the earlier grant ends at once
    const psk = randomBytes(32)
    const selector = randomBytes(16).toString("hex")
    this.grants.set(selector, {
      selector,
      psk,
      client_id: input.client_id,
      scope: scope as Scope[],
      expires_at: this.mono() + lifetime,
      revoked: false,
    })
    this.byClient.set(input.client_id, selector)
    if (!this.orders.has(input.client_id)) this.orders.set(input.client_id, 0)
    return {
      grant_id: selector,
      client_id: input.client_id,
      key: psk.toString("base64url"),
      scope: scope as Scope[],
      lifetime_ms: lifetime,
    }
  }

  /** End a grant: its key is wiped, it stops being a grant and is remembered (bounded) as ended. Null if it was not active. */
  private drop(selector: string): Grant | null {
    const grant = this.grants.get(selector)
    if (!grant) return null
    grant.revoked = true
    grant.psk.fill(0)
    this.grants.delete(selector)
    if (this.byClient.get(grant.client_id) === selector) this.byClient.delete(grant.client_id)
    this.ended.set(selector, true)
    while (this.ended.size > MAX_ENDED_GRANTS) this.ended.delete(this.ended.keys().next().value as string)
    return grant
  }

  /**
   * Revoke one grant. Revocation is always available: its operation ids are remembered in a bounded window that forgets
   * the oldest instead of refusing, which is safe because a revoke names one grant, and a replay of an old one finds it
   * already gone and cannot touch a newer one.
   */
  revoke(
    context: string,
    input: { operation_id: unknown; grant_id: unknown },
  ): { grant_id: string; revoked: boolean; state: "revoked" | "already_ended" | "unknown"; client_id: string | null } {
    if (typeof input.operation_id !== "string" || !OPERATION_ID.test(input.operation_id))
      throw new ServiceError("bad_request", "A valid operation_id is required.")
    if (typeof input.grant_id !== "string" || !SELECTOR.test(input.grant_id))
      throw new ServiceError("bad_request", "A valid grant_id is required.")
    const key = context + "|" + input.operation_id
    if (this.revoked.has(key))
      throw new ServiceError("principal_refused", "That operation was already used.", { reason: "replay" })
    if (this.revoked.size >= MAX_REVOKE_OPERATIONS) this.revoked.delete(this.revoked.values().next().value as string)
    this.revoked.add(key)
    // An expired grant is ended by being looked at; a grant that was already revoked, rotated or expired is reported as
    // exactly that, and nothing else (above all no successor of the same client) is touched.
    if (this.grantFor(input.grant_id) === null)
      return {
        grant_id: input.grant_id,
        revoked: false,
        state: this.ended.has(input.grant_id) ? "already_ended" : "unknown",
        client_id: null,
      }
    const grant = this.drop(input.grant_id)
    return { grant_id: input.grant_id, revoked: true, state: "revoked", client_id: grant ? grant.client_id : null }
  }

  /** What the operator may see: no key, no selector of a key, only what a grant is and how long it has. */
  list(): Array<{ grant_id: string; client_id: string; scope: Scope[]; expires_in_ms: number }> {
    const rows: Array<{ grant_id: string; client_id: string; scope: Scope[]; expires_in_ms: number }> = []
    for (const grant of this.grants.values()) {
      if (!this.grantFor(grant.selector)) continue
      rows.push({
        grant_id: grant.selector,
        client_id: grant.client_id,
        scope: grant.scope,
        expires_in_ms: Math.max(0, grant.expires_at - this.mono()),
      })
    }
    return rows
  }

  /** The scopes of a grant that is good right now, judged now (an expired one is gone), or null. Never a key. */
  scopesOf(selector: string): Scope[] | null {
    if (this.closed || !SELECTOR.test(selector)) return null
    const grant = this.grantFor(selector)
    return grant ? [...grant.scope] : null
  }

  /** The selectors that are no longer good: their live connections are closed before their next effect. */
  stale(selectors: Iterable<string>): string[] {
    const out: string[] = []
    for (const selector of selectors)
      if (selector !== this.operator.selector && !this.grantFor(selector)) out.push(selector)
    return out
  }

  get activeGrants(): number {
    return this.list().length
  }
}
