/**
 * OC21-A30 P5-S1B · B1 (runtime): an operator decision about an unknown attempt, through real NativeRuntime instances.
 *
 * Private temporary projects, inert settings, memory credentials: no provider is called, no agent runs and no process is left behind.
 * The writes are made to fail on purpose through the one lease seam every state write already goes through. The decision surface used
 * here is the runtime's own `reviewAttempts` and `reconcileAttempt`, called with a principal that only `mintOperatorPrincipal` makes.
 *
 * Proved here: authority at entry and at commit, one atomic receipt that is itself the audit, exact replay after a lost reply and after
 * two restarts, no duplicate debit across declines, retries, later saves, failures before and after the replace, a stop, and a full
 * state, usage that lands once in the agent, the model totals and the ledger, terminated owners, bounded input, and a legacy document
 * that cannot take the decision staying byte for byte unchanged.
 */
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test, type TestContext } from "node:test"
import { CredentialStore, MemoryBackend } from "../../../src/runtime/credentials.js"
import {
  MASTER_ID,
  NativeRuntime,
  RuntimeError,
  mintOperatorPrincipal,
  type OperatorPrincipal,
  type ReconcileRequest,
  type RuntimeDeps,
} from "../../../src/runtime/runtime.js"
import { defaultSettings, validSettings } from "../../../src/runtime/settings.js"

function project(t: TestContext): string {
  const root = mkdtempSync(join(tmpdir(), "oc-s1b-"))
  const dir = join(root, "project")
  mkdirSync(dir)
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return dir
}
const statePath = (dir: string) => join(dir, ".opencomms", "runtime", "state.json")
const disk = (dir: string) => JSON.parse(readFileSync(statePath(dir), "utf8")) as Record<string, any>
const bytes = (dir: string) => readFileSync(statePath(dir))

function settings() {
  const s = defaultSettings()
  s.providers = [
    {
      id: "fake",
      kind: "openai-compatible",
      base_url: "http://127.0.0.1:9/v1",
      credential: { source: "none" },
      default_model: "scripted-model",
    },
  ]
  s.master.provider = "fake"
  s.master.model = "scripted-model"
  return validSettings(s)
}
const clock = { now: 1_800_000_000_000 }
const deps = (extra: Partial<RuntimeDeps> = {}): Partial<RuntimeDeps> => ({
  loadSettings: () => settings(),
  saveSettings: (next) => next,
  credentials: new CredentialStore(new MemoryBackend(), {}),
  now: () => clock.now,
  ...extra,
})
const open = (dir: string, extra: Partial<RuntimeDeps> = {}) => new NativeRuntime({ projectDir: dir, ...deps(extra) })

interface Priv {
  reserveAttempt(spec: Record<string, unknown>): string
  endAttempt(id: string, outcome: Record<string, unknown>): void
  recordModel(entry: Record<string, unknown>): void
  lease: { fenced: (fn: () => void, retries?: number) => void }
  ledger: {
    version: number
    revision: number
    records: Array<Record<string, any>>
    receipts?: Array<Record<string, any>>
  }
  stats: { models: Record<string, { input_tokens: number; output_tokens: number; calls: number; cost: number | null }> }
  pending: { ledger: boolean; usage: Set<string> }
  stateLimit: number
  dirty: boolean
}
const priv = (runtime: NativeRuntime) => runtime as unknown as Priv

const quantity = (input: number, output: number, cost: number | null) => ({
  input_tokens: input,
  output_tokens: output,
  cost,
})
const PRICE = { input_per_mtok: 1, output_per_mtok: 5 }
const spec = (over: Record<string, unknown> = {}) => ({
  agent_id: MASTER_ID,
  turn_id: null,
  purpose: "step",
  retry: 0,
  provider: "fake",
  model: "scripted-model",
  destination: "d".repeat(32),
  price: PRICE,
  exposure: quantity(300, 150, 0.00105),
  ...over,
})

/** An attempt that ended unknown: the counted use is already in the agent and the model totals, as a real turn leaves it. */
function unknownAttempt(
  runtime: NativeRuntime,
  agentId = MASTER_ID,
  counted: ReturnType<typeof quantity> | null = quantity(300, 150, 0.00105),
): string {
  const id = priv(runtime).reserveAttempt(spec({ agent_id: agentId }))
  if (counted) {
    const agent = runtime.agent(agentId)!
    agent.usage.input_tokens += counted.input_tokens
    agent.usage.output_tokens += counted.output_tokens
    agent.usage.cost = (agent.usage.cost ?? 0) + (counted.cost ?? 0)
    priv(runtime).recordModel({
      provider: "fake",
      model: "scripted-model",
      price: PRICE,
      input: counted.input_tokens,
      output: counted.output_tokens,
    })
  }
  priv(runtime).endAttempt(
    id,
    counted
      ? { kind: "unknown", counted, basis: "partial", cause: "stream" }
      : { kind: "unknown", counted: null, basis: "none", cause: "error" },
  )
  return id
}

function failNextWrite(runtime: NativeRuntime, when: "before" | "after"): () => void {
  const lease = priv(runtime).lease
  const original = lease.fenced.bind(lease)
  let armed = true
  lease.fenced = (fn, retries) => {
    if (!armed) return original(fn, retries)
    armed = false
    if (when === "before") throw new Error("disk went away")
    original(fn, retries)
    throw new Error("late failure")
  }
  return () => {
    armed = false
    lease.fenced = original
  }
}

const principal = (runtime: NativeRuntime, over: { epoch?: string; live?: () => boolean } = {}): OperatorPrincipal =>
  mintOperatorPrincipal(
    { server: "srv-a", epoch: over.epoch ?? "ep-1", project: runtime.projectDir },
    over.live ?? (() => true),
  )
const review = (runtime: NativeRuntime, p: OperatorPrincipal, agentId = MASTER_ID, query = {}) =>
  runtime.reviewAttempts(p, agentId, query) as any
const targetOf = (runtime: NativeRuntime, p: OperatorPrincipal, id: string, agentId = MASTER_ID): string => {
  const view = review(runtime, p, agentId, { attempt_id: id })
  const found = view.attempts.find((a: any) => a.id === id)
  assert.ok(found?.target, "the attempt has no target")
  return found.target
}
let keyCounter = 0
const nextKey = () => `key_${String(++keyCounter).padStart(12, "0")}`
function decide(
  runtime: NativeRuntime,
  p: OperatorPrincipal,
  id: string,
  over: Partial<ReconcileRequest> & { agent?: string } = {},
): any {
  const { agent = MASTER_ID, ...rest } = over
  return runtime.reconcileAttempt(p, {
    agent_id: agent,
    attempt_id: id,
    target: targetOf(runtime, p, id, agent),
    decision: "keep_unknown",
    receipt_key: nextKey(),
    stated: null,
    tokens_accepted: false,
    ...rest,
  })
}
const refused = (fn: () => unknown, code: string, pattern?: RegExp) => {
  try {
    fn()
  } catch (e) {
    const ok = e instanceof RuntimeError && e.code === code && (pattern ? pattern.test(e.message) : true)
    assert.ok(
      ok,
      `expected a ${code} refusal, got ${e instanceof RuntimeError ? `${e.code}: ${e.message}` : String(e)}`,
    )
    return
  }
  assert.fail(`expected a ${code} refusal, but the call returned`)
}
const figures = (runtime: NativeRuntime) => (runtime.snapshot() as any).budget.ledger.figures
const models = (runtime: NativeRuntime) => priv(runtime).stats.models["fake/scripted-model"]!

