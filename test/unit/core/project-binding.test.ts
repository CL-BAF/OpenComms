import { test, type TestContext } from "node:test"
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { spawnSync } from "node:child_process"
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
  existsSync,
  linkSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { onboardingCommand } from "../../../src/cli/onboarding.js"
import { StateStore } from "../../../src/core/store.js"
import { projectBinding } from "../../../src/core/document.js"
import {
  createSessionAsOperator,
  joinChannel,
  sendMessage,
  drainQueue,
  markDeliveryUncertain,
} from "../../../src/core/engine.js"
import { OrchestratorStore } from "../../../src/orchestrator/state.js"
import { LEGACY_STATE_DIR, STATE_FILE } from "../../../src/core/types.js"

const preview = ["--bind-project", "--project", "."]
const confirm = (revision: string) => [...preview, "--revision", revision, "--confirm"]
function setup(t: TestContext) {
  const parent = realpathSync.native(tmpdir())
  const base = mkdtempSync(join(parent, "oc-bind-"))
  const dir = join(base, "private project")
  mkdirSync(dir)
  t.after(() => rmSync(base, { recursive: true, force: true, maxRetries: 3 }))
  const store = new StateStore(dir)
  const opts = { project_id: "cli-local-project", worktree: dir, channel: "review" }
  const state = store.load()
  assert.ok(createSessionAsOperator(state, opts).ok)
  const save = () => {
    mkdirSync(store.dir, { recursive: true })
    writeFileSync(store.file, JSON.stringify(state, null, 2) + "\n")
  }
  save()
  const local = (...args: string[]) =>
    onboardingCommand("init", [...args.map((a) => (a === "." ? dir : a)), "--json"], dir)
  const read = () => readFileSync(store.file)
  const run = (...args: string[]) => {
    const child = spawnSync(process.execPath, [resolve("dist/cli/main.js"), ...args], {
      cwd: dir,
      windowsHide: true,
      timeout: 20_000,
      encoding: "utf8",
      env: {
        PATH: process.env.PATH,
        SystemRoot: process.env.SystemRoot,
        TEMP: base,
        TMP: base,
        USERPROFILE: base,
        HOME: base,
        OPENCOMMS_CONFIG_DIR: join(base, "config"),
        OPENCOMMS_NO_SPAWN: "1",
        OPENCOMMS_NO_WIZARD: "1",
        CODEX_THREAD_ID: "test-thread-only",
      },
    })
    assert.equal(child.error, undefined)
    assert.equal(child.stderr, "")
    return {
      code: child.status,
      stdout: child.stdout,
      value: child.stdout.trim().startsWith("{") ? JSON.parse(child.stdout) : null,
    }
  }
  const review = async () => {
    const result = await local(...preview)
    assert.equal(result.code, 0, result.output)
    const value = JSON.parse(result.output)
    assert.equal(value.status, "review_required")
    assert.match(value.revision, /^[a-f0-9]{64}$/)
    return value.revision as string
  }
  return { dir, base, store, state, save, local, read, run, review, opts }
}

