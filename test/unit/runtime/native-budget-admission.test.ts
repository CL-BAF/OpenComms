/**
 * OC21-A30 P2 · Admission before the next action, and elapsed time counted as it passes.
 *
 * A limit that a step, a tool or a wait has passed admits nothing more: no tool, no further request. A step with a final answer and
 * nothing left to do is kept and ends the turn normally, and the next admission refuses. Elapsed time is added at every boundary
 * (step, tool, wait, interruption) against one cursor on the injected clock, so the end of a turn adds only what is left, a clock
 * that moved backwards adds nothing, and no interval is counted twice. Scripted adapter, injected clock, in-memory settings, one
 * disposable project per case, every wait bounded. The frozen A29 controls stay as they are, and this file adds the cases around them.
 *
 * Known limit, stated here and in the report: a single request that is already running is not preempted. A provider call, or a tool
 * that does not return, can run past a limit and is accounted when it ends. Preventing that needs a hard cap with provider support.
 */
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test, type TestContext } from "node:test"
import { CredentialStore, MemoryBackend } from "../../../src/runtime/credentials.js"
import type { RuntimeEvent } from "../../../src/runtime/model.js"
import { MASTER_ID, NativeRuntime } from "../../../src/runtime/runtime.js"
import { defaultSettings, validSettings, type RuntimeSettings } from "../../../src/runtime/settings.js"
import { ScriptedAdapter, type Reply, type Script } from "./scripted-provider.js"

const MODEL = "scripted-model"
const MARKER = "SAMPLE-TEXT-ONLY-WHEN-A-READ-RUNS"

function settingsWith(
  patch: (s: RuntimeSettings) => void,
  limits: Partial<RuntimeSettings["master"]["limits"]> = {},
  pricing?: unknown,
): RuntimeSettings {
  const s = defaultSettings()
  s.providers = [
    {
      id: "fake",
      kind: "openai-compatible",
      base_url: "http://127.0.0.1:9/v1",
      credential: { source: "none" },
      default_model: MODEL,
      ...(pricing === undefined ? {} : { pricing: pricing as never }),
    },
  ]
  s.master.provider = "fake"
  s.master.model = MODEL
  s.master.limits = { ...s.master.limits, max_steps_per_turn: 4, ...limits }
  patch(s)
  return validSettings(s)
}

interface Rig {
  runtime: NativeRuntime
  adapter: ScriptedAdapter
  events: RuntimeEvent[]
  clock: { now: number; advance(ms: number): void }
  dir: string
}