// ---------------------------------------------------------------------------------------------------------------------------
// Authority

test("authority: only a minted, live principal for this project may review or decide, at entry and at commit", async (t) => {
  const dir = project(t)
  const runtime = open(dir)
  const id = unknownAttempt(runtime)
  runtime.flush()
  const p = principal(runtime)
  const target = targetOf(runtime, p, id)
  const request = (over: Partial<ReconcileRequest> = {}): ReconcileRequest => ({
    agent_id: MASTER_ID,
    attempt_id: id,
    target,
    decision: "no_charge",
    receipt_key: nextKey(),
    stated: null,
    tokens_accepted: true,
    ...over,
  })
  const before = bytes(dir)
  // A plain object of the right shape is not a principal. Nor is a frozen copy of a real one.
  const lookalike = { scope: { server: "srv-a", epoch: "ep-1", project: runtime.projectDir }, live: () => true }
  refused(() => runtime.reviewAttempts(lookalike, MASTER_ID), "forbidden")
  refused(() => runtime.reconcileAttempt(lookalike, request()), "forbidden")
  refused(() => runtime.reconcileAttempt({ ...p }, request()), "forbidden")
  refused(() => runtime.reconcileAttempt(undefined as never, request()), "forbidden")
  refused(() => runtime.reconcileAttempt(null as never, request()), "forbidden")
  // Another project's principal.
  const other = mintOperatorPrincipal({ server: "srv-a", epoch: "ep-1", project: join(dir, "other") }, () => true)
  refused(() => runtime.reviewAttempts(other, MASTER_ID), "forbidden")
  refused(() => runtime.reconcileAttempt(other, request()), "forbidden")
  // Not live at entry, and a live check that throws.
  refused(() => runtime.reviewAttempts(principal(runtime, { live: () => false }), MASTER_ID), "forbidden")
  refused(() => runtime.reconcileAttempt(principal(runtime, { live: () => false }), request()), "forbidden")
  refused(
    () =>
      runtime.reconcileAttempt(
        principal(runtime, {
          live: () => {
            throw new Error("gone")
          },
        }),
        request(),
      ),
    "forbidden",
  )
  // Live at entry and gone at commit: nothing is written, nothing is changed, and the same key works for the real operator after.
  let asked = 0
  const fleeting = principal(runtime, { live: () => ++asked < 2 })
  const fleetingTarget = targetOf(runtime, principal(runtime), id)
  refused(() => runtime.reconcileAttempt(fleeting, request({ target: fleetingTarget })), "forbidden")
  assert.ok(asked >= 2, "the principal was not asked again at commit")
  assert.ok(before.equals(bytes(dir)), "a refused decision changed the file")
  assert.equal(priv(runtime).ledger.records[0]!.state, "unknown")
  assert.equal(priv(runtime).ledger.receipts, undefined)
  await runtime.close()
})

test("authority: a closed runtime refuses both, and nothing mints a principal but the one exported function", async (t) => {
  const dir = project(t)
  const runtime = open(dir)
  const id = unknownAttempt(runtime)
  const p = principal(runtime)
  const target = targetOf(runtime, p, id)
  await runtime.close()
  refused(() => runtime.reviewAttempts(p, MASTER_ID), "busy")
  refused(
    () =>
      runtime.reconcileAttempt(p, {
        agent_id: MASTER_ID,
        attempt_id: id,
        target,
        decision: "keep_unknown",
        receipt_key: nextKey(),
        stated: null,
        tokens_accepted: false,
      }),
    "busy",
  )
})

// ---------------------------------------------------------------------------------------------------------------------------
// One decision, once

test("charged: the usage lands once in the agent, the model totals and the ledger, and a replay, a restart or a later save never adds it again", async (t) => {
  const dir = project(t)
  const runtime = open(dir)
  const id = unknownAttempt(runtime)
  runtime.flush()
  const p = principal(runtime)
  const agent = runtime.agent(MASTER_ID)!
  assert.deepEqual([agent.usage.input_tokens, agent.usage.output_tokens], [300, 150])
  const key = nextKey()
  const target = targetOf(runtime, p, id)
  const request: ReconcileRequest = {
    agent_id: MASTER_ID,
    attempt_id: id,
    target,
    decision: "charged",
    receipt_key: key,
    stated: quantity(500, 200, null),
    tokens_accepted: false,
  }
  assert.equal(disk(dir).ledger.version, 1, "the ledger was already version 2 before any decision")
  const first = runtime.reconcileAttempt(p, request) as any
  assert.match(first.id, /^rcp_[0-9a-f]{32}$/)
  assert.deepEqual([first.replayed, first.applied_now, first.applied_to_usage], [false, true, true])
  assert.deepEqual([first.delta.input_tokens, first.delta.output_tokens], [200, 50])
  assert.deepEqual([agent.usage.input_tokens, agent.usage.output_tokens], [500, 200])
  assert.equal(agent.usage.estimated, true, "an operator statement was taken for a measurement")
  assert.deepEqual([models(runtime).input_tokens, models(runtime).output_tokens, models(runtime).calls], [500, 200, 1])
  assert.ok(Math.abs(agent.usage.cost! - (0.00105 + 0.00045)) < 1e-12)
  const f = figures(runtime)
  assert.deepEqual(
    [f.resolved.count, f.applied.input_tokens, f.applied.output_tokens, f.unknown.count],
    [1, 200, 50, 0],
  )
  // It is on disk, as one document: ledger v2, the receipt, the record, the agent usage and the model totals.
  const file = disk(dir)
  assert.equal(file.ledger.version, 2)
  assert.equal(file.ledger.records[0].state, "resolved")
  assert.equal(file.ledger.receipts.length, 1)
  assert.deepEqual(
    [file.agents[0].usage.input_tokens, file.stats.models["fake/scripted-model"].input_tokens],
    [500, 500],
  )
  // Replay after a lost reply: the same receipt, nothing applied again, and the same meaning on the flag.
  const again = runtime.reconcileAttempt(p, request) as any
  assert.deepEqual([again.id, again.replayed, again.applied_now, again.applied_to_usage], [first.id, true, false, true])
  assert.equal(agent.usage.input_tokens, 500)
  // A later ordinary save and two restarts: still once.
  runtime.persist()
  runtime.flush()
  await runtime.close()
  for (let round = 0; round < 2; round++) {
    const again2 = open(dir)
    const a = again2.agent(MASTER_ID)!
    assert.deepEqual(
      [a.usage.input_tokens, a.usage.output_tokens],
      [500, 200],
      `restart ${round + 1} changed the usage`,
    )
    assert.equal(priv(again2).stats.models["fake/scripted-model"]!.input_tokens, 500)
    const q = principal(again2)
    // A restarted runtime is another owner instance: the old target is refused rather than trusted, and nothing is performed again.
    refused(() => again2.reconcileAttempt(q, request), "conflict", /no longer current/)
    // A fresh review of the decided attempt hands out no target to decide it again, and shows the receipt.
    const seen = review(again2, q, MASTER_ID, { attempt_id: id })
    assert.equal(seen.attempts[0].target, null)
    assert.equal(seen.attempts[0].state, "resolved")
    assert.equal(seen.receipts[0].id, first.id)
    assert.equal(a.usage.input_tokens, 500)
    await again2.close()
  }
})

