import assert from "node:assert/strict"

/** Fixed Windows console observations. This deliberately does not use the
 * application's own width estimator, which is optimized for joined glyphs. */
export const terminalSamples = [
  "\u1100".repeat(110),
  "👩‍👩‍👧‍👧".repeat(12),
  "🇦🇺".repeat(24),
  "\u{17000}".repeat(50),
  "\u{1b000}".repeat(50),
  "ก\u0e33".repeat(55),
  "e" + "\u0301".repeat(105),
]

/** Unwrap the presentation only. Both quoted fields must contain the entire proposed command. */
export function assertQuotedCommand(visible: string, command: string) {
  assert.doesNotMatch(visible, /\u200d/)
  const scope = /^Scope · (.*)$/m.exec(visible)?.[1]
  const encoded = /^Scope \(JSON\) · (.*)$/m.exec(visible)?.[1]
  assert.equal(encoded === undefined ? scope : JSON.parse(encoded), command, visible)
  const args = /^Arguments · (.*)$/m.exec(visible)?.[1]
  assert.ok(args, visible)
  assert.deepEqual(JSON.parse(args), { command }, visible)
}

export function consoleCells(line: string) {
  let size = 0
  for (const ch of line) {
    if (ch === "\u200d") continue
    size += ch === "\u1100" || ch.length === 2 ? 2 : 1
  }
  return size
}
