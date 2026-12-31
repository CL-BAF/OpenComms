#!/usr/bin/env node
/**
 * Rehearse a native task upgrade using an earlier, trusted build.
 * Optional trusted readers each receive their own copy of each document.
 * Only synthetic projects and in-memory credentials are used. Two scripted
 * responses exercise a new task pickup and a chat. No real model is involved.
 */
import assert from "node:assert/strict"
import { mkdtempSync, mkdirSync, readFileSync, rmSync, realpathSync, statSync, writeFileSync } from "node:fs"
import { join, dirname, basename } from "node:path"
import { pathToFileURL, fileURLToPath } from "node:url"
import { tmpdir } from "node:os"
import { createServer } from "node:net"
import { once } from "node:events"
import { setTimeout as delay } from "node:timers/promises"

const candidate = realpathSync.native(fileURLToPath(new URL("..", import.meta.url)))
const [base, ...args] = process.argv.slice(2)
const syntax =
  "Usage: node scripts/test-runtime-upgrade.mjs TRUSTED_OLD_BUILD_ROOT [--reader HIGHEST_SCHEMA TRUSTED_BUILD_ROOT]..."
assert.ok(base && !base.startsWith("-") && args.length % 3 === 0, syntax)
const prior = realpathSync.native(base)
assert.notEqual(prior, candidate, "Use a separate older checkout with dist/runtime built")
const readers = new Map()
const builds = new Set([prior, candidate])
for (let i = 0; i < args.length; i += 3) {
  const [flag, level, root] = args.slice(i, i + 3)
  assert.ok(flag === "--reader" && /^[2-6]$/.test(level) && root && !root.startsWith("-"), syntax)
  const highest = Number(level)
  assert.ok(!readers.has(highest), "Supply only one reader per schema")
  const path = realpathSync.native(root)
  assert.ok(!builds.has(path), "Each reader must come from a separate trusted build")
  builds.add(path)
  readers.set(highest, path)
}
const parent = realpathSync.native(tmpdir()),
  dir = mkdtempSync(join(parent, "oc-compat-"))
const original = statSync(dir)
const repo = join(dir, "Project"),
  file = join(repo, ".opencomms", "runtime", "state.json")

process.env.OPENCOMMS_CONFIG_DIR = join(dir, "Private")
let adapter = null,
  active = null,
  calls = 0,
  contacts = 0
