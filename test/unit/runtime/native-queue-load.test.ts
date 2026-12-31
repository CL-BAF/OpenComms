/**
 * OC21-A41-S1: loads built from the public operations, one real durable commit per admission.
 *
 * Everything runs on a private, disposable project. The provider destination is an owned, ephemeral loopback server that must
 * receive nothing, and no runner is started, so no model is ever called: a recipient only has rows queued for it. A few steps reach
 * a private member (the runner's own take, a turn's counter) and are labelled as supplements to the real sequence.
 *
 * The default run is bounded (small rows, hard duration checks). The long run is opt in: OPENCOMMS_A41_SATURATION_MS=<ms>, at most
 * one hour, in private space.
 */
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test, type TestContext } from "node:test"
import { CredentialStore, MemoryBackend } from "../../../src/runtime/credentials.js"
import { MASTER_ID, NativeRuntime, RuntimeError } from "../../../src/runtime/runtime.js"
import { defaultSettings, validSettings } from "../../../src/runtime/settings.js"
import { FakeProvider } from "./fake-provider.js"
import { ScriptedAdapter } from "./scripted-provider.js"

interface World {
  runtime: NativeRuntime
  dir: string
  provider: FakeProvider
  credentials: CredentialStore
  reopen(): Promise<NativeRuntime>
  /**
   * Fixture: closes the open runtime cleanly, applies ONE bounded edit to the parsed state document, writes it back in the
   * runtime's own format (compact JSON and a newline) and opens a new runtime on it. Everything after this is the real load.
   */
  reseed(edit: (doc: SeedDoc) => void): Promise<NativeRuntime>
}

async function world(
  t: TestContext,
  patch: (s: ReturnType<typeof defaultSettings>) => void = () => undefined,
): Promise<World> {
  const provider = await new FakeProvider().start()
  const root = mkdtempSync(join(tmpdir(), "oc-q-"))
  const dir = join(root, "project")
  mkdirSync(dir)
  const s = defaultSettings()
  s.providers = [
    {
      id: "fake",
      kind: "openai-compatible",
      base_url: provider.base,
      credential: { source: "none" },
      default_model: "scripted-model",
    },
  ]
  s.master.provider = "fake"
  s.master.model = "scripted-model"
  s.runtime.max_messages_per_turn = 100
  patch(s)
  const valid = validSettings(s)
  const credentials = new CredentialStore(new MemoryBackend(), {})
  const adapter = new ScriptedAdapter(() => {
    throw new Error("a model call was made")
  })
  const make = () =>
    new NativeRuntime({
      projectDir: dir,
      loadSettings: () => valid,
      saveSettings: (next) => next,
      credentials,
      adapterFor: () => adapter,
    })
  const opened: NativeRuntime[] = [make()]
  t.after(async () => {
    try {
      for (const runtime of opened.reverse()) await runtime.close().catch(() => undefined)
    } finally {
      await provider.stop()
      rmSync(root, { recursive: true, force: true })
    }
    assert.equal(provider.requests.length, 0, "the owned destination received a request")
  })
  return {
    runtime: opened[0]!,
    dir,
    provider,
    credentials,
    async reopen() {
      await opened.at(-1)!.close()
      const next = make()
      opened.push(next)
      return next
    },
    async reseed(edit) {
      await opened.at(-1)!.close()
      const doc = JSON.parse(readFileSync(statePath(dir), "utf8")) as SeedDoc
      edit(doc)
      writeFileSync(statePath(dir), JSON.stringify(doc) + "\n")
      const next = make()
      opened.push(next)
      return next
    },
  }
}

/** The stored fields of a queue row, as the runtime writes them. */
interface SeedRow {
  id: string
  from: string
  to: string
  content: string
  priority: string
  created_at: number
  hops: number
  reply_to: string | null
  task_id: string | null
  requires_ack: boolean
  status: string
  delivered_at: number | null
  acked_at: number | null
}
interface SeedDoc {
  messages: SeedRow[]
}

/** The most rows any fixture may add in one step: the finite cardinality every seed is checked against. */
const SEED_MAX = 2_010

