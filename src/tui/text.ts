import { stripVTControlCharacters } from "node:util"
import { cleanDisplayLine } from "../core/display.js"
import { redactDiagnostic } from "../gui/contracts.js"

export function countLabel(count: number, noun: string): string {
  return count + " " + noun + (count === 1 ? "" : "s")
}

/** Never pass data from a project, host, transcript or user through to the terminal control plane. */
export function clean(value: unknown): string {
  if (typeof value !== "string") return typeof value === "number" || typeof value === "boolean" ? String(value) : ""
  const line = cleanDisplayLine(stripVTControlCharacters(clip(value, 131072)))
  return redactDiagnostic(line)
}

export const hiddenPath =
  "This path cannot be shown safely. The terminal hides text that looks like credentials and cannot copy a hidden path."
export const readablePath = (path: string) => clean(path) === path && !path.includes("[REDACTED]")

const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" })
const singleWidth = /^[\x20-\x7e]*$/

/** UTF-16 index where the grapheme cluster before `cursor` starts. Editing by
 * cluster keeps emoji ZWJ sequences and combining marks intact. */
export function clusterStart(value: string, cursor: number): number {
  if (cursor <= 0) return 0
  const index = Math.min(cursor, value.length)
  return segmenter.segment(value).containing(index - 1)?.index ?? index - 1
}

/** UTF-16 index just after the grapheme cluster at `cursor`. */
export function clusterEnd(value: string, cursor: number): number {
  if (cursor >= value.length) return value.length
  const index = Math.max(0, cursor)
  const found = segmenter.segment(value).containing(index)
  return found ? found.index + found.segment.length : index + 1
}

function columns(cluster: string): number {
  if (/^\p{Mark}+$|^[\u200b-\u200f\ufeff]+$/u.test(cluster)) return 0
  return /[\u1100-\u115f\u2329\u232a\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe10-\ufe6f\uff01-\uff60\uffe0-\uffe6\u{1f1e6}-\u{1f1ff}\u{20000}-\u{3fffd}]|\p{Emoji_Presentation}|\uFE0F/u.test(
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

/** At most `max` UTF-16 units of `value`, cut only between grapheme clusters, so a joined emoji, a flag, a pair or a mark is never split. */
export function clip(value: string, max: number): string {
  if (value.length <= max) return value
  let end = 0
  for (const { segment, index } of segmenter.segment(value.slice(0, Math.min(value.length, max + 64)))) {
    if (index + segment.length > max) break
    end = index + segment.length
  }
  return value.slice(0, end)
}

/**
 * The last part of `value` that fits in `limit` columns, starting on a cluster boundary, with a leading ellipsis when
 * anything was left off. The cursor never lands inside a joined sequence because nothing here splits one.
 */
export function tail(value: string, limit: number): string {
  if (limit < 1) return ""
  if (width(value) <= limit) return value
  const clusters = [...segmenter.segment(value)].map((part) => part.segment)
  let size = 1 // the ellipsis
  const kept: string[] = []
  for (let i = clusters.length - 1; i >= 0; i--) {
    const n = columns(clusters[i]!)
    if (size + n > limit) break
    kept.unshift(clusters[i]!)
    size += n
  }
  return "…" + kept.join("")
}

/**
 * Join short hints with three spaces, keeping each whole: a hint that does not fit is dropped (the later, less
 * important ones first), never cut in the middle of a word or a key name.
 */
export function hints(parts: string[], limit: number): string {
  let out = ""
  for (const part of parts) {
    const next = out ? out + "   " + part : " " + part
    if (width(next) > limit) continue
    out = next
  }
  // A single hint that is too long on its own is still shown (and clipped by the cell), never silently dropped.
  return out || (parts[0] ? " " + parts[0] : "")
}

/**
 * The editor measures joined glyphs. A console can instead advance for each
 * scalar, even for a mark or a joiner. Budget two cells per non-ASCII scalar
 * when wrapping evidence so a later redraw cannot erase a wrapped suffix.
 */
function rowBudget(value: string): number {
  let cells = 0
  for (const ch of value) cells += ch.charCodeAt(0) < 128 ? 1 : 2
  return cells
}

function* rowUnits(value: string, limit: number) {
  for (const { segment, index } of segmenter.segment(value)) {
    const cells = rowBudget(segment)
    if (cells <= limit) {
      yield { segment, index, cells }
      continue
    }
    // A single cluster can contain arbitrarily many letters or marks.
    // Only break such a cluster if it cannot fit even on an empty row.
    let offset = index
    for (const ch of segment) {
      yield { segment: ch, index: offset, cells: rowBudget(ch) }
      offset += ch.length
    }
  }
}

export function wrap(
  lines: string[],
  columnsAvailable: number,
  maxRows = 2000,
  quoted?: ReadonlySet<number>,
  indentContinuation = false,
): string[] {
  const rows: string[] = []
  if (columnsAvailable < 2) return rows
  for (const [i, raw] of lines.entries()) {
    const prefix = quoted?.has(i) ? "│ " : ""
    const continuation = prefix && indentContinuation ? "│   " : prefix
    // Reserve the continuation indent even on the first row. A word that
    // crosses the boundary must still fit after it moves to the next row.
    const limit = columnsAvailable - rowBudget(continuation)
    if (limit < 2) return rows
    const text = clean(raw)
    let size = 0
    let start = 0
    let boundary = 0
    let boundaryWidth = 0
    if (text.length > limit / 2) {
      for (const { segment, index, cells: n } of rowUnits(text, limit)) {
        if (size + n > limit) {
          const split = boundary > start && size - boundaryWidth + n <= limit ? boundary : index
          rows.push((start ? continuation : prefix) + text.slice(start, split))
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
    rows.push((start ? continuation : prefix) + text.slice(start))
    if (rows.length >= maxRows) return [...rows, "… Display limit reached"]
  }
  return rows
}
