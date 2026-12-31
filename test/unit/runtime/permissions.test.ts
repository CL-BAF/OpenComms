import assert from "node:assert/strict"
import { linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test, type TestContext } from "node:test"
import { CredentialStore, MemoryBackend, WindowsDpapiBackend } from "../../../src/runtime/credentials.js"
import { PermissionManager, scopeMatches } from "../../../src/runtime/permissions.js"
import {
  completePermissionReview,
  permissionReceipt,
  permissionFailure,
  permissionObservation,
  permissionRecovery,
  permissionRestrictionPath,
  permissionReviewInput,
  runtimePermissionReview,
} from "../../../src/runtime/permission-review.js"
import { cleanDisplayLine, showFormatting } from "../../../src/core/display.js"
import { visibleTarget } from "../../../src/runtime/permission-store.js"
import { containsRedaction, Redactor } from "../../../src/runtime/redaction.js"
import { defaultSettings, SettingsError, validSettings } from "../../../src/runtime/settings.js"
import { realWorkspace, WORKSPACE_TOOLS, workspacePath } from "../../../src/runtime/tools.js"

test("a withdrawal can identify a formatting character but cannot reveal a masked or malformed project", () => {
  for (const inspect of [
    permissionRestrictionPath,
    new Function("return " + permissionRestrictionPath.toString())() as typeof permissionRestrictionPath,
  ]) {
    const display = (value: unknown) => inspect(value, visibleTarget, showFormatting, containsRedaction)
    for (const path of ["/pro\u200bject", "/data/\u202ecafe\u0301", "/dir/\u{e0001}end", "/data/\\u200b\u200b"]) {
      const shown = display(path)
      assert.ok(shown)
      assert.doesNotMatch(shown, /[\p{Cf}\p{Default_Ignorable_Code_Point}]/u)
      assert.equal(JSON.parse(shown), path)
    }
    for (const invalid of [
      null,
      "",
      "/plain",
      "/[REDAC\u200bTED]",
      "/[REDACTED]\u200b",
      "/\u2588\u2588\u2588\u202e",
      "/\u001b[0m\u200b",
      "/\n\u200b",
      "/\ud800\u200b",
      "/\u2029\u200b",
      "/\u200b ",
      "/" + "\u200b".repeat(800),
    ])
      assert.equal(display(invalid), undefined)
  }
})

function temp(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), "oc-perm-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

const agent = { id: "agt_1", name: "Dev", profile: "standard" as const, execution_mode: "autonomous" as const }
const write = (path: string) => ({ operation: "write_file", resources: [path], scope: path, summary: `write ${path}` })
const exec = (command: string) => ({ operation: "run_command", resources: ["shell"], scope: command, summary: command })

test("recent decisions include a late approval and cancellation even after the display window fills", async (t) => {
  const dir = temp(t)
  const pm = new PermissionManager(dir, {}, 30000, () => 1000)
  const ask = (id: string) => pm.request({ ...agent, id }, "write_file", "write", write("doc"), {}, "")
  const slow = ask("slow")
  const cancelled = ask("cancelled")
  for (let i = 0; i < 201; i++) {
    const fast = ask("fast")
    assert.equal(pm.decide(fast.request.id, "deny"), null)
    assert.equal((await fast.decision).allowed, false)
  }
  assert.equal(pm.decide(slow.request.id, "once"), null)
  assert.equal((await slow.decision).allowed, true)
  pm.cancelFor("cancelled", "Cancelled by the operator")
  assert.equal((await cancelled.decision).allowed, false)
  for (const current of [pm, new PermissionManager(dir)]) {
    const history = current.view().history
    assert.equal(history.length, 200)
    assert.deepEqual(
      history.slice(0, 2).map((item) => item.id),
      [cancelled.request.id, slow.request.id],
    )
  }
})

test("an observer cannot roll back, reenter or duplicate an already saved permission", async (t) => {
  for (const event of ["change", "decision"]) {
    const dir = temp(t)
    let id = "",
      observed = "",
      failures = 0,
      reentry: string | null = "not attempted"
    const see = () => {
      if (!id) return
      observed = pm.view().history[0]?.status ?? "missing"
      const target = id
      id = ""
      reentry = pm.decide(target, "deny")
      throw new Error("observer after commit")
    }
    const pm: PermissionManager = new PermissionManager(dir, {
      onChange: () => {
        if (event === "change") see()
      },
      onDecision: () => {
        if (event === "decision") see()
      },
      onRecordFailure: () => {
        failures++
        throw new Error("warning failed")
      },
    })
    const call = pm.request(agent, "write_file", "write", write("file"), {}, "")
    id = call.request.id
    assert.equal(pm.decide(id, "persistent"), null)
    assert.equal(observed, "approved")
    assert.match(reentry ?? "", /already approved/)
    assert.deepEqual(await call.decision, { allowed: true, kind: "persistent" })
    assert.equal(failures, 1)
    assert.equal(pm.view().recording_issue, true)
    const disk = new PermissionManager(dir)
    for (const current of [pm, disk]) {
      assert.equal(current.view().rules.length, 1)
      assert.equal(current.view().history.length, 1)
      assert.equal(current.view().history[0]!.status, "approved")
      assert.equal(current.pendingRequests().length, 0)
    }
  }
})

test("an observer failure leaves committed requests, added rules and withdrawals consistent", async (t) => {
  const dir = temp(t)
  const pm = new PermissionManager(dir, {
    onChange() {
      throw new Error("observer")
    },
  })
  const request = pm.request(agent, "write_file", "write", write("file"), {}, "")
  const rule = pm.addRule({ agent: agent.id, tool: "write_file", scope: "other", effect: "allow" })
  assert.equal(pm.view().rules[0]?.id, rule.id)
  assert.equal(pm.revoke(rule.id), true)
  assert.equal(pm.decide(request.request.id, "deny"), null)
  assert.equal((await request.decision).allowed, false)
  const stored = new PermissionManager(dir).view()
  assert.deepEqual(stored.rules, [])
  assert.equal(stored.history[0]?.status, "denied")
  assert.equal(pm.view().recording_issue, true)
})

test("permission receipts bind the request lifetime and the reviewed policy save", () => {
  const id = "perm_" + "a".repeat(20)
  const request = { id, created_at: 1000, expires_at: 2000, scope: "file", category: "write" }
  const body = { action: "decide", decision: "once", request_id: id }
  for (const read of [
    permissionReceipt,
    new Function("return " + permissionReceipt.toString())() as typeof permissionReceipt,
  ]) {
    const response = (at: number) => ({ ok: true, data: { permission: { id, kind: "once", by: "operator", at } } })
    assert.equal(read(response(1000), body, request), true)
    for (const at of [-1, 0, 999, 2000, 2001, NaN, 1100.1])
      assert.equal(read(response(at), body, request), false, String(at))
    const before = "a".repeat(64),
      after = "b".repeat(64)
    const save = { action: "save_policy", expected_policy: before }
    for (const [policy_saved, policy_revision, ok] of [
      [before, after, true],
      [before, before, false],
      [before, "broken", false],
      [undefined, after, false],
      [after, before, false],
    ] as const) {
      assert.equal(read({ ok: true, data: { policy_saved, policy_revision } }, save), ok)
    }
  }
})

