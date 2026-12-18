import { test, type TestContext } from "node:test"
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { mkdtempSync, readFileSync, readdirSync, rmSync, realpathSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, dirname, basename } from "node:path"
import { fileURLToPath } from "node:url"
import { onboardingCommand } from "../../../src/cli/onboarding.js"
import { inspectDoctor } from "../../../src/cli/doctor-read.js"
import { documentRevision } from "../../../src/core/atomic-file.js"
import { StateStore } from "../../../src/core/store.js"
import { OrchestratorStore } from "../../../src/orchestrator/state.js"
import { EXTENDED_JOURNAL } from "../../../src/orchestrator/journal-limits.js"
import {
  MAX_TASKS,
  MAX_CONTEXT_RECORDS,
  MAX_RETAINED_CONTEXT,
  MAX_RETAINED_TASKS,
} from "../../../src/orchestrator/tasks.js"
import { dispatchFixture, ok } from "./dispatch-fixture.js"

const extend = ["--extend", "--confirm"]
const command = (dir: string, ...args: string[]) => onboardingCommand("capacity", ["--json", ...args], dir)
function setup(t: TestContext) {
  const parent = realpathSync.native(tmpdir())
  const root = mkdtempSync(join(parent, "oc-capacity-"))
  t.after(() => {
    assert.equal(dirname(realpathSync.native(root)), parent)
    assert.ok(basename(root).startsWith("oc-capacity-"))
    rmSync(root, { recursive: true, force: true, maxRetries: 3 })
  })
  return { root, store: new StateStore(root), journal: new OrchestratorStore(root) }
}
const digest = (data: Buffer) => createHash("sha256").update(data).digest("hex")

test("capacity preview, malformed options and missing-journal extension never initialise a fresh project", async (t) => {
  const { root } = setup(t)
  const report = await command(root)
  assert.equal(report.code, 0)
  assert.equal(JSON.parse(report.output).can_extend, false)
  for (const args of [
    ["--confirm"],
    ["--extend"],
    ["--confirm", "--extend", "--extend"],
    ["--extend", "--force"],
    ["--upgrade"],
    ["--store", "both"],
    ["--project", join(root, "wrong")],
  ])
    assert.equal((await command(root, ...args)).code, 2)
  assert.equal((await command(root, ...extend)).code, 1)
  assert.deepEqual(readdirSync(root), [])
})

test("compiled capacity command verifies paired exact backups, changes only retention and replays without writing", async (t) => {
  const f = await dispatchFixture(t, "published")
  const root = f.journal.projectDir
  const run = (...argv: string[]) =>
    execFileSync(
      process.execPath,
      [fileURLToPath(new URL("../../../src/cli/main.js", import.meta.url)), "capacity", "--project", root, ...argv],
      { encoding: "utf8", windowsHide: true },
    )
  const previous = f.journal.load()
  const before = { state: readFileSync(f.queue.file), orchestrator: readFileSync(f.journal.file) }
  const queueVersion = documentRevision(f.queue.file)
  const preview = JSON.parse(run("--json"))
  assert.equal(preview.capacity.tasks.limit, MAX_TASKS)
  assert.equal(preview.capacity.context.limit, MAX_CONTEXT_RECORDS)
  assert.equal(preview.can_extend, true)
  assert.equal(preview.available_task_slots, MAX_TASKS - 1)
  assert.equal(
    readdirSync(f.journal.dir).some((n) => n.includes(".backup.")),
    false,
  )
  assert.deepEqual(readFileSync(f.journal.file), before.orchestrator)
  const output = run(...extend, "--json")
  assert.ok(!output.includes(previous.trust.owner_confirm_token))
  assert.ok(!output.includes(f.original.task_id))
  const report = JSON.parse(output)
  assert.equal(report.changed, true)
  assert.equal(report.extended, true)
  assert.equal(report.can_extend, false)
  assert.deepEqual(report.capacity.work, { used: 1, limit: MAX_TASKS, remaining: MAX_TASKS - 1 })
  assert.equal(report.capacity.tasks.limit, MAX_RETAINED_TASKS)
  assert.equal(report.capacity.context.limit, MAX_RETAINED_CONTEXT)
  assert.equal(report.backups.length, 2)
  for (const name of ["state", "orchestrator"] as const) {
    const backup = report.backups.find((b: { store: string }) => b.store === name)
    assert.equal(backup.sha256, digest(before[name]))
    assert.deepEqual(readFileSync(join(f.journal.dir, backup.file)), before[name])
  }
  assert.deepEqual(f.journal.load(), { ...previous, journal_capacity: EXTENDED_JOURNAL })
  assert.equal(documentRevision(f.queue.file), queueVersion)
  assert.ok(f.decision("confirm_queued").dispatch_id)
  const version = documentRevision(f.journal.file)
  const replay = JSON.parse(run(...extend, "--json"))
  assert.equal(replay.changed, false)
  assert.equal(replay.extended, true)
  assert.deepEqual(replay.backups, [])
  assert.equal(documentRevision(f.journal.file), version)
  assert.match(run(), /extended history is already enabled/i)
  const doctor = inspectDoctor(root).checks.find((c) => c.id === "orchestrator_capacity")
  assert.match(doctor!.detail, /Open work 1\/2000/)
  assert.deepEqual(doctor!.capacity, report.capacity)
})

