/**
 * OC21-A30 P5-S1B · B2: the decision about an unknown attempt through the REAL authenticated local console.
 *
 * Every console here is an in-process, disposable one on an owned loopback port with an owned configuration folder and an owned
 * project, started through the same fixture the console stop tests use. The native runtime is the console's own, opened through the
 * existing test-only `lifecycle.runtimeHost` seam with inert settings, a memory credential store, a private ephemeral FakeProvider as
 * the only configured destination and an adapter that sends nothing and counts every call it is asked for. After every test the
 * origin must have received nothing and the adapter must have been asked for nothing, on every owner that was activated. Nothing is a
 * live console, host, provider or credential. Every held request is released in the teardown, before the console is closed.
 *
 * Proved here: the decision is reachable only through the console's authenticated request, per request and bound to this server, this
 * selection, this project and this open runtime. A direct server, TUI, desktop or standalone call, raw arguments and a component
 * label carry no authority. A switch away and back (same names, same project) needs a fresh review. A response that was lost is
 * recovered by an exact replay or by a fresh authorized lookup, and the durable receipt is the audit. A passive read shows the receipt
 * and nothing that could decide.
 */
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs"
import { request as httpRequest } from "node:http"
import { join } from "node:path"
import { after, afterEach, before, beforeEach, test, type TestContext } from "node:test"
import { dispatchBridgeCommand } from "../../../src/orchestrator/bridge.js"
import { CredentialStore, MemoryBackend } from "../../../src/runtime/credentials.js"
import type { RuntimeHost } from "../../../src/runtime/host.js"
import { handleRuntimeCommand } from "../../../src/runtime/operations.js"
import type { ProviderAdapter, StreamEvent } from "../../../src/runtime/providers/types.js"
import { MASTER_ID, NativeRuntime, type RuntimeDeps } from "../../../src/runtime/runtime.js"
import { defaultSettings, validSettings } from "../../../src/runtime/settings.js"
import { openConsole, sandbox, sleep, until } from "../core/console-lifecycle-fixture.js"
import { FakeProvider } from "./fake-provider.js"

const SAFETY = { timeout: 30_000 }

/** An adapter that can send nothing: every call it is asked for is counted, and a send is refused. */
class InertAdapter implements ProviderAdapter {
  readonly kind = "inert"
  readonly reportsPhases = true
  readonly asked = { stream: 0, models: 0 }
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
    this.asked.models++
    return []
  }
  stream(): AsyncIterable<StreamEvent> {
    this.asked.stream++
    throw new Error("an inert adapter was asked to send")
  }
}
let origin: FakeProvider
const inert = new InertAdapter()
before(async () => {
  origin = await new FakeProvider().start()
})
beforeEach(() => {
  inert.asked.stream = 0
  inert.asked.models = 0
})
afterEach(() => {
  assert.equal(origin.requests.length, 0, "a request reached the owned origin: a transport seam was bypassed")
  assert.deepEqual(inert.asked, { stream: 0, models: 0 }, "the inert adapter was asked to do something")
})
after(async () => {
  await origin.stop()
})

function settings() {
  const s = defaultSettings()
  s.providers = [
    {
      id: "fake",
      kind: "openai-compatible",
      base_url: origin.base,
      credential: { source: "none" },
      default_model: "scripted-model",
    },
  ]
  s.master.provider = "fake"
  s.master.model = "scripted-model"
  return validSettings(s)
}
const PRICE = { input_per_mtok: 1, output_per_mtok: 5 }
const quantity = (input: number, output: number, cost: number | null) => ({
  input_tokens: input,
  output_tokens: output,
  cost,
})

interface Priv {
  reserveAttempt(spec: Record<string, unknown>): string
  endAttempt(id: string, outcome: Record<string, unknown>): void
  recordModel(entry: Record<string, unknown>): void
  ledger: { revision: number; receipts?: unknown[]; records: Array<{ id: string; state: string }> }
}
const priv = (runtime: NativeRuntime) => runtime as unknown as Priv

