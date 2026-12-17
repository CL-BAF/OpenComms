import { test } from "node:test"
import assert from "node:assert/strict"
import { permissionView } from "../../../src/gui/permission-view.js"
import { cleanDisplayLine } from "../../../src/core/display.js"

const preview = (request: unknown) => permissionView(request, cleanDisplayLine)
const command = (text: string) => ({ type: "commandExecution", cwd: ".", scope: "once", command: text })

test("one-time approval is offered only for a recognizable and complete preview", () => {
  assert.ok(preview(command("example check")).allow)
  assert.ok(preview({ permission: "read", patterns: ["fixture"] }).allow)
  assert.ok(preview({ toolCall: { title: "Fixture notes" }, options: [{ kind: "allow_once" }] }).allow)
  for (const incomplete of [
    null,
    {},
    { permission: "read", patterns: [] },
    { ...command("check"), scope: "always" },
    { toolCall: { title: "Fixture notes" }, options: [{ kind: "allow_always" }] },
    command("too long ".repeat(2100)),
    command("fixture\u202Ehidden"),
    command("fixture\nnext"),
    command("fixture [REDACTED]"),
    { type: "fileChange", scope: "once", changes: [] },
  ])
    assert.equal(preview(incomplete).allow, false)
})

test("sensitive previews withhold continuations and never offer approval", () => {
  const change = {
    type: "fileChange",
    scope: "once",
    changes: [
      {
        path: "fixture.txt",
        change: "update",
        diff: "+-----BEGIN PRIVATE KEY-----\n+fakeContinuation\n+-----END PRIVATE KEY-----",
      },
    ],
  }
  for (const row of [
    change,
    command("example --token fakeContinuation"),
    command("example --token=fakeContinuation"),
    { permission: "note", patterns: ["fixture"], metadata: { password: "fakeContinuation" } },
  ]) {
    const res = preview(row)
    assert.equal(res.allow, false)
    assert.doesNotMatch(res.lines.join(" "), /fakeContinuation/)
    assert.match(res.lines.join(" "), /Cannot approve/)
  }
})
