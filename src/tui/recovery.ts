/** Project-wide operator recovery is metadata only. Never use a channel name,
 * a pagination cursor, a display label or a row index as a delivery ID. */
import type { Fields } from "./backend.js"
import { clean } from "./text.js"

export const unresolved = "@unresolved"
export const recoveryPageSize = 100
const validId = (value: unknown, pattern: RegExp) => (typeof value === "string" && pattern.test(value) ? value : null)
const boundary = /^(ocm|hold)_[a-f0-9]{32}$/

/** Both live timelines and the project recovery view use the same receipt. */
export function matchesDeliveryReceipt(request: Fields, receipt: Fields): boolean {
  if (typeof request.message_id !== "string" || !request.message_id || request.message_id !== receipt.message_id)
    return false
  switch (request.decision) {
    case "accepted":
      return receipt.delivery_status === "delivered"
    case "reject":
      return receipt.delivery_status === "rejected"
    case "retry":
      return receipt.delivery_status === "pending"
    default:
      return false
  }
}

export function recoveryPage(data: Fields, pages: readonly (number | string)[] = []): Fields | null {
  const { messages, total, next_before_id: next } = data
  const older = pages.length > 0
  if (
    !Array.isArray(messages) ||
    messages.length > recoveryPageSize ||
    typeof total !== "number" ||
    !Number.isSafeInteger(total) ||
    (older && !validId(pages.at(-1), boundary))
  )
    return null
  // On older pages the exclusive boundary must still be on hold. Every
  // record before it may have settled since the operator chose Older.
  const minimum = messages.length + (older ? 1 : 0)
  const cursor = validId(next, boundary)
  if (total < minimum || (!older && next == null && total !== messages.length)) return null
  if (next != null && (!cursor || !messages.length || total <= minimum || pages.includes(cursor))) return null
  const rows: Fields[] = []
  const seen = new Set<string>()
  for (const item of messages as unknown[]) {
    if (!item || typeof item !== "object" || Array.isArray(item)) return null
    const row = item as Fields
    const id = validId(row.message_id, /^ocm_[a-f0-9]{32}$/)
    if (id && (seen.has(id) || pages.includes(id))) return null
    if (id) seen.add(id)
    const attempts =
      typeof row.attempts === "number" && Number.isSafeInteger(row.attempts) && row.attempts >= 0 ? row.attempts : null
    const status = row.delivery_status
    if (status !== "uncertain" && status !== "in_flight") return null
    const resolvable = id && attempts !== null && (status === "uncertain" || row.owner_lost === true)
    const allowed = row.allowed_decisions
    // Whitelist only the metadata exposed by the recovery contract. Even if
    // a different coordinator returns a full envelope, never cache its text.
    rows.push({
      message_id: id,
      channel_id: validId(row.channel_id, /^chn_[a-f0-9]{32}$/),
      correlation_id: validId(row.correlation_id, /^cor_[a-f0-9]{32}$/),
      attempts,
      delivery_status: status,
      timestamp: typeof row.timestamp === "number" ? row.timestamp : null,
      delivery_started_at: typeof row.delivery_started_at === "number" ? row.delivery_started_at : null,
      provenance: validId(row.provenance, /^(operator|notice|untrusted_peer)$/),
      channel_lifecycle: validId(row.channel_lifecycle, /^(active|saved|deleted|missing)$/),
      owner_lost: typeof row.owner_lost === "boolean" ? row.owner_lost : null,
      reason: clean(row.reason),
      retry_blocker: clean(row.retry_blocker),
      allowed_decisions:
        resolvable && Array.isArray(allowed)
          ? ["accepted", "reject"].filter((decision) => allowed.includes(decision))
          : [],
    })
  }
  const last = rows.at(-1)?.message_id
  if (cursor && (last ? cursor !== last : !cursor.startsWith("hold_"))) return null
  return { total, messages: rows, next_before_id: cursor }
}
