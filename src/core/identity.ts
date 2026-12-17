/** Validate opaque record keys before indexing maps from JSON or host input. */
export function safeKey(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.trim().length > 0 &&
    value.length <= 256 &&
    !/[\x00-\x1f\x7f]/.test(value) &&
    !Object.hasOwn(Object.prototype, value) &&
    value !== "prototype"
  )
}

export function validMemberId(value: unknown): value is string {
  return safeKey(value) && value === value.trim() && !/^operator(?:$|-node_)/i.test(value)
}

/** Use identical native routing syntax on all identity boundaries. */
export function validNativeSession(value: unknown): value is string {
  return safeKey(value) && value === value.trim() && !value.startsWith("-") && !/[\uD800-\uDFFF]/u.test(value)
}
