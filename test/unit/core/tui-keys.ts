/** Shared keystrokes and review checks for project and projectless terminal journeys. */
import assert from "node:assert/strict"
import type { TuiController, Stroke } from "../../../src/tui/controller.js"
import { render } from "../../../src/tui/screen.js"
import { width } from "../../../src/tui/text.js"

export async function press(model: TuiController, ...keys: (string | Stroke)[]) {
  for (const key of keys) {
    const stroke =
      typeof key !== "string"
        ? key
        : key.startsWith("text:")
          ? { character: key.slice(5) }
          : key.startsWith("^")
            ? { name: key.slice(1), ctrl: true }
            : key.length === 1
              ? { name: key, character: key }
              : { name: key }
    assert.equal(await model.key(stroke), false, "Unexpected exit from " + model.heading)
  }
}
export function fits(model: TuiController) {
  for (const [columns, rows] of [
    [134, 36],
    [90, 20],
    [67, 13],
    [36, 10],
  ] as const) {
    const frame = render(model, columns, rows, false)
    assert.equal(frame.length, rows)
    for (const line of frame) {
      assert.doesNotMatch(line, /[\x00-\x1f\x7f-\x9f]/u)
      assert.ok(width(line) <= columns - 1, JSON.stringify({ line, columns }))
    }
  }
}
export const display = (model: TuiController, columns = 80, rows = 24) => render(model, columns, rows, false).join("\n")
export async function reviewed(model: TuiController, word = "yes", columns = 80, rows = 24) {
  let page = display(model, columns, rows)
  assert.equal(model.modal?.kind, "confirm", page)
  let steps = 0
  while (model.modal.reviewNext !== undefined) {
    assert.ok(steps++ < 500, "review stopped advancing")
    await press(model, "return")
    page = display(model, columns, rows)
  }
  assert.equal(model.modal.word, word, page)
  await press(model, "text:" + word, "return")
}