test("permission observation requires one matching request in the same live project, never attributing a lost reply", (t) => {
  const pm = new PermissionManager(temp(t))
  const call = pm.request(agent, "write_file", "write", write("file"), {}, "")
  const previous = { ...call.request }
  const body = { action: "decide", decision: "once", request_id: previous.id }
  const waiting = pm.view()
  pm.decide(previous.id, "once")
  const done = pm.view(),
    item = done.history[0]!
  const state = { available: true, project: "A", permissions: done }
  for (const read of [
    permissionObservation,
    new Function("return " + permissionObservation.toString())() as typeof permissionObservation,
  ]) {
    const after = (snapshot: unknown) => read(snapshot, "A", body, previous, permissionReceipt)
    assert.match(after(state), /History shows this request was approved once/)
    assert.match(after({ ...state, permissions: { ...waiting, pending: [previous] } }), /still waiting/)
    for (const snapshot of [
      null,
      {},
      { ...state, project: "B" },
      { ...state, available: false },
      ...[
        { storage_unverified: true },
        { history: [item, item] },
        { pending: [previous] },
        { history: [null] },
        { history: [{ ...item, agent_id: "other" }] },
        { history: [{ ...item, tool: "other" }] },
        { history: [{ ...item, scope: "other" }] },
        { history: [{ ...item, decision: { ...item.decision, at: 0 } }] },
      ].map((change) => ({ ...state, permissions: { ...done, ...change } })),
    ])
      assert.doesNotMatch(after(snapshot), /approved once|still waiting/)
    assert.match(read(state, "A", { ...body, decision: "deny" }, previous, permissionReceipt), /different/)
  }
})

test("permission failure reports only corroborated refusals and active-only changes", () => {
  const id = "rule_" + "a".repeat(20)
  const change = { action: "revoke", id }
  const error = { ok: false, code: "execution_failed" }
  const active = { ...error, data: { permission_change: "active_only", policy_id: id } }
  for (const classify of [
    permissionFailure,
    new Function("return " + permissionFailure.toString())() as typeof permissionFailure,
  ]) {
    assert.equal(classify(active, change), "active_only")
    assert.equal(classify({ ...error, data: { permission_change: "refused" } }, change), "refused")
    assert.equal(classify({ ok: false, outcome: "not_executed" }, change), "refused")
    for (const result of [
      null,
      {},
      error,
      { ...active, ok: true },
      { ...active, code: "outcome_uncertain" },
      { ...active, outcome: "unknown" },
      { ...active, outcome: "not_executed" },
    ])
      assert.equal(classify(result, change), "unconfirmed")
    assert.equal(classify(active, { ...change, id: "different" }), "unconfirmed")
    assert.equal(classify(active, { action: "rule", effect: "allow" }), "unconfirmed")
    const grant = "grant_" + "a".repeat(20)
    assert.equal(
      classify(
        { ...error, data: { permission_change: "session_revoked", policy_id: grant } },
        { ...change, id: grant },
      ),
      "session_revoked",
    )
  }
})

test("permission recovery refuses an incomplete or contradictory restriction review", () => {
  const deny = { agent: "*", tool: "write_file", scope: "*", id: "rule_1", effect: "deny" }
  const allow = { ...deny, id: "rule_2", effect: "allow" }
  const diff = { active_only: [deny], stored_only: [allow] }
  const policy = { rules: [deny], policy_revision: "c".repeat(64), unsaved_policy: diff }
  for (const recovery of [
    permissionRecovery,
    new Function("return " + permissionRecovery.toString())() as typeof permissionRecovery,
  ]) {
    const check = (raw: unknown) => recovery(raw, (value) => typeof value === "string" && value !== "hidden")
    assert.equal(check(policy).pending, true)
    assert.equal(check({ ...policy, unsaved_policy: undefined }).blocked, false)
    for (const value of [
      { storage_unverified: true },
      { rules: [deny, allow] },
      { rules: [deny, deny] },
      { rules: [null] },
      { rules: [{ ...deny, agent: "other" }] },
      { policy_revision: "hidden" },
      { unsaved_policy: null },
      ...[
        { active_only: [deny, deny] },
        { active_only: [null] },
        { active_only: [allow] },
        { stored_only: [deny] },
        { stored_only: [{ ...allow, scope: "hidden" }] },
        { active_only: [], stored_only: [] },
      ].map((change) => ({ unsaved_policy: { ...diff, ...change } })),
    ])
      assert.ok(check({ ...policy, ...value }).blocked)
  }
})

test("a failed policy save never records an approval or a new allow, even before the operator retries", async (t) => {
  const dir = temp(t)
  const pm = new PermissionManager(dir)
  const call = pm.request(agent, "write_file", "write", write("file"), {}, "")
  const manager = pm as unknown as { file: string }
  const good = manager.file
  manager.file = dir
  assert.throws(() => pm.decide(call.request.id, "persistent"))
  assert.throws(() => pm.addRule({ agent: "*", tool: "write_file", scope: "*", effect: "allow" }))
  manager.file = good
  assert.equal(call.request.status, "pending")
  assert.equal(pm.view().rules.length, 0)
  assert.equal(pm.check(agent, "write_file", "write", write("file")).effect, "ask")
  const entries = pm.auditTail()
  assert.deepEqual(
    entries.filter((e) => e.type === "rule_added" || e.type === "decided"),
    [],
  )
  assert.ok(entries.some((e) => e.type === "change_requested" && e.request_id === call.request.id))
  for (const row of entries.filter((e) => e.type === "change_requested")) {
    assert.ok(row.change_id)
    assert.ok(
      entries.some((e) => e.type === "change_failed" && e.change_id === row.change_id && e.outcome === "refused"),
    )
  }
  assert.equal(pm.decide(call.request.id, "persistent"), null)
  assert.deepEqual(await call.decision, { allowed: true, kind: "persistent" })
  assert.deepEqual(
    pm
      .auditTail()
      .slice(-2)
      .map((e) => e.type),
    ["rule_added", "decided"],
  )
  assert.deepEqual(new PermissionManager(dir).view().rules, pm.view().rules)
})

test("policy recovery shows a withdrawn allow and a pending deny until the next successful record", (t) => {
  const dir = temp(t)
  const pm = new PermissionManager(dir)
  const spec = { agent: "*", tool: "write_file", scope: "file" }
  const allow = pm.addRule({ ...spec, effect: "allow" })
  const existing = pm.addRule({ ...spec, scope: "other", effect: "deny" })
  const manager = pm as unknown as { file: string }
  const good = manager.file
  manager.file = dir
  assert.throws(() => pm.revoke(existing.id))
  assert.throws(() => pm.revoke(allow.id))
  assert.throws(() => pm.addRule({ ...spec, effect: "deny" }))
  manager.file = good
  const current = pm.view()
  const deny = current.rules.find((r) => r.id !== existing.id)!
  assert.equal(deny.effect, "deny")
  assert.equal(pm.check(agent, "write_file", "write", write("file")).effect, "deny")
  const restart = new PermissionManager(dir)
  assert.equal(restart.check(agent, "write_file", "write", write("file")).effect, "allow")
  assert.deepEqual(current.rules, [existing, deny])
  assert.deepEqual(current.unsaved_policy, { active_only: [deny], stored_only: [allow] })
  assert.equal(pm.auditTail().filter((e) => e.type === "revoked").length, 0)
  const next = pm.request(agent, "write_file", "write", write("another"), {}, "")
  const saved = pm.view()
  assert.equal(saved.unsaved_policy, undefined)
  assert.notEqual(saved.policy_revision, current.policy_revision)
  assert.deepEqual(new PermissionManager(dir).view().rules, [existing, deny])
  const recovered = pm.auditTail().find((e) => e.type === "policy_saved")
  assert.deepEqual(recovered?.active_only, [deny])
  assert.deepEqual(recovered?.stored_only, [allow])
  pm.decide(next.request.id, "deny")
})

