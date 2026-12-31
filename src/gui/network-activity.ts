/** Display only. A peer body belongs in a labelled region, never in a control, header or link. */
export function networkBody(value: unknown, [start, end]: readonly [string, string]): string | null {
  if (typeof value !== "string" || !value.startsWith(start) || !value.endsWith(end)) return null
  const body = value.slice(start.length, -end.length)
  return !body.trim() || /<<<(END_)?UNTRUSTED_PEER_MESSAGE>>>/i.test(body) ? null : body
}

/** Compare with the framed body before wrapping. A transport may already have masked it.
 * Keep the warning outside the untrusted quote. */
export function networkPeerDisplay(
  body: string | null,
  filter: (value: string, multiline: boolean) => string,
  showFormatting: (value: string) => string,
) {
  if (body === null) return { text: "Unverified content hidden.", hidden: true }
  const expected = body.replace(/\r\n?|\u2028|\u2029/g, "\n").replace(/\t/g, " ")
  const safe = filter(body, true)
  const text = showFormatting(safe)
  if (text !== safe) {
    // A formatting character can split a credential label. Never reveal its
    // value by showing the annotation in place of the original character.
    const plain = expected.replace(/[\p{Default_Ignorable_Code_Point}\p{Cf}\u2800]/gu, "")
    if (filter(plain, true) !== plain) return { text: "[REDACTED] · Invisible formatting", hidden: true }
  }
  return { text, hidden: text !== expected || text.includes("[REDACTED]") }
}

export function networkDelivery(status: string, delay?: string): string {
  if (status === "queued" && delay === "clock_skew") return "Waiting for clocks"
  switch (status) {
    case "queued":
      return "Queued"
    case "accepted":
      return "Delivered to inbox"
    case "acknowledged":
      return "Acknowledged"
    case "expired":
      return "Expired"
    case "cancelled":
      return "Cancelled"
    case "refused":
      return "Refused"
    default:
      return "Unknown"
  }
}
