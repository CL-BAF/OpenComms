/** Terminal review uses isolated local stores, synthetic input and no provider processes. */
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { PassThrough, Writable } from "node:stream"
import { test, type TestContext } from "node:test"
import { setTimeout as wait } from "node:timers/promises"
import { stripVTControlCharacters } from "node:util"
import { StateStore } from "../../../src/core/store.js"
import { ACTION_ROUTES } from "../../../src/gui/contracts.js"
import { appendContext } from "../../../src/orchestrator/context.js"
import { OrchestratorStore } from "../../../src/orchestrator/state.js"
import { openCoordinator, type Call } from "../../../src/tui/backend.js"
import { TuiController } from "../../../src/tui/controller.js"
import { runTui } from "../../../src/tui/index.js"
import { render } from "../../../src/tui/screen.js"
import { width } from "../../../src/tui/text.js"

function fixture(t: TestContext) {
  const project = mkdtempSync(join(tmpdir(), "oc-terminal-review-"))
  const previous = process.env.OPENCOMMS_CONFIG_DIR
  process.env.OPENCOMMS_CONFIG_DIR = join(project, "prefs")
  t.after(() => {
    if (previous === undefined) delete process.env.OPENCOMMS_CONFIG_DIR
    else process.env.OPENCOMMS_CONFIG_DIR = previous
    rmSync(project, { recursive: true, force: true, maxRetries: 4 })
  })
  return project
}

async function eventually(predicate: () => boolean) {
  for (let n = 0; n < 200; n++) {
    if (predicate()) return
    await wait(10)
  }
  assert.fail("No terminal response")
}

async function streams(t: TestContext, raw = false) {
  const projectDir = fixture(t)
  const abort = new AbortController()
  const frames: string[] = []
  const input = Object.assign(new PassThrough(), {
    isTTY: true,
    isRaw: raw,
    setRawMode(next: boolean) {
      this.isRaw = next
      return this
    },
  })
  const output = Object.assign(
    new Writable({
      write(chunk, _encoding, done) {
        frames.push(chunk.toString())
        done()
      },
    }),
    { isTTY: true, columns: 110, rows: 24 },
  )
  const running = runTui({
    view: "Overview",
    projectDir,
    color: false,
    signal: abort.signal,
    refreshMs: 60000,
    input: input as unknown as NodeJS.ReadStream,
    output: output as unknown as NodeJS.WriteStream,
    error: output,
  })
  const plain = () => stripVTControlCharacters(frames.join(""))
  try {
    await eventually(() => plain().includes("OPENCOMMS"))
  } catch (error) {
    abort.abort()
    await running
    throw error
  }
  return { projectDir, abort, frames, input, output, running, plain }
}

test("Ctrl+C survives a truncated bracketed paste and restores the original raw mode without posting a draft", async (t) => {
  const { projectDir, abort, frames, input, output, running, plain } = await streams(t, true)
  try {
    input.write("3n")
    await eventually(() => plain().includes("Channel name"))
    input.write("\x1b[200~discard-draft")
    input.write("\x03")
    const stopped = await Promise.race([running, wait(800, -1, { ref: false })])
    assert.equal(stopped, 130, "an unterminated paste must not swallow the operator interrupt")
    assert.ok(input.isRaw)
    assert.equal(output.listenerCount("resize"), 0)
    assert.equal(input.listenerCount("data"), 0)
    assert.equal(new StateStore(projectDir).load().channels["discard-draft"], undefined)
    assert.ok(frames.at(-1)?.endsWith("\x1b[?1049l"))
  } finally {
    abort.abort()
    await running
  }
})

test("narrow terminal clears stale rows from an open form and restores it on resize", async (t) => {
  const { projectDir, abort, frames, input, output, running, plain } = await streams(t)
  try {
    input.write("3nresize-draft")
    await eventually(() => plain().includes("resize-draft"))
    const previous = frames.length
    output.columns = 33
    output.rows = 14
    output.emit("resize")
    const small = frames.slice(previous).join("")
    assert.match(stripVTControlCharacters(small), /enlarge terminal/)
    assert.ok(
      small.includes("\x1b[2J") || small.includes("\x1b[J") || small.includes("\x1b[14;1H\x1b[2K"),
      "clear former form rows below the resize prompt",
    )
    const before = frames.length
    output.columns = 72
    output.rows = 16
    output.emit("resize")
    assert.match(stripVTControlCharacters(frames.slice(before).join("")), /resize-draft/)
    input.write("\x03")
    assert.equal(await running, 130)
    assert.equal(input.isRaw, false)
    assert.equal(new StateStore(projectDir).load().channels["resize-draft"], undefined)
  } finally {
    abort.abort()
    await running
  }
})

