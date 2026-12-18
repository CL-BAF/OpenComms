/** Shared terminal and offline console check. Keep this pure and closed over
 * its arguments for embedding. A local queue receipt proves no host action. */
export function matchesQueueReceipt(args: Record<string, unknown>, value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false
  const data = value as Record<string, unknown>
  function uniqueIds(value: unknown): value is string[] {
    return (
      Array.isArray(value) &&
      value.length > 0 &&
      value.every((id) => typeof id === "string" && id.trim() !== "") &&
      new Set(value).size === value.length
    )
  }
  const expected = args.broadcast === true ? args.expected_recipients : [args.to]
  const actual = data.recipients
  const messages = data.message_ids
  return (
    data.delivery_status === "pending" &&
    typeof data.correlation_id === "string" &&
    !!data.correlation_id.trim() &&
    (args.reply_to !== undefined || /^cor_[a-f0-9]{32}$/.test(data.correlation_id)) &&
    data.queued !== false &&
    uniqueIds(expected) &&
    uniqueIds(actual) &&
    uniqueIds(messages) &&
    messages.every((id) => /^ocm_[a-f0-9]{32}$/.test(id)) &&
    actual.length === expected.length &&
    messages.length === expected.length &&
    expected.every((id) => actual.includes(id))
  )
}
