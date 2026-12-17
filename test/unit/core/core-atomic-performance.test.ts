import assert from "node:assert/strict"
import fs from "node:fs"
import { syncBuiltinESMExports } from "node:module"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test, type TestContext } from "node:test"
import { ensurePrivateDirectory, replaceStateFile } from "../../../src/core/atomic-file.js"

function fixture(t: TestContext) {
  const root = fs.mkdtempSync(join(tmpdir(), "oc-document-"))
  t.after(() => {
    t.mock.restoreAll()
    syncBuiltinESMExports()
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 })
  })
  return root
}

test("each directory observation distinguishes an existing directory from a replacement link without recreating it", (t) => {
  const root = fixture(t)
  const dir = join(root, "data")
  const moved = join(root, "retained")
  const create = t.mock.method(fs, "mkdirSync")
  syncBuiltinESMExports()
  ensurePrivateDirectory(dir)
  assert.equal(create.mock.callCount(), 1)
  assert.ok(fs.lstatSync(dir).isDirectory())
  ensurePrivateDirectory(dir)
  ensurePrivateDirectory(dir)
  assert.equal(create.mock.callCount(), 1)
  fs.renameSync(dir, moved)
  fs.symlinkSync(moved, dir, process.platform === "win32" ? "junction" : "dir")
  assert.throws(() => ensurePrivateDirectory(dir), /real directory/)
  assert.equal(create.mock.callCount(), 1)
  assert.deepEqual(fs.readdirSync(moved), [])
})

test("creating a missing directory rechecks that the resulting path is a real directory", (t) => {
  const root = fixture(t)
  const dir = join(root, "data")
  const other = join(root, "other")
  fs.mkdirSync(other)
  t.mock.method(fs, "mkdirSync", (path: fs.PathLike) => {
    assert.equal(path, dir)
    fs.symlinkSync(other, dir, process.platform === "win32" ? "junction" : "dir")
  })
  syncBuiltinESMExports()
  assert.throws(() => ensurePrivateDirectory(dir), /real directory/)
  assert.deepEqual(fs.readdirSync(other), [])
})

test("a directory which disappeared during creation is rejected before a write", (t) => {
  const root = fixture(t)
  const dir = join(root, "interrupted")
  t.mock.method(fs, "mkdirSync", () => undefined)
  syncBuiltinESMExports()
  assert.throws(() => ensurePrivateDirectory(dir), /directory/i)
})

test("a successful replacement relinquishes its staging name and preserves a subsequent owner", (t) => {
  const root = fixture(t)
  const document = join(root, "state.json")
  const temp = join(root, "fixture.tmp")
  fs.writeFileSync(document, "previous")
  const rename = fs.renameSync
  const publish = t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
    assert.equal(from, temp)
    assert.equal(to, document)
    rename(from, to)
    // Model another writer obtaining the now free pathname before the first returns.
    fs.writeFileSync(temp, "next writer", { flag: "wx" })
  })
  const remove = t.mock.method(fs, "rmSync")
  const write = t.mock.method(fs, "writeFileSync")
  syncBuiltinESMExports()
  replaceStateFile(document, temp, "published")
  assert.equal(publish.mock.callCount(), 1)
  assert.equal(fs.readFileSync(document, "utf8"), "published")
  assert.equal(fs.readFileSync(temp, "utf8"), "next writer")
  assert.equal(remove.mock.callCount(), 0)
  assert.deepEqual(write.mock.calls[0]?.arguments, [
    temp,
    "published",
    { encoding: "utf8", flag: "wx", mode: 0o600, flush: true },
  ])
})
