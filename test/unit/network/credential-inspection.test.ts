import assert from "node:assert/strict"
import childProcess from "node:child_process"
import fs from "node:fs"
import { syncBuiltinESMExports } from "node:module"
import { join } from "node:path"
import { test, type TestContext } from "node:test"
import { writePrivateFile } from "../../../src/core/atomic-file.js"
import { Authority } from "../../../src/network/authority.js"
import { linkFile } from "../../../src/network/enrolment.js"
import { newId } from "../../../src/network/model.js"
import { verifiedCacheSize, type AclReport } from "../../../src/service/state.js"
import { fixture } from "./fixtures.js"

const windows = { skip: process.platform !== "win32" && "Windows checks permissions in a separate process" }

async function sample(t: TestContext) {
  const f = await fixture(t)
  const files: string[] = []
  for (const name of ["alice", "bob", "carol", "dana"]) files.push(String((await f.register(name)).file))
  const state = f.node.store.snapshot()
  const authority = new Authority(f.options.directory)
  const resolve = (i: number, now = f.clock()) => authority.incoming(state, state.agents[i]!.credential!.selector, now)
  return { f, authority, files, state, resolve }
}

/** Keep the real permission check. The test can make a reply stricter
 * or incomplete, never approve a path on behalf of the helper. */
function observe(t: TestContext, files: string[], restrict?: (answer: AclReport) => void) {
  const calls: string[][] = []
  const run = childProcess.execFileSync
  const inspected = t.mock.method(
    childProcess,
    "execFileSync",
    (file: string, args: string[], options: childProcess.ExecFileSyncOptionsWithStringEncoding) => {
      const output = run(file, args, options)
      const paths = options.env?.["OC_ACL_PATHS"]
      if (!paths) return output
      calls.push(JSON.parse(paths))
      const answer: AclReport = JSON.parse(output)
      restrict?.(answer)
      return JSON.stringify(answer)
    },
  )
  const opened = t.mock.method(fs, "openSync")
  syncBuiltinESMExports()
  return {
    calls,
    reads: () =>
      opened.mock.calls.flatMap((c) => {
        const i = files.indexOf(String(c.arguments[0]))
        return i < 0 || c.arguments[1] !== "r" ? [] : [i]
      }),
    restore: () => {
      opened.mock.restore()
      inspected.mock.restore()
      syncBuiltinESMExports()
    },
  }
}

test("invalid credential file types and sizes refuse access even after a successful read", async (t) => {
  const { files, resolve } = await sample(t)
  const file = files[0]!
  const original = fs.readFileSync(file, "utf8")
  const subject = resolve(0).subject
  writePrivateFile(file, "x".repeat(4097))
  assert.throws(() => resolve(0), { name: "NetworkError", code: "denied" })
  fs.unlinkSync(file)
  fs.mkdirSync(file)
  assert.throws(() => resolve(0), { name: "NetworkError", code: "denied" })
  fs.rmdirSync(file)
  writePrivateFile(file, original)
  assert.equal(resolve(0).subject, subject)
})

test("a cold Windows listener shares only permission reads across registered agents", windows, async (t) => {
  const { state, authority, files, resolve, f } = await sample(t)
  const probe = observe(t, files)
  try {
    assert.throws(() => authority.incoming(state, newId(), f.clock()), { code: "denied" })
    assert.throws(() => resolve(0, state.agents[0]!.credential!.expires), { code: "expired" })
    assert.equal(probe.calls.length, 0)
    assert.equal(resolve(0).subject, "alice@" + state.id)
    assert.deepEqual(probe.reads(), [0])
    for (const i of [3, 2, 1, 2, 0]) assert.equal(resolve(i).subject, state.agents[i]!.name + "@" + state.id)
    assert.deepEqual(probe.reads(), [0, 3, 2, 1])
    assert.equal(probe.calls.length, 1)
    assert.deepEqual(probe.calls[0]!.slice(1), files)
    assert.ok(verifiedCacheSize() <= 32)
  } finally {
    probe.restore()
  }
})

