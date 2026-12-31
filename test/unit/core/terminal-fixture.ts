import assert from "node:assert/strict"
import { PassThrough, Writable } from "node:stream"
import { setTimeout as wait } from "node:timers/promises"
import { runTui, type TuiOptions } from "../../../src/tui/index.js"

export function terminal(projectDir: string | null, view: TuiOptions["view"] = "Overview") {
  // Only the transport is synthetic. Input bytes pass through Node's key
  // decoder, runTui, the controller and the named coordinator operations.
  const input = Object.assign(new PassThrough(), {
    isTTY: true,
    isRaw: false,
    setRawMode(raw: boolean) {
      this.isRaw = raw
      return this
    },
  })
  const frame: string[] = []
  let restored = false
  let afterScreen = ""
  const output = Object.assign(
    new Writable({
      write(chunk, _encoding, done) {
        const data = chunk.toString()
        const marker = "\x1b[?1049l"
        if (restored) afterScreen += data
        else if (data.includes(marker)) {
          restored = true
          afterScreen = data.slice(data.indexOf(marker) + marker.length)
        }
        for (const row of data.matchAll(/\x1b\[(\d+);1H\x1b\[2K([^\x1b]*)/gu)) frame[Number(row[1]) - 1] = row[2]!
        done()
      },
    }),
    { isTTY: true, columns: 134, rows: 30 },
  )
  const stop = new AbortController()
  const deadline = setTimeout(() => stop.abort(), 15000)
  const running = runTui({
    view,
    projectDir,
    color: false,
    input: input as unknown as NodeJS.ReadStream,
    output: output as unknown as NodeJS.WriteStream,
    error: output,
    signal: stop.signal,
  }).finally(() => clearTimeout(deadline))
  async function keys(bytes: string, pattern: RegExp) {
    if (bytes) input.write(bytes)
    for (let attempt = 0; attempt < 400; attempt++) {
      if (pattern.test(frame.slice(0, output.rows).join("\n"))) return
      await wait(10)
    }
    assert.match(frame.slice(0, output.rows).join("\n"), pattern)
  }
  // Each input event carries one key. Use keys() to exercise a single burst.
  function type(text: string) {
    for (const key of text) input.write(key)
  }
  async function confirm(word: string, pattern: RegExp) {
    type(word)
    await keys("\r", pattern)
  }
  return {
    input,
    output,
    frame,
    keys,
    type,
    confirm,
    running,
    stop,
    restored: () => restored,
    afterScreen: () => afterScreen,
  }
}