test("keep_unknown: one receipt, nothing applied, the hold stays, and a repeat needs a fresh review and a fresh key", async (t) => {
  const dir = project(t)
  const runtime = open(dir)
  const id = unknownAttempt(runtime)
  const p = principal(runtime)
  const usage = structuredClone(runtime.agent(MASTER_ID)!.usage)
  const first = decide(runtime, p, id)
  assert.deepEqual(
    [first.decision, first.applied_to_usage, first.applied_now, first.delta],
    ["keep_unknown", false, false, null],
  )
  assert.deepEqual(runtime.agent(MASTER_ID)!.usage, usage)
  assert.equal(figures(runtime).unknown.count, 1, "keeping released the hold")
  assert.equal(priv(runtime).ledger.records[0]!.state, "unknown")
  // The old target and the old key again: the same decision replays, and nothing grows.
  const keyed = nextKey()
  const t1 = targetOf(runtime, p, id)
  const a = runtime.reconcileAttempt(p, {
    agent_id: MASTER_ID,
    attempt_id: id,
    target: t1,
    decision: "keep_unknown",
    receipt_key: keyed,
    stated: null,
    tokens_accepted: false,
  }) as any
  const b = runtime.reconcileAttempt(p, {
    agent_id: MASTER_ID,
    attempt_id: id,
    target: t1,
    decision: "keep_unknown",
    receipt_key: keyed,
    stated: null,
    tokens_accepted: false,
  }) as any
  assert.deepEqual([b.id, b.replayed], [a.id, true])
  // The same key with a NEW review is another intent and is refused.
  const t2 = targetOf(runtime, p, id)
  assert.notEqual(t1, t2, "a keep did not move the target")
  refused(
    () =>
      runtime.reconcileAttempt(p, {
        agent_id: MASTER_ID,
        attempt_id: id,
        target: t2,
        decision: "keep_unknown",
        receipt_key: keyed,
        stated: null,
        tokens_accepted: false,
      }),
    "conflict",
  )
  // The old target with a NEW key is stale.
  refused(
    () =>
      runtime.reconcileAttempt(p, {
        agent_id: MASTER_ID,
        attempt_id: id,
        target: t1,
        decision: "keep_unknown",
        receipt_key: nextKey(),
        stated: null,
        tokens_accepted: false,
      }),
    "conflict",
    /no longer current/,
  )
  assert.equal(priv(runtime).ledger.receipts!.length, 2)
  await runtime.close()
})

test("no_charge: it needs the token exposure accepted, never erases what was counted, and releases the hold", async (t) => {
  const dir = project(t)
  const runtime = open(dir)
  const id = unknownAttempt(runtime)
  const p = principal(runtime)
  const before = bytes(dir)
  refused(() => decide(runtime, p, id, { decision: "no_charge", tokens_accepted: false }), "invalid", /token/)
  refused(
    () => decide(runtime, p, id, { decision: "no_charge", tokens_accepted: true, stated: quantity(1, 1, null) }),
    "invalid",
  )
  runtime.flush()
  const receipt = decide(runtime, p, id, { decision: "no_charge", tokens_accepted: true })
  assert.deepEqual([receipt.decision, receipt.tokens_accepted, receipt.applied_to_usage], ["no_charge", true, false])
  const record = priv(runtime).ledger.records[0]!
  assert.deepEqual(
    [record.state, record.proof, record.counted.input_tokens, record.basis],
    ["resolved", null, 300, "partial"],
  )
  assert.equal(figures(runtime).unknown.count, 0)
  assert.equal(runtime.agent(MASTER_ID)!.usage.input_tokens, 300, "counted use was erased")
  assert.ok(!before.equals(bytes(dir)))
  await runtime.close()
})

// ---------------------------------------------------------------------------------------------------------------------------
// Failure, and no duplicate debit

test("failure before the replace: nothing changes in memory or on disk, and the same decision then commits once", async (t) => {
  const dir = project(t)
  const runtime = open(dir)
  const id = unknownAttempt(runtime)
  runtime.flush()
  const p = principal(runtime)
  const agent = runtime.agent(MASTER_ID)!
  const key = nextKey()
  const target = targetOf(runtime, p, id)
  const request: ReconcileRequest = {
    agent_id: MASTER_ID,
    attempt_id: id,
    target,
    decision: "charged",
    receipt_key: key,
    stated: quantity(500, 200, null),
    tokens_accepted: false,
  }
  const file = bytes(dir)
  const ledgerBefore = JSON.stringify(priv(runtime).ledger)
  const modelsBefore = JSON.stringify(priv(runtime).stats.models)
  const restore = failNextWrite(runtime, "before")
  assert.throws(() => runtime.reconcileAttempt(p, request))
  restore()
  assert.ok(file.equals(bytes(dir)), "a failed write changed the file")
  assert.equal(JSON.stringify(priv(runtime).ledger), ledgerBefore, "the ledger moved without a write")
  assert.equal(JSON.stringify(priv(runtime).stats.models), modelsBefore, "the model totals moved without a write")
  assert.deepEqual([agent.usage.input_tokens, agent.usage.output_tokens], [300, 150], "the usage moved without a write")
  assert.equal(priv(runtime).pending.ledger, false)
  assert.equal(priv(runtime).pending.usage.size, 0)
  // The very same request, same key, same target, commits once.
  const done = runtime.reconcileAttempt(p, request) as any
  assert.equal(done.replayed, false)
  assert.deepEqual([agent.usage.input_tokens, agent.usage.output_tokens], [500, 200])
  const again = runtime.reconcileAttempt(p, request) as any
  assert.deepEqual([again.id, again.replayed], [done.id, true])
  assert.deepEqual([agent.usage.input_tokens, disk(dir).agents[0].usage.input_tokens], [500, 500])
  await runtime.close()
})

test("failure after the replace: memory and the file agree, and no later write, restart or retry debits twice", async (t) => {
  const dir = project(t)
  const runtime = open(dir)
  const id = unknownAttempt(runtime)
  runtime.flush()
  const p = principal(runtime)
  const agent = runtime.agent(MASTER_ID)!
  const key = nextKey()
  const request: ReconcileRequest = {
    agent_id: MASTER_ID,
    attempt_id: id,
    target: targetOf(runtime, p, id),
    decision: "charged",
    receipt_key: key,
    stated: quantity(500, 200, null),
    tokens_accepted: false,
  }
  const restore = failNextWrite(runtime, "after")
  let outcome: "returned" | "threw" = "returned"
  try {
    runtime.reconcileAttempt(p, request)
  } catch {
    outcome = "threw"
  }
  restore()
  // Whatever it reported, the file holds the decision exactly once, and memory says what the file says.
  const file = disk(dir)
  const onDisk = file.ledger.records[0].state === "resolved"
  assert.equal(onDisk, true, `the replace happened but the file lacks the decision (${outcome})`)
  assert.equal(file.agents[0].usage.input_tokens, 500)
  assert.equal(file.stats.models["fake/scripted-model"].input_tokens, 500)
  assert.equal(priv(runtime).ledger.records[0]!.state, "resolved")
  assert.equal(agent.usage.input_tokens, 500)
  // A retry with the same key is a replay, never a second debit, and a later save and a restart agree.
  const retry = runtime.reconcileAttempt(p, request) as any
  assert.equal(retry.replayed, true)
  runtime.persist()
  runtime.flush()
  assert.equal(disk(dir).agents[0].usage.input_tokens, 500)
  await runtime.close()
  const reopened = open(dir)
  assert.equal(reopened.agent(MASTER_ID)!.usage.input_tokens, 500)
  await reopened.close()
})

