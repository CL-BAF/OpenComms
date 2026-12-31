/**
 * What a reader may conclude from the commit records while a real writer is making progress (OC21-A48).
 *
 * The registry file, the mark and the intent are three files read one after another. A reader that takes the first three it sees
 * can hold a pair that never existed at one instant (the mark of one commit, the intent state of the next) and call a healthy store
 * untrusted. These tests force exactly those interleavings, deterministically, with a read hook confined to the exact disposable
 * fixture files of one test and restored in every outcome, and prove three things: a writer that merely progresses is never
 * reported as damage; every STABLE hold (damaged, absent, foreign, rolled back, disputed) keeps its verdict and its reason; and
 * observing changes nothing on disk. Real atomic replacements, real removals; nothing here mocks the store.
 */
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import fs, { mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { syncBuiltinESMExports } from "node:module"
import { homedir } from "node:os"
import { join } from "node:path"
import { test, type TestContext } from "node:test"
import { RuntimeLease } from "../../../src/runtime/ownership.js"
import { registryPending, registryMark } from "../../../src/service/registry-commit.js"
import { nextGeneration } from "../../../src/service/state.js"
import { Actor, RegistryError, WorkspaceRegistry } from "../../../src/service/workspaces.js"

const digest = (dir: string) =>
  createHash("sha256")
    .update(
      readdirSync(dir)
        .sort()
        .map(
          (name) =>
            `${name}:${createHash("sha256")
              .update(readFileSync(join(dir, name)))
              .digest("hex")}`,
        )
        .join("\n"),
    )
    .digest("hex")

interface Fixture {
  dir: string
  serviceId: string
  registry: WorkspaceRegistry
  file: string
  mark: string
  pending: string
  B1: Buffer
  M1: Buffer
  B2: Buffer
  M2: Buffer
  /** The three files as they are put by hand, to build any state a writer can leave. */
  put: (files: { registry?: Buffer | null; mark?: Buffer | string | null; pending?: Buffer | string | null }) => void
}

/** A disposable folder with a real identity, a real lease and two real committed revisions (1 and 2), captured byte for byte. */
function fixture(t: TestContext): Fixture {
  const base = mkdtempSync(join(homedir(), "OC21-A48-"))
  const dir = join(base, "service")
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const identity = nextGeneration(dir)
  const lease = new RuntimeLease(dir)
  lease.acquire()
  t.after(() => {
    try {
      lease.release()
    } catch {
      /* the folder goes with it */
    }
    rmSync(base, { recursive: true, force: true })
  })
  const registry = WorkspaceRegistry.open({ dir, guard: lease })
  const actor = Actor.fromVerified({
    service_id: identity.service_id,
    service_generation: identity.generation,
    client_id: "operator-client",
    session: "session-operator-client-1",
    connection_order: 1,
    principal: "operator",
  })
  const file = join(dir, "workspaces.json")
  const mark = join(dir, "workspaces.mark")
  const pending = join(dir, "workspaces.pending")
  const attach = registry.attach(actor, { operation_id: "op-observation-0001", expected_revision: 0 })
  assert.ok(attach.ok, JSON.stringify(attach))
  const B1 = readFileSync(file)
  const M1 = readFileSync(mark)
  const deselect = registry.deselect(actor, { operation_id: "op-observation-0002", expected_revision: 1 })
  assert.ok(deselect.ok, JSON.stringify(deselect))
  const B2 = readFileSync(file)
  const M2 = readFileSync(mark)
  const put: Fixture["put"] = (files) => {
    for (const [name, path] of [
      ["registry", file],
      ["mark", mark],
      ["pending", pending],
    ] as const) {
      const wanted = files[name]
      if (wanted === undefined) continue
      if (wanted === null) rmSync(path, { force: true })
      else writeFileSync(path, wanted)
    }
  }
  return { dir, serviceId: identity.service_id, registry, file, mark, pending, B1, M1, B2, M2, put }
}

/**
 * A read hook for ONE test: it acts only on the exact paths given, in this process, and puts the real functions back in every
 * outcome. `afterRead(path)` runs right after a completed read of that file (the reader has its bytes and has closed the file); `beforeOpen(path)` runs right
 * before the file is opened (after the reader has already looked at it with stat).
 */
function withHook<T>(
  hooks: { afterRead?: (path: string) => void; beforeOpen?: (path: string) => void; paths: string[] },
  run: () => T,
): { result: T; reads: Map<string, number> } {
  const real = { openSync: fs.openSync, readSync: fs.readSync, closeSync: fs.closeSync }
  const open = new Map<number, string>()
  const reads = new Map<string, number>()
  const watched = new Set(hooks.paths)
  fs.openSync = ((path: fs.PathLike, ...rest: unknown[]) => {
    const text = String(path)
    if (watched.has(text)) hooks.beforeOpen?.(text)
    const fd = (real.openSync as (...args: unknown[]) => number)(path, ...rest)
    if (watched.has(text)) open.set(fd, text)
    return fd
  }) as typeof fs.openSync
  fs.readSync = ((fd: number, ...rest: unknown[]) => {
    const n = (real.readSync as (...args: unknown[]) => number)(fd, ...rest)
    const text = open.get(fd)
    if (text !== undefined) {
      reads.set(text, (reads.get(text) ?? 0) + 1)
    }
    return n
  }) as typeof fs.readSync
  // "After a completed read" means after the reader has finished with the file and closed it: a real atomic replacement can then
  // happen, as it would from the writer's process.
  fs.closeSync = ((fd: number) => {
    const text = open.get(fd)
    ;(real.closeSync as (fd: number) => void)(fd)
    if (text !== undefined) {
      open.delete(fd)
      hooks.afterRead?.(text)
    }
  }) as typeof fs.closeSync
  syncBuiltinESMExports()
  try {
    return { result: run(), reads }
  } finally {
    fs.openSync = real.openSync
    fs.readSync = real.readSync
    fs.closeSync = real.closeSync
    syncBuiltinESMExports()
  }
}

const atomically = (path: string, bytes: Buffer) => {
  const temp = `${path}.tmp-${process.pid}`
  writeFileSync(temp, bytes)
  renameSync(temp, path) // a real atomic replacement, as the writer does
}
const outcome = (read: () => unknown): string => {
  try {
    read()
    return "trusted"
  } catch (error) {
    return error instanceof RegistryError ? `${error.code}${error.reason ? "/" + error.reason : ""}` : String(error)
  }
}

// ---------------------------------------------------------------------------------------------------------------

test("a writer that finishes its commit right after the reader looked at the mark is progress, not damage", (t) => {
  const f = fixture(t)
  // The legitimate mid-commit state: the registry already at 2, the mark still at 1, the intent present.
  f.put({ registry: f.B2, mark: f.M1, pending: registryPending(f.serviceId, 1, f.B1, 2, f.B2) })
  let fired = 0
  const { result } = withHook(
    {
      paths: [f.mark],
      afterRead: (path) => {
        if (path !== f.mark || fired++ > 0) return
        // The real writer completes: the mark is replaced atomically AFTER the reader's mark read completed, then the intent goes.
        atomically(f.mark, f.M2)
        rmSync(f.pending, { force: true })
      },
    },
    () => outcome(() => f.registry.revision()),
  )
  assert.equal(fired > 0, true, "the interleaving happened")
  assert.equal(result, "trusted", "the pair the reader first saw never existed at one instant, and is not a verdict")
  assert.equal(f.registry.revision(), 2)
  assert.deepEqual(readFileSync(f.mark), f.M2)
})

test("an intent that disappears between the reader's stat and its open is a finished commit, not a damaged record", (t) => {
  const f = fixture(t)
  // A complete commit whose intent the writer has not removed yet: registry 2, mark 2, intent from 1 to 2.
  f.put({ registry: f.B2, mark: f.M2, pending: registryPending(f.serviceId, 1, f.B1, 2, f.B2) })
  let removed = 0
  const { result } = withHook(
    {
      paths: [f.pending],
      beforeOpen: (path) => {
        if (path !== f.pending || removed++ > 0) return
        rmSync(f.pending, { force: true }) // the writer removes it after stat saw it, before open
      },
    },
    () => outcome(() => f.registry.revision()),
  )
  assert.equal(removed > 0, true, "the interleaving happened")
  assert.equal(result, "trusted")
})

test("stable holds keep their verdict and their reason, and reading them changes nothing", (t) => {
  const f = fixture(t)
  const other = registryPending("f".repeat(32), 1, f.B1, 2, f.B2)
  const cases: Array<[string, () => void, string]> = [
    ["a damaged mark", () => f.put({ registry: f.B2, mark: "{not a mark", pending: null }), "store_untrusted/damaged"],
    [
      "a damaged intent",
      () => f.put({ registry: f.B2, mark: f.M2, pending: "{not an intent" }),
      "store_untrusted/damaged",
    ],
    [
      "a mark with no registry (lost authority)",
      () => f.put({ registry: null, mark: f.M2, pending: null }),
      "store_untrusted/absent",
    ],
    [
      "a registry older than its mark (rollback)",
      () => f.put({ registry: f.B1, mark: f.M2, pending: null }),
      "store_untrusted/stale",
    ],
    [
      "a registry ahead of its mark with no intent (disputed)",
      () => f.put({ registry: f.B2, mark: f.M1, pending: null }),
      "store_untrusted/conflict",
    ],
    [
      "an intent that is not from this mark (foreign leftover)",
      () => f.put({ registry: f.B1, mark: f.M1, pending: registryPending(f.serviceId, 5, f.B1, 6, f.B2) }),
      "store_untrusted/conflict",
    ],
    [
      "a mark and an intent of another service",
      () => f.put({ registry: f.B2, mark: registryMark("f".repeat(32), f.B2, 2), pending: other }),
      "store_untrusted/identity",
    ],
    [
      "a registry with no mark and no intent (legacy)",
      () => f.put({ registry: f.B2, mark: null, pending: null }),
      "store_untrusted/legacy",
    ],
  ]
  for (const [name, arrange, expected] of cases) {
    arrange()
    const before = digest(f.dir)
    for (let n = 0; n < 5; n++)
      assert.equal(
        outcome(() => f.registry.revision()),
        expected,
        name,
      )
    assert.equal(digest(f.dir), before, `${name}: reading changed nothing (no repair, no settlement, no new file)`)
  }
})

test("a store that keeps changing under the reader is a transient answer, never a verdict, and never a write", (t) => {
  const f = fixture(t)
  f.put({ registry: f.B2, mark: f.M2, pending: null })
  // Every observation sees the mark moved: no two consecutive observations ever agree.
  let flip = 0
  const { result, reads } = withHook(
    {
      paths: [f.mark],
      afterRead: (path) => {
        if (path === f.mark) atomically(f.mark, flip++ % 2 === 0 ? f.M1 : f.M2)
      },
    },
    () => outcome(() => f.registry.revision()),
  )
  assert.equal(result, "unavailable", "explicitly transient: try again")
  assert.ok((reads.get(f.mark) ?? 0) <= 12, `bounded: ${String(reads.get(f.mark))} mark reads`)
})

test("reading a healthy store is passive, and its cost is two complete observations", (t) => {
  const f = fixture(t)
  const before = digest(f.dir)
  const { reads } = withHook({ paths: [f.file, f.mark, f.pending] }, () => {
    for (let n = 0; n < 50; n++) assert.equal(f.registry.revision(), 2)
  })
  assert.equal(digest(f.dir), before, "50 reads changed nothing")
  const perRead = (path: string) => (reads.get(path) ?? 0) / 50
  console.log(`OBSERVATION COST per read: registry file ${perRead(f.file)} reads, mark ${perRead(f.mark)} reads`)
  assert.ok(perRead(f.file) <= 2.5 && perRead(f.mark) <= 2.5)
})

test("a file replaced between the reader's stat and open (same bytes, new identity) is movement: a coherent new read, or a transient answer when it never stops", (t) => {
  const f = fixture(t)
  f.put({ registry: f.B2, mark: f.M2, pending: null })
  for (const [name, path, bytes] of [
    ["the registry", f.file, f.B2],
    ["the mark", f.mark, f.M2],
  ] as const) {
    let replaced = 0
    const once = withHook(
      {
        paths: [path],
        beforeOpen: (p) => {
          if (p === path && replaced++ === 0) atomically(path, bytes)
        },
      },
      () => outcome(() => f.registry.revision()),
    )
    assert.equal(once.result, "trusted", `${name}: replaced once`)
    assert.ok(replaced > 0)
    let moved = 0
    const always = withHook(
      {
        paths: [path],
        beforeOpen: (p) => {
          if (p === path) {
            moved++
            atomically(path, bytes)
          }
        },
      },
      () => outcome(() => f.registry.revision()),
    )
    assert.equal(always.result, "unavailable", `${name}: replaced at every look`)
    assert.ok(moved >= 2 && moved <= 14, `${name}: bounded (${moved})`)
  }
})
