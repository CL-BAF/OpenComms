/** Server-sent event parsing for streamed model responses. */

export interface SseEvent {
  event: string
  data: string
}

/** Largest single event accepted. A provider that streams one unbounded line is
 * treated as a protocol failure rather than buffered without limit. */
export const MAX_SSE_EVENT_BYTES = 4 * 1024 * 1024

/**
 * Parse a byte stream as server-sent events (WHATWG rules: LF, CR or CRLF line
 * ends, "data" lines joined with LF, comments ignored, an event dispatched on a
 * blank line). The final event is dispatched only if the stream ends with a
 * blank line, as the specification requires.
 */
export async function* parseSse(body: AsyncIterable<Uint8Array>): AsyncGenerator<SseEvent> {
  const decoder = new TextDecoder("utf-8")
  let buffer = ""
  let event = ""
  let data: string[] = []
  let size = 0
  let pendingCr = false

  const take = function* (text: string): Generator<SseEvent> {
    buffer += text
    // A CR that ended the previous chunk may be the first half of a CRLF.
    if (pendingCr && buffer.length) {
      if (buffer[0] === "\n") buffer = buffer.slice(1)
      pendingCr = false
    }
    for (;;) {
      const lf = buffer.indexOf("\n")
      const cr = buffer.indexOf("\r")
      let end = lf
      if (cr !== -1 && (lf === -1 || cr < lf)) end = cr
      if (end === -1) break
      const line = buffer.slice(0, end)
      if (buffer[end] === "\r") {
        if (end + 1 < buffer.length) buffer = buffer.slice(end + (buffer[end + 1] === "\n" ? 2 : 1))
        else {
          buffer = ""
          pendingCr = true
        }
      } else buffer = buffer.slice(end + 1)
      if (line === "") {
        if (data.length) yield { event: event || "message", data: data.join("\n") }
        event = ""
        data = []
        size = 0
        continue
      }
      if (line.startsWith(":")) continue
      const colon = line.indexOf(":")
      const field = colon === -1 ? line : line.slice(0, colon)
      let value = colon === -1 ? "" : line.slice(colon + 1)
      if (value.startsWith(" ")) value = value.slice(1)
      if (field === "data") {
        size += value.length
        if (size > MAX_SSE_EVENT_BYTES) throw new SseOverflow()
        data.push(value)
      } else if (field === "event") event = value
    }
    if (buffer.length > MAX_SSE_EVENT_BYTES) throw new SseOverflow()
  }

  for await (const chunk of body) yield* take(decoder.decode(chunk, { stream: true }))
  yield* take(decoder.decode())
}

export class SseOverflow extends Error {
  constructor() {
    super("A streamed event exceeded the size limit.")
    this.name = "SseOverflow"
  }
}