test("a decline, a retry and a later save never debit twice, and a decision made after other work still lands once", async (t) => {
  const dir = project(t)
  const runtime = open(dir)
  const id = unknownAttempt(runtime)
  const p = principal(runtime)
  const agent = runtime.agent(MASTER_ID)!
  // A declined decision (no_charge refused for the missing acceptance) changes nothing.
  refused(() => decide(runtime, p, id, { decision: "no_charge", tokens_accepted: false }), "invalid")
  // Other work lands in between: a second attempt ends settled and its use is counted by the agent.
  const other = priv(runtime).reserveAttempt(spec())
  agent.usage.input_tokens += 10
  priv(runtime).endAttempt(other, { kind: "settled", counted: quantity(10, 0, 0.00001), basis: "measured" })
  runtime.persist()
  runtime.flush()
  const receipt = decide(runtime, p, id, { decision: "charged", stated: quantity(400, 150, null) })
  assert.deepEqual([receipt.delta.input_tokens, receipt.delta.output_tokens], [100, 0])
  assert.equal(agent.usage.input_tokens, 410, "the decision was not applied exactly once on top of the other work")
  runtime.persist()
  runtime.flush()
  assert.equal(disk(dir).agents[0].usage.input_tokens, 410)
  await runtime.close()
})

// ---------------------------------------------------------------------------------------------------------------------------
// Owners and scope

test("a terminated owner's retained unknown attempt can be reviewed and decided, without reactivating anything", async (t) => {
  const dir = project(t)
  const runtime = open(dir)
  const worker = runtime.deploy("user", { name: "Same Title", template: "general" }).id
  const other = runtime.deploy("user", { name: "Same Title", template: "general" }).id
  const id = unknownAttempt(runtime, worker)
  const otherId = unknownAttempt(runtime, other)
  await runtime.terminate(worker, "done")
  assert.equal(runtime.agent(worker)!.status, "terminated")
  runtime.flush()
  const p = principal(runtime)
  const view = review(runtime, p, worker)
  assert.equal(view.agent_status, "terminated")
  assert.deepEqual(
    view.attempts.map((a: any) => a.id),
    [id],
  )
  // An attempt of the live agent with the same title is not reachable through the terminated one's id, and the reverse.
  const across = (agent: string, attempt: string, owner: string): ReconcileRequest => ({
    agent_id: agent,
    attempt_id: attempt,
    target: targetOf(runtime, p, attempt, owner),
    decision: "no_charge",
    receipt_key: nextKey(),
    stated: null,
    tokens_accepted: true,
  })
  refused(() => runtime.reconcileAttempt(p, across(worker, otherId, other)), "not_found")
  refused(() => runtime.reconcileAttempt(p, across(other, id, worker)), "not_found")
  const receipt = decide(runtime, p, id, { agent: worker, decision: "no_charge", tokens_accepted: true })
  assert.equal(receipt.agent_id, worker)
  assert.equal(runtime.agent(worker)!.status, "terminated", "a decision reactivated a terminated agent")
  assert.equal(runtime.agent(other)!.status !== "terminated", true)
  assert.equal(
    priv(runtime).ledger.records.find((r) => r.id === otherId)!.state,
    "unknown",
    "another agent's attempt moved",
  )
  // Agents that were never known are still refused, and the general rule for an agent that is terminated is not relaxed elsewhere.
  refused(() => review(runtime, p, "agt_nobody"), "not_found")
  await runtime.close()
  // After a restart the terminated owner's decision is still there and its retained attempts are still reachable.
  const reopened = open(dir)
  const q = principal(reopened)
  assert.equal(review(reopened, q, worker, { attempt_id: id }).attempts[0].state, "resolved")
  assert.equal(review(reopened, q, other).attempts[0].state, "unknown")
  await reopened.close()
})

test("scope: a target belongs to one runtime instance, one console scope, one attempt and one reading", async (t) => {
  const dir = project(t)
  const runtime = open(dir)
  const id = unknownAttempt(runtime)
  const p = principal(runtime)
  const target = targetOf(runtime, p, id)
  const base: ReconcileRequest = {
    agent_id: MASTER_ID,
    attempt_id: id,
    target,
    decision: "keep_unknown",
    receipt_key: nextKey(),
    stated: null,
    tokens_accepted: false,
  }
  // Another selection (the A to B to A case): a new epoch gets a target that differs, and the old one is refused.
  const later = principal(runtime, { epoch: "ep-2" })
  refused(() => runtime.reconcileAttempt(later, base), "conflict", /no longer current/)
  assert.notEqual(targetOf(runtime, later, id), target)
  const server2 = mintOperatorPrincipal({ server: "srv-b", epoch: "ep-1", project: runtime.projectDir }, () => true)
  refused(() => runtime.reconcileAttempt(server2, base), "conflict", /no longer current/)
  // The same scope values are accepted again, as the same console selection coming back.
  const same = principal(runtime)
  assert.equal(targetOf(runtime, same, id), target)
  assert.equal((runtime.reconcileAttempt(same, base) as any).decision, "keep_unknown")
  // A restarted runtime is another instance: the old target is refused even for the same project, scope and attempt.
  await runtime.close()
  const next = open(dir)
  refused(
    () => next.reconcileAttempt(principal(next), { ...base, receipt_key: nextKey() }),
    "conflict",
    /no longer current/,
  )
  await next.close()
})

test("a stop does not prevent a decision, and a decision starts, queues and wakes nothing", async (t) => {
  const dir = project(t)
  const runtime = open(dir)
  const id = unknownAttempt(runtime)
  const p = principal(runtime)
  runtime.emergencyStop()
  const status = runtime.agent(MASTER_ID)!.status
  const history = JSON.stringify(runtime.conversations.messages(MASTER_ID))
  const receipt = decide(runtime, p, id, { decision: "charged", stated: quantity(400, 150, null) })
  assert.equal(receipt.decision, "charged")
  assert.equal(runtime.agent(MASTER_ID)!.status, status, "a decision changed the agent's status")
  assert.equal(JSON.stringify(runtime.conversations.messages(MASTER_ID)), history, "a decision added a message")
  assert.equal(runtime.agent(MASTER_ID)!.usage.input_tokens, 400)
  await runtime.close()
})

// ---------------------------------------------------------------------------------------------------------------------------
// Bounded input, and malformed accounting

