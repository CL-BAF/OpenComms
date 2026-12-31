/** Drive Node's raw key decoder with a disposable two-member project. */
import assert from "node:assert/strict"
import { mkdtempSync, realpathSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { PassThrough, Writable } from "node:stream"
import { test, type TestContext } from "node:test"
import { setTimeout as wait } from "node:timers/promises"
import { createChannel, joinChannel } from "../../../src/core/engine.js"
import { StateStore } from "../../../src/core/store.js"
import { runTui } from "../../../src/tui/index.js"
import { width } from "../../../src/tui/text.js"

const paste = (text: string) => "\x1b[200~" + text + "\x1b[201~"

async function draft(t: TestContext) {
  const projectDir = realpathSync.native(mkdtempSync(join(tmpdir(), "oc-tui-input-")))
  const oldConfig = process.env.OPENCOMMS_CONFIG_DIR
  process.env.OPENCOMMS_CONFIG_DIR = join(projectDir, "prefs")
  const store = new StateStore(projectDir)
  const state = store.load()
  for (const role of ["Alice", "Bob"]) {
    const register = role === "Alice" ? createChannel : joinChannel
    const result = register(state, {
      channel: "work",
      project_id: "fixture",
      worktree: projectDir,
      session_id: "peer-" + role,
      role,
      role_prompt: "Fixture role",
      host: "codex",
      surface: "mcp",
      host_session_id: "native-" + role,
      delivery_mode: "pull",
    })
    assert.ok(result.ok, result.message)
  }
  store.save(state)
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
  const output = Object.assign(
    new Writable({
      write(chunk, _encoding, done) {
        const bytes = chunk.toString()
        if (bytes.includes("\x1b[?1049l")) restored = true
        for (const match of bytes.matchAll(/\x1b\[(\d+);1H\x1b\[2K([^\x1b]*)/gu)) {
          frame[Number(match[1]) - 1] = match[2]!
        }
        done()
      },
    }),
    { isTTY: true, columns: 100, rows: 20 },
  )
  const abort = new AbortController()
  const running = runTui({
    view: "Overview",
    projectDir,
    input: input as unknown as NodeJS.ReadStream,
    output: output as unknown as NodeJS.WriteStream,
    error: output,
    color: false,
    refreshMs: 60000,
    signal: abort.signal,
  })
  t.after(async () => {
    abort.abort()
    await running
    if (oldConfig === undefined) delete process.env.OPENCOMMS_CONFIG_DIR
    else process.env.OPENCOMMS_CONFIG_DIR = oldConfig
    rmSync(projectDir, { recursive: true, force: true, maxRetries: 4 })
    assert.equal(input.isRaw, false)
    assert.ok(restored)
  })
  const screen = () => frame.slice(0, output.rows).join("\n")
  const keys = async (bytes: string, pattern: RegExp) => {
    if (bytes) input.write(bytes)
    for (let tries = 0; tries < 250; tries++) {
      await wait(10)
      if (pattern.test(screen())) return
    }
    assert.match(screen(), pattern)
  }
  const messages = () => Object.values(store.load().messages).map((m) => m.content)
  await keys("", /OPENCOMMS/)
  await keys("3m\t", /Message .*required/i)
  const approve = async () => {
    for (const key of "yes") input.write(key)
    await keys("\r", /queued for Alice/)
  }
  return { keys, messages, frame, output, screen, approve }
}

for (const [name, input] of [
  ["oversized paste", paste("x".repeat(16000) + " end")],
  ["paste that exceeds the remaining space", paste("x".repeat(16000))],
  ["ordinary input burst", "x".repeat(300) + " end"],
] as const) {
  test(`TUI rejects input and preserves the previous field after ${name}`, async (t) => {
    const { keys, screen, frame, output, messages, approve } = await draft(t)
    await keys("kept", /kept/)
    await keys(input + "\x13yes\r", /Input rejected|queued for Alice/)
    assert.deepEqual(messages(), [])
    assert.match(screen(), /Input rejected/)
    output.columns = 36
    output.rows = 10
    output.emit("resize")
    assert.match(screen(), /Esc/)
    assert.ok(frame.slice(0, 10).every((line) => width(line) < 36))
    await keys("\x13yes\r", /Input rejected/)
    assert.deepEqual(messages(), [])
    await keys("\x1b", /kept/)
    output.columns = 100
    output.rows = 20
    output.emit("resize")
    await keys(" text\x13", /Confirm/)
    await approve()
    assert.deepEqual(messages(), ["kept text"])
  })
}

test("a project write ignores an answer queued before the confirmation is drawn", async (t) => {
  const { keys, messages, screen } = await draft(t)
  await keys("inspect before sending\x13yes\r", /Confirm|queued for Alice/)
  assert.deepEqual(messages(), [])
  assert.match(screen(), /Confirm/)
  await keys("\r", /Type yes then Enter/)
  assert.deepEqual(messages(), [])
})

for (const burst of ["yes", "yes\r", "ye"]) {
  test(
    "a terminal delivering unmarked confirmation text together cannot send a draft " + JSON.stringify(burst),
    async (t) => {
      const { keys, messages, screen } = await draft(t)
      await keys(paste("test draft") + "\x13", /Confirm/)
      await keys(burst, /one key at a time|queued for Alice|> (ye|yes)/)
      assert.deepEqual(messages(), [])
      assert.match(screen(), /one key at a time/)
      await keys("\r", /Type yes then Enter/)
      assert.deepEqual(messages(), [])
      await keys("y", /> y/)
      await keys("e", /> ye/)
      await keys("s", /> yes/)
      await keys("\r", /queued for Alice/)
      assert.deepEqual(messages(), ["test draft"])
    },
  )
}

test("grouped keys clear a partial answer while a normal draft remains editable", async (t) => {
  const { keys, messages, approve } = await draft(t)
  await keys("my draft\x13", /Confirm/)
  await keys("y", /> y/)
  await keys("es\r", /one key at a time|queued for Alice/)
  assert.deepEqual(messages(), [])
  await keys("e", /> e/)
  await keys("s", /> es/)
  await keys("\r", /Type yes then Enter/)
  assert.deepEqual(messages(), [])
  await approve()
  assert.deepEqual(messages(), ["my draft"])
})

test("a rejected paste in the same read preserves the warning and cannot release a confirmation", async (t) => {
  const { keys, messages, screen } = await draft(t)
  await keys("held draft\x13", /Confirm/)
  await keys("yes\r" + paste("x".repeat(16001)), /Input rejected|queued for Alice/)
  assert.deepEqual(messages(), [])
  assert.match(screen(), /Paste exceeds/)
  await keys("\x1b", /Confirm/)
  await keys("\r", /Type yes then Enter/)
  assert.deepEqual(messages(), [])
})

test("TUI accepts the exact field limit and guards an additional typed character", async (t) => {
  const { keys, messages, screen, approve } = await draft(t)
  const content = "x".repeat(15998) + "🎯"
  await keys(paste(content), /🎯/)
  await keys("x\x13", /Input rejected|Confirm/)
  assert.match(screen(), /Input rejected/)
  assert.deepEqual(messages(), [])
  await keys("\x1b", /Message .*required/i)
  await keys("\x13", /Confirm/)
  await approve()
  assert.deepEqual(messages(), [content])
})