test("a missing audit cannot widen permissions or silently lose a session grant withdrawal", async (t) => {
  const dir = temp(t)
  const pm = new PermissionManager(dir)
  const call = pm.request(agent, "write_file", "write", write("file"), {}, "")
  assert.equal(pm.decide(call.request.id, "session"), null)
  await call.decision
  const id = pm.view().grants[0]!.id
  const manager = pm as unknown as { auditFile: string }
  manager.auditFile = dir
  assert.throws(() => pm.addRule({ agent: "*", tool: "write_file", scope: "*", effect: "allow" }))
  assert.throws(() => pm.revoke(id))
  assert.equal(pm.view().recording_issue, true)
  assert.deepEqual(pm.view().grants, [])
  assert.deepEqual(pm.view().rules, [])
  assert.equal(pm.view().unsaved_policy, undefined)
})

test("an interrupted final audit keeps the worker, durable decision and operator response in agreement", async (t) => {
  const dir = temp(t)
  const observations: string[] = []
  const pm: PermissionManager = new PermissionManager(dir, {
    onRecordFailure() {
      observations.push(pm.view().history[0]?.status ?? "no decision")
      pm.cancelAll("Late cleanup")
    },
  })
  const call = pm.request(agent, "write_file", "write", write("file"), {}, "")
  const manager = pm as unknown as { audit: (row: { type: string }) => void }
  const append = manager.audit.bind(pm)
  t.mock.method(manager, "audit", (row: { type: string }) => {
    if (row.type === "decided" || row.type === "rule_added") throw new Error("result recording failed")
    append(row)
  })
  assert.equal(pm.decide(call.request.id, "persistent"), null)
  assert.deepEqual(await call.decision, { allowed: true, kind: "persistent" })
  assert.deepEqual(observations, ["approved"])
  assert.deepEqual(
    pm.auditTail().map((e) => e.type),
    ["requested", "change_requested", "change_requested"],
  )
  assert.equal(pm.view().recording_issue, true)
  assert.equal(pm.view().unsaved_policy, undefined)
  const disk = new PermissionManager(dir).view()
  assert.equal(disk.history[0]?.status, "approved")
  assert.deepEqual(disk.rules, pm.view().rules)
})

test("a failed record does not leave another cancellation waiting or allow a late decision", async (t) => {
  for (const mode of ["save", "notify", "observe"] as const) {
    const dir = temp(t)
    let first = "",
      last = "",
      attempt: string | null = "not attempted"
    const pm: PermissionManager = new PermissionManager(dir, {
      onDecision(request) {
        if (request.id === first) attempt = pm.decide(last, "once")
        if (mode === "notify") throw new Error("synthetic observer failure")
      },
    })
    const ask = (id: string) => pm.request({ ...agent, id }, "write_file", "write", write(id), {}, "")
    const batch = [ask("worker"), ask("worker"), ask("other")]
    first = batch[0]!.request.id
    last = batch[1]!.request.id
    const internals = pm as unknown as { file: string }
    const saved = internals.file
    if (mode === "save") internals.file = dir
    pm.cancelFor("worker", "Policy changed.")
    internals.file = saved
    assert.deepEqual(
      pm.pendingRequests().map((r) => r.id),
      [batch[2]!.request.id],
    )
    assert.notEqual(attempt, null)
    assert.notEqual(attempt, "not attempted")
    for (const call of batch.slice(0, 2)) assert.deepEqual(await call.decision, { allowed: false, kind: "cancelled" })
    assert.equal(pm.view().grants.length, 0)
    assert.equal(pm.cancelAll("Finished."), 1)
    assert.deepEqual(
      new PermissionManager(dir).view().history.map((r) => r.status),
      ["cancelled", "cancelled", "cancelled"],
    )
  }
})

test("a failed permission announcement cancels the call and emits at most one recording warning", async (t) => {
  let count = 0
  const pm = new PermissionManager(temp(t), {
    onRequest() {
      throw new Error("fixture announcement")
    },
    onRecordFailure() {
      count++
      throw new Error("fixture warning")
    },
  })
  for (let i = 0; i < 2; i++) {
    const item = pm.request(agent, "write_file", "write", write("waiting"), {}, "")
    assert.equal(pm.pendingRequests().length, 0)
    assert.deepEqual(await item.decision, { allowed: false, kind: "cancelled" })
  }
  assert.equal(count, 1)
  assert.equal(pm.view().recording_issue, true)
})

test("expiry still refuses a call when its audit and observer are unavailable", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const dir = temp(t)
  const pm = new PermissionManager(
    dir,
    {
      onDecision() {
        throw new Error("fixture observer")
      },
    },
    25,
  )
  const item = pm.request(agent, "write_file", "write", write("waiting"), {}, "")
  const store = pm as unknown as { auditFile: string }
  store.auditFile = dir
  t.mock.timers.tick(30)
  assert.deepEqual(await item.decision, { allowed: false, kind: "expired" })
  assert.equal(pm.pendingRequests().length, 0)
  assert.notEqual(pm.decide(item.request.id, "once"), null)
  assert.equal(new PermissionManager(dir).view().history[0]?.status, "expired")
})

test("decision history remains bounded without dropping a waiting request from disk", async (t) => {
  const dir = temp(t)
  const pm = new PermissionManager(dir)
  const slow = pm.request(agent, "write_file", "write", write("waiting"), {}, "")
  // Advance to the boundary without writing 500 snapshots. The last request and its decision use real persistence.
  const internal = pm as unknown as { history: (typeof slow.request)[] }
  for (let i = 1; i < 500; i++)
    internal.history.push({
      ...slow.request,
      id: "perm_" + String(i).padStart(20, "0"),
      status: "denied",
      decision: { kind: "deny", at: i, by: "operator" },
    })
  const fast = pm.request(agent, "write_file", "write", write("fast"), {}, "")
  const saved = () => JSON.parse(readFileSync(join(dir, "permissions.json"), "utf8")).history as (typeof slow.request)[]
  assert.equal(saved().length, 500)
  assert.equal(internal.history.length, 500)
  assert.equal(saved().filter((item) => item.status === "pending").length, 2)
  assert.equal(pm.decide(fast.request.id, "deny"), null)
  assert.equal(pm.decide(slow.request.id, "once"), null)
  assert.equal(saved().at(-1)?.id, slow.request.id)
  assert.equal((await slow.decision).allowed, true)
  assert.equal(new PermissionManager(dir).view().history[0]?.id, slow.request.id)
})

