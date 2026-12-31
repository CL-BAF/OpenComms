/** Single-line presentation shared by the console and TUI. */
export function cleanDisplayLine(value: unknown): string {
  return cleanDisplayText(value)
}

/** Quote unexpected formatting in human-facing peer data. Keep this self-contained
 * for the offline console. A whole emoji must match, so a suffix cannot disappear
 * into a preceding flag or joined grapheme. An exact field uses a JSON string
 * for hidden code points, non-NFC sequences or a leading quote, so a literal
 * marker or escape cannot imitate the displayed value. Use "json" for text
 * that is already JSON. The original wire data is unchanged. */
export function showFormatting(value: string, exact: boolean | "json" = false): string {
  const invisible = /[\p{Default_Ignorable_Code_Point}\p{Cf}\u2800]/u
  const nonCanonical = exact && value !== value.normalize("NFC")
  if (!invisible.test(value) && !nonCanonical)
    return exact === true && value.startsWith('"') ? JSON.stringify(value) : value
  const codePoint = (ch: string) => "[U+" + ch.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0") + "]"
  if (exact) {
    // Escape each UTF-16 unit in JSON, including both halves of a supplementary
    // selector. Keep a literal backslash distinct from an escaped character.
    if (exact === true) value = JSON.stringify(value)
    const escape = (ch: string) =>
      ch.replace(/[^]/g, (unit) => "\\u" + unit.charCodeAt(0).toString(16).padStart(4, "0"))
    const hidden = new RegExp(invisible.source, "gu")
    if (!nonCanonical) return value.replace(hidden, escape)
    // Filesystems can distinguish composed and decomposed names. Mark only
    // the affected clusters, never change the identity by normalizing it.
    let quoted = ""
    for (const { segment } of new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(value)) {
      quoted += segment.replace(segment === segment.normalize("NFC") ? hidden : /[^\x20-\x7e]/gu, escape)
    }
    return quoted
  }
  let emoji: RegExp | undefined
  try {
    emoji = new RegExp("^\\p{RGI_Emoji}$", "v")
  } catch {
    // Older webviews show code points for unrecognized sequences.
  }
  let shown = ""
  for (const { segment, index } of new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(value)) {
    if (
      !invisible.test(segment) ||
      emoji?.test(segment) ||
      /^\p{Emoji}[\ufe0e\ufe0f]$/u.test(segment) ||
      /^\p{Ideographic}[\ufe00-\ufe0f\u{e0100}-\u{e01ef}]$/u.test(segment) ||
      /^[\u1820-\u18aa][\u180b-\u180d\u180f]$/u.test(segment)
    ) {
      shown += segment
      continue
    }
    let offset = index
    for (const ch of segment) {
      // Preserve one joining control between letters (or after a vowel mark
      // or virama) in scripts that use it. Never grant this to a run of controls.
      const join =
        (ch === "\u200c" || ch === "\u200d") &&
        /(?<![\p{Default_Ignorable_Code_Point}\p{Script=Latin}])(?<=[\p{Letter}\p{Mark}])$/u.test(
          value.slice(Math.max(0, offset - 2), offset),
        ) &&
        /^(?![\p{Default_Ignorable_Code_Point}\p{Script=Latin}])\p{Letter}/u.test(value.slice(offset + 1, offset + 3))
      shown += join || !invisible.test(ch) ? ch : codePoint(ch)
      offset += ch.length
    }
  }
  return shown
}

/** Keep this function self-contained. The offline console uses the same filter.
 * In a labelled peer quotation, retain line boundaries until after masking. A header
 * covers one line, while a split assignment, quoted value or private key can span several. */
export function cleanDisplayText(value: unknown, multiline = false): string {
  if (typeof value !== "string") return typeof value === "number" || typeof value === "boolean" ? String(value) : ""
  const input = value.slice(0, 131072)
  const safe = multiline
    ? input
        .replace(/\r\n?|\u2028|\u2029/g, "\n")
        .replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, " ")
        .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/gi, "[REDACTED]")
    : input
        .replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g, " ")
        .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----.*$/gi, "[REDACTED]")
  return (
    safe
      .replace(/\b(?:authorization|set-cookie|cookie|proxy-authorization)\s*:\s*.*$/gim, "[REDACTED]")
      .replace(/\b(?:Bearer|Basic)\s+\S+/gi, "[REDACTED]")
      .replace(
        /--(?:password|passphrase|secret|token|api[-_]?key|access[-_]?key|private[-_]?key)\s+.*$/gim,
        "[REDACTED]",
      )
      // User information also occurs in database, repository and custom
      // connection URLs. Protect network-path references without a scheme too.
      .replace(/(?:\b[a-z][a-z0-9+.-]{0,63}:)?\/\/[^/\s]*@/gi, "[REDACTED]@")
      .replace(
        /(?:password|passphrase|secret|token|api[_ -]?key|credential|access[_ -]?key|private[_ -]?key|session[_ -]?cookie)["']?\s*[:=]\s*(?:"[^"]*(?:"|$)|'[^']*(?:'|$)|[^\s,;]+)/gi,
        "[REDACTED]",
      )
      .replace(
        /\b(?:sk-[a-z0-9_-]{8,}|gh[pousr]_[a-z0-9_-]{8,}|github_pat_[a-z0-9_-]+|AKIA[A-Z0-9]{16}|eyJ[\w-]+\.[\w-]+\.[\w-]+)/gi,
        "[REDACTED]",
      )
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
