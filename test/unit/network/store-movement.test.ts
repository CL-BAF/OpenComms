import assert from "node:assert/strict"
import childProcess from "node:child_process"
import fs, { existsSync, writeFileSync, readFileSync, realpathSync, fstatSync, lstatSync } from "node:fs"
import { syncBuiltinESMExports } from "node:module"
import { join } from "node:path"
import { test, type TestContext } from "node:test"
import { writePrivateFile } from "../../../src/core/atomic-file.js"
import { withProjectLock } from "../../../src/core/project-lock.js"
import { ANCHOR, STATE } from "../../../src/network/setup.js"
import { NetworkStore } from "../../../src/network/store.js"
import { verifyPrivate } from "../../../src/service/state.js"
import { fixture } from "./fixtures.js"

// Replace a real on-disk record once, after path and permissions inspection
// has started. No synthetic approval, lock bypass or timing assumption.
async function movement(t: TestContext) {
  const f = await fixture(t)
  const store = new NetworkStore(f.options.directory)
  const file = join(store.dir, STATE),
    anchor = join(store.dir, ANCHOR)
  const state = f.node.store.snapshot()
  const publish = () => {
    state.revision++
    writePrivateFile(file, JSON.stringify(state) + "\n")
  }
  publish()
  const native = realpathSync.native
  function duringInspection(change: () => void) {
    let count = 0
    const inspected = new Set<bigint>()
    const m = t.mock.method(realpathSync, "native", (path: string) => {
      if (path === file) {
        inspected.add(lstatSync(file, { bigint: true }).ino)
        if (++count === 1) change()
      }
      return native(path)
    })
    return { distinct: () => inspected.size, count: () => count, restore: () => m.mock.restore() }
  }
  return { store, file, anchor, state, publish, duringInspection }
}

test("a clock rollback cannot extend a cached permission check", async (t) => {
  const f = await movement(t)
  verifyPrivate(f.store.dir, [STATE, ANCHOR])
  const check = f.duringInspection(() => {})
  const before = Date.now() - 60_000
  const clock = t.mock.method(Date, "now", () => before)
  try {
    verifyPrivate(f.store.dir, [STATE, ANCHOR])
    assert.ok(check.count() > 0)
  } finally {
    clock.mock.restore()
    check.restore()
  }
})

test("one concurrent state publication triggers fresh verification and one operator action", async (t) => {
  const f = await movement(t)
  const check = f.duringInspection(f.publish)
  let applied = 0
  try {
    const observed = await f.store.transact((s) => {
      applied++
      s.limits.queue = 11
      return s.revision
    })
    assert.ok(check.distinct() >= 2)
    assert.equal(observed, f.state.revision)
    assert.equal(applied, 1)
    assert.equal(f.store.snapshot().limits.queue, 11)
    assert.equal(f.store.snapshot().revision, observed + 1)
  } finally {
    check.restore()
  }
})

test("replacing the identity record during inspection refuses the entire operation, even with identical bytes", async (t) => {
  const f = await movement(t)
  const check = f.duringInspection(() => writePrivateFile(f.anchor, readFileSync(f.anchor, "utf8")))
  let applied = false
  try {
    await assert.rejects(
      f.store.transact(() => {
        applied = true
      }),
      { code: "storage" },
    )
    assert.ok(check.count() > 0)
    assert.equal(applied, false)
  } finally {
    check.restore()
  }
})

test("a writer verifies a state version published while it waited for the profile lock", async (t) => {
  const f = await movement(t)
  let release!: Promise<number>
  await withProjectLock(f.store.dir, () => {
    release = f.store.transact((s) => s.revision)
    f.publish()
  })
  const check = f.duringInspection(() => {})
  try {
    assert.equal(await release, f.state.revision)
    assert.ok(check.count() >= 1, "the new file also needs a private-file inspection")
  } finally {
    check.restore()
  }
})