test("input is bounded and shaped before anything is compared, including arbitrary multi-byte text", async (t) => {
  const dir = project(t)
  const runtime = open(dir)
  const id = unknownAttempt(runtime)
  const p = principal(runtime)
  const target = targetOf(runtime, p, id)
  const good: ReconcileRequest = {
    agent_id: MASTER_ID,
    attempt_id: id,
    target,
    decision: "keep_unknown",
    receipt_key: nextKey(),
    stated: null,
    tokens_accepted: false,
  }
  const file = bytes(dir)
  const bad: Array<[string, Partial<ReconcileRequest> | Record<string, unknown>]> = [
    ["a multi-byte target of the right length", { target: "tgt_" + "é".repeat(48) }],
    ["a multi-byte target of the right byte length", { target: "tgt_" + "é".repeat(24) }],
    ["an enormous target", { target: "tgt_" + "a".repeat(10_000_000) }],
    ["a surrogate target", { target: "tgt_" + "😀".repeat(12) }],
    ["a non-text target", { target: 12 as never }],
    ["an upper case target", { target: target.toUpperCase().replace("TGT_", "tgt_") }],
    ["a short key", { receipt_key: "short" }],
    ["a long key", { receipt_key: "k".repeat(65) }],
    ["a multi-byte key", { receipt_key: "ключ-ключ-ключ" }],
    ["a key with a space", { receipt_key: "has a space 12" }],
    ["an agent id with a path", { agent_id: "../master" }],
    ["an agent id from the prototype", { agent_id: "__proto__" }],
    ["an attempt id of the wrong shape", { attempt_id: "att_" + "z".repeat(32) }],
    ["an unknown decision", { decision: "forgive" as never }],
    ["a truthy flag", { tokens_accepted: 1 as never }],
    ["a string flag", { tokens_accepted: "true" as never }],
    ["a negative statement", { decision: "charged", stated: quantity(-1, 0, null) }],
    ["a fractional statement", { decision: "charged", stated: quantity(1.5, 0, null) }],
    ["an unsafe statement", { decision: "charged", stated: quantity(Number.MAX_SAFE_INTEGER + 1, 0, null) }],
    ["a NaN cost", { decision: "charged", stated: quantity(1, 1, Number.NaN) }],
    ["an infinite cost", { decision: "charged", stated: quantity(1, 1, Infinity) }],
    [
      "a statement with another field",
      { decision: "charged", stated: { ...quantity(1, 1, null), note: "x" } as never },
    ],
    ["a missing request", null as never],
  ]
  for (const [, over] of bad)
    refused(
      () =>
        runtime.reconcileAttempt(
          p,
          over === null
            ? (over as never)
            : ({ ...good, ...over, receipt_key: (over as any).receipt_key ?? nextKey() } as ReconcileRequest),
        ),
      "invalid",
      undefined,
    )
  assert.ok(file.equals(bytes(dir)), "a refused request changed the file")
  assert.equal(priv(runtime).ledger.records[0]!.state, "unknown")
  // Review filters are shaped too.
  refused(() => review(runtime, p, MASTER_ID, { attempt_id: "x".repeat(100_000) }), "invalid")
  refused(() => review(runtime, p, MASTER_ID, { receipt_id: "rcp_é" }), "invalid")
  await runtime.close()
})

test("malformed accounting never earns a decision or shows a receipt, and changes nothing", async (t) => {
  const dir = project(t)
  const runtime = open(dir)
  const id = unknownAttempt(runtime)
  runtime.flush()
  const p = principal(runtime)
  const agent = runtime.agent(MASTER_ID)!
  const file = bytes(dir)
  const request = (): ReconcileRequest => ({
    agent_id: MASTER_ID,
    attempt_id: id,
    target: targetOf(runtime, p, id),
    decision: "charged",
    receipt_key: nextKey(),
    stated: quantity(500, 200, null),
    tokens_accepted: false,
  })
  const saved = structuredClone(agent.usage)
  for (const [what, corrupt] of [
    ["a NaN input total", () => (agent.usage.input_tokens = Number.NaN)],
    ["a fractional output total", () => (agent.usage.output_tokens = 1.5)],
    ["a negative cost", () => (agent.usage.cost = -1)],
    ["a total at the edge of the safe range", () => (agent.usage.input_tokens = Number.MAX_SAFE_INTEGER - 5)],
  ] as const) {
    corrupt()
    refused(() => runtime.reconcileAttempt(p, request()), what.includes("edge") ? "limit" : "conflict")
    agent.usage = structuredClone(saved)
  }
  const m = models(runtime)
  m.input_tokens = -4
  refused(() => runtime.reconcileAttempt(p, request()), "conflict")
  m.input_tokens = 300
  assert.equal(priv(runtime).ledger.receipts, undefined, "a receipt was stored for a refused decision")
  assert.equal(priv(runtime).ledger.records[0]!.state, "unknown")
  assert.ok(file.equals(bytes(dir)))
  // Healthy again, the decision goes through.
  assert.equal((runtime.reconcileAttempt(p, request()) as any).decision, "charged")
  await runtime.close()
})

test("a saved state with malformed model totals is refused whole and left as it was, and a state with no totals still opens", async (t) => {
  const dir = project(t)
  const runtime = open(dir)
  unknownAttempt(runtime)
  runtime.flush()
  await runtime.close()
  const good = disk(dir)
  for (const edit of [
    (d: any) => (d.stats.models["fake/scripted-model"].input_tokens = "300"),
    (d: any) => (d.stats.models["fake/scripted-model"].input_tokens = -1),
    (d: any) => (d.stats.models["fake/scripted-model"].output_tokens = 1.5),
    (d: any) => (d.stats.models["fake/scripted-model"].calls = null),
    (d: any) => (d.stats.models["fake/scripted-model"].cost = -2),
    (d: any) => (d.stats.models["fake/scripted-model"] = null),
    (d: any) => (d.stats.models = []),
    (d: any) => (d.stats.models = null),
  ]) {
    const doc = structuredClone(good)
    edit(doc)
    writeFileSync(statePath(dir), JSON.stringify(doc) + "\n")
    const written = bytes(dir)
    assert.throws(() => open(dir), /model totals|could not be read/i)
    assert.ok(written.equals(bytes(dir)), "a refused load changed the file")
  }
  // A document from before totals existed is legitimate.
  const legacy = structuredClone(good)
  delete legacy.stats
  writeFileSync(statePath(dir), JSON.stringify(legacy) + "\n")
  const reopened = open(dir)
  assert.deepEqual(priv(reopened).stats.models, {})
  await reopened.close()
})

test("a snapshot's model totals are copies: changing them changes nothing in the runtime", async (t) => {
  const dir = project(t)
  const runtime = open(dir)
  unknownAttempt(runtime)
  const snap = runtime.snapshot() as any
  const key = Object.keys(snap.usage.by_model)[0]!
  snap.usage.by_model[key].input_tokens = 9
  delete snap.usage.by_model[key]
  snap.usage.by_tool.leak = { calls: 1, failures: 0 }
  assert.equal(models(runtime).input_tokens, 300)
  await runtime.close()
})

// ---------------------------------------------------------------------------------------------------------------------------
// A full state

/** A legacy document that carries many finished attempts and enough noise to be near the limit. */
function fill(runtime: NativeRuntime, finished: number): void {
  for (let n = 0; n < finished; n++) {
    const done = priv(runtime).reserveAttempt(spec())
    priv(runtime).endAttempt(done, { kind: "settled", counted: quantity(1, 1, 0.00001), basis: "measured" })
  }
}

test("a full state: optional keeps stop at the ceiling, a final decision can use the reserved room, and an impossible one leaves the file unchanged", async (t) => {
  const dir = project(t)
  const runtime = open(dir)
  fill(runtime, 40)
  const id = unknownAttempt(runtime)
  runtime.flush()
  const p = principal(runtime)
  // Squeeze the limit to what the file needs plus a little: ordinary writes are refused, the reserve stays for the necessary ones.
  const size = bytes(dir).length
  priv(runtime).stateLimit = size + 6000
  let kept = 0
  for (;;) {
    try {
      decide(runtime, p, id)
      kept++
    } catch (error) {
      assert.ok(
        error instanceof RuntimeError && error.code === "limit",
        `a keep failed for another reason: ${String(error)}`,
      )
      break
    }
    assert.ok(kept < 100, "optional keeps never stopped")
  }
  const stopped = bytes(dir)
  assert.ok(stopped.length <= priv(runtime).stateLimit)
  assert.ok(
    stopped.length <= priv(runtime).stateLimit - Math.floor(priv(runtime).stateLimit / 64),
    "a keep passed the ceiling meant for the necessary writes",
  )
  // A final decision still has the room the keeps left alone.
  const receipt = decide(runtime, p, id, { decision: "no_charge", tokens_accepted: true })
  assert.equal(receipt.decision, "no_charge")
  assert.equal(disk(dir).ledger.records.find((r: any) => r.id === id).state, "resolved")
  assert.ok(bytes(dir).length <= priv(runtime).stateLimit)
  await runtime.close().catch(() => undefined)
})

