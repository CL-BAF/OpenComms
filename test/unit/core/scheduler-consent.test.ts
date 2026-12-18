/** Two operator views over the same disposable journals. No timer or provider is started. */
import { test } from "node:test"
import assert from "node:assert/strict"
import { documentRevision } from "../../../src/core/atomic-file.js"
import { snapshotDigest } from "../../../src/core/document.js"
import { StateStore } from "../../../src/core/store.js"
import { OrchestratorApi, type ApiResult } from "../../../src/orchestrator/api.js"
import { defaultSchedulerSettings, OrchestratorStore, type SchedulerSettings } from "../../../src/orchestrator/state.js"
import { dispatchFixture, ok } from "./dispatch-fixture.js"

type Fixture = Awaited<ReturnType<typeof dispatchFixture>>

function anotherOperator(f: Fixture) {
  const queue = new StateStore(f.deps.projectDir)
  const journal = new OrchestratorStore(f.deps.projectDir, queue)
  return new OrchestratorApi({
    ...f.deps,
    withLock: (fn) => queue.withLock(fn),
    loadOrchestrator: () => journal.load(),
    saveOrchestrator: (state) => journal.save(state),
    loadChannelEngineState: () => queue.load(),
  })
}

function revision(api: OrchestratorApi) {
  const { policy_revision } = ok<{ policy_revision: string }>(api.scheduler.status())
  assert.match(policy_revision, /^[a-f0-9]{64}$/)
  return policy_revision
}

function snapshot(f: Fixture) {
  // A refusal must not even replace either file with identical content.
  const capture = (file: string) => ({ version: documentRevision(file), digest: snapshotDigest(file) })
  return { queue: capture(f.queue.file), journal: capture(f.journal.file), sends: f.sends() }
}

function stale(result: ApiResult) {
  assert.equal(result.ok, false, result.message)
  assert.equal(result.code, "snapshot_changed", result.message)
}

test("scheduler revision covers exactly the six settings, independent of storage order and unrelated task edits", async (t) => {
  const f = await dispatchFixture(t, "complete")
  await f.journal.update((state) => {
    delete state.scheduler
  })
  const defaults = defaultSchedulerSettings()
  const prior = revision(f.api)
  await f.journal.update((state) => {
    state.scheduler = Object.fromEntries(Object.entries(defaults).reverse()) as SchedulerSettings
  })
  assert.equal(revision(anotherOperator(f)), prior)
  const offline = new OrchestratorApi({ ...f.deps, schedulerController: undefined })
  assert.equal(revision(offline), prior)
  const edits: SchedulerSettings = {
    enabled: true,
    paused: true,
    concurrency: 2,
    fallback: true,
    retry_base_ms: 7500,
    max_attempts: 3,
  }
  const revisions = new Set([prior])
  for (const [key, value] of Object.entries(edits)) {
    await f.journal.update((state) => {
      state.scheduler = { ...defaults, [key]: value }
    })
    const changed = revision(f.api)
    assert.equal(revisions.has(changed), false, key)
    revisions.add(changed)
  }
  await f.journal.update((state) => {
    state.scheduler = defaults
  })
  const other = anotherOperator(f)
  ok(await other.scheduler.plan(f.plan))
  const planned = f.journal.load().tasks
  assert.equal(planned.length, 2)
  assert.equal(revision(f.api), prior)

  const request = { ...edits, expected_policy: prior }
  ok(await f.api.scheduler.configure(request))
  const saved = f.journal.load()
  assert.deepEqual(saved.scheduler, edits)
  assert.deepEqual(saved.tasks, planned)
  assert.notEqual(revision(other), prior)
  const before = snapshot(f)
  stale(await other.scheduler.configure(request))
  assert.deepEqual(snapshot(f), before)
})