/** An attempt that ended unknown, with its counted use already in the agent and the model totals, as a real turn leaves it. */
function unknownAttempt(runtime: NativeRuntime): string {
  const id = priv(runtime).reserveAttempt({
    agent_id: MASTER_ID,
    turn_id: null,
    purpose: "step",
    retry: 0,
    provider: "fake",
    model: "scripted-model",
    destination: "d".repeat(32),
    price: PRICE,
    exposure: quantity(300, 150, 0.00105),
  })
  const agent = runtime.agent(MASTER_ID)!
  agent.usage.input_tokens += 300
  agent.usage.output_tokens += 150
  agent.usage.cost = (agent.usage.cost ?? 0) + 0.00105
  priv(runtime).recordModel({ provider: "fake", model: "scripted-model", price: PRICE, input: 300, output: 150 })
  priv(runtime).endAttempt(id, {
    kind: "unknown",
    counted: quantity(300, 150, 0.00105),
    basis: "partial",
    cause: "stream",
  })
  return id
}

type Console = Awaited<ReturnType<typeof openConsole>>
async function rig(t: TestContext) {
  const box = sandbox(t)
  let host!: RuntimeHost
  const c = await openConsole(t, box, {
    stepMs: 5000,
    settleMs: 3000,
    runtimeHost: (h) => {
      host = h
      // The seam the console tests already use hands over the real host. Inert dependencies are put on it before anything opens.
      ;(h as unknown as { options: { deps?: Partial<RuntimeDeps> } }).options.deps = {
        loadSettings: () => settings(),
        saveSettings: (next) => next,
        credentials: new CredentialStore(new MemoryBackend(), {}),
        adapterFor: () => inert,
      }
    },
  })
  const runtime = host.get() // the explicit activation of the selected project, as the console's start does
  const id = unknownAttempt(runtime)
  const other = unknownAttempt(runtime)
  runtime.flush()
  return { box, c, host, runtime, id, other, dir: box.first }
}
const statePath = (dir: string) => join(dir, ".opencomms", "runtime", "state.json")
const disk = (dir: string) => JSON.parse(readFileSync(statePath(dir), "utf8")) as Record<string, any>
const bytes = (dir: string) => readFileSync(statePath(dir))
const epochOf = async (c: Console) => (await c.identity()).epoch
let keys = 0
const nextKey = () => `console_key_${String(++keys).padStart(8, "0")}`

/** Both actions always name the selection they were read in. A request that omits it is its own test. */
const review = async (c: Console, over: Record<string, unknown> = {}, epoch?: string) =>
  c.post(
    "/api/runtime/agents",
    { action: "review_attempt", agent_id: MASTER_ID, ...over },
    { "X-OpenComms-Project": epoch ?? (await epochOf(c)) },
  )
const reconcile = async (c: Console, body: Record<string, unknown>, epoch?: string) =>
  c.post(
    "/api/runtime/agents",
    { action: "reconcile", agent_id: MASTER_ID, tokens_accepted: false, ...body },
    { "X-OpenComms-Project": epoch ?? (await epochOf(c)) },
  )
async function targetFor(c: Console, id: string, epoch?: string): Promise<string> {
  const reply = await review(c, { attempt_id: id }, epoch)
  assert.equal(reply.status, 200, JSON.stringify(reply.body))
  const found = reply.body.data.attempts.find((a: any) => a.id === id)
  assert.ok(found?.target, "no target was handed out")
  return found.target
}
const charged = (id: string, target: string, key = nextKey()) => ({
  attempt_id: id,
  target,
  decision: "charged",
  receipt_key: key,
  stated: quantity(500, 200, null),
})

// ---------------------------------------------------------------------------------------------------------------------------