test("a legacy document that cannot fit the first stored decision stays byte for byte unchanged, with an actionable refusal", async (t) => {
  const dir = project(t)
  const runtime = open(dir)
  fill(runtime, 40)
  const id = unknownAttempt(runtime)
  runtime.flush()
  const p = principal(runtime)
  const target = targetOf(runtime, p, id)
  const size = bytes(dir).length
  const before = bytes(dir)
  // No room at all for any growth: a version 2 receipt cannot be stored.
  priv(runtime).stateLimit = size
  const agent = runtime.agent(MASTER_ID)!
  const usage = structuredClone(agent.usage)
  for (const decision of ["keep_unknown", "no_charge", "charged"] as const)
    refused(
      () =>
        runtime.reconcileAttempt(p, {
          agent_id: MASTER_ID,
          attempt_id: id,
          target,
          decision,
          receipt_key: nextKey(),
          stated: decision === "charged" ? quantity(900, 400, null) : null,
          tokens_accepted: decision !== "keep_unknown",
        }),
      "limit",
      /remove finished work|too little room|byte limit|no room/i,
    )
  assert.ok(before.equals(bytes(dir)), "a refused decision changed the file")
  assert.deepEqual(agent.usage, usage, "a refused decision changed the usage")
  assert.equal(priv(runtime).ledger.version, 1, "a refused decision upgraded the ledger in memory")
  assert.equal(priv(runtime).ledger.receipts, undefined)
  assert.equal(priv(runtime).pending.ledger, false)
  assert.equal(priv(runtime).pending.usage.size, 0)
  await runtime.close().catch(() => undefined)
  // The refusal said what to do, and doing it works: with room, the same decision commits.
  const reopened = open(dir)
  const q = principal(reopened)
  assert.equal(decide(reopened, q, id, { decision: "no_charge", tokens_accepted: true }).decision, "no_charge")
  await reopened.close()
})

test("a large historical set upgrades by a few bytes, and every record and total is untouched", async (t) => {
  const dir = project(t)
  const runtime = open(dir)
  fill(runtime, 200)
  const id = unknownAttempt(runtime)
  runtime.flush()
  const p = principal(runtime)
  const before = disk(dir)
  const size = bytes(dir).length
  decide(runtime, p, id)
  runtime.flush()
  const after = disk(dir)
  const grown = bytes(dir).length - size
  // One receipt (a few hundred bytes) and the version change, and nothing per historic record or agent.
  assert.ok(grown < 900, `a decision grew a large legacy state by ${grown} bytes`)
  assert.equal(after.ledger.version, 2)
  assert.deepEqual(
    after.ledger.records.map((r: any) => [r.id, r.state, r.counted]),
    before.ledger.records.map((r: any) => [r.id, r.state, r.counted]),
  )
  assert.equal(
    after.ledger.records.every((r: any) => !("resolution" in r)),
    true,
  )
  assert.deepEqual(after.ledger.rolled, before.ledger.rolled)
  await runtime.close()
})

// ---------------------------------------------------------------------------------------------------------------------------
// What is kept

test("the receipt is the audit: it is bounded, holds no key, text or path, and the whole file never shows the key or the target", async (t) => {
  const dir = project(t)
  const runtime = open(dir)
  const id = unknownAttempt(runtime)
  const p = principal(runtime)
  const key = "audit_key_" + "z".repeat(20)
  const target = targetOf(runtime, p, id)
  runtime.reconcileAttempt(p, {
    agent_id: MASTER_ID,
    attempt_id: id,
    target,
    decision: "charged",
    receipt_key: key,
    stated: quantity(500, 200, null),
    tokens_accepted: false,
  })
  runtime.flush()
  const file = readFileSync(statePath(dir), "utf8")
  assert.equal(file.includes(key), false, "the receipt key was stored")
  assert.equal(file.includes(target), false, "a target was stored")
  assert.equal(JSON.stringify(disk(dir).ledger).includes(runtime.projectDir), false, "a path reached the ledger")
  assert.equal(JSON.stringify(disk(dir).ledger).includes("127.0.0.1"), false)
  const receipt = disk(dir).ledger.receipts[0]
  assert.deepEqual(Object.keys(receipt).sort(), [
    "agent_id",
    "at",
    "attempt_id",
    "attempt_revision",
    "decision",
    "delta",
    "discrepancy",
    "id",
    "key",
    "ledger_revision",
    "scope",
    "stated",
    "tokens_accepted",
  ])
  assert.match(receipt.key, /^[0-9a-f]{32}$/)
  assert.match(receipt.scope, /^[0-9a-f]{32}$/)
  assert.ok(JSON.stringify(receipt).length < 700)
  await runtime.close()
})

test("the passive read of a decided project shows the receipt and the same figures, and never writes", async (t) => {
  const { inspectRuntime, passiveView } = await import("../../../src/runtime/passive.js")
  const dir = project(t)
  const runtime = open(dir)
  const id = unknownAttempt(runtime)
  decide(runtime, principal(runtime), id, { decision: "charged", stated: quantity(500, 200, null) })
  runtime.flush()
  await runtime.close()
  const written = bytes(dir)
  const view = passiveView(dir, inspectRuntime(dir), false) as any
  assert.equal(view.budget.ledger.version, 2)
  assert.equal(view.budget.ledger.figures.resolved.count, 1)
  assert.equal(view.budget.ledger.figures.applied.input_tokens, 200)
  assert.equal(view.budget.ledger.receipts.kept, 1)
  assert.equal(view.budget.ledger.receipts.recent[0].decision, "charged")
  assert.equal(JSON.stringify(view).includes("scope"), false, "a scope digest was shown")
  assert.ok(written.equals(bytes(dir)), "a passive read wrote")
})

test("a state tampered so a receipt and its record disagree is refused whole at load and left as it was", async (t) => {
  const dir = project(t)
  const runtime = open(dir)
  const id = unknownAttempt(runtime)
  decide(runtime, principal(runtime), id, { decision: "charged", stated: quantity(500, 200, null) })
  runtime.flush()
  await runtime.close()
  const doc = disk(dir)
  doc.ledger.receipts[0].delta.input_tokens += 1
  writeFileSync(statePath(dir), JSON.stringify(doc) + "\n")
  const written = bytes(dir)
  assert.throws(() => open(dir), /ledger|disagree|receipt/i)
  assert.ok(written.equals(bytes(dir)))
})

// ---------------------------------------------------------------------------------------------------------------------------
// Money that cannot be priced, and what the review says