test("the original journal can be restored after extending, with new work preserved privately and scheduler stopped", async (t) => {
  const { root, journal } = setup(t)
  const original = journal.load()
  const output = await command(root, ...extend)
  assert.equal(output.code, 0, output.output)
  const snapshots = JSON.parse(output.output).backups
  assert.equal(snapshots.length, 1)
  assert.equal(snapshots[0].store, "orchestrator")
  await journal.update((state) => {
    state.project_context.push({
      id: "ctx_" + "a".repeat(24),
      title: "Post-extension",
      body: "Private evidence",
      status: "accepted",
      kind: "decision",
      references: [],
      created_at: 1,
    })
  })
  const updated = readFileSync(journal.file)
  const restore = await onboardingCommand(
    "restore",
    ["--store", "orchestrator", "--file", snapshots[0].file, "--confirm"],
    root,
  )
  assert.equal(restore.code, 0, restore.output)
  const current = journal.load()
  assert.equal(current.journal_capacity, undefined)
  assert.equal(current.coordination?.stopped, true)
  assert.deepEqual(current.project_context, original.project_context)
  const retained = readdirSync(journal.dir).find(
    (n) => n.includes(".pre-restore.") && n.endsWith(digest(updated) + ".json"),
  )
  assert.ok(retained)
  assert.deepEqual(readFileSync(join(journal.dir, retained)), updated)
})

test("a foreign, unbound or broken queue and a conflicting backup block extension without journal writes", async (t) => {
  const { root, store, journal } = setup(t)
  const other = setup(t)
  const current = store.load()
  store.save(current)
  const local = readFileSync(store.file)
  other.store.save(other.store.load())
  journal.load()
  const initial = documentRevision(journal.file)
  for (const bytes of [
    readFileSync(other.store.file),
    JSON.stringify({ ...current, project_binding: undefined }),
    "{broken",
  ]) {
    writeFileSync(store.file, bytes)
    const preview = JSON.parse((await command(root)).output)
    assert.equal(preview.available_task_slots, null)
    assert.equal(preview.can_extend, false)
    assert.equal((await command(root, ...extend)).code, 1)
    assert.equal(documentRevision(journal.file), initial)
  }
  writeFileSync(store.file, local)
  const backup = await onboardingCommand("backup", ["--store", "orchestrator", "--json"], root)
  const file = join(journal.dir, JSON.parse(backup.output).backups[0].file)
  writeFileSync(file, "retained conflicting bytes")
  const denied = await command(root, ...extend)
  assert.equal(denied.code, 1)
  assert.match(denied.output, /backup verification failed/i)
  assert.equal(readFileSync(file, "utf8"), "retained conflicting bytes")
  assert.equal(documentRevision(journal.file), initial)
  assert.deepEqual(readFileSync(store.file), local)
})

test("capacity counts a pending legacy import before advertising new work and permits existing task progress", async (t) => {
  const f = await dispatchFixture(t, "complete")
  const planned = ok<{ task_id: string }>(await f.api.scheduler.plan(f.plan))
  const entry = f.journal.load().tasks.find((task) => task.task_id === planned.task_id)!
  await f.journal.update((state) => {
    state.journal_capacity = EXTENDED_JOURNAL
    state.tasks = Array.from({ length: MAX_TASKS - 1 }, (_, n) => ({
      ...entry,
      task_id: "tsk_" + n.toString(16).padStart(24, "0"),
      request_id: null,
      request_fingerprint: null,
    }))
  })
  const target = f.journal.load().tasks[0]!
  const before = documentRevision(f.journal.file)
  const report = JSON.parse((await command(f.journal.projectDir)).output)
  assert.equal(report.capacity.work.remaining, 1)
  assert.equal(report.legacy_reservations, 1)
  assert.equal(report.available_task_slots, 0)
  assert.equal(documentRevision(f.journal.file), before)
  const plan = await f.api.scheduler.plan({ ...f.plan, request_id: "new" })
  assert.match(plan.message, /work limit/i)
  assert.equal(plan.ok, false)
  assert.equal(documentRevision(f.journal.file), before)
  ok(
    await f.api.transitionTask(target.task_id, {
      actor_id: "operator",
      state: "cancelled",
      expected_revision: target.revision,
    }),
  )
  assert.equal(f.journal.load().tasks.find((task) => task.task_id === f.id)?.legacy, true)
  const released = JSON.parse((await command(f.journal.projectDir)).output)
  assert.equal(released.legacy_reservations, 0)
  assert.equal(released.available_task_slots, 1)
  ok(await f.api.scheduler.plan({ ...f.plan, request_id: "new" }))
  assert.equal(f.sends(), 1)
})