test(
  "a real authenticated POST reviews and decides once, a lost reply is recovered by replay and by a fresh lookup, and the receipt is the audit",
  SAFETY,
  async (t) => {
    const { c, runtime, id, dir } = await rig(t)
    const agent = runtime.agent(MASTER_ID)!
    const target = await targetFor(c, id)
    const request = charged(id, target)
    const first = await reconcile(c, request)
    assert.equal(first.status, 200, JSON.stringify(first.body))
    const receipt = first.body.data.receipt
    assert.match(receipt.id, /^rcp_[0-9a-f]{32}$/)
    assert.deepEqual([receipt.replayed, receipt.applied_now, receipt.applied_to_usage], [false, true, true])
    assert.deepEqual([agent.usage.input_tokens, agent.usage.output_tokens], [800, 350])
    // The reply was lost: the same request again is an exact replay and changes nothing.
    const again = await reconcile(c, request)
    assert.equal(again.status, 200)
    assert.deepEqual(
      [again.body.data.receipt.id, again.body.data.receipt.replayed, again.body.data.receipt.applied_now],
      [receipt.id, true, false],
    )
    assert.match(again.body.message, /already recorded/)
    // A fresh authorized lookup finds the committed receipt by its identity and performs nothing.
    const lookup = await review(c, { receipt_id: receipt.id })
    assert.equal(lookup.status, 200)
    assert.deepEqual(
      [lookup.body.data.attempts[0].id, lookup.body.data.attempts[0].state, lookup.body.data.attempts[0].target],
      [id, "resolved", null],
    )
    assert.equal(lookup.body.data.receipts[0].id, receipt.id)
    const byAttempt = await review(c, { attempt_id: id })
    assert.equal(byAttempt.body.data.receipts[0].id, receipt.id)
    assert.equal(agent.usage.input_tokens, 800, "a lookup or a replay changed the usage")
    // It is durable, once, and the file names no key, target, server, selection or path.
    runtime.flush()
    const file = readFileSync(statePath(dir), "utf8")
    assert.equal(disk(dir).ledger.version, 2)
    assert.equal(disk(dir).ledger.receipts.length, 1)
    assert.equal(disk(dir).agents[0].usage.input_tokens, 800)
    const caps = (await c.get("/api/capabilities")).body.data
    for (const secret of [request.receipt_key, target, caps.instance_id, await epochOf(c), c.handle.token])
      assert.equal(file.includes(secret), false, "a request value reached the saved state")
    assert.equal(JSON.stringify(disk(dir).ledger).includes(dir), false, "a path reached the ledger")
  },
)