test("an adverse follow-up inspection supersedes a prepared verdict for that file", windows, async (t) => {
  const { files, resolve } = await sample(t)
  let restricted = files[2]
  const probe = observe(t, files, (report) => {
    for (const e of report.entries) if (e.path === restricted) e.owner = "unknown"
  })
  try {
    resolve(0)
    restricted = files[1]
    resolve(2)
    assert.throws(() => resolve(1), { name: "NetworkError", code: "denied" })
    resolve(3)
    assert.deepEqual(probe.reads(), [0, 2, 3])
    // The refused batch could not prepare Dana. Her own check must succeed.
    assert.equal(probe.calls.length, 4)
    assert.equal(probe.calls.at(-1)![1], files[3])
  } finally {
    probe.restore()
  }
})

test("alternating senders keep positively rechecked keys across unrelated profile writes", windows, async (t) => {
  const { f, files, resolve } = await sample(t)
  const probe = observe(t, files)
  try {
    // A send and its acknowledgement each replace records in this directory.
    // The next agent can need a new check, but a positive result for both must
    // not evict the first agent or force a second read of its key.
    for (const [index, agent] of [0, 1, 0, 1, 0, 1].entries()) {
      writePrivateFile(join(f.options.directory, "activity-" + index + ".json"), "{}\n")
      assert.equal(resolve(agent).subject.split("@")[0], agent === 0 ? "alice" : "bob")
    }
    assert.equal(probe.calls.length, 2)
    assert.ok(probe.calls[1]!.includes(files[0]!))
    assert.deepEqual(probe.reads(), [0, 1])
  } finally {
    probe.restore()
  }
})

test("a failed group recheck discards old keys even if the caller succeeds alone", windows, async (t) => {
  const { f, files, resolve } = await sample(t)
  let fail = false
  const probe = observe(t, files, (report) => {
    if (!fail) return
    if (report.entries.length > 2) throw Object.assign(new Error("group unavailable"), { status: 1 })
    if (report.entries[1]?.path === files[0]) report.entries[1]!.owner = "unknown"
  })
  try {
    resolve(0)
    writePrivateFile(join(f.options.directory, "activity.json"), "{}\n")
    fail = true
    resolve(1)
    assert.ok(probe.calls[1]!.includes(files[0]!))
    assert.throws(() => resolve(0), { name: "NetworkError", code: "denied" })
    assert.deepEqual(probe.reads(), [0, 1])
  } finally {
    probe.restore()
  }
})

test("a newer refusal invalidates a key already read from that file", windows, async (t) => {
  const { f, files, resolve } = await sample(t)
  let restricted = false
  const probe = observe(t, files, (report) => {
    for (const e of report.entries) if (restricted && e.path === files[1]) e.owner = "unknown"
  })
  try {
    resolve(0)
    resolve(1)
    // A directory update prompts a new check for Carol. The permissions
    // report also refuses Bob, whose file bytes have not changed.
    writePrivateFile(join(f.options.directory, "activity.json"), "{}\n")
    restricted = true
    resolve(2)
    assert.ok(probe.calls.at(-1)!.includes(files[1]!))
    assert.throws(() => resolve(1), { name: "NetworkError", code: "denied" })
    assert.deepEqual(probe.reads(), [0, 1, 2])
  } finally {
    probe.restore()
  }
})

test("a credential replacement cannot consume the original permission result", windows, async (t) => {
  const { files, resolve } = await sample(t)
  const path = files[1]!
  let inspected = 0
  const probe = observe(t, files, (report) => {
    for (const e of report.entries) if (e.path === path && ++inspected > 1) e.reparse = true
  })
  try {
    resolve(0)
    const raw = fs.readFileSync(path, "utf8")
    writePrivateFile(path, raw)
    const reads = probe.reads()
    assert.throws(() => resolve(1), { name: "NetworkError", code: "denied" })
    assert.deepEqual(probe.reads(), reads)
    assert.equal(inspected, 2)
  } finally {
    probe.restore()
  }
})

test("an incomplete permission answer cannot populate a credential cache", windows, async (t) => {
  const { files, resolve } = await sample(t)
  let incomplete = true
  const probe = observe(t, files, (report) => {
    if (incomplete) report.entries.pop()
  })
  try {
    assert.throws(() => resolve(0), { name: "NetworkError", code: "denied" })
    assert.deepEqual(probe.reads(), [])
    incomplete = false
    resolve(1)
    assert.equal(probe.calls.length, 2)
    assert.deepEqual(probe.reads(), [1])
  } finally {
    probe.restore()
  }
})

