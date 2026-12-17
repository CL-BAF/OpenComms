import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import { syncBuiltinESMExports } from "node:module"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { StateStore } from "../../src/core/store.js"
import { OrchestratorStore } from "../../src/orchestrator/state.js"

const stores = [
  {
    name: "StateStore",
    create(dir: string) {
      const store = new StateStore(dir)
      return {
        file: store.file,
        dir: store.dir,
        save(revision: number) {
          const state = Object.assign(store.load(), { revision })
          store.save(state)
        },
      }
    },
  },
  {
    name: "OrchestratorStore",
    create(dir: string) {
      const store = new OrchestratorStore(dir)
      return {
        file: store.file,
        dir: store.dir,
        save(revision: number) {
          const state = Object.assign(store.load(), { revision })
          store.save(state)
        },
      }
    },
  },
]

for (const fixture of stores) {
  for (const succeeds of [true, false]) {
    test(`${fixture.name}: rename ${succeeds ? "retry succeeds" : "failure preserves previous state"}`, (t) => {
      const dir = fs.mkdtempSync(join(tmpdir(), "opencomms-atomic-"))
      try {
        const store = fixture.create(dir)
        store.save(1)
        const previous = fs.readFileSync(store.file, "utf8")
        const rename = fs.renameSync
        const error = Object.assign(new Error("replacement denied"), { code: "EPERM" })
        let attempts = 0
        t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
          attempts++
          if (succeeds && attempts === 2) return rename(from, to)
          throw error
        })
        syncBuiltinESMExports()
        if (succeeds) {
          store.save(2)
          assert.equal(JSON.parse(fs.readFileSync(store.file, "utf8")).revision, 2)
          assert.equal(attempts, 2)
        } else {
          assert.throws(() => store.save(2), /failed to persist/)
          assert.equal(fs.readFileSync(store.file, "utf8"), previous)
          assert.ok(attempts >= 2 && attempts <= 3)
        }
        assert.deepEqual(
          fs.readdirSync(store.dir).filter((name) => name.endsWith(".tmp")),
          [],
        )
      } finally {
        t.mock.restoreAll()
        syncBuiltinESMExports()
        fs.rmSync(dir, { recursive: true, force: true })
      }
    })
  }
}
for (const fixture of stores) {
  test(`${fixture.name}: partial temporary write is cleaned up without touching state`, (t) => {
    const dir = fs.mkdtempSync(join(tmpdir(), "opencomms-atomic-"))
    try {
      const store = fixture.create(dir)
      store.save(1)
      const previous = fs.readFileSync(store.file, "utf8")
      const write = fs.writeFileSync
      const error = Object.assign(new Error("disk full"), { code: "ENOSPC" })
      let faults = 0
      t.mock.method(fs, "writeFileSync", (...args: Parameters<typeof fs.writeFileSync>) => {
        const [file, , options] = args
        // Lock ownership is written to an open descriptor first. Inject only
        // on the state document's temporary file after that lock is held.
        if (typeof file !== "string" || !file.endsWith(".tmp")) return write(...args)
        faults++
        write(file, "partial", options)
        throw error
      })
      const rename = t.mock.method(fs, "renameSync")
      syncBuiltinESMExports()
      assert.throws(
        () => store.save(2),
        (caught: unknown) => {
          assert.ok(caught instanceof Error)
          assert.match(caught.message, /failed to persist/)
          assert.equal(caught.cause, error)
          return true
        },
      )
      assert.equal(faults, 1)
      assert.equal(rename.mock.callCount(), 0)
      assert.equal(fs.readFileSync(store.file, "utf8"), previous)
      assert.deepEqual(
        fs.readdirSync(store.dir).filter((name) => name.endsWith(".tmp")),
        [],
      )
    } finally {
      t.mock.restoreAll()
      syncBuiltinESMExports()
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
}