const opened = new WeakMap<TestContext, NativeRuntime[]>()
function open(t: TestContext, script: (rig: () => Rig) => Script, settings: RuntimeSettings): Rig {
  const root = mkdtempSync(join(tmpdir(), "oc-a30-adm-"))
  const dir = join(root, "project")
  mkdirSync(dir)
  writeFileSync(join(dir, "sample.txt"), MARKER)
  t.after(async () => {
    try {
      for (const runtime of (opened.get(t) ?? []).reverse()) await runtime.close()
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
  const clock = {
    now: 1_800_000_000_000,
    advance(ms: number) {
      this.now += ms
    },
  }
  const holder: { rig?: Rig } = {}
  const adapter = new ScriptedAdapter(script(() => holder.rig!))
  let current = settings
  const runtime = new NativeRuntime({
    projectDir: dir,
    loadSettings: () => current,
    saveSettings: (s) => (current = validSettings(s)),
    credentials: new CredentialStore(new MemoryBackend(), {}),
    adapterFor: () => adapter,
    now: () => clock.now,
  })
  opened.set(t, [...(opened.get(t) ?? []), runtime])
  const events: RuntimeEvent[] = []
  runtime.subscribe((event) => events.push(event))
  runtime.start()
  holder.rig = { runtime, adapter, events, clock, dir }
  return holder.rig
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))
async function waitFor(check: () => boolean, what: string, ms = 5000): Promise<void> {
  const until = Date.now() + ms
  while (!check()) {
    if (Date.now() > until) throw new Error("Timed out waiting for " + what)
    await sleep(10)
  }
}
const over = (rig: Rig) => ["blocked", "idle", "waiting_message"].includes(rig.runtime.agent(MASTER_ID)!.status)
async function settled(rig: Rig, what: string): Promise<void> {
  await waitFor(() => over(rig), what)
  await sleep(120)
}
const agent = (rig: Rig) => rig.runtime.agent(MASTER_ID)!
const count = (rig: Rig, type: string) => rig.events.filter((e) => e.type === type).length
const LIST: Reply = { calls: [{ name: "list_agents", args: {} }] }
const interruptions = (rig: Rig) =>
  (
    rig.runtime.snapshot()["agents"] as Array<{
      id: string
      interruptions?: Array<{
        cause: string
        effect: { provider: string; tools_not_started?: number }
        decision: unknown
      }>
    }>
  ).find((a) => a.id === MASTER_ID)?.interruptions ?? []

/** Every call the assistant asked for has exactly one result after it, so the next request is a valid history. */
function paired(rig: Rig): void {
  const messages = rig.runtime.conversations.messages(MASTER_ID)
  const asked = messages.flatMap((m) => (m.role === "assistant" ? (m.tool_calls ?? []).map((c) => c.id) : []))
  const answered = messages.flatMap((m) => (m.role === "tool" ? [m.tool_call_id] : []))
  assert.deepEqual([...answered].sort(), [...asked].sort(), "every requested call has one result and no extra one")
}

// ---------------------------------------------------------------------------------------------------------------------------
// A step that passed a limit

test("a step that passes the limit with two calls: neither call starts, both are closed as not run, the history stays valid and a budget interruption waits for a decision", async (t) => {
  const rig = open(
    t,
    (r) => (_request, call) => {
      r().clock.advance(1500)
      return call > 3 ? { text: "bounded stop" } : { calls: [LIST.calls![0]!, LIST.calls![0]!] }
    },
    settingsWith(() => undefined, { max_runtime_ms: 1000 }),
  )
  rig.runtime.chat("go")
  await settled(rig, "the limit to end the turn")
  assert.equal(rig.adapter.requests.length, 1)
  assert.equal(count(rig, "tool_call"), 0, "a tool started")
  assert.equal(count(rig, "tool_result"), 0, "a tool result was published")
  assert.equal(agent(rig).usage.tool_calls, 0)
  paired(rig)
  const records = interruptions(rig)
  assert.equal(records.length, 1, "recorded once")
  assert.equal(records[0]!.cause, "budget")
  assert.equal(records[0]!.effect.provider, "settled", "the request that passed the limit had completed")
  assert.equal(records[0]!.effect.tools_not_started, 2)
  assert.equal(records[0]!.decision, null, "an operator decides what happens to it")
  assert.equal(agent(rig).status, "blocked")
})

test("a final answer that passes the limit is kept and the turn ends without blocking, and the next message is refused before any request", async (t) => {
  const rig = open(
    t,
    () => () => ({ text: "The work is finished.", usage: [300, 150] }),
    // 300 input and 150 output tokens at 1 and 5 per million cost 0.00105, over the 0.0005 limit.
    settingsWith(() => undefined, { max_cost: 0.0005 }, { [MODEL]: { input_per_mtok: 1, output_per_mtok: 5 } }),
  )
  rig.runtime.chat("go")
  await settled(rig, "the turn")
  assert.equal(agent(rig).status, "idle", "no further action was asked for, so nothing is refused yet")
  assert.equal(count(rig, "turn_completed"), 1)
  assert.match(JSON.stringify(rig.runtime.transcript(MASTER_ID)), /The work is finished\./)
  assert.ok(agent(rig).usage.cost! > 0.0005, "the overrun is recorded as it was measured")
  rig.runtime.chat("again")
  await settled(rig, "the refusal")
  assert.equal(rig.adapter.requests.length, 1, "no request after the limit")
  assert.equal(agent(rig).status, "blocked")
  assert.match(agent(rig).status_detail ?? "", /cost limit \(0\.0005\)/)
  assert.equal(
    rig.events.filter((e) => e.type === "provider_health" && e.data["ok"] === false).length,
    0,
    "a refusal is not a provider failure",
  )
})

test("the 80% warning is given once however many times the limit is checked", async (t) => {
  const rig = open(
    t,
    () => (_request, call) => (call === 1 ? { ...LIST, usage: [400, 450] } : { text: "done", usage: [1, 1] }),
    settingsWith(() => undefined, { max_tokens: 1000 }),
  )
  rig.runtime.chat("go")
  await settled(rig, "the turn")
  assert.equal(count(rig, "budget_warning"), 1)
})

// ---------------------------------------------------------------------------------------------------------------------------
// A wait for an approval

test("time spent waiting for an approval counts, and a call that was allowed after the limit passed does not run and does not hold the rest of the batch", async (t) => {
  const rig = open(
    t,
    () => (_request, call) =>
      call === 1
        ? {
            calls: [
              { name: "read_file", args: { path: "sample.txt" } },
              { name: "read_file", args: { path: "sample.txt" } },
            ],
          }
        : { text: "bounded stop" },
    settingsWith(
      (s) => {
        s.defaults.permission_profile = "supervised"
      },
      { max_runtime_ms: 1000 },
    ),
  )
  rig.runtime.chat("read the sample twice")
  await waitFor(() => rig.runtime.permissions.pendingRequests().length === 1, "the approval request")
  rig.clock.advance(1500) // the operator takes 1.5 s to answer
  rig.runtime.decidePermission(rig.runtime.permissions.pendingRequests()[0]!.id, "once", {})
  await settled(rig, "the limit to end the turn")
  assert.ok(!JSON.stringify(rig.runtime.transcript(MASTER_ID)).includes(MARKER), "the read ran after the limit passed")
  assert.equal(agent(rig).usage.tool_calls, 0, "no call was counted as started")
  assert.equal(count(rig, "tool_call"), 1, "only the call that was already waiting was announced, the second never was")
  assert.equal(rig.adapter.requests.length, 1, "no further request")
  assert.equal(agent(rig).usage.runtime_ms, 1500, "the wait counted")
  assert.equal(agent(rig).status, "blocked")
  assert.match(agent(rig).status_detail ?? "", /runtime limit \(1000\)/)
  paired(rig)
})

// ---------------------------------------------------------------------------------------------------------------------------
// Elapsed time

test("a turn that is paused mid-request counts what it used once, at the pause, and later quiet time is not counted", async (t) => {
  const rig = open(
    t,
    (r) => () => {
      r().clock.advance(700)
      return { hang: true }
    },
    settingsWith(() => undefined, { max_runtime_ms: 100_000 }),
  )
  rig.runtime.chat("go")
  await waitFor(() => rig.adapter.requests.length === 1, "the request")
  rig.runtime.setPaused("user", MASTER_ID, true) // the master is paused, not stopped
  await waitFor(() => interruptions(rig).length === 1, "the interruption")
  await sleep(150)
  assert.equal(agent(rig).usage.runtime_ms, 700, "700 ms once, not twice")
  rig.clock.advance(5000) // time that passes with no turn open is nobody's runtime
  await sleep(100)
  assert.equal(agent(rig).usage.runtime_ms, 700)
})

test("a clock that moves backwards adds nothing for that interval and never reduces what was consumed", async (t) => {
  const rig = open(
    t,
    (r) => (_request, call) => {
      r().clock.advance(call === 1 ? -5000 : 300)
      return call === 1 ? LIST : { text: "done" }
    },
    settingsWith(() => undefined, { max_runtime_ms: 1000 }),
  )
  rig.runtime.chat("go")
  await settled(rig, "the turn")
  assert.equal(agent(rig).usage.runtime_ms, 300)
  assert.notEqual(agent(rig).status, "blocked")
})

test("time is added in whole milliseconds without losing the parts between steps", async (t) => {
  const rig = open(
    t,
    (r) => (_request, call) => {
      r().clock.advance(0.5)
      return call < 3 ? LIST : { text: "done" }
    },
    settingsWith(() => undefined, { max_runtime_ms: 1000 }),
  )
  rig.runtime.chat("go")
  await settled(rig, "the turn")
  assert.equal(agent(rig).usage.runtime_ms, 1, "1.5 ms accounted as 1 whole millisecond, the half is carried")
})

test("an ordinary turn under every limit is unchanged: its tools run, its answer is delivered and it is not blocked", async (t) => {
  const rig = open(
    t,
    (r) => (_request, call) => {
      r().clock.advance(100)
      return call === 1 ? LIST : { text: "all done" }
    },
    settingsWith(() => undefined, { max_runtime_ms: 1000, max_tokens: 10_000 }),
  )
  rig.runtime.chat("go")
  await settled(rig, "the turn")
  assert.equal(rig.adapter.requests.length, 2)
  assert.equal(count(rig, "tool_call"), 1)
  assert.equal(count(rig, "tool_result"), 1)
  assert.equal(agent(rig).usage.runtime_ms, 200)
  assert.equal(agent(rig).status, "idle")
  assert.deepEqual(interruptions(rig), [])
})
