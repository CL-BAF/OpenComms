import { test, type TestContext } from "node:test"
import assert from "node:assert/strict"
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs"
import { spawn } from "node:child_process"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { StateStore, emptyState } from "../../src/core/store.js"
import { OrchestratorStore } from "../../src/orchestrator/state.js"
import { createChannel, joinChannel, sendMessage } from "../../src/core/engine.js"
import { replaceStateFile } from "../../src/core/atomic-file.js"

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "oc-recovery-"))
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }))
  const store = new StateStore(dir)
  const orchestrator = new OrchestratorStore(dir)
  return { dir, store, orchestrator, lock: join(store.dir, ".state.lock") }
}

function child(dir: string, code: string): Promise<string> {
  const script =
    "import {StateStore} from " +
    JSON.stringify(new URL("../../src/core/store.js", import.meta.url).href) +
    "\n" +
    "import {OrchestratorStore} from " +
    JSON.stringify(new URL("../../src/orchestrator/state.js", import.meta.url).href) +
    "\n" +
    "const dir=process.argv[1];const store=new StateStore(dir);const o=new OrchestratorStore(dir);\n" +
    code
  return new Promise((resolve, reject) => {
    const p = spawn(process.execPath, ["--input-type=module", "-e", script, dir], {
      windowsHide: true,
      timeout: 15_000,
    })
    const out: Buffer[] = [],
      err: Buffer[] = []
    p.stdout.on("data", (b) => out.push(b))
    p.stderr.on("data", (b) => err.push(b))
    p.once("error", reject)
    p.once("close", (status) =>
      status === 0
        ? resolve(Buffer.concat(out).toString().trim())
        : reject(new Error("Worker " + status + ": " + Buffer.concat(err))),
    )
  })
}

test("a live, aged lease protects asynchronous cross-store writes through settlement", async (t) => {
  const { store, orchestrator, lock } = fixture(t)
  const order: string[] = []
  const held = store.withLock(async () => {
    order.push("begin")
    const old = new Date(Date.now() - 60_000)
    utimesSync(lock, old, old)
    await delay(70)
    assert.ok(existsSync(lock))
    order.push("end")
  })
  const other = orchestrator.withLock(() => order.push("next"))
  await Promise.all([held, other])
  assert.deepEqual(order, ["begin", "end", "next"])
  assert.ok(!existsSync(lock))
  await assert.rejects(
    orchestrator.withLock(async () => {
      await delay(1)
      throw Error("fixture failure")
    }),
    /fixture failure/,
  )
  assert.ok(!existsSync(lock))
})

test("a replaced lease cannot publish state or delete its successor", async (t) => {
  const { store, lock } = fixture(t)
  store.save(emptyState())
  const original = readFileSync(store.file)
  await assert.rejects(
    store.withLock(() => {
      const state = store.load()
      renameSync(lock, lock + ".former")
      writeFileSync(lock, "other-owner")
      state.errors.push({ at: 1, message: "not mine" })
      assert.throws(() => store.save(state), /ownership/)
    }),
    /ownership/,
  )
  assert.equal(readFileSync(lock, "utf8"), "other-owner")
  assert.deepEqual(readFileSync(store.file), original)
})

test("process death during a transaction leaves a recoverable lock and no partial write", async (t) => {
  const { dir, store, lock } = fixture(t)
  store.save(emptyState())
  await child(
    dir,
    'await store.withLock(()=>{const state=store.load();state.errors.push({at:0,message:"partial"});process.exit(0)})',
  )
  assert.ok(existsSync(lock))
  await Promise.all(
    Array.from({ length: 6 }, (_, i) =>
      child(
        dir,
        'await store.update(async s=>{await new Promise(r=>setTimeout(r,12));s.errors.push({at:1,message:"worker-' +
          i +
          '"})})',
      ),
    ),
  )
  assert.deepEqual(
    store
      .load()
      .errors.map((e) => e.message)
      .sort(),
    Array.from({ length: 6 }, (_, i) => "worker-" + i),
  )
  assert.ok(!existsSync(lock))
  assert.ok(!readdirSync(store.dir).some((n) => n.includes(".reap-")))
})

test("parallel first reads return a single stable owner identity", async (t) => {
  const { dir } = fixture(t)
  // Compare digests only. A raw owner token must never appear in test output.
  const hashes = await Promise.all(
    Array.from({ length: 8 }, () =>
      child(
        dir,
        'import {createHash} from "node:crypto";console.log(createHash("sha256").update(o.load().trust.owner_confirm_token).digest("hex"))',
      ),
    ),
  )
  assert.equal(new Set(hashes).size, 1)
})

