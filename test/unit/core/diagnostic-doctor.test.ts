import { test, type TestContext } from "node:test"
import assert from "node:assert/strict"
import { once } from "node:events"
import { createServer } from "node:net"
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { basename, dirname, join } from "node:path"
import { doctorReportWithManager, type DoctorReport } from "../../../src/cli/doctor.js"
import { diagnosticExport } from "../../../src/core/diagnostics.js"
import { createChannel, joinChannel } from "../../../src/core/engine.js"
import { withProjectLockSync } from "../../../src/core/project-lock.js"
import { emptyState, StateStore } from "../../../src/core/store.js"
import { LEGACY_STATE_DIR, STATE_FILE } from "../../../src/core/types.js"
import { IntegrationManager } from "../../../src/integrations/manager.js"
import { emptyDetection, PLACEHOLDER_ISSUE, type HostIntegration } from "../../../src/integrations/types.js"
import { pinPayload } from "../../../src/mcp/identity.js"
import { OrchestratorStore } from "../../../src/orchestrator/state.js"

function project(t: TestContext) {
  const parent = realpathSync.native(tmpdir())
  const dir = mkdtempSync(join(parent, "oc-doctor-check-"))
  t.after(() => {
    assert.equal(dirname(realpathSync.native(dir)), parent)
    assert.ok(basename(dir).startsWith("oc-doctor-check-"))
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
  })
  const store = new StateStore(dir)
  const manager = new IntegrationManager()
  const inspect = (fix = false, port?: number) => doctorReportWithManager(dir, { fix, port }, manager)
  return { dir, store, manager, inspect }
}
const row = (report: DoctorReport, id: string) => report.checks.find((c) => c.id === id)
const secret = "private-value-that-must-stay-local"

test("read-only checks leave fresh projects, legacy files and rejected state untouched", async (t) => {
  const { dir, store, inspect } = project(t)
  assert.ok((await inspect()).ok)
  assert.equal(diagnosticExport(dir).health.state, "absent")
  assert.deepEqual(readdirSync(dir), [])
  mkdirSync(join(dir, LEGACY_STATE_DIR))
  writeFileSync(join(dir, LEGACY_STATE_DIR, STATE_FILE), JSON.stringify({ ...emptyState(), schema_version: 1 }))
  assert.equal(row(await inspect(), "migration")?.status, "warn")
  assert.ok(!existsSync(store.dir))
  mkdirSync(store.dir)
  const invalid = '{"password":"' + secret + '"'
  writeFileSync(store.file, invalid)
  const orchestration = new OrchestratorStore(dir)
  writeFileSync(orchestration.file, invalid)
  const before = readdirSync(store.dir)
  const report = await inspect()
  assert.equal(report.ok, false)
  assert.equal(row(report, "state")?.status, "fail")
  assert.equal(row(report, "orchestrator")?.status, "fail")
  const diagnostic = diagnosticExport(dir)
  assert.equal(diagnostic.health.state, "invalid")
  assert.equal(diagnostic.health.orchestrator, "invalid")
  assert.equal(diagnostic.queues.available, false)
  assert.ok(!JSON.stringify([report, diagnostic]).includes(secret))
  assert.deepEqual(readdirSync(store.dir), before)
  assert.equal(readFileSync(store.file, "utf8"), invalid)
})

test("invalid roots, redirected storage and foreign documents prevent repairs", async (t) => {
  const { dir, store, manager } = project(t)
  const missing = join(dir, "missing")
  assert.equal((await doctorReportWithManager(missing, { fix: true }, manager)).ok, false)
  assert.ok(!existsSync(missing))
  const other = project(t)
  mkdirSync(other.store.dir)
  symlinkSync(other.store.dir, store.dir, process.platform === "win32" ? "junction" : "dir")
  assert.equal((await doctorReportWithManager(dir, { fix: true }, manager)).ok, false)
  assert.deepEqual(readdirSync(other.store.dir), [])
  const copy = project(t)
  other.store.save(other.store.load())
  mkdirSync(copy.store.dir)
  copyFileSync(other.store.file, copy.store.file)
  const report = await copy.inspect(true)
  assert.equal(row(report, "state")?.status, "fail")
  assert.match(row(report, "state")!.detail, /original project/)
  assert.deepEqual(report.fixed, [])
})