test("An existing unbound project has a read-only review and an operator-confirmed, scoped linked join", async (t) => {
  const f = setup(t)
  const before = f.read()
  assert.equal(f.run("install-member", "--host", "codex", "--id", "reviewer", "--bind-current").code, 0)
  assert.deepEqual(f.read(), before)
  const pin = join(f.store.dir, "pins", "reviewer.json")
  const pinBytes = readFileSync(pin)
  const linked = () =>
    f.run("linked", "join", "review", "--host", "codex", "--role", "Reviewer", "--role-prompt", "Fixture only.")
  const denied = linked()
  assert.equal(denied.code, 3)
  assert.match(denied.value.message, /init --bind-project/)
  const status = f.run("init", "--status", "--json")
  assert.equal(status.value.project_binding, "review_required")
  assert.match(status.stdout, /init --bind-project/)
  const doctor = f.run("doctor", "--json").value
  assert.ok(
    doctor.checks.some(
      (c: { id: string; status: string; detail: string }) =>
        c.id === "state" && c.status === "warn" && c.detail.includes("init --bind-project"),
    ),
  )
  const beforeReview = readdirSync(f.store.dir)
  const review = f.run("init", ...preview, "--json")
  assert.equal(review.code, 0, review.stdout)
  assert.equal(review.value.status, "review_required")
  assert.equal(review.value.channels, 1)
  assert.equal(review.value.revision, await f.review())
  assert.deepEqual(f.read(), before)
  assert.deepEqual(readdirSync(f.store.dir), beforeReview)
  const result = f.run("init", ...confirm(review.value.revision), "--json")
  assert.equal(result.code, 0, result.stdout)
  assert.equal(result.value.status, "bound")
  assert.deepEqual(readFileSync(join(f.store.dir, result.value.backup.file)), before)
  assert.deepEqual(JSON.parse(f.read().toString()), { ...f.state, project_binding: projectBinding(f.dir) })
  assert.deepEqual(readFileSync(pin), pinBytes)
  const bound = f.read()
  assert.equal((await f.local(...preview)).code, 0)
  assert.equal(JSON.parse((await f.local(...preview)).output).status, "bound")
  assert.deepEqual(f.read(), bound)
  assert.equal(linked().code, 0)
  assert.equal(f.store.load().channels.review!.members.length, 1)
})

test("Legacy binding leaves held messages, pending queues and the stopped journal untouched", async (t) => {
  const f = setup(t)
  const { state, opts } = f
  for (const id of ["Lead", "Reader"])
    assert.ok(joinChannel(state, { ...opts, role: id, session_id: id, role_prompt: "private-instructions" }).ok)
  assert.ok(sendMessage(state, { channel: "review", to: "Reader", content: "held private message" }, "Lead").ok)
  const delivery = drainQueue(state, "Reader")[0]!
  markDeliveryUncertain(state, "Reader", [delivery.message_id], "check with recipient")
  assert.ok(sendMessage(state, { channel: "review", to: "Reader", content: "pending private message" }, "Lead").ok)
  state.coordination_stopped = true
  f.save()
  const journal = new OrchestratorStore(f.dir)
  const doc = journal.load()
  doc.coordination = { stopped: true, emergency_paused_channels: [] }
  journal.save(doc)
  const journalBefore = readFileSync(journal.file)
  const input = f.read()
  const revision = await f.review()
  const result = await f.local(...confirm(revision))
  assert.equal(result.code, 0, result.output)
  const proof = JSON.parse(result.output)
  assert.deepEqual(readFileSync(join(f.store.dir, proof.backup.file)), input)
  assert.deepEqual(JSON.parse(f.read().toString()), { ...state, project_binding: projectBinding(f.dir) })
  assert.deepEqual(readFileSync(journal.file), journalBefore)
  assert.doesNotMatch(result.output, /private-instructions|held private|pending private/)
})

test("Unrelated setup and missing or stale project approvals cannot write", async (t) => {
  const f = setup(t),
    revision = await f.review()
  const before = f.read()
  for (const args of [
    [...preview, "--confirm"],
    [...preview, "--revision", revision],
    ["--confirm"],
    ["--revision", revision],
    ["--bind-project", "--confirm", "--revision", revision],
    [...preview, "--status"],
    [...confirm(revision), "--channel", "extra", "--create-channel"],
    [...confirm(revision), "--bind-current"],
    [...confirm(revision), "--install"],
    [...preview, "--revision", "bad", "--confirm"],
  ]) {
    const result = await f.local(...args)
    assert.equal(result.code, 2, args.join(" "))
    assert.deepEqual(f.read(), before)
  }
  const other = setup(t)
  const rejected = await other.local(...confirm(revision))
  assert.notEqual(rejected.code, 0)
  assert.equal(JSON.parse(other.read().toString()).project_binding, undefined)
  assert.deepEqual(readdirSync(f.store.dir), [STATE_FILE])
})