test(
  "without the console's authentication nothing is reviewed or decided, and raw arguments and labels carry no authority",
  SAFETY,
  async (t) => {
    const { c, host, id, dir, runtime } = await rig(t)
    const target = await targetFor(c, id)
    const before = bytes(dir)
    const body = JSON.stringify({ action: "reconcile", agent_id: MASTER_ID, ...charged(id, target) })
    for (const headers of [{}, { Authorization: "Bearer not-the-console-key" }, { Authorization: "Bearer " }] as Array<
      Record<string, string>
    >) {
      const reply = await fetch(c.base + "/api/runtime/agents", {
        method: "POST",
        headers: { "Content-Type": "application/json", ...headers },
        body,
        signal: AbortSignal.timeout(5000),
      })
      assert.ok([401, 403].includes(reply.status), `an unauthenticated request got ${reply.status}`)
    }
    assert.ok(before.equals(bytes(dir)))
    assert.equal(priv(runtime).ledger.receipts, undefined)
    // The same operations reached without the console's request: the shared deps (TUI and desktop), deps from deps, a standalone host,
    // and arguments or labels that claim authority.
    const claims = {
      principal: { scope: { server: "x", epoch: "y", project: dir }, live: true },
      operator: true,
      actor: "user",
      role: "owner",
      component: "gui",
      scope: { server: "x", epoch: "y", project: dir },
      authenticated: true,
    }
    const asked = { action: "reconcile", agent_id: MASTER_ID, ...charged(id, target), ...claims }
    const shared = c.handle.bridgeDeps()!
    const viaCore = shared.getCoreDeps?.()
    const results = [
      await shared.runtime!("runtime_agent", asked),
      await shared.runtime!("runtime_agent", { ...asked, action: "review_attempt" }),
      await viaCore!.runtime!("runtime_agent", asked),
      await handleRuntimeCommand(host, "runtime_agent", asked),
      await handleRuntimeCommand(host, "runtime_agent", { ...asked, action: "review_attempt" }),
      await dispatchBridgeCommand(shared, { id: "r1", cmd: "runtime_agent", args: asked }, "gui"),
      await dispatchBridgeCommand(shared, { id: "r2", cmd: "runtime_agent", args: asked }, "tui"),
      await dispatchBridgeCommand(shared, { id: "r3", cmd: "runtime_agent", args: asked }, "desktop"),
    ]
    for (const result of results) {
      assert.equal(result.ok, false)
      assert.equal(result.code, "permission_denied", JSON.stringify(result))
    }
    assert.ok(before.equals(bytes(dir)), "an unauthorized call changed the file")
    assert.equal(priv(runtime).ledger.receipts, undefined)
    assert.equal(runtime.agent(MASTER_ID)!.usage.input_tokens, 600)
    // The same shared deps still do every ordinary thing they did.
    const state = await shared.runtime!("runtime_state", {})
    assert.equal(state.ok, true)
    // A decision made by the console after all of that still works, so nothing above spent or consumed it.
    const done = await reconcile(c, charged(id, target))
    assert.equal(done.status, 200, JSON.stringify(done.body))
  },
)

