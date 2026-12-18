/** Real local coordinator and keyboard paths. No provider runtime or linked host. */
import assert from "node:assert/strict"
import { mkdtempSync, realpathSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test, type TestContext } from "node:test"
import { StateStore } from "../../../src/core/store.js"
import { openCoordinator } from "../../../src/tui/backend.js"
import { TuiController } from "../../../src/tui/controller.js"
import { object } from "../../../src/tui/data.js"
import { render } from "../../../src/tui/screen.js"

async function local(t: TestContext) {
  const project = realpathSync.native(mkdtempSync(join(tmpdir(), "oc-return-")))
  const old = process.env.OPENCOMMS_CONFIG_DIR
  process.env.OPENCOMMS_CONFIG_DIR = join(project, "prefs")
  const backend = await openCoordinator(project)
  t.after(async () => {
    await backend.close()
    if (old === undefined) delete process.env.OPENCOMMS_CONFIG_DIR
    else process.env.OPENCOMMS_CONFIG_DIR = old
    rmSync(project, { recursive: true, force: true, maxRetries: 4 })
  })
  const model = new TuiController(backend)
  const keys = async (...keys: string[]) => {
    for (const key of keys)
      await model.key(
        key.startsWith("@")
          ? { character: key.slice(1), paste: true }
          : key.startsWith("^")
            ? { name: key.slice(1), ctrl: true }
            : { name: key, character: key.length === 1 ? key : undefined },
      )
  }
  const create = (name: string) => keys("n", "@" + name, "^s", "y", "e", "s", "return")
  const row = () => model.row
  const modal = () => model.modal
  const screen = () => render(model, 80, 24, false).join("\n")
  await keys("3")
  await create("alpha")
  await create("Bravo")
  return { backend, model, keys, create, row, modal, screen, store: new StateStore(project) }
}

test("channel search survives history, nested delivery inspection and Esc without targeting the first channel", async (t) => {
  const { model, keys, create, row, modal, screen, store } = await local(t)
  const id = store.load().channels.bravo!.id
  assert.equal(row()?.value.id, id)
  await keys("u", "^s")
  assert.match(screen(), /bravo/)
  await keys("escape")
  await create("gamma")
  await keys("/", "@bravo", "return", "h", "/", "@lookup", "return", "escape")
  assert.equal(model.selection.channelId, id)
  assert.equal(model.selection.search, "")
  await keys("escape")
  assert.equal(model.selection.search, "bravo")
  assert.equal(row()?.value.id, id)
  await keys("h", "d", "escape")
  assert.equal(row()?.value.id, id)
  assert.equal(model.selection.search, "bravo")
  await keys("p")
  const decision = modal()
  assert.ok(decision?.kind === "confirm")
  assert.equal(decision.args.channel_id, id)
  assert.equal(decision.args.name, "bravo")
  await keys("escape")
  assert.ok(Object.values(store.load().channels).every((channel) => !channel.paused))
})

test("saving and restoring follow the archive ID and its new live child even after name reuse", async (t) => {
  const { model, keys, create, row, store } = await local(t)
  const original = store.load().channels.bravo!.id
  await keys("a", "@Archive channel", "return", "@Inspect", "return", "y", "e", "s", "return")
  assert.equal(row()?.value.channel_id, original, model.notice)
  assert.equal(row()?.value.archived, true)
  await create("bravo")
  const replacement = store.load().channels.bravo!.id
  assert.notEqual(replacement, original)
  assert.equal(row()?.value.id, replacement)
  await keys("end", "h", "escape")
  assert.equal(row()?.value.channel_id, original)
  assert.equal(row()?.value.archived, true)
  await keys("a", "@Restore archive", "return", "return", "y", "e", "s", "return")
  const child = store.load().channels["bravo-r2"]!
  assert.equal(row()?.value.id, child.id, model.notice)
  assert.equal(row()?.value.parent_channel_id, original)
  assert.equal(model.detail.id, child.id)
  assert.ok(model.palette.some((action) => action.key === "u"))
})

