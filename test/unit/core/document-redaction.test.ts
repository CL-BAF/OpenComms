import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, mkdirSync, rmSync, existsSync, writeFileSync, readdirSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { startGuiServer } from "../../../src/gui/server.js"
import { dispatchBridgeCommand } from "../../../src/orchestrator/bridge.js"
import { dispatchFixture } from "./dispatch-fixture.js"
import { OrchestratorStore, newConfirmToken } from "../../../src/orchestrator/state.js"

class CountingStore extends OrchestratorStore {
  inspections = 0
  override inspect() {
    this.inspections++
    return super.inspect()
  }
}

test("display masks follow exact on-disk versions across rotation and cannot be mutated through a read", (t) => {
  const root = mkdtempSync(join(tmpdir(), "ocm-versions-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const reader = new CountingStore(root)
  const writer = new OrchestratorStore(root)
  assert.deepEqual(reader.ownerTokensForRedaction(), [])
  assert.ok(!existsSync(reader.dir))
  const source = reader.load()
  const original = source.trust.owner_confirm_token
  source.trust.owner_confirm_token = newConfirmToken()
  const values = reader.ownerTokensForRedaction()
  assert.deepEqual(values, [original])
  values.length = 0
  assert.deepEqual(reader.ownerTokensForRedaction(), [original])
  assert.equal(reader.inspections, 1)
  const next = writer.load()
  const second = (next.trust.owner_confirm_token = newConfirmToken())
  writer.save(next)
  assert.deepEqual(reader.ownerTokensForRedaction(), [second, original])
  assert.deepEqual(reader.ownerTokensForRedaction(), [second, original])
  assert.equal(reader.inspections, 2)
  assert.equal(reader.load().trust.owner_confirm_token, second)
  assert.deepEqual(reader.ownerTokensForRedaction(), [second, original])
  const latest = reader.load()
  const third = (latest.trust.owner_confirm_token = newConfirmToken())
  reader.save(latest)
  assert.deepEqual(reader.ownerTokensForRedaction(), [third, second])
  assert.equal(reader.inspections, 2)
  assert.ok(![original, second, third].some((token) => JSON.stringify(reader).includes(token)))
  const first = reader.backup()
  assert.ok(first.size_bytes)
  writeFileSync(reader.file, "{bad document")
  const files = readdirSync(reader.dir)
  assert.deepEqual(reader.ownerTokensForRedaction(), [third, second])
  assert.equal(reader.inspections, 3)
  assert.ok(reader.inspect()?.recovery_required)
  assert.deepEqual(readdirSync(reader.dir), files)
})

test("separate coordinators cannot exchange masks when project contents change", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "ocm-restore-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const a = new CountingStore(root)
  mkdirSync(join(root, "other"))
  const b = new CountingStore(join(root, "other"))
  const original = a.load().trust.owner_confirm_token
  const saved = a.backup()
  const alternate = b.load().trust.owner_confirm_token
  await a.restore(saved.file)
  const restored = a.ownerTokensForRedaction()
  assert.equal(restored.length, 2)
  assert.equal(restored[1], original)
  assert.notEqual(restored[0], original)
  assert.equal(restored[0], a.load().trust.owner_confirm_token)
  assert.deepEqual(b.ownerTokensForRedaction(), [alternate])
  assert.ok(!restored.includes(alternate))
  assert.equal(a.inspections, 1)
  assert.equal(b.inspections, 0)
})

test("task edits preserve unchanged masked evidence across a local token rotation", async (t) => {
  const f = await dispatchFixture(t, "complete")
  const previous = process.env
  process.env = {
    ...previous,
    OPENCOMMS_NO_SPAWN: "1",
    OPENCOMMS_NO_WIZARD: "1",
    OPENCOMMS_CONFIG_DIR: join(f.journal.projectDir, "settings"),
  }
  t.after(() => {
    process.env = previous
  })
  const snapshot = f.journal.load()
  const original = snapshot.trust.owner_confirm_token
  const source = snapshot.tasks[0]!
  source.evidence = [
    { criterion: "Observed", summary: "private " + original, reference: "proof.txt", kind: "check", passed: true },
  ]
  f.journal.save(snapshot)
  const server = await startGuiServer({
    projectDir: f.journal.projectDir,
    listen: false,
    hostname: "127.0.0.1",
    port: 0,
  })
  try {
    const deps = server.bridgeDeps()!
    const request = (cmd: string, args: Record<string, unknown>) =>
      dispatchBridgeCommand(deps, { cmd, id: "fixture", args: { task_id: f.id, ...args } })
    const detail = async () => {
      const result = await request("task_get", { view: "detail" })
      assert.ok(result.ok)
      const task = (result.data as { task: typeof source }).task
      assert.ok(task.evidence[0]?.summary === "private [REDACTED]")
      return task
    }
    await detail()
    await f.journal.update((state) => {
      state.trust.owner_confirm_token = newConfirmToken()
    })
    const projected = await detail()
    const result = await request("task_transition", {
      state: "running",
      actor_id: "operator",
      expected_revision: projected.revision,
      evidence: [
        ...projected.evidence,
        { criterion: "Other", kind: "behavior", reference: "other.txt", summary: "checked", passed: true },
      ],
    })
    assert.ok(result.ok, result.message)
    assert.ok(!JSON.stringify(result).includes(original))
    const persisted = f.read().evidence
    assert.equal(persisted.length, 2)
    assert.ok(persisted[0]?.summary === source.evidence[0]!.summary, "The original evidence must stay intact")
  } finally {
    await server.close()
  }
})
