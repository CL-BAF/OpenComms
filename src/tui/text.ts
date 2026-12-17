import { stripVTControlCharacters } from "node:util"
import { redactDiagnostic } from "../gui/contracts.js"

/** Never pass data from a project, host, transcript or user through to the terminal control plane. */
export function clean(value: unknown): string {
  if (typeof value !== "string") return typeof value === "number" || typeof value === "boolean" ? String(value) : ""
  const line = stripVTControlCharacters(value.slice(0, 131072))
    .replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g, " ")
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----.*$/gi, "[REDACTED]")
    .replace(/\b(?:authorization|set-cookie|cookie|proxy-authorization)\s*:\s*.*$/gi, "[REDACTED]")
    .replace(/\b(?:Bearer|Basic)\s+\S+/gi, "[REDACTED]")
    .replace(/\b(?:https?|wss?|ftp):\/\/[^/\s]*@/gi, "[REDACTED]@")
    .replace(
      /(?:password|passphrase|secret|token|api[_ -]?key|credential|access[_ -]?key|private[_ -]?key|session[_ -]?cookie)["']?\s*[:=]\s*(?:"[^"]*(?:"|$)|'[^']*(?:'|$)|[^\s,;]+)/gi,
      "[REDACTED]",
    )
    .replace(
      /\b(?:sk-[a-z0-9_-]{8,}|gh[pousr]_[a-z0-9_-]{8,}|github_pat_[a-z0-9_-]+|AKIA[A-Z0-9]{16}|eyJ[\w-]+\.[\w-]+\.[\w-]+)/gi,
      "[REDACTED]",
    )
  return redactDiagnostic(line)
}

const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" })
const singleWidth = /^[\x20-\x7e]*$/
function columns(cluster: string): number {
  if (/^\p{Mark}+$|^[\u200b-\u200f\ufeff]+$/u.test(cluster)) return 0
  return /[\u1100-\u115f\u2329\u232a\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe10-\ufe6f\uff01-\uff60\uffe0-\uffe6\u{20000}-\u{3fffd}]|\p{Emoji_Presentation}|\uFE0F/u.test(
    cluster,
  )
    ? 2
    : 1
}
export function width(text: string): number {
  if (singleWidth.test(text)) return text.length
  let n = 0
  for (const { segment } of segmenter.segment(text)) n += columns(segment)
  return n
}

/** Return a single display-safe, optionally padded cell. ANSI styling is applied only afterwards. */
export function fit(text: string, limit: number, pad = false): string {
  if (limit < 1) return ""
  let size = 0
  let clipped = ""
  if (singleWidth.test(text)) {
    clipped = text.length > limit ? text.slice(0, limit - 1) + "…" : text
    size = clipped.length
  } else {
    for (const { segment, index } of segmenter.segment(text)) {
      const n = columns(segment)
      if (size + n > limit || (size + n === limit && index + segment.length < text.length)) {
        clipped += "…"
        size++
        break
      }
      clipped += segment
      size += n
    }
  }
  return pad ? clipped + " ".repeat(Math.max(0, limit - size)) : clipped
}

export function wrap(lines: string[], limit: number, maxRows = 2000): string[] {
  const rows: string[] = []
  if (limit < 2) return rows
  for (const raw of lines) {
    const text = clean(raw)
    let size = 0
    let start = 0
    let boundary = 0
    let boundaryWidth = 0
    if (text.length > limit / 2) {
      for (const { segment, index } of segmenter.segment(text)) {
        const n = columns(segment)
        if (size + n > limit) {
          const split = boundary > start && size - boundaryWidth + n <= limit ? boundary : index
          rows.push(text.slice(start, split))
          if (rows.length >= maxRows) return [...rows, "… Display limit reached"]
          start = split
          size = split === index ? 0 : size - boundaryWidth
        }
        size += n
        if (segment === " " || segment === "/" || segment === "\\") {
          boundary = index + segment.length
          boundaryWidth = size
        }
      }
    }
    rows.push(text.slice(start))
    if (rows.length >= maxRows) return [...rows, "… Display limit reached"]
  }
  return rows
}