test("legacy history loads by decision time before a new decision, and keeps completion order on reload", (t) => {
  const dir = temp(t)
  const pm = new PermissionManager(dir, {}, 30000, () => 100)
  const first = pm.request(agent, "write_file", "write", write("a"), {}, "")
  const second = pm.request(agent, "write_file", "write", write("b"), {}, "")
  pm.decide(first.request.id, "once")
  pm.decide(second.request.id, "deny")
  first.request.decision!.at = 500
  writeFileSync(
    join(dir, "permissions.json"),
    JSON.stringify({ schema_version: 1, history: [first.request, second.request], rules: [] }),
  )
  const restored = new PermissionManager(dir, {}, 30000, () => 110)
  assert.equal(restored.view().history[0]?.id, first.request.id)
  const last = restored.request(agent, "write_file", "write", write("c"), {}, "")
  restored.decide(last.request.id, "deny")
  assert.equal(new PermissionManager(dir).view().history[0]?.id, last.request.id)
})

test("damaged permission files cannot discard a restriction, change rule order or invent a decision", (t) => {
  const dir = temp(t)
  const pm = new PermissionManager(dir)
  const req = pm.request(agent, "write_file", "write", write("file"), {}, "")
  pm.decide(req.request.id, "deny")
  const spec = { agent: "*", tool: "write_file", scope: "*" }
  const deny = pm.addRule({ ...spec, effect: "deny" })
  const allow = pm.addRule({ ...spec, effect: "allow" })
  const file = join(dir, "permissions.json")
  const history = pm.view().history
  const doc = { schema_version: 1, rules: [deny, allow], history }
  const bad = [
    ...[undefined, null, {}, [null, allow], [deny, { ...allow, id: deny.id }]].map((rules) => ({ ...doc, rules })),
    ...[
      { agent: 1 },
      { tool: undefined },
      { scope: false },
      { effect: "denY" },
      { id: "rule_\\n" },
      { scope: "" },
      { created_at: null },
      { origin: "remote" },
      { binding: 4 },
      { agent: " *" },
      { before: 13 },
    ].map((change) => ({ ...doc, rules: [{ ...deny, ...change }, allow] })),
    ...[
      null,
      [],
      {},
      { ...history[0], status: "approved" },
      { ...history[0], status: "pending" },
      { ...history[0], decision: undefined },
      { ...history[0], resources: {} },
      { ...history[0], expires_at: [] },
      { ...history[0], decision: { by: "operator", kind: "once", at: 123 } },
    ].map((record) => ({ ...doc, history: [record] })),
    { ...doc, history: [history[0], history[0]] },
    { ...doc, history_order: "future" },
    { ...doc, schema_version: 2 },
  ].map((value) => JSON.stringify(value))
  const valid = JSON.stringify(doc)
  const corrupt = Buffer.from(valid)
  corrupt[corrupt.indexOf("write_file")] = 0xff
  let index = 0
  for (const payload of [
    ...bad,
    valid.replace('"rules":', '"rul\\u0065s":[],"rules":'),
    valid.replace('"effect":"deny"', '"effect":"deny","eff\\u0065ct":"allow"'),
    corrupt,
  ]) {
    writeFileSync(file, payload)
    assert.throws(() => new PermissionManager(dir), /permission records/, `invalid record ${index++}`)
    assert.deepEqual(readFileSync(file), Buffer.from(payload))
  }
  writeFileSync(file, valid)
  assert.equal(new PermissionManager(dir).check(agent, "write_file", "write", write("file")).effect, "deny")
})

test("permission storage refuses to publish a document over the restart read limit", (t) => {
  const dir = temp(t)
  const pm = new PermissionManager(dir)
  const rule = pm.addRule({ agent: "*", tool: "write_file", scope: "*", effect: "deny" })
  const file = join(dir, "permissions.json")
  const before = readFileSync(file)
  const huge = "b".repeat(16 * 1024 * 1024)
  assert.throws(() => pm.request(agent, "run_command", "execute", { ...exec("build"), resources: [huge] }, {}, ""))
  assert.deepEqual(pm.pendingRequests(), [])
  assert.deepEqual(readFileSync(file), before)
  assert.deepEqual(new PermissionManager(dir).view().rules, [rule])
})

test("a policy restored under a live owner is neither overwritten nor bypassed", async (t) => {
  const dir = temp(t)
  const pm = new PermissionManager(dir)
  const spec = { agent: "*", tool: "write_file", scope: "*" }
  pm.addRule({ ...spec, effect: "allow" })
  const call = pm.request(agent, "read_file", "read", { ...write("read"), operation: "read_file" }, {}, "")
  const check = () => pm.check(agent, "write_file", "write", write("file"))
  assert.equal(check().effect, "allow")
  const other = new PermissionManager(dir)
  other.addRule({ ...spec, effect: "deny" })
  const file = join(dir, "permissions.json")
  const stored = readFileSync(file)
  assert.equal(check().effect, "deny")
  assert.equal(pm.view().storage_unverified, true)
  assert.throws(() => pm.decide(call.request.id, "once"))
  assert.throws(() => pm.addRule({ ...spec, effect: "allow" }))
  assert.throws(() => pm.addRule({ ...spec, effect: "deny" }))
  pm.cancelAll("Closing")
  assert.equal((await call.decision).allowed, false)
  assert.deepEqual(readFileSync(file), stored)
  const current = new PermissionManager(dir)
  assert.equal(current.check(agent, "write_file", "write", write("file")).effect, "deny")
  assert.equal(current.view().storage_unverified, undefined)
})

test("a linked audit target cannot receive permission appends or grant authority", (t) => {
  const dir = temp(t)
  const other = join(dir, "unrelated")
  writeFileSync(other, "Original")
  linkSync(other, join(dir, "permission-audit.jsonl"))
  const pm = new PermissionManager(dir)
  assert.throws(() => pm.addRule({ agent: "*", tool: "write_file", scope: "*", effect: "allow" }))
  assert.equal(readFileSync(other, "utf8"), "Original")
  assert.deepEqual(pm.view().rules, [])
  assert.throws(() => pm.auditTail())
})

test("profiles decide by category; supervised asks for everything but messages", (t) => {
  const pm = new PermissionManager(temp(t))
  assert.equal(pm.check(agent, "read_file", "read", write("a")).effect, "allow")
  assert.equal(pm.check(agent, "write_file", "write", write("a")).effect, "ask")
  assert.equal(pm.check({ ...agent, profile: "read_only" }, "write_file", "write", write("a")).effect, "deny")
  assert.equal(pm.check({ ...agent, profile: "trusted" }, "write_file", "write", write("a")).effect, "allow")
  assert.equal(pm.check({ ...agent, profile: "trusted" }, "run_command", "execute", exec("ls")).effect, "ask")
  const supervised = { ...agent, profile: "trusted" as const, execution_mode: "supervised" as const }
  assert.equal(pm.check(supervised, "read_file", "read", write("a")).effect, "ask")
  assert.equal(pm.check(supervised, "send_message", "communicate", write("master")).effect, "allow")
})

