/**
 * Who a conversation may be sent to (OC21-A45).
 *
 * An agent's stored context (its history, its summaries, the inputs waiting for it, the standing allows it was given)
 * was built for one destination in one project. Pointing the agent somewhere else must not carry that material along
 * unreviewed. A destination here is the provider target and model; the project is its stored binding. Everything kept
 * about either is NONSECRET by construction: no credential value, no header value, no query string or user info of a URL,
 * and nothing derived from any of them. What cannot be recorded (a header value, a secret in an address) is only
 * flagged as `opaque`, and an opaque destination is told apart across a restart by the settings revision alone.
 */
import { createHash } from "node:crypto"
import type { ProviderConfig } from "./providers/types.js"

/** The nonsecret facts about a destination. */
export interface Destination {
  provider: string
  kind: string
  /** Scheme, host and port only. No path (a short one can be private too), no user info, no query, no fragment. */
  endpoint: string
  /** The credential REFERENCE ("none", or a source and a name), never a value. */
  credential: string
  model: string
  /** Names of routing headers, sorted. Their values are not recorded anywhere. */
  header_names: string[]
  /**
   * The route or headers carry something that is not recorded (any path beyond the host, a query, user info, a header
   * value), so equality cannot be proven from these facts alone: only the live settings of one process, or the
   * unchanged settings revision, can prove it.
   */
  opaque: boolean
}

export interface ContextRecord {
  destination: Destination
  /** A digest of the nonsecret facts above (and so of nothing secret). */
  digest: string
  /**
   * An independent random identifier of THIS authorization of the context, unrelated to any address, header or secret.
   * Standing allows are tied to it, not to the destination facts (which cannot tell opaque routes apart). A new one
   * is made for every new binding, every review and every Fresh, so an allow can never pass to a context that was
   * authorized afresh, not even after the settings travel back to what they once were.
   */
  generation: string
  /** The project's stored binding: a digest, independent of any display label. */
  workspace: string
  /** The settings revision it was bound under; kept only for an opaque destination. */
  revision?: string
  bound_at: number
  /** Why this context is held, until the operator reviews it. */
  held?: { reason: "destination" | "workspace" | "legacy" | "ambiguous" | "interrupted"; at: number }
  /** A review's Fresh in progress. Written before the history moves, resolved by the commit that follows. */
  transition?: { kind: "fresh"; archive: string; at: number }
}

/** The origin of an address (scheme, host, port) and whether anything else about it was left out. */
export function endpointOf(url: string): { endpoint: string; opaque: boolean } {
  try {
    const parsed = new URL(url)
    const hasMore =
      !!parsed.username || !!parsed.password || !!parsed.search || !!parsed.hash || !["", "/"].includes(parsed.pathname)
    // A raw address that normalizes to the same origin but was written differently (a trailing separator pair, say)
    // is still "more" than the origin: it is compared in memory, exactly, never recorded.
    return {
      endpoint: `${parsed.protocol}//${parsed.host}`,
      opaque: hasMore || url.replace(/\/+$/, "") !== parsed.origin,
    }
  } catch {
    return { endpoint: "unparseable", opaque: true }
  }
}

/**
 * The exact target of a provider as it is configured right now, for comparison INSIDE one process only. It contains the
 * address as written and every header value, so it is never stored, logged, shown or sent anywhere.
 */
export function liveTarget(config: ProviderConfig | undefined): string {
  if (!config) return "none"
  const headers = Object.entries(config.headers ?? {}).sort(([a], [b]) => (a < b ? -1 : 1))
  return JSON.stringify([config.id, config.kind, config.base_url, config.credential, headers])
}

export function describeDestination(config: ProviderConfig | undefined, model: string): Destination | null {
  if (!config) return null
  const { endpoint, opaque } = endpointOf(config.base_url)
  const headerNames = Object.keys(config.headers ?? {}).sort()
  const credential =
    config.credential.source === "none" ? "none" : `${config.credential.source}:${String(config.credential.name ?? "")}`
  return {
    provider: config.id,
    kind: config.kind,
    endpoint,
    credential,
    model,
    header_names: headerNames,
    opaque: opaque || headerNames.length > 0,
  }
}

const sha = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex")

export const destinationDigest = (d: Destination): string =>
  sha([d.provider, d.kind, d.endpoint, d.credential, d.model, d.header_names, d.opaque])

/** What an agent's material is, counted (not copied): the basis of a review and of its consent. */
export interface Material {
  history: number
  /** The last stored history entry's time: with the count, a marker for "the same history". */
  last: number
  queued: string[]
  tasks: string[]
  notes: number
  grants: number
  /** A digest of the exact content of all of it, so that a change which keeps every count is still a change. */
  digest: string
}

export const emptyMaterial = (m: Material): boolean =>
  m.history === 0 && m.queued.length === 0 && m.tasks.length === 0 && m.notes === 0

export interface Current {
  destination: Destination
  digest: string
  workspace: string
  revision: string
}

export type Verdict = { ok: true } | { ok: false; reason: NonNullable<ContextRecord["held"]>["reason"] }

/** Is a stored record still the one for what is configured now? */
export function judge(record: ContextRecord, now: Current): Verdict {
  if (record.held) return { ok: false, reason: record.held.reason }
  if (record.transition) return { ok: false, reason: "interrupted" }
  if (record.workspace !== now.workspace) return { ok: false, reason: "workspace" }
  if (record.digest !== now.digest) return { ok: false, reason: "destination" }
  // The facts match, but they cannot prove equality for an address or headers that carry unrecorded values: only the
  // settings revision it was bound under can, so any other revision is an ambiguity to be reviewed.
  // Ambiguity is judged against BOTH the recorded and the current destination, independently: a record that claims to be
  // plain does not make an opaque current route comparable.
  if ((record.destination.opaque || now.destination.opaque) && record.revision !== now.revision)
    return { ok: false, reason: "ambiguous" }
  return { ok: true }
}

export const HELD_TEXT: Record<NonNullable<ContextRecord["held"]>["reason"], string> = {
  destination:
    "The provider destination changed after this agent's conversation was built, so nothing was sent. Review the context before it continues.",
  workspace:
    "This conversation belongs to a different project location, so nothing was sent. Review the context before it continues.",
  legacy:
    "This agent has stored context that was never tied to a destination, so nothing was sent. Review the context before it continues.",
  ambiguous:
    "The provider's address or routing headers may have changed (they cannot be compared safely), so nothing was sent. Review the context before it continues.",
  interrupted: "A context change was interrupted, so nothing was sent. Review the context before it continues.",
}