test("malformed policy guards and empty or unsupported edits are refused without journal or queue writes", async (t) => {
  const f = await dispatchFixture(t, "complete")
  const guard = revision(f.api)
  const before = snapshot(f)
  const invalid = [
    undefined,
    null,
    false,
    1,
    {},
    [guard],
    "",
    "a".repeat(63),
    "a".repeat(65),
    "A".repeat(64),
    "g".repeat(64),
    " " + guard,
    guard + "\n",
  ]
  for (const expected_policy of invalid) {
    const result = await f.api.scheduler.configure({ expected_policy, paused: true })
    assert.equal(result.ok, false, "invalid guard " + String(expected_policy))
    assert.equal(result.code, "invalid_request", "A malformed guard is a validation error.")
  }
  for (const edit of [
    {},
    { expected_policy: guard },
    { expected_policy: guard, policy_revision: guard, paused: true },
    { expected_policy: guard, concurrency: 0 },
  ]) {
    const result = await f.api.scheduler.configure(edit)
    assert.equal(result.ok, false, result.message)
  }
  assert.deepEqual(snapshot(f), before)
})

test("an old operator form cannot undo a pause or disable, while both direct stop controls still work", async (t) => {
  const f = await dispatchFixture(t, "complete")
  const other = anotherOperator(f)
  const running = revision(f.api)
  const original = f.journal.load().scheduler!
  assert.equal(original.enabled && !original.paused, true)
  ok(await other.scheduler.configure({ paused: true }))
  assert.deepEqual(f.journal.load().scheduler, { ...original, paused: true })
  const paused = revision(other)
  assert.notEqual(paused, running)
  const afterPause = snapshot(f)
  stale(await f.api.scheduler.configure({ ...original, concurrency: 4, expected_policy: running }))
  assert.deepEqual(snapshot(f), afterPause)

  ok(await other.scheduler.configure({ enabled: false }))
  assert.deepEqual(f.journal.load().scheduler, { ...original, paused: true, enabled: false })
  const afterDisable = snapshot(f)
  stale(await f.api.scheduler.configure({ enabled: true, paused: false, expected_policy: paused }))
  assert.deepEqual(snapshot(f), afterDisable)
  ok(await f.api.scheduler.configure({ expected_policy: revision(f.api), enabled: true, paused: false }))
  assert.deepEqual(f.journal.load().scheduler, original)
  assert.equal(revision(other), running)
  assert.deepEqual(snapshot(f).queue, afterPause.queue)
  assert.equal(f.sends(), 1)
})

test("two guarded edits queued behind the same project lock cannot both commit", async (t) => {
  const f = await dispatchFixture(t, "complete")
  const other = anotherOperator(f)
  const initial = f.journal.load()
  const expected_policy = revision(f.api)
  assert.equal(revision(other), expected_policy)
  const before = snapshot(f)
  // Keep the lease until both calls have started. Checking the policy only
  // before acquiring the lease would let both writers pass the same guard.
  let enter!: () => void
  let release!: () => void
  const entered = new Promise<void>((resolve) => {
    enter = resolve
  })
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const holder = f.queue.withLock(() => {
    enter()
    return gate
  })
  await Promise.race([entered, holder])
  const changes = [{ concurrency: 2 }, { retry_base_ms: 12000 }] as const
  const pending = Promise.all([
    f.api.scheduler.configure({ expected_policy, ...changes[0] }),
    other.scheduler.configure({ expected_policy, ...changes[1] }),
  ])
  release()
  await holder
  const results = await pending
  assert.equal(results.filter((item) => item.ok).length, 1)
  const winner = results[0].ok ? 0 : 1
  stale(results[winner === 0 ? 1 : 0])
  const saved = f.journal.load()
  assert.deepEqual(saved.scheduler, { ...initial.scheduler, ...changes[winner] })
  assert.deepEqual(saved.tasks, initial.tasks)
  assert.equal(saved.events.length, initial.events.length + 1)
  assert.equal(saved.events.at(-1)?.type, "scheduler_configured")
  assert.notEqual(revision(other), expected_policy)
  assert.equal(revision(f.api), revision(other))
  assert.deepEqual(snapshot(f).queue, before.queue)
  assert.equal(f.sends(), before.sends)
})
