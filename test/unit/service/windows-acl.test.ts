import assert from "node:assert/strict"
import childProcess from "node:child_process"
import { EventEmitter } from "node:events"
import { syncBuiltinESMExports } from "node:module"
import { PassThrough } from "node:stream"
import { test, type TestContext } from "node:test"
import { openAclSession } from "../../../src/service/windows-acl.js"
import { judgeWindowsAccess } from "../../../src/service/state.js"

const user = "S-1-5-21-123"
const record = (path: string) => ({ path, owner: user, reparse: false, rules: [{ sid: user, type: "Allow" }] })

/** Drive the real request and response streams on every platform. Never run an external command here. */
function helper(t: TestContext) {
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  const child = Object.assign(new EventEmitter(), { stdin, stdout, unref: () => {} })
  const marks: string[] = []
  let fallbacks = 0
  const mock = t.mock.method(childProcess, "spawn", () => child)
  const fallback = t.mock.method(childProcess, "execFileSync", () => {
    fallbacks++
    throw Object.assign(new Error("unavailable"), { code: "EPERM" })
  })
  syncBuiltinESMExports()
  t.after(() => {
    mock.mock.restore()
    fallback.mock.restore()
    syncBuiltinESMExports()
  })
  stdin.on("data", (buffer: Buffer) => {
    const line = buffer.toString()
    const mark = line.slice(0, 32)
    assert.match(mark, /^[\da-f]{32}$/)
    assert.equal(/[^\x00-\x7f]/.test(line), false)
    assert.ok(!marks.includes(mark))
    marks.push(mark)
    if (marks.length === 1) {
      const paths = JSON.parse(line.slice(33)) as string[]
      stdout.write(mark + " " + JSON.stringify({ user, entries: paths.map(record) }) + "\r\n")
    }
  })
  const session = openAclSession()
  t.after(() => session.close())
  return { session, stdout, marks, fallbacks: () => fallbacks }
}

test("the helper matches split and combined answers to fresh questions, including non-ASCII paths", async (t) => {
  const f = helper(t)
  await f.session.ready
  const paths = ["D:\\case\\\u03b2 [local]", "D:\\case\\\u65e5\u672c"]
  const pending = paths.map((path) => f.session.inspect([path]))
  const responses = paths.map(
    (path, i) => f.marks[i + 1] + " " + JSON.stringify({ user, entries: [record(path)] }) + "\r\n",
  )
  const together = Buffer.from(responses.join(""))
  const cut = together.indexOf(Buffer.from("\u03b2")) + 1
  assert.ok(cut > 1)
  f.stdout.write(together.subarray(0, cut))
  f.stdout.write(together.subarray(cut))
  const reports = await Promise.all(pending)
  for (const [i, report] of reports.entries()) judgeWindowsAccess([paths[i]!], report)
  assert.equal(f.fallbacks(), 0)
  assert.equal(f.session.open(), true)
  f.session.close()
  assert.equal(f.session.open(), false)
})

for (const mode of ["repeated mark", "missing link flag", "oversize line", "oversize fragment", "stream error"]) {
  test("an invalid inspection never supplies a permission verdict: " + mode, async (t) => {
    const f = helper(t)
    await f.session.ready
    const path = "D:\\case"
    const pending = f.session.inspect([path])
    const entry = { ...record(path), reparse: mode === "missing link flag" ? undefined : false }
    const mark = f.marks[mode === "repeated mark" ? 0 : 1]
    if (mode === "stream error") f.stdout.emit("error", new Error("closed"))
    else {
      const padding = mode.startsWith("oversize") ? " ".repeat(1 << 20) : ""
      const end = mode === "oversize fragment" ? "" : "\n"
      f.stdout.write(mark + " " + padding + JSON.stringify({ user, entries: [entry] }) + end)
    }
    await assert.rejects(pending, { code: "unsupported_platform" })
    assert.equal(f.session.open(), false)
    assert.equal(f.fallbacks(), 1)
  })
}