const endpoint = createServer((socket) => {
  contacts++
  socket.destroy()
})
const snapshot = () => readFileSync(file, "utf8")
const disk = () => JSON.parse(snapshot())
try {
  mkdirSync(repo, { mode: 0o700 })
  endpoint.listen(0, "127.0.0.1")
  await once(endpoint, "listening")
  const url = "http://127.0.0.1:" + endpoint.address().port + "/v1"
  const load = async (path, projectDir = repo) => {
    const part = (name) => import(pathToFileURL(join(path, "dist", "runtime", name + ".js")))
    const { NativeRuntime } = await part("runtime")
    const { CredentialStore, MemoryBackend } = await part("credentials")
    const { defaultSettings, validSettings } = await part("settings")
    const s = defaultSettings()
    s.providers = [
      {
        id: "fake",
        kind: "openai-compatible",
        base_url: url,
        credential: { source: "none" },
        default_model: "scripted-model",
      },
    ]
    s.master.provider = "fake"
    s.master.model = "scripted-model"
    const valid = validSettings(s)
    return () =>
      new NativeRuntime({
        projectDir,
        loadSettings: () => valid,
        saveSettings: (next) => next,
        credentials: new CredentialStore(new MemoryBackend(), {}),
        adapterFor: () => {
          if (adapter) return adapter
          calls++
          throw Error("unexpected provider call")
        },
      })
  }
  // The source document belongs to the main upgrade sequence. Give each
  // historical build a private copy and check opening, closing and refusal.
  async function checkReaders(saved) {
    const doc = JSON.parse(saved)
    for (const [highest, root] of readers) {
      const project = join(dir, "reader-" + highest + "-file-" + doc.schema_version)
      const state = join(project, ".opencomms", "runtime", "state.json")
      mkdirSync(dirname(state), { recursive: true, mode: 0o700 })
      writeFileSync(state, saved, { flag: "wx", mode: 0o600 })
      const open = await load(root, project)
      const unchanged = () =>
        assert.equal(readFileSync(state, "utf8"), saved, "Historical reader modified a saved document")
      const unsupported = doc.schema_version > highest
      if (unsupported) {
        assert.throws(() => {
          active = open()
        }, /unsupported/i)
      } else {
        active = open()
        assert.equal(active.snapshot().tasks.length, doc.tasks.length)
        unchanged()
        await active.close()
        active = null
      }
      unchanged()
      console.log(
        "OK Reader",
        highest,
        unsupported ? "refused" : "opened",
        "schema",
        doc.schema_version,
        "without changing it",
      )
    }
  }
  const older = await load(prior)
  const newer = await load(candidate)
  const { inspectRuntime } = await import("../dist/runtime/passive.js")
  const task = (title, assign_to = null, depends_on = []) => ({
    title,
    description: "Read fixture",
    priority: "normal",
    criteria: ["Record evidence"],
    depends_on,
    assign_to,
  })
  const create = (...args) => active.createTask("user", task(...args)).match(/task_[a-z0-9]+/)[0]
  // Write authentic schema 1 records, including a completion that releases work.
  active = older()
  const agent = active.deploy("user", { name: "Reviewer", template: "general" }).id
  const complete = create("Check 1", agent)
  const next = create("Dependent", agent, [complete])
  const unassigned = create("Waiting")
  active.reportTask(agent, complete, "completed", "Complete", "Fixture evidence")
  await active.close()
  active = null
  const before = snapshot(),
    legacy = disk()
  assert.equal(legacy.schema_version, 1)
  await checkReaders(before)
  assert.equal(legacy.tasks.length, 3)
  const pending = legacy.messages.filter((m) => m.status === "queued").map((m) => m.id)
  assert.equal(pending.length, 4)
  console.log("OK Earlier runtime saved three tasks and four queued messages")
  const read = inspectRuntime(repo)
  assert.equal(read.activation, "inactive")
  assert.equal(read.document.tasks.length, 3)
  assert.equal(snapshot(), before)
  active = newer()
  const current = active.snapshot()
  const held = (view) => {
    assert.equal(view.agents.length, 2)
    for (const a of view.agents) {
      assert.ok(a.context_review.held)
      assert.equal(a.context_review.reason, "legacy")
    }
  }
  held(current)
  assert.equal(current.tasks.length, 3)
  assert.equal(snapshot(), before)
  const get = (id) => {
    const page = JSON.parse(active.getTask("user", id))
    assert.equal(page.pages, 1)
    assert.equal(page.task_id, id)
    return JSON.parse(page.chunk)
  }
  assert.equal(get(complete).result, legacy.tasks.find((t) => t.id === complete).result)
  assert.ok(get(complete).result.includes("Fixture evidence"))
  assert.equal(get(next).status, "active")
  assert.deepEqual(get(next).depends_on, [complete])
  assert.equal(get(next).assignee, agent)
  console.log(
    "OK Passive and live reads kept the original bytes, evidence and dependencies. Both agents held for review",
  )

  const checkVersion = async (schema) => {
    await active.close()
    active = null
    const saved = snapshot(),
      doc = disk()
    assert.equal(doc.schema_version, schema)
    await checkReaders(saved)
    assert.deepEqual(
      doc.messages.filter((m) => pending.includes(m.id)),
      legacy.messages,
    )
    assert.throws(() => {
      active = older()
    }, /unsupported/i)
    assert.equal(snapshot(), saved)
    assert.equal(inspectRuntime(repo).activation, "inactive")
    active = newer()
    assert.equal(get(complete).result, legacy.tasks.find((t) => t.id === complete).result)
    assert.equal(snapshot(), saved)
    return doc
  }

  // Exercise a new write and a replay after restart. No staged fixture edits.
  const assign = () =>
    active.assignTask("user", unassigned, agent, "New assignment", { operation_id: "upgrade-check-1" })
  const receipt = assign()
  const upgraded = await checkVersion(3)
  const after = snapshot()
  assert.equal(upgraded.assign_receipts.length, 1)
  assert.equal(upgraded.messages.filter((m) => m.dispatch?.task === unassigned).length, 1)
  held(active.snapshot())
  assert.equal(assign(), receipt)
  assert.equal(snapshot(), after)
  assert.equal(get(unassigned).assignee, agent)
  assert.equal(calls, 0)
  assert.equal(contacts, 0)
  assert.equal(disk().assign_receipts.length, 1)
  assert.equal(disk().messages.filter((m) => m.dispatch?.task === unassigned).length, 1)
  console.log(
    "OK Schema 3 refused by prior reader, saved bytes intact. Restart returned one receipt with no duplicate dispatch or provider call",
  )

  // An annotation and a cancellation must each survive a restart and an identical retry.
  const update = (change, operation_id) => active.updateTask("user", unassigned, change, { operation_id })
  const note = () => update({ note: "Test annotation" }, "upgrade-note-1")
  const firstNote = note()
  await checkVersion(4)
  assert.equal(note(), firstNote)
  const cancel = () => update({ status: "cancelled" }, "upgrade-stop-1")
  const stop = cancel()
  const stopped = await checkVersion(5)
  assert.deepEqual(stopped.requires, ["task_control"])
  assert.equal(cancel(), stop)
  assert.equal(get(unassigned).status, "cancelled")
  console.log("OK Schema 4 note and schema 5 stop survived restart and older reader refusal")
  // Start a newly-created fixture worker. Nothing in the old queue may move.
  const fresh = active.deploy("user", { name: "New worker", template: "general" }).id
  const pickup = create("Owned pickup", fresh)
  const { ScriptedAdapter } = await import("../dist-test/test/unit/runtime/scripted-provider.js")
  const runOnce = async (chat) => {
    adapter = new ScriptedAdapter(() => ({ text: "Acknowledged." }))
    active.start()
    if (chat) active.chat(chat)
    for (let turn = 0; turn < 200 && !adapter.requests.length; turn++) await delay(50)
    await active.idle(10000)
    assert.equal(adapter.requests.length, 1)
    return adapter.requests[0]
  }
  const pickupRequest = await runOnce()
  const originalAgents = active.snapshot().agents.filter((a) => a.id !== fresh)
  held({ agents: originalAgents })
  assert.ok(JSON.stringify(pickupRequest.messages).includes("Owned pickup"))
  const claimed = await checkVersion(6)
  assert.deepEqual(claimed.requires, ["task_control", "task_claim"])
  assert.equal(claimed.tasks.find((t) => t.id === pickup).claim.actor, fresh)
  assert.equal(get(unassigned).status, "cancelled")
  assert.equal(cancel(), stop)
  await active.close()
  active = null
  assert.equal(calls, 0)
  assert.equal(contacts, 0)
  console.log("OK Schema 6 claim survived restart. The original queue stayed held. No network calls.")

  // A separate project has no tasks. Its first usage reservation requires schema 2.
  const emptyProject = join(dir, "Usage")
  mkdirSync(emptyProject, { mode: 0o700 })
  adapter = null
  const initial = await load(prior, emptyProject)
  const meter = await load(candidate, emptyProject)
  const readUsage = () => readFileSync(join(emptyProject, ".opencomms", "runtime", "state.json"), "utf8")
  active = initial()
  await active.close()
  active = null
  assert.equal(JSON.parse(readUsage()).schema_version, 1)
  active = meter()
  await runOnce("Check usage")
  await active.close()
  active = null
  assert.equal(calls, 0)
  const usage = readUsage()
  assert.equal(JSON.parse(usage).schema_version, 2)
  await checkReaders(usage)
  assert.throws(() => {
    active = initial()
  }, /unsupported/i)
  assert.equal(readUsage(), usage)
  active = meter()
  assert.equal(readUsage(), usage)
  await active.close()
  active = null
  assert.equal(calls, 0)
  assert.equal(contacts, 0)
  console.log("OK Schema 2 usage ledger in a project without tasks survived older reader refusal")
} finally {
  endpoint.close()
  if (active) await active.close()
  const current = statSync(dir)
  assert.equal(dirname(realpathSync.native(dir)), parent)
  assert.ok(basename(dir).startsWith("oc-compat-"))
  assert.equal(original.ino, current.ino)
  assert.equal(original.dev, current.dev)
  rmSync(dir, { recursive: true, force: true, maxRetries: 5 })
}