test("corrupt channel bytes remain blocked and deduplicated until a verified local restore", async (t) => {
  const { dir, store } = fixture(t)
  const state = emptyState()
  const common = { channel: "audit", role_prompt: "Fixture", project_id: "p", worktree: dir }
  assert.ok(createChannel(state, { ...common, role: "Lead", session_id: "a" }).ok)
  assert.ok(joinChannel(state, { ...common, role: "Partner", session_id: "b" }).ok)
  assert.ok(sendMessage(state, { channel: "audit", content: "work" }, "a").ok)
  store.save(state)
  const backup = "state.verified.json"
  copyFileSync(store.file, join(store.dir, backup))
  const bad = Buffer.from([0xfe, 0x00, 0x7b, 0x22, 0x65])
  writeFileSync(store.file, bad)
  for (let i = 0; i < 4; i++) {
    const view = store.load()
    assert.equal(view.recovery_required, true)
    assert.equal(view.coordination_stopped, true)
    assert.throws(() => store.save(view), /Recovery required/)
    assert.deepEqual(readFileSync(store.file), bad)
  }
  assert.throws(() => store.save(emptyState()), /Recovery required/)
  const rejected = readdirSync(store.dir).filter((name) => name.startsWith("state.unreadable."))
  assert.equal(rejected.length, 1)
  assert.deepEqual(readFileSync(join(store.dir, rejected[0]!)), bad)
  await assert.rejects(store.restore("../../outside.json"), /filename/)
  await assert.rejects(store.restore(rejected[0]!), /Invalid backup/)
  await store.restore(backup)
  const restored = store.load()
  assert.equal(restored.channels.audit?.members.length, 2)
  assert.equal(restored.coordination_stopped, true)
  assert.equal(Object.values(restored.messages)[0]?.delivery_status, "uncertain")
  assert.deepEqual(restored.queues, {})
})

test("stale snapshots, invalid candidate rows and documents from other projects fail closed", (t) => {
  const { store, orchestrator } = fixture(t)
  const other = fixture(t)
  store.save(emptyState())
  const a = store.load(),
    b = store.load()
  a.errors.push({ at: 1, message: "keep" })
  store.save(a)
  assert.throws(() => store.save(b), /changed/)
  assert.throws(() => other.store.save(a), /project/)
  const o = orchestrator.load()
  assert.throws(() => other.orchestrator.save(o), /project/)
  assert.throws(() => orchestrator.save({ ...o, trust: { ...o.trust, owner_confirm_token: "" } }), /invalid/i)
  assert.ok(orchestrator.load().trust.owner_confirm_token === o.trust.owner_confirm_token)
  mkdirSync(other.store.dir, { recursive: true })
  copyFileSync(store.file, other.store.file)
  copyFileSync(orchestrator.file, other.orchestrator.file)
  assert.equal(other.store.load().recovery_required, true)
  assert.equal(other.orchestrator.load().coordination?.stopped, true)
  assert.throws(() => other.orchestrator.save(other.orchestrator.load()), /Recovery required/)
})

test("orchestration restore retains history but retires old grants and blocks dispatch", async (t) => {
  const { orchestrator } = fixture(t)
  const original = orchestrator.load()
  const backup = "orchestrator.checked.json"
  copyFileSync(orchestrator.file, join(orchestrator.dir, backup))
  writeFileSync(orchestrator.file, '{"orchestrator_schema_version":999}')
  const state = orchestrator.load()
  assert.equal(state.recovery_required, true)
  assert.throws(() => orchestrator.save(state), /Recovery required/)
  await orchestrator.restore(backup)
  const recovered = orchestrator.load()
  assert.equal(recovered.coordination?.stopped, true)
  assert.ok(recovered.trust.owner_confirm_token !== original.trust.owner_confirm_token)
  assert.equal(recovered.events.at(-1)?.type, "recovered")
})

test("worktree data junctions and pre-existing staging files are never followed or deleted", async (t) => {
  const { dir, store } = fixture(t)
  const external = join(dir, "external")
  mkdirSync(external)
  symlinkSync(external, store.dir, process.platform === "win32" ? "junction" : "dir")
  await assert.rejects(
    store.withLock(() => store.save(emptyState())),
    /real directory/,
  )
  assert.throws(() => store.load(), /real directory/)
  assert.deepEqual(readdirSync(external), [])
  const temporary = join(dir, "already-owned")
  writeFileSync(temporary, "preserve")
  assert.throws(() => replaceStateFile(join(dir, "x"), temporary, "new"), /failed to persist/)
  assert.equal(readFileSync(temporary, "utf8"), "preserve")
})
