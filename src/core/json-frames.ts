/** Newline-delimited local transports. Keep only one bounded frame in memory.
 * The consumer controls when reading the next request is safe. */
import { parseJsonDocument } from "./json-document.js"

export type JsonFrame = { line: string } | { error: "oversized" | "partial" | "utf8" }

/** A JSON value on one line even for readers that split at Unicode line boundaries. No trailing LF. */
export function jsonLine(value: unknown): string {
  return JSON.stringify(value).replace(
    /[\u0085\u2028\u2029]/g,
    (c) => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"),
  )
}

interface FrameLimits {
  /** Payload bytes, excluding LF. CR in a CRLF pair still consumes budget. */
  maxBytes: number
  /** Optional additional JavaScript UTF-16 limit for the native bridge. */
  maxUnits?: number
}

/** Process stdin supplies bytes. Decoded test or stream adapters can also
 * split a supplementary character between two string chunks. */
export async function* boundedJsonFrames(
  input: AsyncIterable<Uint8Array | string>,
  { maxBytes, maxUnits }: FrameLimits,
): AsyncGenerator<JsonFrame> {
  const frame = Buffer.allocUnsafe(maxBytes)
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })
  let used = 0
  let high = ""
  let dropping = false

  const append = (chunk: Uint8Array | string, start: number, end: number, complete: boolean) => {
    // Reject large decoded chunks before slicing or encoding a copy.
    if (used + high.length + end - start > maxBytes) return "oversized"
    if (typeof chunk === "string") {
      let part = high + chunk.slice(start, end)
      high = ""
      if (!complete && /[\uD800-\uDBFF]$/.test(part)) {
        high = part.slice(-1)
        part = part.slice(0, -1)
      }
      // In Unicode mode only an unpaired surrogate matches this range.
      if (/[\uD800-\uDFFF]/u.test(part)) return "utf8"
      if (used + Buffer.byteLength(part) > maxBytes) return "oversized"
      used += frame.write(part, used, "utf8")
    } else {
      if (high) return "utf8"
      frame.set(chunk.subarray(start, end), used)
      used += end - start
    }
    return undefined
  }

  function finish(complete: boolean): JsonFrame {
    let line: string
    try {
      // Decode only the bytes from this frame. A failed decode cannot
      // supply a replacement character or carry bytes into the next line.
      line = decoder.decode(frame.subarray(0, used))
    } catch {
      return { error: complete ? "utf8" : "partial" }
    }
    if (maxUnits !== undefined && line.length > maxUnits) return { error: "oversized" }
    if (!complete) return { error: "partial" }
    return { line: line.endsWith("\r") ? line.slice(0, -1) : line }
  }

  for await (const chunk of input) {
    let start = 0
    while (start < chunk.length) {
      const lf = typeof chunk === "string" ? chunk.indexOf("\n", start) : chunk.indexOf(10, start)
      const end = lf === -1 ? chunk.length : lf
      if (!dropping) {
        const error = append(chunk, start, end, lf !== -1)
        if (error) {
          dropping = true
          yield { error }
        }
      }
      if (lf === -1) break
      if (!dropping) yield finish(true)
      high = ""
      used = 0
      dropping = false
      start = lf + 1
    }
  }
  if (!dropping && (used || high)) yield finish(false)
}

/** Valid non-object JSON is a malformed request, distinct from a syntax
 * error for JSON-RPC. Only a strictly parsed object can be dispatched. */
export function parseFrameObject(line: string): Record<string, unknown> | null {
  if (!/^\uFEFF?[ \t\r\n]*\{/.test(line)) {
    JSON.parse(line)
    return null
  }
  return parseJsonDocument(line, "stdio request").parsed
}
