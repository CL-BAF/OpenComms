/** A pure, single-line presentation filter shared by the console and TUI.
 * Keep this function closed over its argument. ui.ts serializes it into the offline client.
 * The transport also withholds coordinator secrets before data reaches either surface. */
export function cleanDisplayLine(value: unknown): string {
  if (typeof value !== "string") return typeof value === "number" || typeof value === "boolean" ? String(value) : ""
  return value
    .slice(0, 131072)
    .replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g, " ")
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----.*$/gi, "[REDACTED]")
    .replace(/\b(?:authorization|set-cookie|cookie|proxy-authorization)\s*:\s*.*$/gi, "[REDACTED]")
    .replace(/\b(?:Bearer|Basic)\s+\S+/gi, "[REDACTED]")
    .replace(/--(?:password|passphrase|secret|token|api[-_]?key|access[-_]?key|private[-_]?key)\s+.*$/gi, "[REDACTED]")
    .replace(/\b(?:https?|wss?|ftp):\/\/[^/\s]*@/gi, "[REDACTED]@")
    .replace(
      /(?:password|passphrase|secret|token|api[_ -]?key|credential|access[_ -]?key|private[_ -]?key|session[_ -]?cookie)["']?\s*[:=]\s*(?:"[^"]*(?:"|$)|'[^']*(?:'|$)|[^\s,;]+)/gi,
      "[REDACTED]",
    )
    .replace(
      /\b(?:sk-[a-z0-9_-]{8,}|gh[pousr]_[a-z0-9_-]{8,}|github_pat_[a-z0-9_-]+|AKIA[A-Z0-9]{16}|eyJ[\w-]+\.[\w-]+\.[\w-]+)/gi,
      "[REDACTED]",
    )
}

/** Bounded operator-facing event text. Remove known project capabilities
 * before applying the generic line filter or shortening the preview. */
export function displayEvent(value: unknown, secrets: string[], max = 3000) {
  if (typeof value !== "string") return ""
  let text = value
  for (const secret of secrets) if (secret) text = text.split(secret).join("[REDACTED]")
  const line = cleanDisplayLine(text)
  if (line.length <= max) return line
  const end = /[\uD800-\uDBFF]/.test(line[max - 1]!) ? max - 1 : max
  return line.slice(0, end) + "…"
}
