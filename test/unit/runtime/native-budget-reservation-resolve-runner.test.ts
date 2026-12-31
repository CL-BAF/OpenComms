/**
 * OC21-A30 P5-S1B · B1 (runner): an operator decision and the work that waits behind an unknown attempt, through a real NativeRuntime.
 *
 * A driver written by the test reports its phases over an inert path, so nothing leaves: the owned loopback origin is expected to
 * receive nothing. Every wait is bounded and every case has a safety timeout. A decision releases the hold and does nothing else: it
 * dispatches nothing, delivers nothing, acknowledges nothing and wakes nothing. Work resumes only on a later, explicit input.
 */
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after, afterEach, before, test, type TestContext } from "node:test"
import { CredentialStore, MemoryBackend } from "../../../src/runtime/credentials.js"
import {
  ProviderError,
  type InferenceRequest,
  type ProviderAdapter,
  type StreamEvent,
} from "../../../src/runtime/providers/types.js"
import {
  MASTER_ID,
  NativeRuntime,
  mintOperatorPrincipal,
  type OperatorPrincipal,
} from "../../../src/runtime/runtime.js"
import { defaultSettings, validSettings, type RuntimeSettings } from "../../../src/runtime/settings.js"
import { FakeProvider } from "./fake-provider.js"

const SAFETY = { timeout: 25_000 }
const MODEL = "scripted-model"
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))
async function waitFor(check: () => boolean, what: string, ms = 6000): Promise<void> {
  const until = Date.now() + ms
  while (!check()) {
    if (Date.now() > until) throw new Error("Timed out waiting for " + what)
    await sleep(10)
  }
}

let origin: FakeProvider
before(async () => {
  origin = await new FakeProvider().start()
})
afterEach(() =>
  assert.equal(origin.requests.length, 0, "a request reached the owned origin: a transport seam was bypassed"),
)
after(async () => {
  await origin.stop()
})

interface Rig {
  runtime: NativeRuntime
  dir: string
}
const opened = new WeakMap<TestContext, NativeRuntime[]>()
const releases = new WeakMap<TestContext, Array<() => void>>()
/**
 * A held request. Its release is registered with the test, and the teardown calls every release BEFORE it closes a runtime or waits
 * for a runner that a held request is blocking, so a failed assertion can never leave a wait that nothing ends. The normal path is
 * never released: the request ends only when the runtime itself aborts it.
 */
function gateFor(t: TestContext) {
  const listeners = new Set<() => void>()
  const gate = {
    reached: false,
    released: false,
    release: () => {
      gate.released = true
      for (const listener of [...listeners]) listener()
    },
    onRelease: (listener: () => void) => {
      listeners.add(listener)
      return () => void listeners.delete(listener)
    },
  }
  releases.set(t, [...(releases.get(t) ?? []), gate.release])
  return gate
}

/**
 * Wait for the request's own abort. A request that is already aborted ends at once. A missing signal, a teardown release and the bound
 * each end it with a diagnostic instead of a hang, and the timer and the listener never outlive the wait.
 */