test("no module but the console mints the authority, and no worker tool, MCP surface, script or CLI can name the actions", () => {
  const read = (path: string) => readFileSync(path, "utf8")
  const walk = (dir: string): string[] =>
    readdirSync(dir).flatMap((name) => {
      const full = join(dir, name)
      return statSync(full).isDirectory() ? walk(full) : full.endsWith(".ts") ? [full] : []
    })
  const files = walk(join(process.cwd(), "src"))
  const normal = (path: string) => path.replace(/\\/g, "/").replace(/^.*\/src\//, "src/")
  const mints = files
    .filter((f) => /mintOperatorPrincipal\s*\(/.test(read(f)))
    .map(normal)
    .sort()
  assert.deepEqual(
    mints,
    ["src/gui/server.ts", "src/runtime/runtime.ts"],
    "an unexpected module can mint the authority",
  )
  const names = files
    .filter((f) => /review_attempt|reconcileAttempt|reviewAttempts/.test(read(f)))
    .map(normal)
    .sort()
  assert.deepEqual(
    names,
    ["src/gui/server.ts", "src/runtime/operations.ts", "src/runtime/runtime.ts"],
    "an unexpected module names the actions",
  )
  for (const surface of ["src/runtime/agent-tools.ts", "src/runtime/agent.ts", "src/runtime/tool-policy.ts"]) {
    const text = read(join(process.cwd(), surface))
    assert.equal(/reconcile|review_attempt|OperatorPrincipal/.test(text), false, `${surface} can reach the decision`)
  }
})

test(
  "a passive read shows the receipt and the figures and nothing that could decide, writes nothing, and an inactive owner refuses",
  SAFETY,
  async (t) => {
    const { c, host, id, dir, runtime } = await rig(t)
    const target = await targetFor(c, id)
    const decided = await reconcile(c, charged(id, target))
    assert.equal(decided.status, 200)
    const receipt = decided.body.data.receipt
    runtime.flush()
    await host.close() // the owner is gone: nothing is open, and nothing will be opened by anything below
    assert.equal(host.open, null)
    const written = bytes(dir)
    const state = await c.get("/api/runtime")
    assert.equal(state.status, 200)
    const view = state.body.data
    assert.equal(view.active, false)
    assert.equal(view.budget.ledger.version, 2)
    assert.equal(view.budget.ledger.figures.resolved.count, 1)
    assert.equal(view.budget.ledger.figures.applied.input_tokens, 200)
    assert.equal(view.budget.ledger.receipts.kept, 1)
    assert.equal(view.budget.ledger.receipts.recent[0].id, receipt.id)
    const text = JSON.stringify(view)
    assert.equal(/tgt_[0-9a-f]{48}/.test(text), false, "a passive read carries a target")
    assert.equal(text.includes('"scope"'), false)
    assert.equal(text.includes(c.handle.token), false)
    // Neither action works on an inactive owner, and neither opens or activates one.
    const refused = [await review(c, { attempt_id: id }), await reconcile(c, charged(id, target))]
    for (const reply of refused) {
      assert.equal(reply.body.ok, false)
      assert.match(reply.body.message, /not active|Activate/i)
    }
    assert.equal(host.open, null, "a refused decision opened the runtime")
    assert.ok(written.equals(bytes(dir)), "a passive read or a refusal wrote")
  },
)

test(
  "a switch away and back needs a fresh review: the same names and path are another selection and another owner",
  SAFETY,
  async (t) => {
    const { c, box, host, runtime, id, dir } = await rig(t)
    const e1 = await epochOf(c)
    const target1 = await targetFor(c, id, e1)
    // Away: the other project is selected and nothing is opened for it.
    const away = await c.post("/api/workspace", { path: box.second }, { "X-OpenComms-Project": e1 })
    assert.equal(away.status, 200, JSON.stringify(away.body))
    const e2 = await epochOf(c)
    assert.notEqual(e2, e1)
    // The old selection's header is refused before anything runs, and so is an omitted one now that the selection changed.
    const stale = await reconcile(c, charged(id, target1), e1)
    assert.equal(stale.status, 409)
    assert.equal(stale.body.code, "temporarily_unavailable")
    const omitted = await c.post("/api/runtime/agents", {
      action: "reconcile",
      agent_id: MASTER_ID,
      tokens_accepted: false,
      ...charged(id, target1),
    })
    assert.equal(omitted.status, 409)
    // The matched header reaches the other project, which has no open owner.
    const there = await review(c, { attempt_id: id }, e2)
    assert.equal(there.body.ok, false)
    assert.equal(host.open, null)
    await until(() => existsSync(statePath(dir)), "the first project's state")
    const afterAway = bytes(dir)
    // Back: the same project and the same names, but a new selection.
    const back = await c.post("/api/workspace", { path: box.first }, { "X-OpenComms-Project": e2 })
    assert.equal(back.status, 200, JSON.stringify(back.body))
    const e3 = await epochOf(c)
    assert.deepEqual(new Set([e1, e2, e3]).size, 3, "an epoch repeated")
    // The selection alone opens nothing. The explicit activation opens a NEW owner for the same project.
    const inactive = await reconcile(c, charged(id, target1), e3)
    assert.equal(inactive.body.ok, false)
    assert.ok(afterAway.equals(bytes(dir)))
    const reopened = host.get()
    assert.notEqual(reopened, runtime)
    // The old target names an owner and a selection that no longer exist, even though the agent, attempt and project are the same.
    const old = await reconcile(c, charged(id, target1), e3)
    assert.equal(old.body.ok, false)
    assert.match(old.body.message, /no longer current/)
    assert.equal(reopened.agent(MASTER_ID)!.usage.input_tokens, 600)
    const stale3 = await reconcile(c, charged(id, target1), e1)
    assert.equal(stale3.status, 409)
    // A fresh review hands out a new target, and the decision is made once.
    const target3 = await targetFor(c, id, e3)
    assert.notEqual(target3, target1)
    const done = await reconcile(c, charged(id, target3), e3)
    assert.equal(done.status, 200, JSON.stringify(done.body))
    assert.equal(reopened.agent(MASTER_ID)!.usage.input_tokens, 800)
    // The first target is still refused after the decision.
    const reused = await reconcile(c, charged(id, target1), e3)
    assert.equal(reused.body.ok, false)
    assert.equal(reopened.agent(MASTER_ID)!.usage.input_tokens, 800)
  },
)

test("a stop that is in progress refuses a decision whose body arrives late, and writes nothing", SAFETY, async (t) => {
  const { c, box, id, dir, runtime } = await rig(t)
  const epoch = await epochOf(c)
  const target = await targetFor(c, id, epoch)
  const before = bytes(dir)
  const held = c.hold(
    "/api/runtime/agents",
    { action: "reconcile", agent_id: MASTER_ID, tokens_accepted: false, ...charged(id, target) },
    { "X-OpenComms-Project": epoch },
  )
  // Released in the teardown BEFORE the console closes, whatever the assertions below do.
  box.cleanup(() => held.release())
  await sleep(100)
  const stopped = await c.stop({}, "stop-with-held-decision")
  assert.equal(stopped.status, 409)
  assert.equal(stopped.body.code, "unsettled")
  held.release()
  const late = await held.reply
  assert.equal(late.status, 503, late.body)
  assert.ok(before.equals(bytes(dir)), "a decision made after the fence was written")
  assert.equal(priv(runtime).ledger.receipts, undefined)
  assert.equal(runtime.agent(MASTER_ID)!.usage.input_tokens, 600)
  // Once the console is stopping, a new review or decision is refused outright, and a passive read still answers.
  const refused = await review(c, { attempt_id: id }, epoch)
  assert.equal(refused.status, 503)
  assert.equal((await c.get("/api/runtime")).status, 200)
})

test(
  "an emergency stop of the project's agents does not prevent a decision, and the decision starts, queues and wakes nothing",
  SAFETY,
  async (t) => {
    const { c, runtime, id } = await rig(t)
    const target = await targetFor(c, id)
    runtime.emergencyStop()
    // An active, stopped runtime can still be reviewed, and nothing is activated by it.
    const seen = await review(c, { attempt_id: id })
    assert.equal(seen.status, 200, JSON.stringify(seen.body))
    assert.match(seen.body.data.attempts[0].target, /^tgt_/)
    const status = runtime.agent(MASTER_ID)!.status
    const history = JSON.stringify(runtime.conversations.messages(MASTER_ID))
    const reply = await reconcile(c, { ...charged(id, target) })
    assert.equal(reply.status, 200, JSON.stringify(reply.body))
    assert.equal(runtime.agent(MASTER_ID)!.status, status, "a decision changed the agent's status")
    assert.equal(JSON.stringify(runtime.conversations.messages(MASTER_ID)), history)
    assert.equal(runtime.agent(MASTER_ID)!.usage.input_tokens, 800)
  },
)

test(
  "a displaced owner is refused before any write has told it so: no live target, no replayed success, no decision, and its successor is untouched",
  SAFETY,
  async (t) => {
    const { c, box, id, other, dir, runtime } = await rig(t)
    const target = await targetFor(c, id)
    const original = charged(id, target)
    const decided = await reconcile(c, original)
    assert.equal(decided.status, 200, JSON.stringify(decided.body))
    const spare = await targetFor(c, other)
    runtime.flush()
    // A real second owner takes the project over (a stale lock of a dead process). The old runtime has NOT written since, so nothing
    // has told it that it lost the lease, and the host still holds it as the open runtime: only the lease says who owns the project.
    const pid = spawnSync(process.execPath, ["-e", "0"]).pid
    assert.ok(pid)
    writeFileSync(
      join(dir, ".opencomms", "runtime", "runtime.lock"),
      JSON.stringify({ pid, nonce: "stale-owner", at: 1 }),
    )
    const successor = new NativeRuntime({
      projectDir: dir,
      loadSettings: () => settings(),
      saveSettings: (next) => next,
      credentials: new CredentialStore(new MemoryBackend(), {}),
      adapterFor: () => inert,
    })
    box.cleanup(() => successor.close().catch(() => undefined))
    const successorBytes = bytes(dir)
    const usage = runtime.agent(MASTER_ID)!.usage.input_tokens
    const held = [
      // A review must not hand out a live target, by attempt or by receipt, and a replay must not report a success.
      await review(c, { attempt_id: other }),
      await review(c),
      await review(c, { receipt_id: decided.body.data.receipt.id }),
      await reconcile(c, original), // the exact replay of a decision that did commit
      await reconcile(c, { attempt_id: other, target: spare, decision: "keep_unknown", receipt_key: nextKey() }),
    ]
    for (const reply of held) {
      assert.equal(reply.body.ok, false, JSON.stringify(reply.body))
      assert.match(reply.body.message, /no longer owns the project/, "the refusal is not the ownership one")
      assert.equal(JSON.stringify(reply.body).includes("tgt_"), false, "a displaced owner handed out a target")
      assert.equal(reply.body.data?.receipt, undefined, "a displaced owner reported a receipt")
    }
    assert.ok(successorBytes.equals(bytes(dir)), "a displaced owner wrote over its successor")
    assert.equal(runtime.agent(MASTER_ID)!.usage.input_tokens, usage, "the displaced owner changed its usage")
    assert.equal(priv(runtime).ledger.records.find((r) => r.id === other)!.state, "unknown")
  },
)

test(
  "both actions need the actual matching selection header even in the first epoch, and a refusal discloses and writes nothing",
  SAFETY,
  async (t) => {
    const { c, id, dir, runtime } = await rig(t)
    const epoch = await epochOf(c)
    const target = await targetFor(c, id, epoch)
    const before = bytes(dir)
    const body = (action: string) =>
      action === "review_attempt"
        ? { action, agent_id: MASTER_ID, attempt_id: id }
        : { action, agent_id: MASTER_ID, tokens_accepted: false, ...charged(id, target) }
    for (const action of ["review_attempt", "reconcile"]) {
      // Omitted: nothing in the first epoch needs it, but these two do.
      const omitted = await c.post("/api/runtime/agents", body(action), {})
      assert.equal(omitted.status, 409, action)
      assert.equal(omitted.body.code, "temporarily_unavailable")
      assert.equal(omitted.body.data, undefined, "a refusal disclosed something")
      assert.equal(JSON.stringify(omitted.body).includes("tgt_"), false)
      // Stale, and another request's value.
      for (const header of ["stale-epoch", "00000000-0000-4000-8000-000000000000", ""]) {
        const stale = await c.post("/api/runtime/agents", body(action), { "X-OpenComms-Project": header })
        assert.equal(stale.status, 409, `${action} with ${JSON.stringify(header)}`)
        assert.equal(stale.body.data, undefined)
      }
    }
    assert.ok(before.equals(bytes(dir)), "a refused request wrote")
    assert.equal(runtime.agent(MASTER_ID)!.usage.input_tokens, 600)
    assert.equal(priv(runtime).ledger.receipts, undefined)
    // The exact match works, in the same epoch, and only then.
    assert.equal(
      (await c.post("/api/runtime/agents", body("review_attempt"), { "X-OpenComms-Project": epoch })).status,
      200,
    )
    assert.equal((await c.post("/api/runtime/agents", body("reconcile"), { "X-OpenComms-Project": epoch })).status, 200)
    // Older callers keep working: a read and a same-project selection need no header in the first epoch.
    assert.equal((await c.get("/api/runtime")).status, 200)
    assert.equal((await c.post("/api/workspace", { path: dir })).status, 200)
  },
)

test(
  "a reply that is never read: a fresh inspection by the known attempt after a real owner replacement finds the one durable effect, and the old target does not replay",
  SAFETY,
  async (t) => {
    const { c, host, runtime, id, dir } = await rig(t)
    const epoch = await epochOf(c)
    const target = await targetFor(c, id, epoch)
    const text = JSON.stringify({
      action: "reconcile",
      agent_id: MASTER_ID,
      tokens_accepted: false,
      ...charged(id, target),
    })
    // SIMULATION, stated: the client's socket is destroyed after the server has committed, so the reply is never read. The result and
    // the receipt id are not looked at anywhere below. A real mid-flight drop would race the commit, so it is not used.
    await new Promise<void>((resolve, reject) => {
      const req = httpRequest(
        c.base + "/api/runtime/agents",
        {
          method: "POST",
          headers: c.headers({ "X-OpenComms-Project": epoch, "Content-Length": String(Buffer.byteLength(text)) }),
        },
        (res) => res.destroy(),
      )
      req.on("error", () => undefined)
      req.end(text)
      until(() => (priv(runtime).ledger.receipts?.length ?? 0) === 1, "the commit").then(() => {
        req.destroy()
        resolve()
      }, reject)
    })
    // A real owner replacement: the runtime is closed and the project is opened again by a new one.
    runtime.flush()
    await host.close()
    const replacement = host.get()
    assert.notEqual(replacement, runtime)
    assert.equal(replacement.agent(MASTER_ID)!.usage.input_tokens, 800, "the committed effect was not durable")
    // The operator knows only the attempt id. A fresh authorized inspection finds the outcome, with nothing to decide again.
    const found = await review(c, { attempt_id: id })
    assert.equal(found.status, 200, JSON.stringify(found.body))
    const attempt = found.body.data.attempts[0]
    assert.deepEqual([attempt.id, attempt.state, attempt.target], [id, "resolved", null])
    assert.equal(found.body.data.receipts.length, 1)
    assert.deepEqual(
      [found.body.data.receipts[0].decision, found.body.data.receipts[0].applied_to_usage],
      ["charged", true],
    )
    // The original request is not replayed on the stale target, and nothing is applied a second time.
    const again = await c.post("/api/runtime/agents", JSON.parse(text), { "X-OpenComms-Project": epoch })
    assert.equal(again.body.ok, false)
    assert.match(again.body.message, /no longer current/)
    assert.equal(again.body.data?.receipt, undefined)
    assert.equal(replacement.agent(MASTER_ID)!.usage.input_tokens, 800)
    replacement.flush()
    assert.equal(disk(dir).ledger.receipts.length, 1)
    assert.equal(disk(dir).agents[0].usage.input_tokens, 800)
  },
)

test(
  "input is bounded before it is compared: oversize and multi-byte values are refused and nothing changes",
  SAFETY,
  async (t) => {
    const { c, id, dir, runtime } = await rig(t)
    const target = await targetFor(c, id)
    const before = bytes(dir)
    for (const over of [
      { target: "tgt_" + "é".repeat(48) },
      { target: "tgt_" + "é".repeat(24) },
      { target: "x".repeat(10_000) },
      { receipt_key: "ключ-ключ-ключ" },
      { receipt_key: "k".repeat(65) },
      { attempt_id: "att_" + "é".repeat(32) },
      { stated: { input_tokens: 1, output_tokens: 1, cost: null, extra: "x" } },
      { tokens_accepted: "yes" },
    ]) {
      const reply = await reconcile(c, { ...charged(id, target), ...over })
      assert.equal(reply.body.ok, false, JSON.stringify(over))
    }
    assert.ok(before.equals(bytes(dir)))
    assert.equal(runtime.agent(MASTER_ID)!.usage.input_tokens, 600)
    assert.equal((await reconcile(c, charged(id, target))).status, 200)
  },
)