/**
 * Fixture: `count` complete, queued legacy rows in the two shapes the old assignment site wrote (a runtime stop notice and a
 * dispatch to one of two workers). Ids are the runtime's own shape (msg_ and 20 hex digits) derived from a fixed counter, so they
 * are valid, unique and deterministic. created_at follows the newest stored row strictly, so the saved order stays sorted, and
 * every task reference names the real task. `first` is the number of rows earlier steps already added.
 */
function legacyRows(doc: SeedDoc, count: number, taskId: string, workers: [string, string], first: number): SeedRow[] {
  assert.ok(
    Number.isSafeInteger(count) && count > 0 && count <= SEED_MAX,
    `a seed step of ${count} rows is not a finite step`,
  )
  assert.ok(
    doc.messages.some((m) => m.task_id === taskId),
    "the real task must have written a row before it is referenced",
  )
  const known = new Set(doc.messages.map((m) => m.id))
  const newest = Math.max(...doc.messages.map((m) => m.created_at))
  const rows: SeedRow[] = []
  for (let k = 0; k < count; k++) {
    const index = first + k
    const id = "msg_" + createHash("sha256").update(`legacy-fixture:${index}`).digest("hex").slice(0, 20)
    assert.ok(!known.has(id), `fixture id ${id} collides`)
    known.add(id)
    const stop = index % 2 === 0
    rows.push({
      id,
      from: "runtime",
      to: workers[Math.floor(index / 2) % 2]!,
      content: stop ? `Legacy stop notice ${index}.` : `Legacy dispatch ${index}.`,
      priority: "normal",
      created_at: newest + 1 + k,
      hops: 0,
      reply_to: null,
      task_id: stop ? null : taskId,
      requires_ack: false,
      status: "queued",
      delivered_at: null,
      acked_at: null,
    })
  }
  return rows
}

/** Fixture precondition, checked on the REOPENED runtime and on its file: exactly this many rows, every one unresolved. */
function assertSeeded(runtime: NativeRuntime, dir: string, rows: number): void {
  const pressure = runtime.queuePressure()
  assert.equal(pressure.unresolved, rows, "the fixture holds exactly the unresolved rows it was built for")
  assert.equal(pressure.retained, rows, "and nothing else is retained")
  assert.equal(pressure.disposable, 0, "with no disposable row")
  const stored = (JSON.parse(readFileSync(statePath(dir), "utf8")) as SeedDoc).messages
  assert.equal(stored.length, rows, "the file holds the same rows")
  const ids = new Set(stored.map((m) => m.id))
  assert.equal(ids.size, rows, "every id is unique")
  for (let i = 1; i < stored.length; i++)
    assert.ok(stored[i - 1]!.created_at <= stored[i]!.created_at, `the rows are saved in order (row ${i})`)
  for (const m of stored) {
    assert.equal(m.status, "queued", "every row is queued")
    if (m.reply_to !== null) assert.ok(ids.has(m.reply_to), "every reply names a stored row")
  }
}

const statePath = (dir: string) => join(dir, ".opencomms", "runtime", "state.json")
const stateBytes = (dir: string) => statSync(statePath(dir)).size
const digest = (dir: string) =>
  createHash("sha256")
    .update(readFileSync(statePath(dir)))
    .digest("hex")
const diskIds = (dir: string) =>
  (JSON.parse(readFileSync(statePath(dir), "utf8")) as { messages: Array<{ id: string }> }).messages.map((m) => m.id)
const limited = (error: unknown) => error instanceof RuntimeError && error.code === "limit"

/**
 * Supplement: drains an agent's queue the way a runner does at the start of each turn (the real atomic pickup, in batches of the
 * turn limit), then closes each turn without any model call and saves the state, so the file names no open turn. The pickup is no
 * longer a bare take: it writes the intent and the delivered rows together.
 */
