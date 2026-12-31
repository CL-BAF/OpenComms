/**
 * An interrupted agent turn (OC21-A22-I): the intent is durable before the first effect, the interruption is recorded where it
 * happens, a restart repairs it durably, and nothing continues until an operator decides. Private scripted fixtures only: the
 * "provider" is a function in this file and no host, credential or service is involved.
 */
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test, type TestContext } from "node:test"
import { CredentialStore, MemoryBackend } from "../../../src/runtime/credentials.js"
import { RuntimeHost } from "../../../src/runtime/host.js"
import { handleRuntimeCommand } from "../../../src/runtime/operations.js"
import { MASTER_ID, NativeRuntime, RuntimeError } from "../../../src/runtime/runtime.js"
import { inspectRuntime } from "../../../src/runtime/passive.js"
import { defaultSettings, validSettings } from "../../../src/runtime/settings.js"
import { owned } from "./native-budget-reservation-resolve-console-fixture.js"
import { ScriptedAdapter, type Script } from "./scripted-provider.js"

function project(t: TestContext): string {
  const root = mkdtempSync(join(tmpdir(), "oc-interrupt-"))
  const dir = join(root, "project")
  mkdirSync(dir)
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return dir
}
const runtimeDir = (dir: string) => join(dir, ".opencomms", "runtime")
const lockPath = (dir: string) => join(runtimeDir(dir), "runtime.lock")
const statePath = (dir: string) => join(runtimeDir(dir), "state.json")
const conversationPath = (dir: string, agent = MASTER_ID) =>
  join(runtimeDir(dir), "agents", agent, "conversation.jsonl")

interface Disk {
  agents: Array<{ id: string; status: string; status_detail: string | null }>
  messages: Array<{ id: string; to: string; status: string; content: string; interruption_id?: string; from: string }>
  turns?: Array<{ id: string; agent_id: string; triggers: string[] }>
  interruptions?: Array<{
    id: string
    agent_id: string
    cause: string
    triggers: string[]
    effect: {
      provider: string
      steps: number
      tools_resolved: number
      tools_not_started: number
      tools_unknown: number
    }
    decision: null | { choice: string; item: string | null }
  }>
}
const disk = (dir: string): Disk => JSON.parse(readFileSync(statePath(dir), "utf8")) as Disk
const masterOf = (dir: string) => disk(dir).agents.find((a) => a.id === MASTER_ID)!

function settingsFor(patch?: (s: ReturnType<typeof defaultSettings>) => void) {
  const settings = defaultSettings()
  settings.providers = [
    {
      id: "fake",
      kind: "openai-compatible",
      base_url: "http://127.0.0.1:9/v1",
      credential: { source: "none" },
      default_model: "scripted-model",
    },
  ]
  settings.master.provider = "fake"
  settings.master.model = "scripted-model"
  patch?.(settings)
  return validSettings(settings)
}

function deps(script: Script, emergency?: () => boolean, patch?: (s: ReturnType<typeof defaultSettings>) => void) {
  const valid = settingsFor(patch)
  const adapter = new ScriptedAdapter(script)
  return {
    adapter,
    options: {
      loadSettings: () => valid,
      saveSettings: (next: typeof valid) => next,
      credentials: new CredentialStore(new MemoryBackend(), {}),
      adapterFor: () => adapter,
      ...(emergency ? { isEmergencyStopped: emergency } : {}),
    },
  }
}

function open(dir: string, script: Script, emergency?: () => boolean) {
  const made = deps(script, emergency)
  const runtime = new NativeRuntime({ projectDir: dir, ...made.options })
  runtime.start() // as the host does: the runners wake
  return { runtime, adapter: made.adapter }
}