test("an unpriced crash charged with tokens makes the known cost unknown everywhere, and never keeps it looking complete", async (t) => {
  const { inspectRuntime, passiveView } = await import("../../../src/runtime/passive.js")
  const dir = project(t)
  const runtime = open(dir)
  // Earlier priced work leaves a known cost in the agent and in the model's total.
  const done = priv(runtime).reserveAttempt(spec())
  runtime.agent(MASTER_ID)!.usage.input_tokens += 300
  runtime.agent(MASTER_ID)!.usage.output_tokens += 150
  runtime.agent(MASTER_ID)!.usage.cost = 0.00105
  priv(runtime).recordModel({ provider: "fake", model: "scripted-model", price: PRICE, input: 300, output: 150 })
  priv(runtime).endAttempt(done, { kind: "settled", counted: quantity(300, 150, 0.00105), basis: "measured" })
  // An unpriced attempt that crashed: nothing counted, nothing priced.
  const id = priv(runtime).reserveAttempt(spec({ price: null, exposure: quantity(300, 150, null) }))
  priv(runtime).endAttempt(id, { kind: "unknown", counted: null, basis: "none", cause: "error" })
  runtime.flush()
  const agent = runtime.agent(MASTER_ID)!
  assert.equal(agent.usage.cost, 0.00105)
  assert.equal(models(runtime).cost, 0.00105)
  const p = principal(runtime)
  const receipt = decide(runtime, p, id, { decision: "charged", stated: quantity(120, 60, 9.99) })
  assert.deepEqual([receipt.delta.input_tokens, receipt.delta.output_tokens, receipt.delta.cost], [120, 60, null])
  // The tokens are counted, the unpriceable money is not invented, and the known subtotal no longer claims to be the whole cost.
  assert.deepEqual([agent.usage.input_tokens, agent.usage.output_tokens], [420, 210])
  assert.equal(agent.usage.cost, null, "a known cost was left in place for tokens that cannot be priced")
  assert.equal(models(runtime).cost, null, "the model's known cost was left in place")
  assert.deepEqual([models(runtime).input_tokens, models(runtime).output_tokens], [420, 210])
  assert.equal((runtime.snapshot() as any).usage.cost, null)
  assert.equal((runtime.snapshot() as any).usage.by_model["fake/scripted-model"].cost, null)
  runtime.flush()
  const file = disk(dir)
  assert.equal(file.agents[0].usage.cost, null)
  assert.equal(file.stats.models["fake/scripted-model"].cost, null)
  assert.equal(file.ledger.records.find((r: any) => r.id === id).counted, null, "an unknown counted cost was changed")
  assert.equal(file.ledger.receipts[0].delta.cost, null)
  assert.equal((passiveView(dir, inspectRuntime(dir), false) as any).usage.cost_unknown_agents, 1)
  await runtime.close()
  const reopened = open(dir)
  assert.equal(reopened.agent(MASTER_ID)!.usage.cost, null)
  assert.equal(priv(reopened).stats.models["fake/scripted-model"]!.cost, null)
  assert.equal(reopened.agent(MASTER_ID)!.usage.input_tokens, 420)
  assert.equal((passiveView(dir, inspectRuntime(dir), false) as any).usage.cost_unknown_agents, 1)
  await reopened.close()
})

test("a statement with no new tokens leaves a known cost known, and a known zero rate stays a valid known cost", async (t) => {
  const dir = project(t)
  const runtime = open(dir)
  const agent = runtime.agent(MASTER_ID)!
  // Zero new tokens: an unpriced attempt that counted nothing, stated at nothing, is not new money.
  const a = priv(runtime).reserveAttempt(spec({ price: null, exposure: quantity(300, 150, null) }))
  priv(runtime).endAttempt(a, { kind: "unknown", counted: null, basis: "none", cause: "error" })
  agent.usage.cost = 0.5
  const p = principal(runtime)
  const zero = decide(runtime, p, a, { decision: "charged", stated: quantity(0, 0, null) })
  assert.deepEqual([zero.delta.input_tokens, zero.delta.output_tokens, zero.delta.cost], [0, 0, 0])
  assert.equal(agent.usage.cost, 0.5, "no new tokens made a known cost unknown")
  // A known zero rate prices new tokens at a known zero.
  const b = priv(runtime).reserveAttempt(
    spec({ price: { input_per_mtok: 0, output_per_mtok: 0 }, exposure: quantity(300, 150, 0) }),
  )
  priv(runtime).endAttempt(b, { kind: "unknown", counted: null, basis: "none", cause: "error" })
  const free = decide(runtime, p, b, { decision: "charged", stated: quantity(1000, 500, null) })
  assert.deepEqual([free.delta.input_tokens, free.delta.cost], [1000, 0])
  assert.equal(agent.usage.cost, 0.5, "a known zero rate changed a known cost")
  assert.equal(agent.usage.input_tokens, 1000)
  await runtime.close()
})

test("review separates a configured limit from a fence, reports the saved basis, and agrees before, after and on replay with two holds", async (t) => {
  const dir = project(t)
  const runtime = open(dir)
  const agent = runtime.agent(MASTER_ID)!
  const ids = [
    ["measured", quantity(300, 150, 0.00105)],
    ["partial", quantity(40, 20, 0.0002)],
    ["estimated", quantity(10, 5, 0.00005)],
    ["none", null],
  ] as const
  const made: string[] = []
  for (const [basis, counted] of ids) {
    const id = priv(runtime).reserveAttempt(spec())
    if (counted) {
      agent.usage.input_tokens += counted.input_tokens
      agent.usage.output_tokens += counted.output_tokens
    }
    priv(runtime).endAttempt(
      id,
      counted
        ? { kind: "unknown", counted, basis, cause: "stream" }
        : { kind: "unknown", counted: null, basis: "none", cause: "error" },
    )
    made.push(id)
  }
  const p = principal(runtime)
  const view = review(runtime, p)
  assert.equal(view.attempts.length, 4)
  // Four holds and a configured token cap: the fence is real. A counted amount is not called a partial observation.
  assert.deepEqual([view.fence.holds, view.fence.active, view.limits_configured.max_tokens], [4, true, true])
  const said = Object.fromEntries(view.attempts.map((a: any) => [a.basis, a.observation.summary as string]))
  assert.match(said.measured, /complete usage that was counted/)
  assert.doesNotMatch(said.measured, /part of the use/i)
  assert.match(said.partial, /Only part of the use/)
  assert.match(said.estimated, /estimate/)
  assert.match(said.none, /Nothing was observed/)
  // Decide two of the four: two holds remain and the fence is still real.
  decide(runtime, p, made[0]!, { decision: "no_charge", tokens_accepted: true })
  decide(runtime, p, made[1]!, { decision: "charged", stated: quantity(40, 20, null) })
  let after = review(runtime, p)
  assert.deepEqual([after.fence.holds, after.fence.active], [2, true])
  assert.equal(after.attempts.filter((a: any) => a.state === "resolved").length, 2)
  // A replayed lookup by the first receipt shows the same facts.
  const receiptId = after.receipts.find((r: any) => r.attempt_id === made[0])!.id
  const byReceipt = review(runtime, p, MASTER_ID, { receipt_id: receiptId })
  assert.deepEqual(
    byReceipt.attempts.map((a: any) => a.id),
    [made[0]],
  )
  assert.equal(byReceipt.receipts[0].applied_to_usage, false)
  // Decide the rest: no holds, and the configured limit is no longer a fence.
  decide(runtime, p, made[2]!, { decision: "no_charge", tokens_accepted: true })
  decide(runtime, p, made[3]!, { decision: "no_charge", tokens_accepted: true })
  after = review(runtime, p)
  assert.deepEqual([after.fence.holds, after.fence.active, after.limits_configured.max_tokens], [0, false, true])
  // With no limit configured an unknown does not fence at all, though it is still a hold on the record.
  agent.limits.max_tokens = null
  agent.limits.max_cost = null
  const loose = priv(runtime).reserveAttempt(spec())
  priv(runtime).endAttempt(loose, { kind: "unknown", counted: null, basis: "none", cause: "error" })
  const open2 = review(runtime, p)
  assert.deepEqual([open2.fence.holds, open2.fence.active, open2.limits_configured.max_tokens], [1, false, false])
  await runtime.close()
})