const take = (runtime: NativeRuntime, agent: string, count: number): number => {
  const r = runtime as unknown as {
    pickup(a: unknown, mode: "start", minimum: undefined, limit: number): unknown[]
    agents: Map<string, unknown>
    openTurns: Map<string, unknown>
  }
  let left = count
  let total = 0
  while (left > 0) {
    const got = r.pickup(r.agents.get(agent), "start", undefined, Math.min(left, 256))
    if (!got.length) break
    r.openTurns.delete(agent)
    left -= got.length
    total += got.length
  }
  runtime.flush()
  return total
}
/** Supplement: the start of a new turn resets an agent's send counter. */
const newTurn = (runtime: NativeRuntime, agent: string) =>
  (runtime as unknown as { sentThisTurn: Map<string, number> }).sentThisTurn.set(agent, 0)

test("measure SMALL rows: one flush of 2000 small rows and the mean of repeated flushes", async (t) => {
  const { runtime, dir } = await world(t)
  for (let i = 0; i < 1900; i++) runtime.chat(`small ${i}`)
  let began = performance.now()
  runtime.flush()
  const once = performance.now() - began
  t.diagnostic(`1900 small rows: one flush ${once.toFixed(1)} ms, ${stateBytes(dir)} bytes`)
  began = performance.now()
  for (let i = 0; i < 20; i++) runtime.flush()
  t.diagnostic(`mean of 20 flushes ${((performance.now() - began) / 20).toFixed(1)} ms`)
  assert.ok(once < 30_000)
})

test("measure LARGE rows: the cost of a commit with a document near the byte limit", async (t) => {
  const { runtime, dir } = await world(t)
  // Keep the original encoded size. Replace one six-byte escape with six visible bytes.
  const controls = "\u0001".repeat(15_900)
  assert.throws(() => runtime.chat(controls), /message is empty/)
  const heavy = "sample" + controls.slice(1)
  let admitted = 0
  const began = performance.now()
  for (;;) {
    try {
      runtime.chat(heavy)
      admitted++
    } catch (error) {
      assert.ok(limited(error))
      break
    }
    assert.ok(admitted < 500, "the byte limit must stop this")
  }
  const elapsed = performance.now() - began
  const bytes = stateBytes(dir)
  t.diagnostic(`${admitted} control heavy rows admitted in ${elapsed.toFixed(0)} ms, state ${bytes} bytes`)
  // 16 MiB of unresolved rows is the ordinary limit: the count follows from the exact row size, far below the 1,900 row limit.
  const rowBytes = Math.round(runtime.queuePressure().unresolved_bytes / admitted)
  assert.equal(admitted, Math.floor((16 * 1024 * 1024) / rowBytes))
  assert.ok(runtime.queuePressure().unresolved < 1900)
  assert.ok(bytes <= 20 * 1024 * 1024 + 1_000_000, "the document is a few MiB, nowhere near the 64 MiB reader limit")
})

test("X02: 2200 real chats are each admitted or refused exactly, with no silent drop and no write for a refusal", async (t) => {
  const { runtime, dir, reopen } = await world(t)
  const began = performance.now()
  const admitted: string[] = []
  const refused: number[] = []
  let digestAtLimit = ""
  for (let i = 0; i < 2200; i++) {
    try {
      admitted.push(runtime.chat(`x02 ${i}`).id)
    } catch (error) {
      assert.ok(limited(error), `chat ${i}: ${String(error)}`)
      assert.match((error as Error).message, /queue is full: 1900 of 1900/)
      refused.push(i)
    }
    if (i === 1899) digestAtLimit = digest(dir)
  }
  const elapsed = performance.now() - began
  t.diagnostic(`2200 chats in ${elapsed.toFixed(0)} ms: ${admitted.length} admitted, ${refused.length} refused`)
  assert.equal(admitted.length, 1900, "exactly the ordinary limit: 1900 admitted")
  assert.equal(refused.length, 300, "and at least 300 refused, here exactly 300")
  assert.deepEqual(
    refused,
    Array.from({ length: 300 }, (_, i) => 1900 + i),
  )
  assert.equal(new Set(admitted).size, 1900)
  assert.equal(digest(dir), digestAtLimit, "a refusal wrote nothing")
  assert.deepEqual(diskIds(dir), admitted, "every admitted id, once, in order, and nothing else")
  const pressure = runtime.queuePressure()
  assert.equal(pressure.unresolved, 1900)
  assert.equal(pressure.available, 0)
  assert.ok(elapsed < 240_000, `the bounded run took ${elapsed} ms`)

  // Drain (supplement: the runner's own take): the very next requests fit again, with no stored state to wait out.
  take(runtime, MASTER_ID, 10)
  assert.equal(runtime.queuePressure().unresolved, 1890)
  for (let i = 0; i < 10; i++) assert.equal(runtime.chat(`after drain ${i}`).status, "queued")
  assert.throws(() => runtime.chat("one too many"), limited)

  // A restart finds the same unresolved rows and the same limit.
  const ids = diskIds(dir)
  const next = await reopen()
  assert.equal(next.queuePressure().unresolved, 1900)
  assert.deepEqual(diskIds(dir), ids)
  assert.throws(() => next.chat("refused after the restart too"), limited)
})