function keyboard(project: string, call: Call) {
  const controller = new TuiController({ project, call, async close() {} })
  const press = async (...keys: string[]) => {
    for (const key of keys)
      await controller.key(
        key.startsWith("@")
          ? { character: key.slice(1) }
          : { name: key, character: key.length === 1 ? key : undefined },
      )
  }
  return { controller, press, frame: () => render(controller, 130, 40, false).join("\n") }
}
const capabilities = {
  coordination_stopped: false,
  actions: Object.fromEntries(ACTION_ROUTES.map(({ command }) => [command, { state: "supported" }])),
}
const response = (data: unknown) => ({ ok: true, message: "ok", data })

test("context search reaches records outside the first response page and respects indexed metadata", async (t) => {
  const project = fixture(t)
  const records = new OrchestratorStore(project, new StateStore(project))
  const state = records.load()
  for (let i = 0; i < 65; i++) {
    const entry = appendContext(state, {
      kind: "decision",
      status: "accepted",
      title: "Record section-" + String(i).padStart(3, "0"),
      body: "Documentation",
      tags: ["metadata-" + String(i).padStart(3, "0")],
    })
    assert.ok(entry.ok, entry.message)
  }
  records.save(state)
  const backend = await openCoordinator(project)
  try {
    const { controller, press } = keyboard(project, backend.call)
    await press("6")
    const hidden =
      state.project_context!.find((item) => !controller.rows.some((row) => row.id === item.id)) ??
      state.project_context![0]!
    for (const search of [hidden.title, hidden.tags![0]!]) {
      const reference = await backend.call("context_list", { query: search })
      assert.equal(reference.ok, true, reference.message)
      assert.ok((reference.data as { records: { id: string }[] }).records.some((item) => item.id === hidden.id))
      await press("/", "@" + search, "return")
      assert.ok(
        controller.rows.some((row) => row.id === hidden.id),
        "search should find " + search,
      )
      await press("escape")
    }
  } finally {
    await backend.close()
  }
})

test("managed Codex permission inspection presents actual command and patch scope before an answer is offered", async (t) => {
  const project = fixture(t)
  const { controller, press, frame } = keyboard(project, async (cmd) => {
    if (cmd === "capabilities") return response(capabilities)
    if (cmd === "agents_list")
      return response({
        agents: [
          {
            id: "agt_fixture",
            host: "codex",
            runtime: "codex",
            name: "Fixture",
            status: "idle",
            host_session_id: "fixture",
            permission_capability: { state: "supported" },
          },
        ],
      })
    if (cmd === "permissions_list")
      return response({
        supported: true,
        pending: [
          {
            permission_id: "codex_fixtureA",
            request: { type: "commandExecution", command: "fixture-read sample.txt", scope: "once", cwd: "." },
          },
          {
            permission_id: "codex_fixtureB",
            request: {
              type: "fileChange",
              changes: [{ path: "docs/sample.md", change: "update", diff: "+Proposed text\n-Old text" }],
              scope: "once",
            },
          },
        ],
      })
    if (cmd === "permission_respond") assert.fail("preview only")
    return response({})
  })
  await press("2", "a", "@inspect host permission", "return")
  const preview = frame()
  assert.match(preview, /codex_fixtureA/)
  assert.match(preview, /codex_fixtureB/)
  await press("escape")
  if (controller.palette.some((action) => action.command === "permission_respond")) {
    assert.match(preview, /fixture-read sample\.txt/)
    assert.match(preview, /docs\/sample\.md/)
    assert.match(preview, /Proposed text/)
    assert.match(preview, /once/i)
  }
})

test("structured recovery from a failed operation is visible to the operator, with redacted data and stable dimensions", async (t) => {
  const project = fixture(t)
  const { controller, press, frame } = keyboard(project, async (cmd) => {
    if (cmd === "capabilities") return response(capabilities)
    if (cmd === "session_create")
      return {
        ok: false,
        code: "temporarily_unavailable",
        message: "Could not create the channel.",
        error: {
          state: "temporarily_unavailable",
          recovery: "Check the recorded handoff for receipt 0215. token=fixturePrivateValue",
        },
      }
    return response({})
  })
  await press("3", "n", "@office")
  await controller.key({ name: "s", ctrl: true })
  await press("@yes", "return")
  const report = frame()
  assert.match(report, /Could not create the channel/)
  assert.match(report, /receipt 0215/)
  assert.doesNotMatch(report, /fixturePrivateValue/)
  for (const [cols, rows] of [
    [36, 10],
    [95, 21],
    [156, 40],
  ] as const) {
    const lines = render(controller, cols, rows, true)
    assert.equal(lines.length, rows)
    for (const line of lines) assert.ok(width(stripVTControlCharacters(line)) < cols)
  }
})