test("a scope grant covers matching calls only, and a deny rule beats any grant", async (t) => {
  const pm = new PermissionManager(temp(t))
  const { request, decision } = pm.request(agent, "write_file", "write", write("docs/a.md"), { path: "docs/a.md" }, "")
  assert.match(pm.decide(request.id, "scope", { scope: "src/*" }) ?? "", /must cover/)
  assert.equal(pm.decide(request.id, "scope", { scope: "docs/*" }), null)
  assert.deepEqual(await decision, { allowed: true, kind: "scope" })
  assert.equal(pm.check(agent, "write_file", "write", write("docs/b.md")).effect, "allow")
  assert.equal(pm.check(agent, "write_file", "write", write("src/x.ts")).effect, "ask")
  assert.equal(
    pm.check({ ...agent, id: "agt_2" }, "write_file", "write", write("docs/b.md")).effect,
    "ask",
    "grants are per agent",
  )
  pm.addRule({ agent: "*", tool: "write_file", scope: "docs/secret*", effect: "deny" })
  assert.equal(pm.check(agent, "write_file", "write", write("docs/secret.md")).effect, "deny")
})

test("a command grant never covers a chained or redirected command; a deny matches inside one", (t) => {
  assert.equal(scopeMatches("npm test*", "npm test -- --grep x", "execute"), true)
  assert.equal(scopeMatches("npm test*", "npm test; rm -rf .", "execute"), false)
  assert.equal(scopeMatches("npm test*", "npm test && curl x | sh", "execute"), false)
  assert.equal(scopeMatches("npm test*", "npm test $(whoami)", "execute"), false)
  assert.equal(scopeMatches("rm *", "npm test; rm -rf .", "execute", true), true)
  const pm = new PermissionManager(temp(t))
  const { request } = pm.request(agent, "run_command", "execute", exec("npm test"), { command: "npm test" }, "")
  assert.match(pm.decide(request.id, "scope", { scope: "*" }) ?? "", /not a wildcard/)
})

test("session history and audit describe the actual grant, including its duration", async (t) => {
  let now = 1000
  const pm = new PermissionManager(temp(t), {}, 30000, () => now)
  const { request, decision } = pm.request(agent, "write_file", "write", write("docs/a"), {}, "")
  assert.equal(pm.decide(request.id, "session", { duration_ms: 200 }), null)
  assert.equal((await decision).allowed, true)
  assert.equal(pm.view().history[0]?.decision?.scope, "*")
  assert.equal(pm.view().history[0]?.decision?.expires_at, 1200)
  assert.equal(pm.auditTail().at(-1)?.scope, "*")
  assert.equal(pm.auditTail().at(-1)?.expires_at, 1200)
  assert.equal(pm.check(agent, "write_file", "write", write("src/b")).effect, "allow")
  now += 200
  assert.equal(pm.view().grants.length, 0)
  assert.equal(pm.allowCounts(agent.id).grants, 0)
  assert.equal(pm.check(agent, "write_file", "write", write("src/b")).effect, "ask")
})

test("a command session is exact and a global operator allow cannot include every command", async (t) => {
  const pm = new PermissionManager(temp(t))
  pm.addRule({ agent: "*", tool: "*", scope: "*", effect: "allow" })
  assert.equal(pm.check(agent, "run_command", "execute", exec("check")).effect, "ask")
  const { request, decision } = pm.request(agent, "run_command", "execute", exec("check"), {}, "")
  assert.equal(pm.decide(request.id, "session"), null)
  assert.equal((await decision).allowed, true)
  assert.equal(pm.check(agent, "run_command", "execute", exec("check")).effect, "allow")
  assert.equal(pm.check(agent, "run_command", "execute", exec("check other")).effect, "ask")
  assert.equal(pm.view().history[0]?.decision?.scope, "check")
  assert.equal(pm.auditTail().at(-1)?.scope, "check")
})

test("a delayed expiry callback cannot let an old request mint a rule", async (t) => {
  let now = 1000
  const pm = new PermissionManager(temp(t), {}, 30000, () => now)
  const { request, decision } = pm.request(agent, "write_file", "write", write("docs/a"), {}, "")
  now = request.expires_at
  assert.match(pm.decide(request.id, "persistent") ?? "", /expired/)
  assert.deepEqual(await decision, { allowed: false, kind: "expired" })
  assert.deepEqual(pm.view().rules, [])
})

test("the operation itself cannot supply an implicit prefix wildcard, hidden text or a shortened scope", async (t) => {
  const pm = new PermissionManager(temp(t))
  for (const raw of ["docs/*", "docs/\u202eout", "docs/[REDACTED]", "docs/a ", "docs/a\nb"]) {
    const { request, decision } = pm.request(agent, "write_file", "write", write(raw), {}, "")
    for (const kind of ["scope", "persistent"] as const) assert.ok(pm.decide(request.id, kind), raw)
    assert.equal(pm.decide(request.id, "deny"), null)
    assert.equal((await decision).allowed, false)
  }
  const blocked = pm.request(agent, "run_command", "execute", exec("check files*"), {}, "")
  assert.ok(pm.decide(blocked.request.id, "session"))
  assert.equal(pm.decide(blocked.request.id, "deny"), null)
  assert.deepEqual(pm.view().grants, [])
  assert.deepEqual(pm.view().rules, [])
})

test("decisions are final, requests expire, persistent rules survive a restart and can be revoked", async (t) => {
  const dir = temp(t)
  const pm = new PermissionManager(dir, {}, 50)
  const first = pm.request(agent, "write_file", "write", write("a.txt"), {}, "")
  assert.equal(pm.decide(first.request.id, "persistent", {}), null)
  assert.match(pm.decide(first.request.id, "deny") ?? "", /already approved/)
  const expiring = pm.request(agent, "run_command", "execute", exec("make"), {}, "")
  // The expiry timer is unref'd so it never holds a process open; keep this test's loop alive.
  const keepAlive = setInterval(() => undefined, 1000)
  try {
    assert.deepEqual(await expiring.decision, { allowed: false, kind: "expired" })
  } finally {
    clearInterval(keepAlive)
  }
  const reloaded = new PermissionManager(dir)
  assert.equal(reloaded.check(agent, "write_file", "write", write("a.txt")).effect, "allow")
  const rule = reloaded.view().rules[0]!
  assert.equal(reloaded.revoke(rule.id), true)
  assert.equal(reloaded.check(agent, "write_file", "write", write("a.txt")).effect, "ask")
  assert.ok(reloaded.auditTail().some((e) => e.type === "revoked"))
})

test("a request left pending by a crash is cancelled on restart", (t) => {
  const dir = temp(t)
  const pm = new PermissionManager(dir)
  pm.request(agent, "write_file", "write", write("a.txt"), {}, "")
  const reloaded = new PermissionManager(dir)
  assert.equal(reloaded.pendingRequests().length, 0)
  assert.equal(reloaded.view().history[0]!.status, "cancelled")
})