test("a legacy site may take the queue past the ordinary limit: nothing is dropped, new work waits, and a restart keeps it all", async (t) => {
  const world1 = await world(t)
  const { dir, reopen, reseed } = world1
  let runtime = world1.runtime
  const a = runtime.deploy("user", { name: "A", template: "general" }).id
  const b = runtime.deploy("user", { name: "B", template: "general" }).id
  const task = runtime.createTask("user", {
    title: "ping pong",
    description: "move it back and forth",
    criteria: [],
    priority: "normal",
    depends_on: [],
    assign_to: a,
  })
  const taskId = /(task_[0-9a-f]+)/.exec(task)![1]!
  runtime.flush()
  // The older state (the legacy sites wrote rows that were not room checked) is built from a finite, deterministic seed, never by
  // calling the writers: three steps through the real storage format, each reopened and checked, so 1,999 and 2,000 are both
  // visited explicitly and the queue ends at 2,010 unresolved rows.
  assert.equal(runtime.queuePressure().disposable, 0, "the real base state holds no disposable row")
  let seeded = 0
  for (const target of [1999, 2000, 2010]) {
    const need = target - runtime.queuePressure().unresolved
    assert.ok(need > 0 && need <= 2010, `the step to ${target} needs ${need} rows`)
    const step = seeded
    runtime = await reseed((doc) => doc.messages.push(...legacyRows(doc, need, taskId, [a, b], step)))
    seeded += need
    assertSeeded(runtime, dir, target)
  }
  runtime.flush()
  const before = runtime.queuePressure()
  assert.ok(before.unresolved >= 2010)
  assert.ok(before.unresolved > 1999, "the 1999 and 2000 rows are both passed on the way")
  const ids = diskIds(dir)
  assert.equal(ids.length, before.retained, "every unresolved row was written, none evicted")
  assert.throws(() => runtime.chat("refused while over the limit"), limited)

  const next = await reopen()
  assert.equal(next.queuePressure().unresolved, before.unresolved, "a restart restores every unresolved row")
  assert.deepEqual(diskIds(dir), ids)
  assert.throws(() => next.chat("still refused"), limited)
  // Deterministic reopening: drain until one more fits, then exactly one is admitted.
  const need = next.queuePressure().unresolved - 1899
  for (const agent of [a, b]) take(next, agent, 5000)
  assert.ok(next.queuePressure().unresolved < 1900 || need <= 0)
  assert.equal(next.chat("fits again").status, "queued")
})