function untilAborted(request: InferenceRequest, gate: ReturnType<typeof gateFor>, ms = 15_000): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const signal = request.signal
    if (!signal) return reject(new Error("diagnostic: the request carried no signal, so there is nothing to wait for"))
    if (signal.aborted) return resolve()
    let timer: ReturnType<typeof setTimeout> | undefined
    let off: () => void = () => undefined
    const finish = (action: () => void) => {
      if (timer !== undefined) clearTimeout(timer)
      signal.removeEventListener("abort", onAbort)
      off()
      action()
    }
    const onAbort = () => finish(resolve)
    timer = setTimeout(() => finish(() => reject(new Error(`diagnostic: no abort within ${ms}ms`))), ms)
    off = gate.onRelease(() => finish(() => reject(new Error("diagnostic: released by the teardown before any abort"))))
    signal.addEventListener("abort", onAbort, { once: true })
  })
}
function settingsFor(): RuntimeSettings {
  const s = defaultSettings()
  s.providers = [
    {
      id: "fake",
      kind: "openai-compatible",
      base_url: origin.base,
      credential: { source: "none" },
      default_model: MODEL,
      pricing: { [MODEL]: { input_per_mtok: 1, output_per_mtok: 5 } },
    },
  ]
  s.master.provider = "fake"
  s.master.model = MODEL
  s.master.limits = { ...s.master.limits, max_steps_per_turn: 6 }
  return validSettings(s)
}
function project(t: TestContext): string {
  const root = mkdtempSync(join(tmpdir(), "oc-s1br-"))
  const dir = join(root, "project")
  mkdirSync(dir)
  t.after(async () => {
    try {
      for (const free of releases.get(t) ?? []) free()
      for (const runtime of (opened.get(t) ?? []).reverse()) await runtime.close().catch(() => undefined)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
  return dir
}
function openIn(t: TestContext, dir: string, adapter: ProviderAdapter): Rig {
  const clock = { now: 1_800_000_000_000 }
  let current = settingsFor()
  const runtime = new NativeRuntime({
    projectDir: dir,
    loadSettings: () => current,
    saveSettings: (s) => (current = validSettings(s)),
    credentials: new CredentialStore(new MemoryBackend(), {}),
    adapterFor: () => adapter,
    now: () => clock.now,
  })
  opened.set(t, [...(opened.get(t) ?? []), runtime])
  runtime.start()
  return { runtime, dir }
}
const agent = (r: Rig) => r.runtime.agent(MASTER_ID)!
const statePath = (r: Rig) => join(r.dir, ".opencomms", "runtime", "state.json")
const disk = (r: Rig) => JSON.parse(readFileSync(statePath(r), "utf8")) as Record<string, any>
const figures = (r: Rig) => (r.runtime.snapshot() as any).budget.ledger.figures
const history = (r: Rig) => JSON.stringify(r.runtime.conversations.messages(MASTER_ID))
async function settled(r: Rig, what: string): Promise<void> {
  await waitFor(() => ["blocked", "idle", "waiting_message", "failed", "paused"].includes(agent(r).status), what)
  await sleep(120)
}
const principal = (r: Rig): OperatorPrincipal =>
  mintOperatorPrincipal({ server: "srv", epoch: "ep", project: r.runtime.projectDir }, () => true)
let keys = 0
function decide(r: Rig, over: Record<string, unknown>): any {
  const p = principal(r)
  const view = r.runtime.reviewAttempts(p, MASTER_ID) as any
  const open = view.attempts.find((a: any) => a.state === "unknown")
  assert.ok(open?.target, "no unknown attempt to decide")
  return r.runtime.reconcileAttempt(p, {
    agent_id: MASTER_ID,
    attempt_id: open.id,
    target: open.target,
    decision: "no_charge",
    receipt_key: `runner_key_${String(++keys).padStart(8, "0")}`,
    stated: null,
    tokens_accepted: true,
    ...over,
  } as never)
}

class Phased implements ProviderAdapter {
  readonly kind = "phased"
  readonly reportsPhases = true
  readonly calls: InferenceRequest[] = []
  constructor(private readonly body: (request: InferenceRequest, call: number) => AsyncGenerator<StreamEvent>) {}
  capabilities() {
    return {
      streaming: "supported",
      tool_calls: "supported",
      structured_output: "unsupported",
      reasoning_effort: "unsupported",
      usage: "supported",
      model_listing: "supported",
      cancellation: "supported",
      context_length: "unknown",
    } as const
  }
  async listModels() {
    return [{ id: MODEL, context_length: 100_000 }]
  }
  stream(request: InferenceRequest): AsyncIterable<StreamEvent> {
    this.calls.push(request)
    return this.body(request, this.calls.length)
  }
}
const sends = (request: InferenceRequest) => {
  assert.equal(request.admit?.(), null, "the grant was refused")
  request.phase?.("dispatch")
}
const fin = (input = 300, output = 150): StreamEvent[] => [
  { type: "text", delta: "ok" },
  { type: "usage", usage: { input_tokens: input, output_tokens: output } },
  { type: "done", stop_reason: "end_turn" },
]

test(
  "an urgent peer input behind an unknown abort stays queued through a decision, which dispatches, delivers and wakes nothing, and a later explicit input then runs",
  SAFETY,
  async (t) => {
    const state = gateFor(t)
    const driver = new Phased(async function* (request, call) {
      sends(request)
      if (call === 1) {
        state.reached = true
        await untilAborted(request, state)
        throw new ProviderError("cancelled", "The request was cancelled.")
      }
      yield* fin()
    })
    const r = openIn(t, project(t), driver)
    const worker = r.runtime.deploy("user", { name: "W", template: "general" }).id
    r.runtime.chat("go")
    await waitFor(() => state.reached, "the in-flight request")
    const id = r.runtime.sendMessage(worker, MASTER_ID, "URGENT-FROM-PEER", "urgent", null, null)
    await settled(r, "the interrupted turn")
    assert.equal(driver.calls.length, 1)
    const row = () => (r.runtime.snapshot() as any).messages.find((m: any) => m.id === id)
    assert.deepEqual([row().status, row().delivered_at, row().acked_at], ["queued", null, null])
    assert.equal(figures(r).unknown.count, 1)
    const decision = (r.runtime.snapshot() as any).agents.find((a: any) => a.id === MASTER_ID).interruptions[0]
    assert.equal(decision.decision, null)
    const status = agent(r).status
    // The decision about the attempt's cost releases the hold on the allowance. It is not the operator's decision about the turn.
    const receipt = decide(r, {})
    assert.equal(receipt.decision, "no_charge")
    assert.equal(figures(r).unknown.count, 0, "the decision did not release the hold")
    await sleep(400)
    assert.equal(driver.calls.length, 1, "a decision dispatched a request")
    assert.equal(agent(r).status, status, "a decision changed the agent's status")
    assert.deepEqual(
      [row().status, row().delivered_at, row().acked_at],
      ["queued", null, null],
      "a decision delivered or acknowledged the input",
    )
    assert.equal((history(r).match(/URGENT-FROM-PEER/g) ?? []).length, 0)
    const after = (r.runtime.snapshot() as any).agents.find((a: any) => a.id === MASTER_ID).interruptions[0]
    assert.equal(after.decision, null, "a decision about an attempt decided the interruption")
    // The interrupted turn's own decision is still the operator's, and works as it did.
    r.runtime.recoverInterruption(MASTER_ID, after.id, "decline")
    // A later explicit input runs, because nothing holds the allowance any more.
    r.runtime.chat("a later input")
    await waitFor(() => driver.calls.length === 2, "the later request")
    await settled(r, "the later turn")
    assert.equal(figures(r).unknown.count, 0)
    const file = disk(r)
    assert.equal(file.ledger.version, 2)
    assert.equal(file.ledger.receipts.length, 1)
  },
)

test(
  "a kept unknown attempt keeps the fence in force, and only the final decision lets a capped request out, once the turn itself is decided",
  SAFETY,
  async (t) => {
    const driver = new Phased(async function* (request, call) {
      sends(request)
      if (call <= 2) {
        yield { type: "text", delta: "partial" } as StreamEvent
        return // no final event: unknown
      }
      yield* fin()
    })
    const r = openIn(t, project(t), driver)
    r.runtime.chat("first")
    await settled(r, "the first unknown")
    const view = r.runtime.reviewAttempts(principal(r), MASTER_ID) as any
    assert.equal(view.fence.holds, 1)
    // Two holds cannot be made while the first fences the agent, so the second is made by a decision that keeps the first held.
    decide(r, { decision: "keep_unknown", tokens_accepted: false })
    r.runtime.chat("blocked behind the first")
    await settled(r, "the fenced turn")
    assert.equal(driver.calls.length, 1, "a capped request was sent behind a kept unknown attempt")
    assert.equal(figures(r).unknown.count, 1)
    // The final decision lets the next input run, and it runs once.
    decide(r, {
      decision: "charged",
      stated: { input_tokens: 50, output_tokens: 20, cost: null },
      tokens_accepted: true,
    })
    assert.equal(figures(r).unknown.count, 0)
    // The interrupted turn is still the operator's to decide, separately from what the attempt cost.
    const interruption = (r.runtime.snapshot() as any).agents.find((a: any) => a.id === MASTER_ID).interruptions[0]
    r.runtime.recoverInterruption(MASTER_ID, interruption.id, "decline")
    r.runtime.chat("now allowed")
    await waitFor(() => driver.calls.length === 2, "the released request")
    await settled(r, "the released turn")
    assert.equal(driver.calls.length, 2)
  },
)

test(
  "a decision that makes the cost unknown keeps a cost-capped agent out until its price is known, and sends nothing meanwhile",
  SAFETY,
  async (t) => {
    const driver = new Phased(async function* (request) {
      sends(request)
      yield* fin()
    })
    const r = openIn(t, project(t), driver)
    const priv = r.runtime as unknown as {
      reserveAttempt(spec: Record<string, unknown>): string
      endAttempt(id: string, outcome: Record<string, unknown>): void
    }
    agent(r).usage.cost = 0.001
    const id = priv.reserveAttempt({
      agent_id: MASTER_ID,
      turn_id: null,
      purpose: "step",
      retry: 0,
      provider: "fake",
      model: MODEL,
      destination: "d".repeat(32),
      price: null,
      exposure: { input_tokens: 300, output_tokens: 150, cost: null },
    })
    priv.endAttempt(id, { kind: "unknown", counted: null, basis: "none", cause: "error" })
    agent(r).limits.max_cost = 10
    const p = principal(r)
    const open = (r.runtime.reviewAttempts(p, MASTER_ID) as any).attempts[0]
    r.runtime.reconcileAttempt(p, {
      agent_id: MASTER_ID,
      attempt_id: id,
      target: open.target,
      decision: "charged",
      receipt_key: "runner_key_cost_cap",
      stated: { input_tokens: 0, output_tokens: 0, cost: 4 },
      tokens_accepted: false,
    })
    assert.equal(agent(r).usage.cost, null, "a known cost survived a stated amount that cannot be priced")
    assert.equal(figures(r).unknown.count, 0)
    // The hold is gone, and the cost cap now needs a cost that is known: nothing is sent.
    r.runtime.chat("after the decision")
    await settled(r, "the capped turn")
    assert.equal(driver.calls.length, 0, "a cost-capped request went out on a cost that is no longer known")
  },
)