test("review finds a specific attempt or a kept receipt by exact identity even when it is outside the first twenty", async (t) => {
  const dir = project(t)
  const runtime = open(dir)
  const ids: string[] = []
  for (let n = 0; n < 26; n++) ids.push(unknownAttempt(runtime, MASTER_ID, null))
  const p = principal(runtime)
  const first = review(runtime, p)
  assert.equal(first.attempts.length, 20)
  assert.equal(first.unresolved_total, 26)
  const last = ids[25]!
  assert.equal(
    first.attempts.some((a: any) => a.id === last),
    false,
    "the last attempt was already in the first twenty",
  )
  const exact = review(runtime, p, MASTER_ID, { attempt_id: last })
  assert.deepEqual(
    exact.attempts.map((a: any) => a.id),
    [last],
  )
  assert.match(exact.attempts[0].target, /^tgt_[0-9a-f]{48}$/)
  const receipt = runtime.reconcileAttempt(p, {
    agent_id: MASTER_ID,
    attempt_id: last,
    target: exact.attempts[0].target,
    decision: "no_charge",
    receipt_key: nextKey(),
    stated: null,
    tokens_accepted: true,
  }) as any
  const byReceipt = review(runtime, p, MASTER_ID, { receipt_id: receipt.id })
  assert.deepEqual(
    byReceipt.attempts.map((a: any) => a.id),
    [last],
  )
  assert.equal(byReceipt.receipts[0].id, receipt.id)
  assert.equal(review(runtime, p, MASTER_ID, { attempt_id: "att_" + "0".repeat(32) }).attempts.length, 0)
  await runtime.close()
})

test("a positive statement with zero new tokens for an unpriced attempt that counted nothing makes the known cost unknown, and is no measured bill", async (t) => {
  const { inspectRuntime, passiveView } = await import("../../../src/runtime/passive.js")
  const dir = project(t)
  const runtime = open(dir)
  const agent = runtime.agent(MASTER_ID)!
  const done = priv(runtime).reserveAttempt(spec())
  agent.usage.input_tokens += 300
  agent.usage.output_tokens += 150
  agent.usage.cost = 0.00105
  priv(runtime).recordModel({ provider: "fake", model: "scripted-model", price: PRICE, input: 300, output: 150 })
  priv(runtime).endAttempt(done, { kind: "settled", counted: quantity(300, 150, 0.00105), basis: "measured" })
  const id = priv(runtime).reserveAttempt(spec({ price: null, exposure: quantity(300, 150, null) }))
  priv(runtime).endAttempt(id, { kind: "unknown", counted: null, basis: "none", cause: "error" })
  runtime.flush()
  const p = principal(runtime)
  const request: ReconcileRequest = {
    agent_id: MASTER_ID,
    attempt_id: id,
    target: targetOf(runtime, p, id),
    decision: "charged",
    receipt_key: nextKey(),
    stated: quantity(0, 0, 2.5),
    tokens_accepted: false,
  }
  const receipt = runtime.reconcileAttempt(p, request) as any
  // Money was stated that no price can carry: it is not skipped, and it is not invented. The known subtotal stops claiming to be whole.
  assert.deepEqual([receipt.delta.input_tokens, receipt.delta.output_tokens, receipt.delta.cost], [0, 0, null])
  assert.deepEqual([receipt.applied_to_usage, receipt.applied_now, receipt.discrepancy], [true, true, "none"])
  assert.deepEqual([agent.usage.input_tokens, agent.usage.output_tokens], [300, 150], "tokens moved with none stated")
  assert.equal(agent.usage.cost, null, "a known cost survived money that cannot be priced")
  assert.equal(models(runtime).cost, null)
  assert.deepEqual(
    [models(runtime).input_tokens, models(runtime).calls],
    [300, 1],
    "earlier measured totals were not preserved",
  )
  assert.equal(agent.usage.estimated, true, "an operator statement was labelled a measured bill")
  const record = priv(runtime).ledger.records.find((r) => r.id === id)!
  assert.deepEqual(
    [record.counted, record.basis, record.state],
    [null, "none", "resolved"],
    "the historical evidence was changed",
  )
  assert.equal(record.resolution.stated.cost, 2.5, "the statement was not kept as stated")
  // A replay does nothing more, and a restart and a passive read agree.
  const again = runtime.reconcileAttempt(p, request) as any
  assert.deepEqual(
    [again.id, again.replayed, again.applied_now, again.applied_to_usage],
    [receipt.id, true, false, true],
  )
  runtime.flush()
  assert.equal(disk(dir).agents[0].usage.cost, null)
  assert.equal(disk(dir).stats.models["fake/scripted-model"].cost, null)
  assert.equal((passiveView(dir, inspectRuntime(dir), false) as any).usage.cost_unknown_agents, 1)
  await runtime.close()
  const reopened = open(dir)
  assert.equal(reopened.agent(MASTER_ID)!.usage.cost, null)
  assert.equal(priv(reopened).stats.models["fake/scripted-model"]!.cost, null)
  assert.equal(figures(reopened).applied.unpriced, 1)
  await reopened.close()
})

test("a known zero rate and a priced statement with no new tokens stay known, and add only what was stated", async (t) => {
  const dir = project(t)
  const runtime = open(dir)
  const agent = runtime.agent(MASTER_ID)!
  agent.usage.cost = 0.5
  const p = principal(runtime)
  // A truly known zero rate, stated at zero money and zero tokens: still known, still 0.5.
  const free = priv(runtime).reserveAttempt(
    spec({ price: { input_per_mtok: 0, output_per_mtok: 0 }, exposure: quantity(300, 150, 0) }),
  )
  priv(runtime).endAttempt(free, { kind: "unknown", counted: null, basis: "none", cause: "error" })
  const zero = decide(runtime, p, free, { decision: "charged", stated: quantity(0, 0, 0) })
  assert.deepEqual([zero.delta.cost, zero.applied_to_usage], [0, false])
  assert.equal(agent.usage.cost, 0.5)
  // A priced attempt with a known counted cost and an amount stated above it, with no new tokens: only the difference is added.
  const priced = unknownAttempt(runtime, MASTER_ID, quantity(300, 150, 0.001))
  const before = agent.usage.cost
  const receipt = decide(runtime, p, priced, { decision: "charged", stated: quantity(300, 150, 1.5) })
  assert.deepEqual([receipt.delta.input_tokens, receipt.delta.output_tokens], [0, 0])
  assert.ok(Math.abs(receipt.delta.cost - (1.5 - 0.001)) < 1e-12)
  assert.ok(Math.abs(agent.usage.cost! - (before! + receipt.delta.cost)) < 1e-12)
  assert.equal(receipt.applied_to_usage, true)
  await runtime.close()
})