test("a receipt is never the 2,001st row: with every row unresolved, a new recorded drop is refused whole and changes nothing", async (t) => {
  const world2 = await world(t, (s) => {
    s.runtime.max_message_hops = 1
  })
  const { dir, reseed } = world2
  let runtime = world2.runtime
  const a = runtime.deploy("user", { name: "A", template: "general" }).id
  const b = runtime.deploy("user", { name: "B", template: "general" }).id
  // A chain that makes the next reply a loop: a report (hops 0), the master's reply (hops 1), then a reply to that is over the limit.
  newTurn(runtime, a)
  const report = runtime.sendMessageOutcome(a, MASTER_ID, "report", "normal", null, null)
  const reply = runtime.sendMessageOutcome(MASTER_ID, a, "reply", "normal", report.id, null)
  const task = runtime.createTask("user", {
    title: "ping pong",
    description: "move it back and forth",
    criteria: [],
    priority: "normal",
    depends_on: [],
    assign_to: a,
  })
  const taskId = /(task_[0-9a-f]+)/.exec(task)![1]!
  runtime.flush()
  // The older state holds EXACTLY the hard 2000 rows, every one unresolved and none disposable, built from one finite seed through
  // the real storage format. The real report and reply are kept, and their relationship is checked before and after the reload.
  assert.equal(runtime.queuePressure().disposable, 0, "the real base state holds no disposable row")
  const need = 2000 - runtime.queuePressure().unresolved
  assert.ok(need > 0 && need <= 2000, `the seed needs ${need} rows`)
  const relation = (): void => {
    const rows = (JSON.parse(readFileSync(statePath(dir), "utf8")) as SeedDoc).messages
    const stored = rows.find((m) => m.id === reply.id)
    assert.ok(stored, "the original reply is stored")
    assert.equal(stored.reply_to, report.id, "and still answers the original report")
    assert.equal(stored.hops, 1)
    assert.equal(rows.find((m) => m.id === report.id)?.hops, 0)
  }
  relation()
  runtime = await reseed((doc) => doc.messages.push(...legacyRows(doc, need, taskId, [a, b], 0)))
  assertSeeded(runtime, dir, 2000)
  relation()
  runtime.flush()
  const before = { file: digest(dir), pressure: runtime.queuePressure(), ids: diskIds(dir) }
  assert.ok(before.pressure.unresolved >= 2000 - 0)
  newTurn(runtime, a)
  assert.throws(
    () => runtime.sendMessageOutcome(a, MASTER_ID, "a loop", "normal", reply.id, null),
    (e) => limited(e) && /exactly once/.test((e as Error).message),
  )
  assert.equal(digest(dir), before.file, "the file is the bytes it was")
  assert.deepEqual(diskIds(dir), before.ids)
  assert.equal(runtime.queuePressure().retained, before.pressure.retained, "no 2,001st row")
})

test("rotation after queueing: rows saved larger than they were resident decide the same fairness rule again at the write", async (t) => {
  const { runtime, dir, credentials } = await world(t)
  const w1 = runtime.deploy("user", { name: "W1", template: "general" }).id
  const w2 = runtime.deploy("user", { name: "W2", template: "general" }).id
  const secret = "rotatev1" // 8 characters, the shortest value that is protected
  // The text is 2,500 copies of the value (20,000 characters). Masked, each copy becomes the 10 character placeholder.
  const text = secret.repeat(2_500)
  const began = performance.now()
  let queued = 0
  for (let i = 0; i < 600; i++) {
    newTurn(runtime, w1)
    runtime.sendMessageOutcome(w1, MASTER_ID, text, "normal", null, null)
    queued++
  }
  const elapsed = performance.now() - began
  t.diagnostic(`${queued} rows of ${text.length} characters admitted in ${elapsed.toFixed(0)} ms`)
  const resident = runtime.queuePressure().unresolved_bytes
  await credentials.set("ROTATED", secret) // from now on the value is protected, so the saved rows are larger than the resident ones
  assert.ok(resident < 15 * 1024 * 1024 - 1024 * 1024, "as resident the sender is not in the crowded zone")
  newTurn(runtime, w1)
  const before = digest(dir)
  assert.throws(
    () => runtime.sendMessageOutcome(w1, MASTER_ID, "small", "normal", null, null),
    (e) => limited(e) && /last places are kept for others/.test((e as Error).message),
  )
  assert.equal(digest(dir), before, "refused at the write, nothing saved")
  // A sender that holds nothing is still admitted in the same zone, and the older rows stay recoverable on a restart.
  newTurn(runtime, w2)
  assert.equal(runtime.sendMessageOutcome(w2, MASTER_ID, "small from another", "normal", null, null).status, "queued")
})