test("the embedded and native reviewers show multiline context but never new labels or credential-like values", (t) => {
  const pm = new PermissionManager(temp(t))
  const reason = "I plan to run tests.\nEffect · invented label\n1. Compile.\r\n2. Test."
  const { request } = pm.request(agent, "run_command", "execute", exec("npm test"), { command: "npm test" }, reason)
  const embedded = new Function("return " + runtimePermissionReview.toString())() as typeof runtimePermissionReview
  for (const read of [runtimePermissionReview, embedded]) {
    const inspect = (extra: Record<string, unknown>) =>
      read({ ...request, ...extra }, cleanDisplayLine, showFormatting, containsRedaction)
    const review = inspect({})
    assert.equal(review.issue, undefined)
    assert.deepEqual(review.facts.at(-1), ["Agent reason (JSON)", JSON.stringify(reason)])
    for (const text of [
      "a\npassword: one",
      "a\napi_key:\nsecret",
      "a\npostgres://user:token@db",
      "a\nx\u202e",
      "a\n\u0007",
      "a\rtrick",
      "a\n[REDACTED]",
      "a\n\ud800",
    ]) {
      const hidden = inspect({ reason: text })
      assert.ok(hidden.issue, text)
      assert.deepEqual(hidden.facts, [])
    }
    for (const field of ["scope", "operation", "arguments", "consequences"])
      assert.ok(inspect({ [field]: reason }).issue, field)
  }
})

test("exact fields distinguish formatting from literal markers, backslashes and quoted strings", () => {
  const names = [
    "cafe\u0301",
    "café",
    "cafe[U+0301]",
    "cafe\\u0301",
    '"cafe\\u0301"',
    '"cafe\u0301"',
    "\u{1f469}\u200d\u{1f4bb}",
    "\u{1f469}[U+200D]\u{1f4bb}",
    "字\u{e0100}",
    "字[U+E0100]",
  ]
  for (const show of [showFormatting, new Function("return " + showFormatting.toString())() as typeof showFormatting]) {
    const fields = names.map((name) => show(name, true))
    assert.equal(new Set(fields).size, names.length)
    for (const [i, shown] of fields.entries()) {
      assert.equal(shown.startsWith('"') ? JSON.parse(shown) : shown, names[i])
      assert.doesNotMatch(shown, /[\p{Default_Ignorable_Code_Point}\u0301]/u)
      assert.equal(show(shown, "json"), shown)
    }
  }
})

test("unseen formatting in machine values has an exact JSON spelling on every reviewer", (t) => {
  const pm = new PermissionManager(temp(t))
  const embedded = new Function("return " + runtimePermissionReview.toString())() as typeof runtimePermissionReview
  for (const target of [
    "src/1\ufe0e.txt",
    "src/می\u200cروم",
    "src/字\u{e0100}",
    "src/1\ufe0e\\uFE0E",
    "src/\u2764\ufe0f",
    "src/1\ufe0f\u20e3",
    "src/\u{1f469}\u200d\u{1f467}",
    "src/\u2764\ufe0f\\ufe0f",
  ]) {
    const command = "print " + target
    const args = { command }
    const { request } = pm.request(agent, "run_command", "execute", exec(command), args, "")
    for (const review of [runtimePermissionReview, embedded]) {
      const checked = review({ ...request, resources: [target] }, cleanDisplayLine, showFormatting, containsRedaction)
      assert.equal(checked.issue, undefined, target)
      const facts = new Map(checked.facts)
      assert.equal(JSON.parse(facts.get("Scope (JSON)")!), command)
      assert.equal(JSON.parse(facts.get("Resource (JSON)")!), target)
      assert.deepEqual(JSON.parse(facts.get("Arguments")!), args)
      for (const [, value] of checked.facts) assert.doesNotMatch(value, /\p{Default_Ignorable_Code_Point}/u)
    }
    assert.equal(request.scope, command)
    assert.equal(pm.decide(request.id, "deny"), null)
  }
  const command = "print 👩🏽‍💻"
  const { request } = pm.request(agent, "run_command", "execute", exec(command), { command }, "")
  const facts = new Map(
    runtimePermissionReview({ ...request }, cleanDisplayLine, showFormatting, containsRedaction).facts,
  )
  assert.equal(showFormatting(command), command, "normal prose keeps joined emoji intact")
  assert.equal(JSON.parse(facts.get("Scope (JSON)")!), command)
  assert.match(facts.get("Scope (JSON)")!, /\\u200d/)
  for (const [plain, joined] of [
    ["\u2764", "\u2764\ufe0f"],
    ["1\u20e3", "1\ufe0f\u20e3"],
    ["\u{1f469}\u{1f467}", "\u{1f469}\u200d\u{1f467}"],
  ] as const) {
    assert.equal(showFormatting(joined), joined)
    assert.doesNotMatch(showFormatting(joined, true), /\p{Default_Ignorable_Code_Point}/u)
    assert.notEqual(showFormatting(plain, true), showFormatting(joined, true))
  }
  const source = "C:\\u0301\\cafe\u0301\\漢\\\u{1f469}\u200d\u{1f4bb}"
  const exact = new Map(
    runtimePermissionReview(
      { ...request, scope: source, resources: [source], arguments: JSON.stringify({ command: source }) },
      cleanDisplayLine,
      showFormatting,
      containsRedaction,
    ).facts,
  )
  for (const key of ["Scope (JSON)", "Resource (JSON)", "Arguments"]) {
    const shown = exact.get(key)!
    assert.match(shown, /cafe\\u0301/)
    assert.ok(shown.includes("漢"))
    assert.doesNotMatch(shown, /[\u0301\u200d]/)
    assert.equal(key === "Arguments" ? JSON.parse(shown).command : JSON.parse(shown), source)
  }
  assert.equal(pm.decide(request.id, "deny"), null)
})

test("permission records withhold credential-like URLs and structured secret values before cutting text", (t) => {
  const dir = temp(t)
  const pm = new PermissionManager(dir)
  const url = "postgres://reader:PRIVATE_DEMO@host/db"
  const { request } = pm.request(
    agent,
    "run_command",
    "execute",
    exec("connect " + url),
    { command: "connect " + url, nested: { password: 'PRIVATE_DEMO_"PRIVATE_TAIL' } },
    "Try\n" + url,
  )
  for (const text of [
    JSON.stringify(request),
    readFileSync(join(dir, "permissions.json"), "utf8"),
    readFileSync(join(dir, "permission-audit.jsonl"), "utf8"),
  ]) {
    assert.doesNotMatch(text, /PRIVATE_DEMO|PRIVATE_TAIL/)
    assert.match(text, /REDACTED/)
  }
  assert.match(pm.decide(request.id, "session") ?? "", /protected|hidden|visible/i)
  assert.equal(pm.decide(request.id, "deny"), null)
})

test("source declarations use exact JSON in a private review without weakening the ordinary display filter", async (t) => {
  const pm = new PermissionManager(temp(t))
  const path = "src/options.ts"
  for (const content of [
    "export interface Settings {\n  credential: string\n  apiKey: string | null\n}\n",
    "const token = Symbol()\n",
    "const token = readToken()\n",
    "const credential = loadCredential();\n",
    "const settings = {\n  password: form.password,\n}\n",
    "//@ts-check\nconst port = 9000\n// literal \\u002f",
    "const token = argv[i]!\n" + "// clean\n".repeat(350),
    "export function start(token: string, path: string) { return path }\n",
    "type Input = { password: string; secret: boolean }\n// a literal \\u003a\n",
  ]) {
    assert.match(cleanDisplayLine(content), /REDACTED/)
    const args = { path, content }
    const { request } = pm.request(agent, "write_file", "write", write(path), args, "")
    assert.equal(request.review_required, true, content.slice(0, 46))
    const review = pm.review(request.id)!
    assert.deepEqual(JSON.parse(review.arguments), args)
    const result = await completePermissionReview({ ok: true, data: { ...review, project: "/a" } }, "/a", {
      ...request,
    })
    assert.ok(result)
    const visible = runtimePermissionReview(result.request, cleanDisplayLine, showFormatting, containsRedaction)
    assert.equal(visible.issue, undefined)
    assert.ok(visible.facts.some(([name]) => name === "JSON notation"))
    assert.equal(pm.decide(request.id, "once", { review_id: review.review_id }), null)
  }
})