test("interleaved agent registrations use bounded groups without evicting each other", windows, async (t) => {
  const f = await fixture(t)
  const files: string[] = []
  for (let i = 0; i < 68; i++) files.push(String((await f.register("worker-" + i)).file))
  const state = f.node.store.snapshot()
  const authority = new Authority(f.options.directory)
  const probe = observe(t, files)
  try {
    const order = [0, 64, 1, 65, 2, 66, 3, 67]
    for (const i of order) {
      const a = state.agents[i]!
      assert.equal(authority.incoming(state, a.credential!.selector, f.clock()).subject, a.name + "@" + state.id)
    }
    assert.deepEqual(probe.reads(), order)
    const inspected = probe.calls.flatMap((paths) => paths.slice(1))
    assert.equal(new Set(inspected).size, inspected.length)
    assert.ok(probe.calls.length < order.length)
    for (const paths of probe.calls) {
      assert.ok(paths.length <= 65)
      assert.ok(JSON.stringify(paths).length <= 30000)
    }
    assert.ok(verifiedCacheSize() <= 32)
  } finally {
    probe.restore()
  }
})

test("link inspection keeps each direction and its expiry bound to the enrolled peer", windows, async (t) => {
  const f = await fixture(t)
  for (const port of [45001, 45002]) await f.owner("peers.invite", { peer: newId(), host: "127.0.0.1", port })
  const state = f.node.store.snapshot()
  const files = state.peers.map((p) => linkFile(f.options.directory, p.link))
  const authority = new Authority(f.options.directory)
  const first = state.peers[0]!,
    second = state.peers[1]!
  let restricted = false
  const probe = observe(t, files, (report) => {
    for (const e of report.entries) if (restricted && e.path === files[0]) e.owner = "unknown"
  })
  try {
    assert.equal(authority.incoming(state, first.incoming, f.clock()).subject, first.id)
    assert.deepEqual(probe.reads(), [0])
    assert.equal(authority.outgoing(state, second, f.clock()).node, second.id)
    assert.throws(() => authority.incoming(state, second.outgoing, f.clock()), { code: "denied" })
    assert.throws(() => authority.outgoing(state, second, second.accept_by!), { code: "expired" })
    assert.deepEqual(probe.reads(), [0, 1])
    assert.equal(authority.outgoing(state, first, f.clock()).node, first.id)
    assert.equal(probe.calls.length, 1)
    // A later query for the second peer finds the first link unsafe.
    writePrivateFile(join(f.options.directory, "activity.json"), "{}\n")
    restricted = true
    assert.equal(authority.incoming(state, second.incoming, f.clock()).subject, second.id)
    assert.ok(probe.calls.at(-1)!.includes(files[0]!))
    const before = probe.reads()
    assert.throws(() => authority.incoming(state, first.incoming, f.clock()), { name: "NetworkError", code: "denied" })
    assert.throws(() => authority.outgoing(state, first, f.clock()), { name: "NetworkError", code: "denied" })
    assert.deepEqual(probe.reads(), before)
  } finally {
    probe.restore()
  }
  await f.owner("peers.revoke", { peer: first.id })
  assert.throws(() => authority.incoming(f.node.store.snapshot(), first.incoming, f.clock()), { code: "denied" })
})

test("PowerShell failure on a group requires a separate positive inspection of the caller", windows, async (t) => {
  const { files, resolve } = await sample(t)
  const probe = observe(t, files, (answer) => {
    if (answer.entries.length > 2) throw Object.assign(new Error("group unavailable"), { status: 1 })
    if (answer.entries[1]?.path === files[1]) answer.entries[1]!.owner = "unknown"
  })
  try {
    resolve(0)
    assert.throws(() => resolve(1), { name: "NetworkError", code: "denied" })
    assert.deepEqual(probe.reads(), [0])
    assert.deepEqual(
      probe.calls.map((group) => group[1]),
      [files[0], files[0], files[1], files[1]],
    )
    assert.deepEqual(
      probe.calls.map((group) => group.length),
      [5, 2, 4, 2],
    )
  } finally {
    probe.restore()
  }
})

test("an expired or time-reversed permission result is not reused on first access", windows, async (t) => {
  const { files, resolve } = await sample(t)
  const probe = observe(t, files)
  const start = Date.now()
  let now = start
  const clock = t.mock.method(Date, "now", () => now)
  try {
    resolve(0)
    now += 30000
    resolve(1)
    now = start - 1
    resolve(2)
    assert.equal(probe.calls.length, 3)
  } finally {
    clock.mock.restore()
    probe.restore()
  }
})