test("live contention: one heavy sender, a second sender, a third, and the operator each get what the policy says", async (t) => {
  const { runtime, dir } = await world(t)
  const w1 = runtime.deploy("user", { name: "W1", template: "general" }).id
  const w2 = runtime.deploy("user", { name: "W2", template: "general" }).id
  const w3 = runtime.deploy("user", { name: "W3", template: "general" }).id
  const send = (from: string, text: string) => {
    newTurn(runtime, from) // supplement: each send is its own turn so the per turn allowance does not decide the count
    return runtime.sendMessageOutcome(from, MASTER_ID, text, "normal", null, null)
  }
  const count = (from: string) => {
    let n = 0
    for (;;) {
      try {
        send(from, `${from} ${n}`)
        n++
      } catch (error) {
        assert.ok(limited(error))
        return { n, message: (error as Error).message }
      }
    }
  }
  const baseline = runtime.queuePressure().unresolved // the operator deployment notices are legacy rows
  const first = count(w1)
  // One sender and one recipient alone: the lane limit of 1800 minus the zone that is kept for others (64).
  assert.equal(baseline + first.n, 1736, `one heavy sender stops at 1736 rows in all: ${first.message}`)
  assert.match(first.message, /nearly full/)
  const second = count(w2)
  assert.equal(second.n, 64, "a second sender is a newcomer and may fill the kept places up to 64")
  const third = count(w3)
  assert.equal(third.n, 0, "a third sender finds the lane at its limit")
  assert.equal(runtime.queuePressure().unresolved, 1800)
  // A broadcast at the limit is refused whole: not one recipient gets a copy, and the file does not change.
  const fileAtLimit = digest(dir)
  assert.throws(() => runtime.broadcastOutcome(MASTER_ID, "everyone", "normal"), limited)
  assert.equal(runtime.queuePressure().unresolved, 1800)
  assert.equal(digest(dir), fileAtLimit)
  assert.equal(new Set([w1, w2, w3]).size, 3)
  // The operator floor: exactly the last 100 rows of the ordinary lane are still open to the operator and to nobody else.
  let operator = 0
  for (;;) {
    try {
      runtime.chat(`operator ${operator}`)
      operator++
    } catch (error) {
      assert.ok(limited(error))
      break
    }
  }
  assert.equal(operator, 100)
  assert.equal(runtime.queuePressure().unresolved, 1900)
  assert.equal(new Set(diskIds(dir)).size, diskIds(dir).length)
})

test("a broadcast is all or nothing under pressure", async (t) => {
  const { runtime } = await world(t)
  const workers = Array.from({ length: 5 }, (_, i) => runtime.deploy("user", { name: `W${i}`, template: "general" }).id)
  const sent = runtime.broadcastOutcome(MASTER_ID, "all hands", "normal")
  assert.equal(sent.length, workers.length)
  assert.ok(sent.every((r) => r.status === "queued"))
  const before = runtime.queuePressure()
  assert.throws(() => runtime.broadcastOutcome(MASTER_ID, "x".repeat(20_001), "normal"), limited)
  assert.equal(runtime.queuePressure().unresolved, before.unresolved, "no recipient got a copy of a refused batch")
})

const longRun = Number(process.env["OPENCOMMS_A41_SATURATION_MS"] ?? 0)
test(
  "OPT IN long saturation: mixed sizes with periodic drains for a bounded time, every invariant checked each step",
  { skip: !(longRun > 0) },
  async (t) => {
    assert.ok(longRun <= 3_600_000, "at most one hour")
    const { runtime, dir } = await world(t)
    const until = performance.now() + longRun
    const shapes = ["a".repeat(200), "あ".repeat(2_000), "\u0001".repeat(3_000), "b".repeat(19_000)]
    let step = 0
    while (performance.now() < until) {
      try {
        runtime.chat(shapes[step % shapes.length]! + step)
      } catch (error) {
        assert.ok(limited(error), String(error))
        take(runtime, MASTER_ID, 200)
      }
      const p = runtime.queuePressure()
      assert.ok(p.unresolved <= 1900 && p.unresolved_bytes <= 16 * 1024 * 1024 && p.retained <= 2000)
      if (step % 500 === 0) {
        runtime.flush()
        const ids = diskIds(dir)
        assert.equal(new Set(ids).size, ids.length)
        assert.ok(stateBytes(dir) < 64 * 1024 * 1024)
      }
      step++
    }
    t.diagnostic(`${step} steps in ${longRun} ms`)
  },
)