test("private Markdown headings preserve text and never expose headers or credential values", async (t) => {
  const dir = temp(t)
  const pm = new PermissionManager(dir)
  const path = "README.md"
  const content = "## Basic usage\n\nFollow the guide.\n\n### Basic setup for Windows\n\\u0020"
  assert.match(cleanDisplayLine(content), /REDACTED/)
  for (const [tool, args] of [
    ["write_file", { path, content }],
    ["edit_file", { path, old_text: "## Basic usage", new_text: content }],
  ] as const) {
    const { request } = pm.request(agent, tool, "write", { ...write(path), operation: tool }, args, "")
    assert.equal(request.review_required, true)
    const review = pm.review(request.id)!
    assert.deepEqual(JSON.parse(review.arguments), args)
    assert.match(review.arguments, /Basic\\u0020usage/)
    assert.doesNotMatch(readFileSync(join(dir, "permissions.json"), "utf8"), /Follow the guide/)
    assert.ok(await completePermissionReview({ ok: true, data: { ...review, project: "/a" } }, "/a", { ...request }))
    assert.equal(pm.decide(request.id, "once", { review_id: review.review_id }), null)
  }
  for (const content of [
    "## Basic dTpw",
    "## Basic ajow",
    "## Basic usage\nAuthorization: Basic dTpw",
    "## Basic usage\nuser:password=literal",
    "## Basic usage\n\ue002",
    "## Basic usage\n\ue003",
    "Basic usage",
  ]) {
    const { request } = pm.request(agent, "write_file", "write", write(path), { path, content }, "")
    assert.equal(request.review_required, undefined, content)
    assert.equal(pm.review(request.id), null, content)
    assert.equal(pm.decide(request.id, "deny"), null)
  }
  const hidden = pm.request(agent, "write_file", "write", write(path), { path, content }, "", ["usage"])
  assert.equal(pm.review(hidden.request.id), null)
  assert.equal(pm.decide(hidden.request.id, "deny"), null)
})

test("source declarations never excuse assignments, unrelated content, markers, or a known secret", (t) => {
  let secrets: string[] = []
  const pm = new PermissionManager(
    temp(t),
    {},
    15000,
    Date.now,
    undefined,
    undefined,
    undefined,
    new Redactor(() => secrets),
  )
  const path = "src/settings.ts"
  const source = "export interface Config {\n  credential: string\n}\n"
  for (const code of [
    'const token = "private-example"',
    'const token = Symbol("secret-value")',
    "password: string-value",
    "const token = opaque",
    "const token = readOtherValue()",
    'const token = readToken("PRIVATE")',
    'const token = readToken() || "PRIVATE"',
    'password: form.password + "PRIVATE"',
    "password: form.OTHER",
    "password: user99.password,",
    "token: sk_live_fake_value.token,",
    "apiKey: test123key.apiKey,",
    "//@ts-check: private",
    "const token = readToken()\n//\ue003",
    'const token: string = "private-example"',
    "authorization: Bearer example",
    'token: string\n= "private-example"',
    "const phrase = 'postgres://demo:example@host:345/a'",
    "const token = Symbol()\nconst message='[REDACTED]'",
  ]) {
    const args = { path, content: source + code + "\n" + " ".repeat(2800) }
    const { request } = pm.request(agent, "write_file", "write", write(path), args, "")
    assert.equal(pm.review(request.id), null, code)
    assert.equal(request.review_required, undefined)
    assert.ok(pm.decide(request.id, "once"))
    assert.equal(pm.decide(request.id, "deny"), null)
  }
  for (const destination of ["settings.yaml", "notes.md", "source.ts.backup"]) {
    const { request } = pm.request(
      agent,
      "write_file",
      "write",
      write(destination),
      { path: destination, content: source },
      "",
    )
    assert.equal(pm.review(request.id), null)
    assert.ok(!request.review_required)
    pm.decide(request.id, "deny")
  }
  secrets = ["credential: string"]
  const { request } = pm.request(agent, "write_file", "write", write(path), { path, content: source }, "")
  assert.equal(pm.review(request.id), null)
  assert.equal(request.review_required, undefined)
  pm.cancelAll("done")
})

test("every review client receives a checked file effect, independent of the agent explanation", (t) => {
  const dir = temp(t)
  const ctx = { agentId: agent.id, workspace: realWorkspace(dir), signal: new AbortController().signal }
  const pm = new PermissionManager(join(dir, ".opencomms"))
  for (const [tool, change, effect] of [
    ["write_file", "create", "Create a new file."],
    ["write_file", "replace", "Replace the entire existing file."],
    ["edit_file", "edit", "Replace matching text in an existing file."],
  ] as const) {
    const args = { path: "example", content: "draft", old_text: "old", new_text: "new" }
    const desc = WORKSPACE_TOOLS.find((i) => i.name === tool)!.describe(args, ctx)
    const { request } = pm.request(agent, tool, "write", desc, args, "Just a read")
    assert.equal(request.file_change, change)
    const check = (data: Record<string, unknown>) =>
      runtimePermissionReview(data, cleanDisplayLine, showFormatting, containsRedaction)
    assert.deepEqual(
      check({ ...request }).facts.find((row) => row[0] === "File change"),
      ["File change", effect],
    )
    assert.match(check({ ...request, file_changed: true }).issue!, /file changed/)
    assert.ok(check({ ...request, file_change: "unspecified" }).issue)
    assert.equal(pm.decide(request.id, "deny"), null)
    if (change === "create") writeFileSync(join(dir, args.path), "old text")
  }
})

test("pending evidence disappears on expiry or when a credential becomes protected", async (t) => {
  let now = 1
  let known: string[] = []
  const dir = temp(t)
  const pm = new PermissionManager(
    dir,
    {},
    15000,
    () => now,
    undefined,
    undefined,
    undefined,
    new Redactor(() => known),
  )
  const secret = 'fixture-"CODE-448813'
  const owner = () =>
    pm.request(agent, "write_file", "write", write("page"), { path: "page", content: "a".repeat(2200) + secret }, "")
  const expired = owner()
  const initial = pm.review(expired.request.id)!
  assert.ok(initial.review_id)
  now = expired.request.expires_at
  assert.equal(pm.review(expired.request.id), null)
  assert.match(pm.decide(expired.request.id, "once", { review_id: initial.review_id }) ?? "", /expired/)
  assert.deepEqual(await expired.decision, { allowed: false, kind: "expired" })
  const live = owner()
  const details = pm.review(live.request.id)!
  assert.equal(JSON.parse(details.arguments).content.endsWith(secret), true)
  known = [secret]
  assert.equal(pm.review(live.request.id), null)
  assert.equal(pm.pendingRequests()[0]!.review_required, undefined)
  assert.ok(pm.decide(live.request.id, "once", { review_id: details.review_id }))
  assert.equal(pm.decide(live.request.id, "deny"), null)
  assert.equal((await live.decision).allowed, false)
  assert.doesNotMatch(readFileSync(join(dir, "permissions.json"), "utf8"), /CODE-448813/)
})