test("doctor checks the host and native identity without printing either pin or rewriting it", async (t) => {
  const { dir, store, inspect } = project(t)
  const state = store.load()
  const base = { worktree: dir, project_id: "one", channel: "one", role_prompt: "fixture" }
  assert.ok(createChannel(state, { ...base, session_id: "sender", role: "Sender" }).ok)
  assert.ok(
    joinChannel(state, {
      ...base,
      session_id: "reader",
      role: "Reader",
      host: "claude-code",
      surface: "mcp",
      delivery_mode: "pull",
      host_session_id: secret,
    }).ok,
  )
  store.save(state)
  assert.equal(row(await inspect(), "pins")?.status, "warn")
  const pin = join(store.dir, "pins", "reader.json")
  mkdirSync(dirname(pin))
  for (const payload of [
    pinPayload(dir, "reader", "codex", secret),
    pinPayload(dir, "reader", "claude-code", "other"),
    "{broken",
  ]) {
    writeFileSync(pin, payload)
    const report = await inspect(true)
    assert.equal(row(report, "pins")?.status, "fail")
    assert.ok(!JSON.stringify(report).includes(secret))
    assert.equal(readFileSync(pin, "utf8"), payload)
  }
  writeFileSync(pin, pinPayload(dir, "reader", "claude-code", secret))
  assert.equal(row(await inspect(), "pins")?.status, "ok")
})

test("an explicit TCP port check is local, reports conflicts and releases the socket immediately", async (t) => {
  const { inspect } = project(t)
  const socket = createServer()
  socket.listen({ host: "127.0.0.1", port: 0, exclusive: true })
  await once(socket, "listening")
  const where = socket.address()
  assert.ok(where && typeof where !== "string")
  try {
    const busy = await inspect(false, where.port)
    assert.equal(row(busy, "port")?.status, "fail")
    assert.match(row(busy, "port")!.detail, /in use/)
  } finally {
    await new Promise<void>((resolve) => socket.close(() => resolve()))
  }
  for (let i = 0; i < 2; i++) assert.equal(row(await inspect(false, where.port), "port")?.status, "ok")
  for (const port of [0, 65536, 12.3]) assert.equal(row(await inspect(false, port), "port")?.status, "fail")
  assert.equal(row(await inspect(), "port"), undefined)
})

function fakeHost(detect: HostIntegration["detect"], mutate: HostIntegration["repair"]): HostIntegration {
  return {
    id: "fixture",
    name: "Fixture",
    scope: "project",
    detect,
    install: mutate,
    update: mutate,
    repair: mutate,
    verify: mutate,
  }
}

test("a removed or newly unbound installation cannot become an implicit install after --fix detection", async (t) => {
  for (const second of [emptyDetection(), emptyDetection({ status: "broken", issues: [PLACEHOLDER_ISSUE] })]) {
    const { manager, store, inspect } = project(t)
    let calls = 0,
      mutations = 0,
      locked = false
    manager.register(
      fakeHost(
        async () => {
          if (++calls === 1) return emptyDetection({ status: second.status === "absent" ? "outdated" : "broken" })
          locked = existsSync(join(store.dir, ".state.lock"))
          return second
        },
        async () => {
          mutations++
          throw new Error("Unexpected mutation")
        },
      ),
    )
    const report = await inspect(true)
    assert.ok(locked)
    assert.equal(mutations, 0)
    assert.deepEqual(report.fixed, [])
    assert.equal(report.unfixable.length, 1)
  }
})

test("repair supports a nested synchronous installer and requires an independent post-check", async (t) => {
  const { store, manager, inspect } = project(t)
  let repaired = false
  const mutation = async () =>
    withProjectLockSync(store.dir, () => {
      repaired = true
      return { ok: true, actions: [secret], warnings: [secret], capabilities: {}, changedFiles: [] }
    })
  manager.register(fakeHost(async () => emptyDetection({ status: "broken", issues: [secret] }), mutation))
  const unresolved = await inspect(true)
  assert.ok(repaired)
  assert.deepEqual(unresolved.fixed, [])
  assert.equal(unresolved.unfixable.length, 1)
  assert.ok(!JSON.stringify(unresolved).includes(secret))
  repaired = false
  manager.register(fakeHost(async () => emptyDetection({ status: repaired ? "installed" : "broken" }), mutation))
  const resolved = await inspect(true)
  assert.equal(resolved.fixed.length, 1)
  assert.ok(!JSON.stringify(resolved).includes(secret))
  assert.ok((await inspect()).ok)
})

test("newer, malformed and machine-only installs are never downgraded or silently repaired", async (t) => {
  for (const [version, scope] of [
    ["99.0.0", "project"],
    [secret, "project"],
    ["0.0.1", "machine"],
  ] as const) {
    const { manager, inspect } = project(t)
    let calls = 0
    const adapter = fakeHost(
      async () => emptyDetection({ status: "outdated", installedVersion: version }),
      async () => {
        calls++
        throw new Error(secret)
      },
    )
    manager.register({ ...adapter, scope })
    const result = await inspect(true)
    assert.equal(calls, 0)
    assert.equal(row(result, "host:fixture")?.fixable, false)
    assert.ok(!JSON.stringify(result).includes(secret))
  }
})