for (const moment of ["after reading the identity", "after reading the state", "through repeated changes"]) {
  test("a credential snapshot rechecks a concurrent publication " + moment, async (t) => {
    const f = await movement(t)
    const check = f.duringInspection(() => {})
    const close = fs.closeSync
    let changes = 0
    // Windows can refuse a rename while an old read descriptor is open.
    // Publish immediately after the reader closes it, before returning.
    const hook = t.mock.method(fs, "closeSync", (fd: number) => {
      const target = moment === "after reading the identity" ? f.anchor : f.file
      const replace =
        (!changes || moment === "through repeated changes") &&
        fstatSync(fd, { bigint: true }).ino === lstatSync(target, { bigint: true }).ino
      close(fd)
      if (replace) {
        changes++
        f.publish()
      }
    })
    syncBuiltinESMExports()
    try {
      if (moment === "through repeated changes") {
        assert.throws(() => f.store.snapshot(), { code: "storage" })
        assert.equal(changes, 3)
      } else {
        const observed = f.store.snapshot()
        assert.equal(changes, 1)
        assert.equal(observed.revision, f.state.revision)
        assert.ok(check.distinct() >= 2, "the published state needs its own permission check")
      }
    } finally {
      hook.mock.restore()
      syncBuiltinESMExports()
      check.restore()
    }
  })
}

// Starting PowerShell takes about a second when several commands do it together. Eight of those in a row under the
// lease used up the five seconds that a message or a revocation waits for it.
const windows = { skip: process.platform !== "win32" && "Windows checks permissions in a separate process" }

/** Record every PowerShell start, and whether this process held the profile lease at that moment. */
function starts(t: TestContext, dir: string, onStart?: (child: childProcess.ChildProcess) => void) {
  const seen: Array<{ kind: "helper" | "one-off"; held: boolean }> = []
  const held = () => existsSync(join(dir, ".state.lock"))
  const { spawn, execFileSync } = childProcess
  const shell = (file: unknown) => /powershell\.exe$/i.test(String(file))
  const mocks = [
    t.mock.method(childProcess, "spawn", (file: string, args: string[], options: childProcess.SpawnOptions) => {
      if (shell(file)) seen.push({ kind: "helper", held: held() })
      const child = spawn(file, args, options)
      if (shell(file)) onStart?.(child)
      return child
    }),
    t.mock.method(childProcess, "execFileSync", (file: string, args: string[], options: object) => {
      if (shell(file)) seen.push({ kind: "one-off", held: held() })
      return execFileSync(file, args, options)
    }),
  ]
  syncBuiltinESMExports()
  return {
    seen,
    restore: () => {
      for (const m of mocks) m.mock.restore()
      syncBuiltinESMExports()
    },
  }
}

test(
  "the permission helper starts before the lease, also when the state changes while waiting for it",
  windows,
  async (t) => {
    const f = await movement(t)
    const watch = starts(t, f.store.dir)
    try {
      await f.store.transact(() => undefined)
      assert.deepEqual(watch.seen, [{ kind: "helper", held: false }])
      // Nothing changed: the recent verdict is enough.
      await f.store.transact(() => undefined)
      assert.equal(watch.seen.length, 1)
      let applied = 0
      let waiting!: Promise<number>
      await withProjectLock(f.store.dir, () => {
        waiting = f.store.transact((s) => {
          applied++
          return s.revision
        })
        f.publish()
      })
      assert.equal(await waiting, f.state.revision)
      assert.equal(applied, 1)
      assert.deepEqual(watch.seen, [
        { kind: "helper", held: false },
        { kind: "helper", held: false },
      ])
    } finally {
      watch.restore()
    }
  },
)

test("a helper that dies gives no verdict and the one-off inspection decides", windows, async (t) => {
  const f = await movement(t)
  const watch = starts(t, f.store.dir, (child) => child.kill())
  let applied = 0
  try {
    await f.store.transact(() => applied++)
    assert.equal(applied, 1)
    assert.equal(watch.seen[0]?.kind, "helper")
    assert.ok(watch.seen.slice(1).length >= 1 && watch.seen.slice(1).every((s) => s.kind === "one-off"))
  } finally {
    watch.restore()
  }
  // Only this disposable empty node document is changed. No credentials live here.
  childProcess.execFileSync(
    join(process.env["SystemRoot"] || "C:\\Windows", "System32", "icacls.exe"),
    [f.file, "/grant", "*S-1-1-0:(R)"],
    { stdio: "ignore", windowsHide: true },
  )
  for (const sabotage of [undefined, (child: childProcess.ChildProcess) => child.kill()]) {
    const again = starts(t, f.store.dir, sabotage)
    try {
      await assert.rejects(
        new NetworkStore(f.store.dir).transact(() => applied++),
        { code: "storage" },
      )
      assert.equal(applied, 1)
    } finally {
      again.restore()
    }
  }
})