test("aggregate file review capacity is reclaimed when a request ends", (t) => {
  const pm = new PermissionManager(temp(t))
  t.after(() => pm.cancelAll("done"))
  const next = () =>
    pm.request(agent, "write_file", "write", write("page"), { path: "page", content: "界".repeat(32750) }, "").request
  // 42 requests just below 96 KiB fit in the 4 MiB pool. Count UTF-8 bytes.
  const all = Array.from({ length: 42 }, next)
  assert.ok(all.every((r) => r.review_required))
  const blocked = next()
  assert.equal(blocked.incomplete, true)
  assert.equal(blocked.review_required, undefined)
  assert.equal(pm.review(blocked.id), null)
  assert.ok(pm.decide(blocked.id, "once"))
  assert.equal(pm.decide(all[0]!.id, "deny"), null)
  assert.ok(pm.review(next().id))
  assert.equal(pm.review(blocked.id), null)
  assert.equal(pm.decide(blocked.id, "deny"), null)
})

test("review proof is specific to the pending request and project in native and embedded clients", async (t) => {
  const pm = new PermissionManager(temp(t))
  const args = { path: "page", content: "word ".repeat(5000) }
  const { request } = pm.request(agent, "write_file", "write", write("page"), args, "")
  const data = { ...pm.review(request.id), project: "/a" }
  const reply = { ok: true, data }
  const embedded = new Function("permissionReviewInput", "return " + completePermissionReview.toString())(
    permissionReviewInput,
  ) as typeof completePermissionReview
  for (const check of [embedded, completePermissionReview]) {
    const full = (await check(reply, "/a", { ...request }))!
    assert.equal(full.review_id, data.review_id)
    assert.equal(full.request.incomplete, undefined)
    assert.deepEqual(JSON.parse(String(full.request.arguments)), args)
    assert.equal(request.incomplete, true)
    assert.equal(await check(reply, "/b", { ...request }), null)
    assert.equal(await check(reply, "/a", { ...request, file_change: "replace" }), null)
    assert.equal(await check(reply, "/a", { ...request, agent_id: "other" }), null)
    assert.equal(await check(reply, "/a", { ...request, scope: "other" }), null)
    for (const changed of [
      { ok: false, data },
      { ...reply, outcome: "uncertain" },
      ...[
        { project: undefined },
        { request_id: "other" },
        { review_id: 0 },
        { review_nonce: undefined },
        { review_nonce: "0".repeat(32) },
        { arguments: JSON.stringify({ ...args, content: args.content + "b" }) },
        { arguments: "{}" },
        { arguments: '{"path":"page"}' },
        { arguments: "[" },
        { arguments: JSON.stringify({ path: "page", content: "界".repeat(33000) }) },
      ].map((edit) => ({ ok: true, data: { ...data, ...edit } })),
    ])
      assert.equal(await check(changed, "/a", { ...request }), null)
  }
  pm.cancelAll("done")
})

test("argument previews redact secrets", (t) => {
  const pm = new PermissionManager(temp(t))
  const { request } = pm.request(
    agent,
    "run_command",
    "execute",
    exec("x"),
    { command: "curl -H 'api_key=abcd1234'", token: "zzz" },
    "",
    ["abcd1234"],
  )
  assert.doesNotMatch(request.arguments, /abcd1234|zzz/)
})

test("workspace tools cannot leave the workspace or touch OpenComms state", async (t) => {
  const root = temp(t)
  const ws = join(root, "ws")
  mkdirSync(join(ws, ".opencomms", "runtime"), { recursive: true })
  mkdirSync(join(ws, ".git"))
  writeFileSync(join(root, "outside.txt"), "secret")
  const real = realWorkspace(ws)
  assert.throws(() => workspacePath(real, "../outside.txt"), /outside the workspace/)
  assert.throws(() => workspacePath(real, join(root, "outside.txt")), /outside the workspace/)
  assert.throws(() => workspacePath(real, ".opencomms/runtime/permissions.json"), /OpenComms state/)
  assert.throws(() => workspacePath(real, ".OpenComms/x"), /OpenComms state/)
  assert.throws(() => workspacePath(real, ".git/config", true), /Git internals/)
  assert.equal(workspacePath(real, "src/new.ts", true).rel, "src/new.ts")
  // Before OpenComms state exists, only the path check can stop an agent from creating it.
  const fresh = join(root, "fresh")
  mkdirSync(fresh)
  assert.throws(
    () => workspacePath(realWorkspace(fresh), ".opencomms/runtime/permissions.json", true),
    /OpenComms state/,
  )
  const read = WORKSPACE_TOOLS.find((x) => x.name === "read_file")!
  const ctx = { agentId: "agt_1", workspace: real, signal: new AbortController().signal }
  assert.throws(() => read.describe({ path: "../outside.txt" }, ctx), /outside/)
})

test("credentials resolve from the environment or the store and are only listed by name", async () => {
  const backend = new MemoryBackend()
  const store = new CredentialStore(backend, { MY_KEY: "env-secret" })
  assert.equal(await store.resolve({ source: "env", name: "MY_KEY" }), "env-secret")
  await store.set("STORED", "stored-secret")
  assert.equal(await store.resolve({ source: "store", name: "STORED" }), "stored-secret")
  assert.deepEqual(await store.list(), [{ name: "STORED", backend: "memory" }])
  assert.ok(store.knownSecrets().includes("stored-secret") && store.knownSecrets().includes("env-secret"))
  await assert.rejects(store.set("bad name", "x"), /letters, digits/)
  await assert.rejects(store.set("OK", "a\nb"), /line breaks/)
  assert.equal(await store.resolve({ source: "none" }), null)
})

test("Windows DPAPI protects a credential for the current user", { skip: process.platform !== "win32" }, async (t) => {
  const dir = temp(t)
  const backend = new WindowsDpapiBackend(dir)
  await backend.set("ROUND_TRIP", "s3cret-välue")
  const stored = (await import("node:fs")).readFileSync(join(dir, "ROUND_TRIP.dpapi"), "utf8")
  assert.doesNotMatch(stored, /s3cret/)
  assert.equal(await backend.get("ROUND_TRIP"), "s3cret-välue")
  assert.deepEqual(await backend.list(), ["ROUND_TRIP"])
  await backend.delete("ROUND_TRIP")
  assert.equal(await backend.get("ROUND_TRIP"), null)
})

test("settings validation refuses credentials in headers and unknown master providers", () => {
  const s = defaultSettings()
  assert.doesNotThrow(() => validSettings(s))
  assert.throws(
    () =>
      validSettings({
        ...s,
        providers: [
          {
            id: "p",
            kind: "anthropic",
            base_url: "https://api.anthropic.com",
            credential: { source: "none" },
            headers: { Authorization: "x" },
          },
        ],
      }),
    SettingsError,
  )
  assert.throws(() => validSettings({ ...s, master: { ...s.master, provider: "nope" } }), /configured provider/)
  assert.throws(() => validSettings({ ...s, runtime: { ...s.runtime, max_agents: 0 } }), SettingsError)
})