test("a channel removed and recreated during history needs a fresh selection, even after refresh", async (t) => {
  const { model, keys, backend, row, modal, screen, store } = await local(t)
  const id = store.load().channels.bravo!.id
  await keys("h")
  assert.ok((await backend.call("session_save", { name: "bravo", channel_id: id })).ok)
  assert.ok((await backend.call("session_create", { name: "bravo" })).ok)
  await keys("escape", "r", "p", "u", "m", "h")
  assert.equal(row(), undefined)
  assert.equal(modal(), undefined)
  assert.match(screen(), /Use the arrows/)
  assert.deepEqual(model.detail, {})
  assert.notEqual(store.load().channels.bravo!.id, id)
  await keys("down")
  assert.equal(row()?.title, "alpha")
  await keys("down")
  assert.equal(row()?.value.id, store.load().channels.bravo!.id)
})

test("incomplete receipts and a replacement during detail loading never select another live channel", async (t) => {
  const { backend, keys, create, row, modal, store } = await local(t)
  const call = backend.call
  backend.call = async (cmd, args) => {
    const result = await call(cmd, args)
    if (cmd === "session_create") return { ...result, data: undefined }
    if (cmd === "session_detail") return { ...result, data: { ...object(result.data), id: "replacement" } }
    return result
  }
  await create("gamma")
  assert.ok(store.load().channels.gamma)
  assert.equal(row(), undefined)
  await keys("down", "p")
  assert.equal(row(), undefined)
  assert.equal(modal(), undefined)
})

test("restoring the same archive twice cannot reuse a previous child's receipt", async (t) => {
  const { backend, keys, row, model, store } = await local(t)
  await keys("a", "@Archive channel", "return", "return", "y", "e", "s", "return")
  const call = backend.call
  let first: unknown
  backend.call = async (cmd, args) => {
    const result = await call(cmd, args)
    if (cmd !== "session_resume") return result
    assert.ok(result.ok)
    first ??= result.data
    return { ...result, data: first }
  }
  const restore = () => keys("a", "@Restore archive", "return", "return", "y", "e", "s", "return")
  await restore()
  assert.equal(row()?.title, "bravo")
  if (model.modal?.kind === "info") await keys("escape")
  await keys("end")
  await restore()
  assert.ok(store.load().channels["bravo-r2"])
  assert.equal(row(), undefined)
  assert.match(model.notice, /Check the list/)
})

test("a changed workspace epoch invalidates the history return and its search", async (t) => {
  const { backend, keys, row, model } = await local(t)
  await keys("/", "@bravo", "return", "h")
  const call = backend.call
  backend.call = async (cmd, args) => {
    const result = await call(cmd, args)
    if (cmd !== "capabilities") return result
    return { ...result, data: { ...object(result.data), project_epoch: "different" } }
  }
  await keys("escape")
  assert.equal(row(), undefined)
  assert.equal(model.selection.search, "")
  assert.match(model.notice, /Project changed/)
})

test("stage return preserves the originating workflow through reader, detail and search, and ends on explicit reselection", async (t) => {
  const { model, keys, row, modal } = await local(t)
  await keys("5", "n", "tab", "@Verify forms", "^s", "y", "e", "s", "return", "/", "@Verify forms", "return", "end")
  const workflow = row()!.id
  assert.equal(row()?.title, "Verify forms")
  await keys("o", "right", "return")
  assert.equal(model.heading, "Tasks")
  const task = row()!.id
  assert.match(row()!.title, /Review/)
  await keys("i", "tab", "escape", "return", "escape")
  assert.equal(modal(), undefined)
  assert.equal(row()?.id, task)
  await keys("/", "@" + task, "return", "escape")
  assert.equal(row()?.id, task)
  assert.equal(model.selection.search, "")
  await keys("escape")
  assert.equal(row()?.id, workflow)
  assert.equal(model.selection.search, "Verify forms")
  await keys("o", "return", "5")
  assert.equal(row()?.id, workflow)
  await keys("o", "return", "end", "home", "escape")
  assert.equal(model.heading, "Tasks")
  await keys("5")
  assert.equal(row()?.title, "Scheduler")
})