test("Changing the original state during lock acquisition invalidates project binding approval", async (t) => {
  const f = setup(t),
    revision = await f.review()
  let request!: ReturnType<typeof f.local>
  await f.store.withLock(() => {
    request = f.local(...confirm(revision))
    f.state.channels.review!.paused = true
    f.save()
  })
  const latest = f.read()
  const result = await request
  assert.notEqual(result.code, 0)
  assert.match(result.output, /changed|revision/i)
  assert.deepEqual(f.read(), latest)
  assert.deepEqual(readdirSync(f.store.dir), [STATE_FILE])
  assert.notEqual(await f.review(), revision)
})

test("Missing state, unsafe project evidence and outstanding schema 1 migration are preserved", async (t) => {
  const f = setup(t)
  const pristine = f.read(),
    revision = await f.review()
  const reject = async () => {
    const before = f.read()
    for (const args of [preview, confirm(revision)]) assert.notEqual((await f.local(...args)).code, 0)
    assert.deepEqual(f.read(), before)
  }
  writeFileSync(f.store.file, "{")
  await reject()
  f.state.project_binding = "a".repeat(64)
  f.save()
  await reject()
  delete f.state.project_binding
  f.state.channels.review!.worktree = f.base
  f.save()
  await reject()
  f.state.channels.review!.worktree = "."
  f.save()
  await reject()
  writeFileSync(f.store.file, pristine)
  mkdirSync(join(f.dir, LEGACY_STATE_DIR))
  writeFileSync(join(f.dir, LEGACY_STATE_DIR, STATE_FILE), "{ }")
  await reject()
  const linked = setup(t)
  linkSync(linked.store.file, join(linked.base, "other.json"))
  assert.notEqual((await linked.local(...preview)).code, 0)
  const empty = join(f.base, "empty")
  mkdirSync(empty)
  assert.notEqual((await onboardingCommand("init", ["--project", empty, "--bind-project"], empty)).code, 0)
  assert.ok(!existsSync(join(empty, ".opencomms")))
})

test("Binding cannot overwrite or rely on a conflicting backup", async (t) => {
  const f = setup(t)
  const raw = f.read()
  const digest = createHash("sha256").update(raw).digest("hex")
  const backup = join(f.store.dir, "state.backup." + projectBinding(f.dir).slice(0, 16) + "." + digest + ".json")
  writeFileSync(backup, "unexpected previous data")
  const result = await f.local(...confirm(await f.review()))
  assert.notEqual(result.code, 0)
  assert.match(result.output, /backup/i)
  assert.deepEqual(f.read(), raw)
  assert.equal(readFileSync(backup, "utf8"), "unexpected previous data")
})

test("Binding declines in-flight delivery and rechecks any new journal before applying", async (t) => {
  const f = setup(t)
  const { state, opts } = f
  for (const id of ["Lead", "Reader"])
    assert.ok(joinChannel(state, { ...opts, role: id, session_id: id, role_prompt: "role" }).ok)
  assert.ok(sendMessage(state, { channel: "review", to: "Reader", content: "original delivery" }, "Lead").ok)
  f.save()
  const previous = await f.review()
  const id = drainQueue(state, "Reader")[0]!.message_id
  f.save()
  const raw = f.read()
  for (const args of [preview, confirm(previous)]) {
    const result = await f.local(...args)
    assert.notEqual(result.code, 0)
    assert.match(result.output, /in flight/)
    assert.deepEqual(f.read(), raw)
  }
  markDeliveryUncertain(state, "Reader", [id], "unknown delivery")
  f.save()
  const held = f.read()
  const revision = await f.review()
  const journal = new OrchestratorStore(f.dir)
  writeFileSync(journal.file, "broken journal")
  assert.notEqual((await f.local(...confirm(revision))).code, 0)
  assert.deepEqual(f.read(), held)
  assert.equal(readFileSync(journal.file, "utf8"), "broken journal")
})