test("losing the lease during permission inspection never enters the operator callback", windows, async (t) => {
  const f = await movement(t)
  const lock = join(f.store.dir, ".state.lock")
  let applied = 0
  let replaced = false
  const watch = starts(t, f.store.dir, (child) => {
    child.stdout?.on("data", () => {
      if (!replaced && existsSync(lock)) {
        writeFileSync(lock, "replacement")
        replaced = true
      }
    })
  })
  try {
    await assert.rejects(
      f.store.transact(() => applied++),
      { code: "storage" },
    )
    assert.equal(replaced, true)
    assert.equal(readFileSync(lock, "utf8"), "replacement")
    assert.equal(applied, 0)
  } finally {
    watch.restore()
  }
})

test("overlapping cold callers share an inspection process and run one callback each", windows, async (t) => {
  const f = await movement(t)
  const watch = starts(t, f.store.dir)
  try {
    const applied: number[] = []
    const actions = Array.from({ length: 8 }, (_, i) =>
      f.store.transact((s) => {
        applied.push(i)
        return s.revision
      }),
    )
    assert.deepEqual(await Promise.all(actions), Array(8).fill(f.state.revision))
    assert.deepEqual(applied.sort(), [0, 1, 2, 3, 4, 5, 6, 7])
    assert.deepEqual(watch.seen, [{ kind: "helper", held: false }])
  } finally {
    watch.restore()
  }
})

test("many cold callers share one pending folder check", windows, async (t) => {
  const f = await movement(t)
  let questions = 0
  const watch = starts(t, f.store.dir, (child) => {
    child.stdout?.on("data", (chunk) => (questions += String(chunk).split("\n").length - 1))
  })
  try {
    const revisions = await Promise.all(Array.from({ length: 60 }, () => f.store.transact((s) => s.revision)))
    assert.deepEqual(revisions, Array(60).fill(f.state.revision))
    // The helper's first answer, the shared folder check and the state file under the lease.
    assert.equal(questions, 3)
    assert.deepEqual(watch.seen, [{ kind: "helper", held: false }])
  } finally {
    watch.restore()
  }
})

for (const failure of ["startup", "file"]) {
  test("a batch shares a failed " + failure + " inspection and the next request recovers", windows, async (t) => {
    const f = await movement(t)
    const lock = join(f.store.dir, ".state.lock")
    let helpers = 0,
      oneOffs = 0,
      applied = 0
    const { spawn, execFileSync } = childProcess
    const denied = () => Object.assign(new Error("Unavailable test inspector"), { code: "EPERM" })
    const start = t.mock.method(
      childProcess,
      "spawn",
      (file: string, args: string[], options: childProcess.SpawnOptions) => {
        if (!/powershell\.exe$/i.test(file)) return spawn(file, args, options)
        helpers++
        if (failure === "startup") throw denied()
        const child = spawn(file, args, options)
        child.kill()
        return child
      },
    )
    const fallback = t.mock.method(childProcess, "execFileSync", (file: string, args: string[], options: object) => {
      if (/powershell\.exe$/i.test(file)) {
        oneOffs++
        // Let the real folder check succeed when only the file check should fail.
        if (failure === "startup" || existsSync(lock)) throw denied()
      }
      return execFileSync(file, args, options)
    })
    syncBuiltinESMExports()
    try {
      const callers = Array.from({ length: 24 }, () => f.store.transact(() => applied++))
      await Promise.all(callers.map((p) => assert.rejects(p, { code: "storage" })))
      assert.equal(applied, 0)
      assert.equal(helpers, 1)
      assert.equal(oneOffs, failure === "startup" ? 1 : 2)
      assert.equal(existsSync(lock), false)
    } finally {
      start.mock.restore()
      fallback.mock.restore()
      syncBuiltinESMExports()
    }
    // An unavailable inspector cannot leave a permanent refusal on this store.
    assert.equal(await f.store.transact(() => ++applied), 1)
  })
}