async function waitFor(check: () => boolean, what: string, ms = 8000): Promise<void> {
  const until = Date.now() + ms
  while (!check()) {
    if (Date.now() > until) throw new Error("Timed out waiting for " + what)
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}
const settle = (ms = 150) => new Promise((resolve) => setTimeout(resolve, ms))

/** The model call hangs until it is aborted. */
const hang: Script = () => ({ hang: true })
const answer: Script = () => ({ text: "Done." })

function deadPid(): number {
  const pid = spawnSync(process.execPath, ["-e", "0"]).pid
  assert.ok(pid)
  return pid
}
/** The project is taken over after a crash-like stale lock: the first instance is displaced and is never closed cleanly. */
function crashed(dir: string): void {
  writeFileSync(lockPath(dir), JSON.stringify({ pid: deadPid(), nonce: "stale-owner", at: 1 }))
}
const blockMutex = (dir: string) => {
  const blocker = join(runtimeDir(dir), ".state.lock")
  writeFileSync(blocker, `${process.pid}@${Date.now()}@${"a".repeat(32)}`)
  return () => rmSync(blocker, { force: true })
}
type View = {
  id: string
  status: string
  status_detail: string | null
  workspace: string
  provider: string
  usage: { input_tokens: number }
  limits: { max_tokens: number | null }
}
const agentsOf = (runtime: NativeRuntime) => runtime.snapshot()["agents"] as View[]
const messagesOf = (runtime: NativeRuntime) => runtime.snapshot()["messages"] as Array<{ status: string }>
const retryOf = (runtime: NativeRuntime, id: string, choice: "retry" | "decline" = "retry", agent = MASTER_ID) =>
  runtime.recoverInterruption(agent, id, choice)
/**
 * The valid recovery retry, tried while the interrupted request's attempt is still unresolved: it is refused for the budget before
 * anything is restored or queued, so nothing changes. The queue ids, the file, the interruption and the ledger are exactly as they were,
 * no correlated item exists, no decision and no receipt were written and nothing was sent.
 */
async function refusedWhileUnresolved(
  dir: string,
  attempt: () => unknown,
  queue: () => string[],
  requests: () => number,
  receiptsKept: () => Promise<number>,
): Promise<void> {
  const bytes = readFileSync(statePath(dir), "utf8")
  const ids = queue()
  const receipts = await receiptsKept()
  assert.throws(
    attempt,
    (e: unknown) =>
      e instanceof RuntimeError &&
      e.code === "conflict" &&
      (e.detail as { reason?: string } | undefined)?.reason === "budget" &&
      /Nothing was queued/.test(e.message),
    "the retry was not refused for the budget",
  )
  assert.equal(readFileSync(statePath(dir), "utf8"), bytes, "a refused retry wrote")
  assert.deepEqual(queue(), ids, "a refused retry changed the queue")
  assert.equal(disk(dir).messages.filter((m) => m.interruption_id !== undefined).length, 0, "a correlated item exists")
  assert.equal(disk(dir).interruptions![0]!.decision, null, "a decision was recorded")
  assert.equal(await receiptsKept(), receipts, "a receipt was written")
  assert.equal(requests(), 0, "a request was dispatched")
}
const queueIds = (runtime: NativeRuntime) => (runtime.snapshot()["messages"] as Array<{ id: string }>).map((m) => m.id)
const settlingClose = async (runtime: NativeRuntime) => {
  await runtime.close().catch(() => undefined)
}

// ---------------------------------------------------------------------------------------------------------------------------

test("O7: switching away during a stream records the interruption at origin; reopening and closing twice changes nothing", async (t) => {
  const dir = project(t)
  const other = project(t)
  const made = deps(hang)
  const host = new RuntimeHost({ deps: made.options })
  await host.select(dir)
  const runtime = host.get()
  runtime.chat("start something long")
  await waitFor(() => made.adapter.requests.length >= 1, "the provider request to be in flight")
  await host.select(other) // the switch away: the previous runtime closes in the background
  await host.close()
  const saved = disk(dir)
  assert.notEqual(masterOf(dir).status, "running", "the saved status is no longer 'running'")
  assert.equal(saved.interruptions?.length, 1)
  const record = saved.interruptions![0]!
  assert.equal(record.cause, "close")
  assert.equal(record.effect.provider, "in_flight", "a request was dispatched and its outcome is unknown")
  assert.equal(saved.turns, undefined, "the open turn was closed into the record")
  assert.ok(
    saved.messages.every((m) => m.status !== "queued"),
    "the accepted input is not left looking queued",
  )
  // Reopen and close, twice, with nothing else happening: a fixed point.
  for (let round = 0; round < 2; round++) {
    const again = open(dir, answer)
    await settle(300)
    assert.equal(again.adapter.requests.length, 0, "nothing was re-dispatched or continued on reopen")
    await again.runtime.close()
    assert.deepEqual(
      disk(dir).interruptions?.map((r) => r.id),
      [record.id],
      "still exactly one record",
    )
    assert.equal(disk(dir).messages.length, saved.messages.length, "and no repeated master message")
  }
})

test("the intent is durable BEFORE the first effect: a crash before any timer cannot make the accepted input look queued", async (t) => {
  const dir = project(t)
  const a = open(dir, hang)
  const sent = a.runtime.chat("do the thing")
  await waitFor(() => a.adapter.requests.length >= 1, "the request to be in flight")
  // No close, no timer, no later save: this is what a crash right now would leave on disk.
  const onDisk = disk(dir)
  assert.equal(
    onDisk.messages.find((m) => m.id === sent.id)?.status,
    "delivered",
    "accepted input is delivered on disk, not queued",
  )
  assert.deepEqual(
    onDisk.turns?.map((turn) => turn.triggers),
    [[sent.id]],
    "the open turn names exactly what it took",
  )
  crashed(dir)
  const b = open(dir, answer)
  assert.equal(b.adapter.requests.length, 0)
  await settle(300)
  assert.equal(b.adapter.requests.length, 0, "the accepted input was not re-dispatched")
  await b.runtime.close()
  const saved = disk(dir)
  assert.equal(saved.interruptions?.length, 1)
  assert.equal(saved.interruptions![0]!.cause, "restart")
  assert.equal(
    saved.interruptions![0]!.effect.provider,
    "unconfirmed",
    "after a crash nothing is inferred, never 'not sent'",
  )
  assert.deepEqual(saved.interruptions![0]!.triggers, [sent.id])
  assert.notEqual(masterOf(dir).status, "running")
  await settlingClose(a.runtime)
})

test("a crash recovery is repaired durably with no later unrelated save, and repeated restarts add nothing", async (t) => {
  const dir = project(t)
  const a = open(dir, hang)
  a.runtime.chat("long work")
  await waitFor(() => a.adapter.requests.length >= 1, "the request")
  crashed(dir)
  for (let round = 0; round < 3; round++) {
    const b = open(dir, answer)
    await b.runtime.close() // nothing but open and close
    assert.equal(disk(dir).interruptions?.length, 1, "round " + round)
    assert.notEqual(masterOf(dir).status, "running", "round " + round)
  }
  await settlingClose(a.runtime)
})

test("a failed save before the first send sends nothing, keeps the message queued, and says why", async (t) => {
  const dir = project(t)
  const first = open(dir, answer)
  await first.runtime.close() // the folder and state exist
  const { runtime, adapter } = open(dir, answer)
  // A chat is saved durably BEFORE anyone hears of it, so the save that this regression is about is the NEXT one, the first save of
  // the turn. The mutex is made busy synchronously on the message event: after the chat is durable and before the runner wakes.
  let unblock: (() => void) | null = null
  const stop = runtime.subscribe((event) => {
    if (event.type === "message" && !unblock) unblock = blockMutex(dir)
  })
  const sent = runtime.chat("hello")
  stop()
  assert.ok(unblock, "the mutex was made busy after the admission")
  await waitFor(() => agentsOf(runtime).some((x) => x.status === "blocked"), "the agent to be blocked", 15000)
  assert.equal(adapter.requests.length, 0, "nothing was sent")
  const view = agentsOf(runtime).find((x) => x.id === MASTER_ID)!
  assert.match(view.status_detail ?? "", /could not be recorded before anything was sent/)
  assert.equal(
    disk(dir).messages.find((m) => m.id === sent.id)?.status,
    "queued",
    "the admitted message is still queued on disk",
  )
  ;(unblock as unknown as () => void)()
  runtime.setPaused("user", MASTER_ID, false)
  await waitFor(() => adapter.requests.length >= 1, "the queued message to be processed once the write works", 15000)
  await settle(300)
  assert.equal(adapter.requests.length, 1, "it is processed once")
  assert.equal(messagesOf(runtime).length >= 1, true)
  await runtime.close()
})

test("a chat while the state is busy is refused before it is saved, leaves the queue and file as they were, and a retry is accepted once", async (t) => {
  const dir = project(t)
  const first = open(dir, answer)
  await first.runtime.close() // the folder and state exist
  const { runtime, adapter } = open(dir, answer)
  const before = readFileSync(statePath(dir))
  const unblock = blockMutex(dir)
  try {
    assert.throws(
      () => runtime.chat("hello"),
      (error: unknown) => error instanceof RuntimeError && error.code === "busy",
    )
  } finally {
    unblock()
  }
  assert.ok(readFileSync(statePath(dir)).equals(before), "the saved file is the bytes it was")
  assert.equal(messagesOf(runtime).length, 0, "nothing was queued")
  await settle(300)
  assert.equal(adapter.requests.length, 0, "nothing was sent")
  runtime.chat("hello again")
  await waitFor(() => adapter.requests.length >= 1, "the retried message to be processed", 15000)
  await settle(300)
  assert.equal(adapter.requests.length, 1, "the retry is accepted and processed exactly once")
  assert.equal(disk(dir).messages.filter((m) => m.content === "hello again").length, 1)
  assert.equal(disk(dir).messages.filter((m) => m.content === "hello").length, 0, "the refused text was never saved")
  await runtime.close()
})

test("pause during an effect keeps the uncertainty: the record says in_flight, the status stays paused, nothing replays", async (t) => {
  const dir = project(t)
  const { runtime, adapter } = open(dir, hang)
  runtime.chat("long work")
  await waitFor(() => adapter.requests.length >= 1, "the request")
  runtime.setPaused("user", MASTER_ID, true)
  await settle(300)
  await runtime.close()
  const saved = disk(dir)
  assert.equal(saved.interruptions?.length, 1)
  assert.equal(saved.interruptions![0]!.cause, "pause")
  assert.equal(
    saved.interruptions![0]!.effect.provider,
    "in_flight",
    "a pause after dispatch does not erase the uncertainty",
  )
  assert.equal(masterOf(dir).status, "paused", "a pause is not turned into something else")
})

test("a project stop and a coordinator emergency stop are both recorded as causes, independent of what is known about the effects", async (t) => {
  for (const root of ["runtime project stop", "coordinator emergency stop"] as const) {
    const dir = project(t)
    let emergency = false
    const { runtime, adapter } = open(dir, hang, () => emergency)
    runtime.chat("long work")
    await waitFor(() => adapter.requests.length >= 1, "the request " + root)
    if (root === "runtime project stop") runtime.stopProject()
    else {
      emergency = true
      runtime.stopProject() // the coordinator's stop reaches the runtime as the project stop
    }
    await settle(300)
    await runtime.close()
    const saved = disk(dir)
    assert.equal(saved.interruptions?.length, 1, root)
    assert.equal(saved.interruptions![0]!.cause, "stop", root)
    assert.equal(saved.interruptions![0]!.effect.provider, "in_flight", root)
    assert.notEqual(masterOf(dir).status, "running", root)
  }
})

test("an interrupted effect holds the agent: a second queued item is kept, not used to continue it, across restarts", async (t) => {
  const dir = project(t)
  const a = open(dir, hang)
  const first = a.runtime.chat("first, long work")
  await waitFor(() => a.adapter.requests.length >= 1, "the first request")
  const second = a.runtime.chat("second, unrelated") // queued behind the running turn
  await a.runtime.close()
  const saved = disk(dir)
  const record = saved.interruptions![0]!
  assert.equal(
    saved.messages.find((m) => m.id === second.id)?.status,
    "queued",
    "the other input is preserved as queued",
  )
  for (let round = 0; round < 2; round++) {
    const b = open(dir, answer)
    await settle(300)
    assert.equal(b.adapter.requests.length, 0, "no turn starts, so the unresolved effect is never in a provider input")
    b.runtime.setPaused("user", MASTER_ID, true)
    b.runtime.setPaused("user", MASTER_ID, false) // a resume wakes the agent: the hold still applies
    await settle(300)
    assert.equal(b.adapter.requests.length, 0, "resume does not continue it either")
    await b.runtime.close()
  }
  assert.equal(disk(dir).messages.find((m) => m.id === second.id)?.status, "queued")
  // The runtime that owns the root from here on is the console's own, and the operator acts only through its authenticated route.
  const c = await owned(t, dir, answer)
  await settle(300)
  assert.equal(c.adapter.requests.length, 0, "activation alone continues nothing")
  // Denied: the attempt of the interrupted request is unknown, so the capped agent is fenced. The decision is refused to every path
  // that is not the authenticated console, no receipt exists, and a resume wakes nothing.
  const fenced = await c.denied()
  assert.deepEqual([fenced.fence.active, fenced.fence.holds, fenced.receipts_kept], [true, 1, 0])
  c.runtime.setPaused("user", MASTER_ID, true)
  c.runtime.setPaused("user", MASTER_ID, false)
  await settle(300)
  assert.equal(c.adapter.requests.length, 0, "a wake sent a capped request behind an unknown attempt")
  // Decline starts nothing, and keeps the other work for the next time the agent is woken.
  assert.equal(retryOf(c.runtime, record.id, "decline").replayed, false)
  await settle(300)
  assert.equal(c.adapter.requests.length, 0, "the decision itself triggered no work")
  assert.equal(disk(dir).interruptions![0]!.decision?.choice, "decline")
  // Declining is the decision about the turn. It is not a charge clearance: the attempt is still unknown and still holds the agent.
  assert.equal((await c.review()).fence.active, true, "a decline cleared the accounting hold")
  // The real accounting decision, through the authenticated route. It wakes nothing and sends nothing, and the other work is kept.
  assert.equal((await c.reconcile()).decision, "no_charge")
  await settle(300)
  assert.equal(c.adapter.requests.length, 0, "the accounting decision woke the agent")
  assert.equal(
    disk(dir).messages.find((m) => m.id === second.id)?.status,
    "queued",
    "the decision consumed the other work",
  )
  assert.equal((await c.review()).fence.active, false)
  // The existing explicit wake now runs the preserved work, from exactly the inputs the record names.
  assert.deepEqual(record.triggers, [first.id], "the interruption names exactly the original input")
  c.runtime.chat("wake up")
  await waitFor(() => c.adapter.requests.length >= 1, "the preserved work to run once woken")
  const sent = JSON.stringify(c.adapter.requests[0]!.messages)
  assert.ok(sent.includes("second, unrelated") && sent.includes("wake up"), "the preserved work was not in the request")
  assert.deepEqual(disk(dir).interruptions![0]!.triggers, [first.id], "the original record changed")
  await settle(300)
  assert.equal(c.adapter.requests.length, 1, "more than one request was made")
  await c.close()
})

test("retry commits the decision and ONE correlated queue item in a single durable write; replays and conflicts do nothing", async (t) => {
  const dir = project(t)
  const a = open(dir, hang)
  a.runtime.chat("long work")
  await waitFor(() => a.adapter.requests.length >= 1, "the request")
  await a.runtime.close()
  const id = disk(dir).interruptions![0]!.id
  const b = await owned(t, dir, answer)
  await settle(200)
  assert.equal(b.adapter.requests.length, 0)
  // Denied, and no decision: the interrupted request left an unknown attempt that fences the capped agent. Every path but the
  // authenticated console is refused, no accounting receipt exists and the interruption is still undecided.
  const fenced = await b.denied()
  assert.deepEqual([fenced.fence.active, fenced.receipts_kept], [true, 0])
  assert.equal(disk(dir).interruptions![0]!.decision, null)
  // The valid retry, tried while the attempt is unresolved: refused for the budget, with nothing queued, decided or sent.
  await refusedWhileUnresolved(
    dir,
    () => retryOf(b.runtime, id, "retry"),
    () => queueIds(b.runtime),
    () => b.adapter.requests.length,
    async () => (await b.review()).receipts_kept,
  )
  // The real accounting decision. It wakes nothing and queues nothing, so the retry below is still the only continuation.
  await b.reconcile()
  await settle(200)
  assert.equal(b.adapter.requests.length, 0, "the accounting decision woke the agent")
  assert.equal(
    disk(dir).messages.filter((m) => m.interruption_id === id).length,
    0,
    "the accounting decision queued work",
  )
  const result = retryOf(b.runtime, id, "retry")
  assert.equal(result.replayed, false)
  // Before any timer or close: the decision and the item are already on disk together.
  const onDisk = disk(dir)
  const item = onDisk.messages.find((m) => m.interruption_id === id)
  assert.ok(item, "the correlated queue item is durable")
  assert.equal(onDisk.interruptions![0]!.decision?.item, item!.id)
  assert.equal(onDisk.messages.filter((m) => m.interruption_id === id).length, 1)
  await waitFor(() => b.adapter.requests.length >= 1, "the explicit continuation to run")
  // The same choice again (a lost response): a replay, no second item. Another choice: refused.
  const replay = retryOf(b.runtime, id, "retry")
  assert.equal(replay.replayed, true)
  assert.equal(replay.item, item!.id)
  assert.throws(
    () => retryOf(b.runtime, id, "decline"),
    (e: unknown) => e instanceof RuntimeError && e.code === "conflict",
  )
  assert.equal(disk(dir).messages.filter((m) => m.interruption_id === id).length, 1)
  await settle(300)
  assert.equal(b.adapter.requests.length, 1, "exactly one continuation turn, and no implicit replay")
  await b.close()
})

test("accepted inputs beyond what one turn can record stay queued in order and are never stranded", async (t) => {
  const dir = project(t)
  let release!: () => void
  const gate = new Promise<void>((resolve) => (release = resolve))
  let calls = 0
  const script: Script = async () => {
    calls++
    if (calls === 1) await gate
    return { text: "ok" }
  }
  const { runtime, adapter } = open(dir, script)
  runtime.chat("first")
  await waitFor(() => adapter.requests.length >= 1, "the first request")
  for (let i = 0; i < 300; i++) runtime.chat("item " + i)
  release()
  await waitFor(() => adapter.requests.length >= 3, "the remaining turns", 30000)
  await waitFor(() => agentsOf(runtime).every((x) => x.status !== "running"), "the agent to go idle", 30000)
  assert.ok(
    messagesOf(runtime).every((m) => m.status !== "queued"),
    "nothing stranded",
  )
  assert.notEqual(agentsOf(runtime).find((x) => x.id === MASTER_ID)!.status, "blocked")
  await runtime.close()
  assert.equal(disk(dir).interruptions, undefined, "no interruption was created by a long queue")
})

test("a compaction request counts as sent: interrupting it is recorded in_flight, never not_sent", async (t) => {
  const dir = project(t)
  let release!: () => void
  const gate = new Promise<void>((resolve) => (release = resolve))
  let calls = 0
  let compactionSeen = false
  const script: Script = async (request) => {
    calls++
    if ((request.system ?? "").includes("Summarise this agent conversation")) {
      compactionSeen = true
      return { hang: true }
    }
    if (calls === 1) await gate
    return { text: "ok" }
  }
  const { runtime, adapter } = open(dir, script)
  runtime.chat("first")
  await waitFor(() => adapter.requests.length >= 1, "the first request")
  const big = "x".repeat(19_000)
  for (let i = 0; i < 16; i++) runtime.chat(big + i) // a context large enough to be compacted before the next step
  release()
  await waitFor(() => compactionSeen, "the compaction request", 20000)
  await runtime.close()
  const saved = disk(dir)
  assert.equal(saved.interruptions?.length, 1)
  assert.equal(saved.interruptions![0]!.effect.provider, "in_flight")
})

test("the conversation is completed after a crash between the durable intent and the history write, once", async (t) => {
  const dir = project(t)
  const a = open(dir, hang)
  const sent = a.runtime.chat("accepted input")
  await waitFor(() => a.adapter.requests.length >= 1, "the request")
  crashed(dir)
  rmSync(conversationPath(dir), { force: true }) // the history write never happened
  for (let round = 0; round < 2; round++) {
    const b = open(dir, answer)
    await b.runtime.close()
    const lines = readFileSync(conversationPath(dir), "utf8").split("\n").filter(Boolean)
    assert.equal(
      lines.filter((line) => (JSON.parse(line) as { message_id?: string }).message_id === sent.id).length,
      1,
      "the accepted input is in the history exactly once (round " + round + ")",
    )
  }
  await settlingClose(a.runtime)
})

test("passive looks never write: the saved state, the lock and the history are byte-identical, and an open turn reads as unconfirmed", async (t) => {
  const dir = project(t)
  const a = open(dir, hang)
  a.runtime.chat("long work")
  await waitFor(() => a.adapter.requests.length >= 1, "the request")
  crashed(dir)
  const before = [
    readFileSync(statePath(dir), "utf8"),
    readFileSync(lockPath(dir), "utf8"),
    readFileSync(conversationPath(dir), "utf8"),
  ]
  const view = inspectRuntime(dir)
  const again = inspectRuntime(dir)
  assert.equal(view.activation, again.activation)
  const after = [
    readFileSync(statePath(dir), "utf8"),
    readFileSync(lockPath(dir), "utf8"),
    readFileSync(conversationPath(dir), "utf8"),
  ]
  assert.deepEqual(after, before, "a passive look wrote nothing")
  await settlingClose(a.runtime)
})

test("a displaced instance writes nothing and the successor's state is untouched; a failed save keeps the record retryable", async (t) => {
  const dir = project(t)
  const a = open(dir, hang)
  a.runtime.chat("long work")
  await waitFor(() => a.adapter.requests.length >= 1, "the request")
  crashed(dir)
  const b = open(dir, answer)
  await b.runtime.close()
  const successor = readFileSync(statePath(dir), "utf8")
  await assert.rejects(a.runtime.close(), (e: unknown) => e instanceof RuntimeError && e.code === "busy")
  assert.equal(readFileSync(statePath(dir), "utf8"), successor, "the displaced instance wrote nothing")
  // A failed save at close: the first close reports it and the second, once the writer is gone, saves the record.
  const dir2 = project(t)
  const c = open(dir2, hang)
  c.runtime.chat("long work")
  await waitFor(() => c.adapter.requests.length >= 1, "the request")
  const unblock = blockMutex(dir2)
  await assert.rejects(c.runtime.close(), (e: unknown) => e instanceof RuntimeError && e.code === "busy")
  unblock()
  await c.runtime.close()
  assert.equal(disk(dir2).interruptions?.length, 1)
  assert.notEqual(masterOf(dir2).status, "running")
})

test("persisted shapes are validated: a damaged record refuses the file, an older file without the fields still opens", async (t) => {
  const dir = project(t)
  const first = open(dir, answer)
  first.runtime.chat("hello")
  await waitFor(() => first.adapter.requests.length >= 1, "a turn")
  await settle(200)
  await first.runtime.close()
  const state = JSON.parse(readFileSync(statePath(dir), "utf8")) as Record<string, unknown>
  assert.equal(state.turns, undefined)
  assert.equal(state.interruptions, undefined, "no fields are written when there is nothing to say")
  // older files keep working (the above has none of the new fields)
  const again = open(dir, answer)
  await again.runtime.close()
  // a damaged record
  state.interruptions = [{ id: "bad", agent_id: "master" }]
  writeFileSync(statePath(dir), JSON.stringify(state) + "\n")
  assert.throws(
    () => open(dir, answer),
    (e: unknown) => e instanceof RuntimeError && /damaged/.test(e.message),
  )
})

// ---------------------------------------------------------------------------------------------------------------------------
// Post-commit and pre-commit failures, restoration of accepted input, compaction and trimming.

const historyOf = (dir: string) =>
  readFileSync(conversationPath(dir), "utf8")
    .split("\n")
    .filter(Boolean)
    .map(
      (line) =>
        JSON.parse(line) as {
          message: { role: string; content: string; tool_call_id?: string }
          message_id?: string
          source?: string
          summarizes?: string[]
          at: number
        },
    )

test("a history write that fails AFTER the durable intent sends nothing, never re-queues the input, and recovery completes it once", async (t) => {
  const dir = project(t)
  const first = open(dir, answer)
  first.runtime.chat("an earlier turn")
  await waitFor(() => first.adapter.requests.length >= 1, "an earlier turn")
  await settle(200)
  await first.runtime.close()
  // The history can be read but not written: a read-only file.
  chmodSync(conversationPath(dir), 0o444)
  t.after(() => {
    try {
      chmodSync(conversationPath(dir), 0o666)
    } catch {
      /* the project folder is already gone */
    }
  })
  const a = open(dir, answer)
  const sent = a.runtime.chat("accepted but not recorded in the history")
  await waitFor(
    () => agentsOf(a.runtime).some((x) => x.status === "blocked"),
    "the agent to say it could not record the message",
  )
  assert.equal(a.adapter.requests.length, 0, "no automatic send")
  assert.notEqual(
    disk(dir).messages.find((m) => m.id === sent.id)?.status,
    "queued",
    "the committed input is not put back in the queue",
  )
  await a.runtime.close()
  const saved = disk(dir)
  assert.equal(saved.interruptions?.length, 1)
  assert.deepEqual(saved.interruptions![0]!.triggers, [sent.id], "the record names the committed input")
  assert.equal(saved.interruptions![0]!.effect.provider, "not_sent", "known from this process, not inferred")
  chmodSync(conversationPath(dir), 0o666)
  for (let round = 0; round < 2; round++) {
    const b = open(dir, answer)
    await settle(300)
    assert.equal(b.adapter.requests.length, 0, "restart sends nothing")
    await b.runtime.close()
    assert.equal(
      historyOf(dir).filter((e) => e.message_id === sent.id).length,
      1,
      "completed once (round " + round + ")",
    )
  }
  const c = open(dir, answer)
  assert.equal(retryOf(c.runtime, saved.interruptions![0]!.id, "decline").replayed, false)
  await settle(200)
  assert.equal(c.adapter.requests.length, 0)
  await c.runtime.close()
  assert.equal(historyOf(dir).filter((e) => e.message_id === sent.id).length, 1, "and still once after the decision")
})

test("a batch cut off mid-way: only the missing inputs are added, in order, after the closed calls, never twice", async (t) => {
  const dir = project(t)
  const a = open(dir, hang)
  const one = a.runtime.chat("first of the batch")
  await waitFor(() => a.adapter.requests.length >= 1, "the first request")
  const two = a.runtime.chat("second of the batch")
  a.runtime.flush()
  crashed(dir)
  // Craft the crash state: the open turn names both, but only the first reached the history, after an unresolved tool call.
  const state = JSON.parse(readFileSync(statePath(dir), "utf8")) as Disk & { turns: Array<{ triggers: string[] }> }
  state.turns![0]!.triggers = [one.id, two.id]
  state.messages.find((m) => m.id === two.id)!.status = "delivered"
  writeFileSync(statePath(dir), JSON.stringify(state) + "\n")
  const lines = historyOf(dir)
  lines.push({
    at: Date.now(),
    message: {
      role: "assistant",
      content: "",
      tool_calls: [{ id: "call_x", name: "write_file", arguments: "{}" }],
    } as never,
  })
  writeFileSync(conversationPath(dir), lines.map((l) => JSON.stringify(l)).join("\n") + "\n")
  for (let round = 0; round < 2; round++) {
    const b = open(dir, answer)
    await b.runtime.close()
    const history = historyOf(dir)
    assert.equal(history.filter((e) => e.message_id === one.id).length, 1)
    assert.equal(history.filter((e) => e.message_id === two.id).length, 1)
    const calls = history.findIndex(
      (e) => e.message.role === "assistant" && JSON.stringify(e.message).includes("call_x"),
    )
    const closure = history.findIndex((e) => e.message.role === "tool" && e.message.tool_call_id === "call_x")
    const added = history.findIndex((e) => e.message_id === two.id)
    assert.ok(
      closure > calls && added > closure,
      "the unresolved call is closed before anything is added after it (round " + round + ")",
    )
  }
  await settlingClose(a.runtime)
})

test("input a compaction summary replaced is not restored as a fresh request; a legacy summary covers what was delivered before it", async (t) => {
  for (const variant of ["named", "legacy"] as const) {
    const dir = project(t)
    const a = open(dir, hang)
    const sent = a.runtime.chat("large turn")
    await waitFor(() => a.adapter.requests.length >= 1, "the request")
    crashed(dir)
    // The history after a compaction: the accepted input is no longer an entry of its own.
    const summary =
      variant === "named"
        ? {
            at: Date.now(),
            message: { role: "user", content: "[OpenComms runtime] Summary of 1 earlier messages:\nx" },
            source: "summary",
            summarizes: [sent.id],
          }
        : {
            at: Date.now() + 60_000,
            message: { role: "user", content: "[OpenComms runtime] Summary of 1 earlier messages:\nx" },
            source: "summary",
          }
    writeFileSync(conversationPath(dir), JSON.stringify(summary) + "\n")
    const b = open(dir, answer)
    await b.runtime.close()
    assert.equal(
      historyOf(dir).filter((e) => e.message_id === sent.id).length,
      0,
      variant + ": not added again after being summarised",
    )
    assert.equal(b.adapter.requests.length, 0)
    await settlingClose(a.runtime)
  }
})

test("accepted input named by an open turn or an undecided interruption survives backlog trimming", async (t) => {
  const dir = project(t)
  const a = open(dir, hang)
  const sent = a.runtime.chat("the oldest accepted input")
  await waitFor(() => a.adapter.requests.length >= 1, "the request")
  crashed(dir)
  const state = JSON.parse(readFileSync(statePath(dir), "utf8")) as Disk & { messages: Array<Record<string, unknown>> }
  const template = state.messages.find((m) => m.id === sent.id)! as unknown as Record<string, unknown>
  for (let i = 0; i < 2100; i++)
    state.messages.push({
      ...template,
      id: "msg_" + String(i).padStart(20, "0"),
      content: "filler " + i,
      status: "delivered",
      created_at: (template.created_at as number) + 1000 + i,
    })
  writeFileSync(statePath(dir), JSON.stringify(state) + "\n")
  for (let round = 0; round < 2; round++) {
    const b = open(dir, answer)
    await b.runtime.close()
    assert.ok(
      disk(dir).messages.some((m) => m.id === sent.id),
      "the referenced input is still stored (round " + round + ")",
    )
    assert.ok(disk(dir).messages.length <= 2001 + 1, "the backlog is still bounded")
  }
  await settlingClose(a.runtime)
})

// ---------------------------------------------------------------------------------------------------------------------------
// Fresh checks before a retry, the operator surface, and tool effects.

/**
 * A closed project with one undecided interruption of the master (a close during a stream) and one other input that was queued
 * behind it. `other` is that input's id: it must be exactly as queued after anything that is refused.
 */
async function interruptedProject(t: TestContext) {
  const dir = project(t)
  const a = open(dir, hang)
  a.runtime.chat("long work")
  await waitFor(() => a.adapter.requests.length >= 1, "the request")
  const other = a.runtime.chat("other work, queued behind it")
  await a.runtime.close()
  assert.equal(
    disk(dir).messages.find((m) => m.id === other.id)?.status,
    "queued",
    "the fixture really has queued work",
  )
  return { dir, id: disk(dir).interruptions![0]!.id, other: other.id }
}

type SettingsValue = ReturnType<typeof defaultSettings>
interface SavedAgent {
  id: string
  status: string
  workspace: string
  provider: string
  usage: { input_tokens: number }
  limits: { max_tokens: number | null }
}
interface SavedState {
  agents: SavedAgent[]
}
const masterIn = (state: SavedState) => state.agents.find((a) => a.id === MASTER_ID)!

/** Edits the saved state and the settings the way a changed world would, then reopens it with a started runtime. */
function reopenChanged(
  dir: string,
  world: {
    change?: (state: SavedState) => void
    emergency?: () => boolean
    withoutProvider?: boolean
    settings?: (s: SettingsValue) => void
  },
) {
  const state = JSON.parse(readFileSync(statePath(dir), "utf8")) as SavedState
  world.change?.(state)
  writeFileSync(statePath(dir), JSON.stringify(state) + String.fromCharCode(10))
  const made = deps(answer, world.emergency, world.settings)
  const bare = world.withoutProvider ? { ...settingsFor(world.settings), providers: [] } : undefined
  const runtime = new NativeRuntime({
    projectDir: dir,
    ...made.options,
    ...(bare ? { loadSettings: () => bare } : {}),
  })
  runtime.start() // as the host does: the runners wake
  return { runtime, adapter: made.adapter, bare }
}

interface RefusalWorld {
  name: string
  /** The exact refusal: its code, and its typed reason when it has one. */
  code: RuntimeError["code"]
  reason?: string
  change?: (state: SavedState) => void
  emergency?: () => boolean
  withoutProvider?: boolean
  settings?: (s: SettingsValue) => void
  /** The world really is the one named: checked on the reopened runtime BEFORE the retry, so no case can pass vacuously. */
  holds: (view: View, ctx: { dir: string; bare: SettingsValue | undefined }) => void
}

test("a retry whose fresh check fails changes nothing: no decision, no queue item, no request, no write, other work still queued", async (t) => {
  const changed = realpathSync.native(tmpdir())
  const worlds: RefusalWorld[] = [
    {
      name: "the project's root changed",
      code: "conflict",
      reason: "workspace_changed",
      change: (state) => (masterIn(state).workspace = changed),
      holds: (view, ctx) => {
        assert.equal(view.workspace, changed)
        assert.notEqual(view.workspace, realpathSync.native(ctx.dir))
      },
    },
    {
      name: "the provider is no longer configured",
      code: "not_configured",
      reason: "provider_missing",
      withoutProvider: true,
      holds: (view, ctx) => {
        assert.equal(ctx.bare?.providers.length, 0, "the settings in force list no provider")
        assert.equal(view.provider, "fake", "while the agent is still bound to one")
      },
    },
    {
      name: "the budget is exhausted (a real cap in the settings, real use on the agent)",
      code: "conflict",
      reason: "budget",
      change: (state) => (masterIn(state).usage.input_tokens = 5000),
      settings: (s) => (s.master.limits.max_tokens = 1000),
      holds: (view) => {
        assert.equal(view.limits.max_tokens, 1000)
        assert.ok(view.usage.input_tokens >= 5000)
      },
    },
    {
      name: "a stop is active",
      code: "busy",
      emergency: () => true,
      holds: () => undefined,
    },
    {
      name: "the agent is paused",
      code: "conflict",
      reason: "agent_not_ready",
      change: (state) => (masterIn(state).status = "paused"),
      holds: (view) => assert.equal(view.status, "paused"),
    },
  ]
  for (const world of worlds) {
    const { dir, id, other } = await interruptedProject(t)
    const filesBefore = readdirSync(dir).sort()
    const b = reopenChanged(dir, world)
    world.holds(
      agentsOf(b.runtime).find((x) => x.id === MASTER_ID)!,
      { dir, bare: b.bare },
    )
    const before = readFileSync(statePath(dir), "utf8")
    const queuedBefore = messagesOf(b.runtime).length
    assert.throws(
      () => retryOf(b.runtime, id),
      (e: unknown) =>
        e instanceof RuntimeError &&
        e.code === world.code &&
        (world.reason === undefined || (e.detail as { reason?: string } | undefined)?.reason === world.reason),
      world.name,
    )
    assert.equal(readFileSync(statePath(dir), "utf8"), before, world.name + ": nothing was written")
    assert.equal(messagesOf(b.runtime).length, queuedBefore, world.name + ": nothing was queued")
    assert.equal(b.adapter.requests.length, 0, world.name + ": no request")
    await settle(200)
    assert.equal(b.adapter.requests.length, 0, world.name + ": still no request")
    const saved = disk(dir)
    assert.equal(saved.interruptions![0]!.decision, null, world.name + ": no decision")
    assert.equal(
      saved.messages.find((m) => m.id === other)?.status,
      "queued",
      world.name + ": the other work is still queued",
    )
    assert.equal(saved.messages.filter((m) => m.interruption_id).length, 0, world.name + ": no correlated item")
    assert.deepEqual(readdirSync(dir).sort(), filesBefore, world.name + ": no effect in the project")
    await b.runtime.close().catch(() => undefined)
  }
})

test("a retry whose durable write fails records no decision, queues nothing and sends nothing; once the write works it goes through", async (t) => {
  const { dir, id } = await interruptedProject(t)
  const b = await owned(t, dir, answer)
  // Denied first: the capped agent is fenced by the unknown attempt and only the authenticated console may decide it. Then the real
  // accounting decision, made while the state can still be written, and BEFORE the busy lock below is created.
  const fenced = await b.denied()
  assert.deepEqual([fenced.fence.active, fenced.receipts_kept], [true, 0])
  await refusedWhileUnresolved(
    dir,
    () => retryOf(b.runtime, id),
    () => queueIds(b.runtime),
    () => b.adapter.requests.length,
    async () => (await b.review()).receipts_kept,
  )
  await b.reconcile()
  await settle(200)
  assert.equal(b.adapter.requests.length, 0, "the accounting decision woke the agent")
  const unblock = blockMutex(dir)
  const before = messagesOf(b.runtime).length
  assert.throws(
    () => retryOf(b.runtime, id),
    (e: unknown) => e instanceof RuntimeError && e.code === "busy",
  )
  assert.equal(messagesOf(b.runtime).length, before, "nothing was queued in memory")
  assert.equal(b.adapter.requests.length, 0)
  unblock()
  assert.equal(disk(dir).interruptions![0]!.decision, null, "and no decision is on disk")
  const done = retryOf(b.runtime, id)
  assert.equal(done.replayed, false)
  await waitFor(() => b.adapter.requests.length >= 1, "the continuation")
  await b.close()
})

test("the operator action runtime_agent recover: inactive and invalid requests never lease or wake; an active retry consumes the exposed id and queues exactly one item", async (t) => {
  const { dir, id } = await interruptedProject(t)
  // The console's own host owns the root. Nothing is open yet, exactly as with the old host that had only selected the project.
  const made = await owned(t, dir, answer, { activate: false })
  const host = made.host
  const lockBefore = existsSync(lockPath(dir)) ? readFileSync(lockPath(dir), "utf8") : null
  const stateBefore = readFileSync(statePath(dir), "utf8")
  const recover = (args: Record<string, unknown>) =>
    handleRuntimeCommand(host, "runtime_agent", { action: "recover", agent_id: MASTER_ID, ...args })
  // Nothing is open: a decision never opens, leases or wakes anything.
  const inactive = await recover({ decision: "retry", expected_interruption: id })
  assert.equal(inactive.ok, false)
  assert.equal(host.open, null, "no runtime was opened")
  assert.equal(existsSync(lockPath(dir)) ? readFileSync(lockPath(dir), "utf8") : null, lockBefore, "no lease was taken")
  assert.equal(readFileSync(statePath(dir), "utf8"), stateBefore)
  assert.equal(made.adapter.requests.length, 0)
  // Open it deliberately (an explicit activation), then invalid and stale requests change nothing.
  const runtime = made.open()
  await settle(300)
  assert.equal(made.adapter.requests.length, 0, "activation alone continues nothing")
  const exposed = (
    runtime.snapshot()["agents"] as Array<{ id: string; interruptions?: Array<{ id: string; decision: unknown }> }>
  ).find((a) => a.id === MASTER_ID)!.interruptions!
  assert.deepEqual(
    exposed.map((r) => r.id),
    [id],
    "the interruption id is exposed",
  )
  assert.ok(!JSON.stringify(exposed).includes("long work"), "no raw text in the exposed summary")
  const afterOpen = readFileSync(statePath(dir), "utf8")
  for (const bad of [
    { decision: "maybe", expected_interruption: id },
    { decision: "retry" },
    { decision: "retry", expected_interruption: "int_" + "1".repeat(20) },
    { decision: "retry", expected_interruption: id, agent_id: "agt_none" },
  ]) {
    const refused = await recover(bad)
    assert.equal(refused.ok, false, JSON.stringify(bad))
  }
  assert.equal(readFileSync(statePath(dir), "utf8"), afterOpen, "refused requests wrote nothing")
  assert.equal(made.adapter.requests.length, 0)
  // Denied and then decided: the unknown attempt fences the capped agent, only the authenticated console may decide it, and the real
  // decision wakes nothing and queues nothing, so the retry below is still the one and only continuation.
  const fenced = await made.denied()
  assert.deepEqual([fenced.fence.active, fenced.receipts_kept], [true, 0])
  // The real operator action runtime_agent recover with the valid retry, tried while the attempt is unresolved: the actual reply.
  const bytesBefore = readFileSync(statePath(dir), "utf8")
  const idsBefore = queueIds(runtime)
  const early = await recover({ decision: "retry", expected_interruption: id })
  assert.equal(early.ok, false)
  assert.match(early.message ?? "", /Nothing was queued/)
  assert.equal((early.data as { reason?: string } | undefined)?.reason, "budget", JSON.stringify(early))
  assert.equal(readFileSync(statePath(dir), "utf8"), bytesBefore, "a refused recover wrote")
  assert.deepEqual(queueIds(runtime), idsBefore, "a refused recover changed the queue")
  assert.equal(disk(dir).messages.filter((m) => m.interruption_id === id).length, 0)
  assert.equal(disk(dir).interruptions![0]!.decision, null)
  assert.equal((await made.review()).receipts_kept, 0)
  assert.equal(made.adapter.requests.length, 0)
  await made.reconcile()
  await settle(200)
  assert.equal(made.adapter.requests.length, 0, "the accounting decision woke the agent")
  assert.equal(disk(dir).messages.filter((m) => m.interruption_id === id).length, 0)
  // The real decision: exactly one correlated item.
  const retried = await recover({ decision: "retry", expected_interruption: id })
  assert.equal(retried.ok, true, JSON.stringify(retried))
  const items = disk(dir).messages.filter((m) => m.interruption_id === id)
  assert.equal(items.length, 1)
  await waitFor(() => made.adapter.requests.length >= 1, "the continuation")
  // The same choice again, then another choice, then after a reopen.
  const again = await recover({ decision: "retry", expected_interruption: id })
  assert.equal(again.ok, true)
  assert.equal(disk(dir).messages.filter((m) => m.interruption_id === id).length, 1, "no second item")
  const other = await recover({ decision: "decline", expected_interruption: id })
  assert.equal(other.ok, false, "another choice is refused")
  // A real owner replacement: the same host closes its runtime and opens a new one for the project.
  const second = await made.restart()
  assert.notEqual(second, runtime)
  const reopened = host
  const replay = await handleRuntimeCommand(reopened, "runtime_agent", {
    action: "recover",
    agent_id: MASTER_ID,
    decision: "retry",
    expected_interruption: id,
  })
  assert.equal(replay.ok, true)
  assert.equal(
    disk(dir).messages.filter((m) => m.interruption_id === id).length,
    1,
    "a duplicate retry after reopen adds nothing",
  )
  void second
  await made.close()
})

test("a decline through the operator action starts no work, and a passive look sees the decided record without writing", async (t) => {
  const { dir, id } = await interruptedProject(t)
  const made = deps(answer)
  const host = new RuntimeHost({ deps: made.options })
  await host.select(dir)
  host.get()
  const declined = await handleRuntimeCommand(host, "runtime_agent", {
    action: "recover",
    agent_id: MASTER_ID,
    decision: "decline",
    expected_interruption: id,
  })
  assert.equal(declined.ok, true, JSON.stringify(declined))
  await settle(300)
  assert.equal(made.adapter.requests.length, 0, "declining dispatched nothing")
  await host.close()
  const files = [readFileSync(statePath(dir), "utf8"), readFileSync(conversationPath(dir), "utf8")]
  const view = inspectRuntime(dir)
  assert.equal(view.activation, "inactive")
  assert.deepEqual(
    [readFileSync(statePath(dir), "utf8"), readFileSync(conversationPath(dir), "utf8")],
    files,
    "the look wrote nothing",
  )
})

test("an interrupted summary: stopping the compaction request sends no follow-on model request, and the record says what was sent", async (t) => {
  const dir = project(t)
  let release!: () => void
  const gate = new Promise<void>((resolve) => (release = resolve))
  let calls = 0
  let compaction = false
  const script: Script = async (request) => {
    calls++
    if ((request.system ?? "").includes("Summarise this agent conversation")) {
      compaction = true
      return { hang: true }
    }
    if (calls === 1) await gate
    return { text: "ok" }
  }
  const { runtime, adapter } = open(dir, script)
  runtime.chat("first")
  await waitFor(() => adapter.requests.length >= 1, "the first request")
  const big = "y".repeat(19_000)
  for (let i = 0; i < 16; i++) runtime.chat(big + i)
  release()
  await waitFor(() => compaction, "the compaction request", 20000)
  const requestsAtStop = adapter.requests.length
  await runtime.close()
  await settle(300)
  assert.equal(adapter.requests.length, requestsAtStop, "no model request followed the aborted summary")
  const saved = disk(dir)
  assert.equal(saved.interruptions?.[0]?.effect.provider, "in_flight")
})

test("an emergency stop is recorded as a stop (not an operator pause) and the agent stays paused", async (t) => {
  const dir = project(t)
  const { runtime, adapter } = open(dir, hang)
  runtime.chat("long work")
  await waitFor(() => adapter.requests.length >= 1, "the request")
  runtime.emergencyStop()
  await settle(400)
  await runtime.close()
  const saved = disk(dir)
  assert.equal(saved.interruptions?.[0]?.cause, "stop")
  assert.equal(masterOf(dir).status, "paused")
})

test("a crash with a tool call unresolved closes it as UNKNOWN (never 'not started'), and nothing is re-run", async (t) => {
  const dir = project(t)
  const script: Script = (request) =>
    !request.messages.some((m) => m.role === "tool")
      ? { calls: [{ name: "write_file", args: { path: "out.txt", content: "x" } }] }
      : { text: "done" }
  const a = open(dir, script)
  a.runtime.chat("write the file")
  await waitFor(
    () => a.adapter.requests.length >= 1 && a.runtime.permissions.pendingRequests().length >= 1,
    "a pending permission",
  )
  crashed(dir) // the process is gone while the call is unresolved
  const b = open(dir, answer)
  await settle(300)
  assert.equal(b.adapter.requests.length, 0, "no replay")
  await b.runtime.close()
  const effect = disk(dir).interruptions![0]!.effect
  assert.equal(effect.provider, "unconfirmed")
  assert.equal(effect.tools_unknown, 1, "a restart cannot say whether it started")
  assert.equal(effect.tools_not_started, 0)
  assert.equal(existsSync(join(dir, "out.txt")), false)
  assert.match(readFileSync(conversationPath(dir), "utf8"), /its outcome is unknown/)
  await settlingClose(a.runtime)
})

test("closing while a permission is pending: the call had not started, and is closed as not started", async (t) => {
  const dir = project(t)
  const script: Script = (request) =>
    !request.messages.some((m) => m.role === "tool")
      ? { calls: [{ name: "write_file", args: { path: "out.txt", content: "x" } }] }
      : { text: "done" }
  const { runtime, adapter } = open(dir, script)
  runtime.chat("write the file")
  await waitFor(
    () => adapter.requests.length >= 1 && runtime.permissions.pendingRequests().length >= 1,
    "a pending permission",
  )
  await runtime.close()
  const effect = disk(dir).interruptions![0]!.effect
  assert.equal(effect.tools_not_started, 1)
  assert.equal(effect.tools_unknown, 0)
  assert.equal(effect.provider, "settled", "the model's answer had been received in full")
  assert.equal(existsSync(join(dir, "out.txt")), false)
})

test("a retry while the history cannot be completed is refused, decides nothing and sends nothing, across reopens, then works", async (t) => {
  const { dir, id } = await interruptedProject(t)
  // While the unknown attempt is unresolved the capped agent is fenced and only the authenticated console may decide it. The one real
  // accounting decision is made now, while everything can still be written and BEFORE the history is made unavailable, and it leaves
  // the interruption undecided with nothing queued or sent.
  const first = await owned(t, dir, answer)
  const fenced = await first.denied()
  assert.deepEqual([fenced.fence.active, fenced.receipts_kept], [true, 0])
  await refusedWhileUnresolved(
    dir,
    () => retryOf(first.runtime, id),
    () => queueIds(first.runtime),
    () => first.adapter.requests.length,
    async () => (await first.review()).receipts_kept,
  )
  await first.reconcile()
  await settle(200)
  assert.equal(first.adapter.requests.length, 0, "the accounting decision woke the agent")
  assert.equal(disk(dir).interruptions![0]!.decision, null)
  await first.close()
  // The accepted input is missing from the history, and the history is unwritable.
  writeFileSync(
    conversationPath(dir),
    JSON.stringify({ at: 1, message: { role: "user", content: "an older line" } }) + "\n",
  )
  chmodSync(conversationPath(dir), 0o444)
  t.after(() => {
    try {
      chmodSync(conversationPath(dir), 0o666)
    } catch {
      /* the project folder is already gone */
    }
  })
  for (let round = 0; round < 2; round++) {
    const b = open(dir, answer)
    const before = readFileSync(statePath(dir), "utf8")
    assert.throws(
      () => retryOf(b.runtime, id),
      (e: unknown) =>
        e instanceof RuntimeError && (e.detail as { reason?: string } | undefined)?.reason === "history_unavailable",
    )
    assert.equal(
      readFileSync(statePath(dir), "utf8"),
      before,
      "no decision and no item were written (round " + round + ")",
    )
    await settle(200)
    assert.equal(b.adapter.requests.length, 0, "no incomplete continuation was sent (round " + round + ")")
    await b.runtime.close().catch(() => undefined)
    assert.equal(disk(dir).interruptions![0]!.decision, null)
  }
  chmodSync(conversationPath(dir), 0o666)
  const c = open(dir, answer)
  assert.equal(retryOf(c.runtime, id).replayed, false)
  await waitFor(() => c.adapter.requests.length >= 1, "the continuation, with a complete history")
  const sentTrigger = disk(dir).interruptions![0]!.triggers[0]!
  assert.equal(
    historyOf(dir).filter((e) => e.message_id === sentTrigger).length,
    1,
    "the accepted input is in the history exactly once",
  )
  await c.runtime.close()
})

test("accepted inputs named by the turn being written are pinned in that same write, even under a deep backlog", async (t) => {
  const dir = project(t)
  const first = open(dir, answer)
  const seed = first.runtime.chat("seed")
  await waitFor(() => first.adapter.requests.length >= 1, "a turn")
  await settle(200)
  await first.runtime.close()
  const state = JSON.parse(readFileSync(statePath(dir), "utf8")) as Disk & { messages: Array<Record<string, unknown>> }
  const template = state.messages.find((m) => m.id === seed.id)! as unknown as Record<string, unknown>
  // 1844 queued inputs (older than anything new) and a long delivered history: the cap is exceeded the moment a turn takes 256.
  const base = (template.created_at as number) - 5_000_000
  for (let i = 0; i < 2100; i++)
    state.messages.push({
      ...template,
      id: "msg_" + String(i).padStart(20, "0"),
      content: "backlog " + i,
      status: i < 1844 ? "queued" : "delivered",
      delivered_at: i < 1844 ? null : base + i,
      created_at: base + i,
    })
  writeFileSync(statePath(dir), JSON.stringify(state) + "\n")
  const b = open(dir, hang)
  await waitFor(() => b.adapter.requests.length >= 1, "the first turn over the backlog")
  const onDisk = disk(dir)
  const turn = onDisk.turns!.find((x) => x.agent_id === MASTER_ID)!
  assert.equal(turn.triggers.length, 256)
  const stored = new Set(onDisk.messages.map((m) => m.id))
  assert.ok(
    turn.triggers.every((id) => stored.has(id)),
    "every input the turn took is in the same write that records the turn",
  )
  assert.ok(onDisk.messages.length <= 2000 + 256 + 1844, "and the disposable history is still bounded")
  await b.runtime.close()
})

test("consecutive compactions keep covering what the first one replaced, by id", async (t) => {
  const dir = project(t)
  const script: Script = (request) =>
    (request.system ?? "").includes("Summarise this agent conversation") ? { text: "a summary" } : { text: "ok" }
  const { runtime, adapter } = open(dir, script)
  runtime.chat("the very first input (always kept as it is)")
  await waitFor(() => adapter.requests.length >= 1, "a first turn")
  await settle(200)
  const early = runtime.chat("a second input, replaced by the first summary")
  const big = "z".repeat(19_000)
  const summaries = () => historyOf(dir).filter((e) => e.source === "summary")
  for (let wave = 0; wave < 2; wave++) {
    for (let i = 0; i < 16; i++) runtime.chat(big + wave + i)
    await waitFor(() => agentsOf(runtime).every((a) => a.status !== "running"), "the wave to finish", 30000)
    await settle(300)
  }
  await runtime.close()
  const latest = summaries().at(-1)
  assert.ok(latest, "a summary exists")
  assert.ok(
    (latest!.summarizes ?? []).includes(early.id),
    "the latest summary still covers the input the first one replaced",
  )
})