test("Ordinary writes preserve an unbound schema 2 document until a separate review", async (t) => {
  const f = setup(t)
  const original = await f.review()
  const created = await f.local("--channel", "new-work", "--create-channel")
  assert.equal(created.code, 0, created.output)
  assert.equal(JSON.parse(created.output).project_binding, "review_required")
  assert.equal(f.store.load().project_binding, undefined)
  assert.notEqual((await f.local(...confirm(original))).code, 0)
  const implicit = f.store.load()
  implicit.project_binding = projectBinding(f.dir)
  assert.throws(() => f.store.save(implicit), /review/i)
  const crossStore = new StateStore(f.dir).load()
  crossStore.channels.review!.paused = true
  f.store.save(crossStore)
  assert.equal(f.store.load().project_binding, undefined)
  const latest = await f.review()
  assert.equal((await f.local(...confirm(latest))).code, 0)
  assert.equal(f.store.load().project_binding, projectBinding(f.dir))
  assert.equal(f.store.load().channels.review!.paused, true)
  assert.ok(f.store.load().channels["new-work"])
})

test("Explicit native pin changes cannot confer a binding on legacy channel state", async (t) => {
  const f = setup(t)
  assert.ok(
    joinChannel(f.state, {
      ...f.opts,
      session_id: "reviewer",
      role: "Reader",
      role_prompt: "read",
      host: "codex",
      surface: "mcp",
      delivery_mode: "pull",
      host_session_id: null,
    }).ok,
  )
  f.save()
  const member = f.run("install-member", "--host", "codex", "--id", "reviewer", "--bind-current")
  assert.equal(member.code, 0, member.stdout)
  assert.equal(f.store.load().channels.review!.members[0]!.host_session_id, "test-thread-only")
  assert.equal(f.store.load().project_binding, undefined)
  assert.equal(f.run("linked", "inbox", "review", "--host", "codex").code, 3)
  assert.equal((await f.local(...confirm(await f.review()))).code, 0)
  assert.equal(f.run("linked", "inbox", "review", "--host", "codex").code, 0)
})

test("A fresh channel document remains bound on its very first normal save", async (t) => {
  const f = setup(t)
  const fresh = join(f.base, "new-project")
  mkdirSync(fresh)
  const store = new StateStore(fresh)
  const initial = store.load()
  assert.ok(createSessionAsOperator(initial, { ...f.opts, worktree: fresh }).ok)
  store.save(initial)
  assert.equal(store.load().project_binding, projectBinding(fresh))
  const loaded = store.load()
  delete loaded.project_binding
  store.save(loaded)
  assert.equal(store.load().project_binding, projectBinding(fresh))
})

test("Retained schema 1 material cannot strand a reviewed active schema 2 project", async (t) => {
  const f = setup(t)
  const legacy = join(f.dir, LEGACY_STATE_DIR)
  mkdirSync(legacy)
  writeFileSync(join(legacy, STATE_FILE), "preserve legacy bytes")
  assert.notEqual((await f.local(...preview)).code, 0, "empty operator state may still be migrated")
  assert.ok(joinChannel(f.state, { ...f.opts, session_id: "existing", role: "Lead", role_prompt: "scope" }).ok)
  f.save()
  const before = f.read()
  const result = await f.local(...confirm(await f.review()))
  assert.equal(result.code, 0, result.output)
  assert.deepEqual(readFileSync(join(f.store.dir, JSON.parse(result.output).backup.file)), before)
  assert.equal(readFileSync(join(legacy, STATE_FILE), "utf8"), "preserve legacy bytes")
  assert.equal(f.store.load().channels.review?.members[0]?.session_id, "existing")
})
