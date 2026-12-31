/**
 * OC21-A41-K1: an acknowledgement is one durable decision on a row that was really delivered, and nothing else.
 *
 * acknowledge used to flip any row of the recipient (a queued row, a dropped one, even the retired dispatch of a cancelled task) to
 * acknowledged and only scheduled the save. A valid acknowledgement now commits through the atomic writer before the reply and before
 * the event, only for exactly one row that was durably delivered to that recipient with consistent times, and never repairs a row,
 * never settles anything (a turn, an interruption, a task, a dependent) and never counts as completion.
 *
 * Titles carry the tag of the run reported with the file. RED fails on the current acknowledge, CONTROL passes today. Every world is
 * private, with an inert scripted adapter and an owned destination that must receive nothing.
 */
import assert from "node:assert/strict"
import fs, { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { syncBuiltinESMExports } from "node:module"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test, type TestContext } from "node:test"
import { CredentialStore, MemoryBackend } from "../../../src/runtime/credentials.js"
import { MASTER_ID, NativeRuntime, RuntimeError, UnconfirmedWriteError } from "../../../src/runtime/runtime.js"
import { defaultSettings, validSettings } from "../../../src/runtime/settings.js"
import { FakeProvider } from "./fake-provider.js"
import { isMaster, lastUser, ScriptedAdapter, type Reply, type Script } from "./scripted-provider.js"

/** A saved document or a view, read loosely. */
type Doc = Record<string, any>

const statePath = (dir: string) => join(dir, ".opencomms", "runtime", "state.json")
const bytes = (dir: string) => readFileSync(statePath(dir), "utf8")
const disk = (dir: string): Doc => JSON.parse(bytes(dir)) as Doc
const rowOf = (dir: string, id: string): Doc => (disk(dir).messages as Doc[]).find((m) => m.id === id)!
const settle = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))
const waitFor = async (check: () => boolean, what: string, ms = 10_000) => {
  const until = Date.now() + ms
  while (!check()) {
    if (Date.now() > until) throw new Error("Timed out waiting for " + what)
    await settle(10)
  }
}
const attempt = <T>(call: () => T): { value: T | undefined; error: unknown } => {
  try {
    return { value: call(), error: null }
  } catch (error) {
    return { value: undefined, error }
  }
}
const typed = (code: string) => (error: unknown) => error instanceof RuntimeError && error.code === code
/** A promise or the end of a bound, with the bound's timer cleared either way, so a fixture never leaks a timer of its own. */
const within = async <T>(promise: Promise<T>, ms: number): Promise<T | undefined> => {
  let guard: NodeJS.Timeout | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<undefined>((resolve) => {
        guard = setTimeout(() => resolve(undefined), ms)
      }),
    ])
  } finally {
    clearTimeout(guard)
  }
}
/** Count the REAL replacements of the state file. It calls through and changes nothing. */
function countReplacements(t: TestContext) {
  const original = fs.renameSync
  let count = 0
  t.mock.method(fs, "renameSync", (from: string, to: string) => {
    if (String(to).endsWith("state.json")) count++
    return original(from, to)
  })
  syncBuiltinESMExports()
  t.after(() => {
    try {
      t.mock.restoreAll()
    } finally {
      syncBuiltinESMExports()
    }
  })
  return () => count
}

interface Seen {
  type: string
  text: string
  file: string
}
async function world(t: TestContext, script: Script = () => ({ text: "ok" })) {
  const provider = await new FakeProvider().start()
  const root = mkdtempSync(join(tmpdir(), "oc-ack-"))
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
  const valid = validSettings(s)
  const adapter = new ScriptedAdapter(script)
  const seen: Seen[] = []
  const opened: NativeRuntime[] = []
  const make = () => {
    const runtime = new NativeRuntime({
      projectDir: dir,
      loadSettings: () => valid,
      saveSettings: (next) => next,
      credentials: new CredentialStore(new MemoryBackend(), {}),
      adapterFor: () => adapter,
    })
    runtime.subscribe((event) => {
      let file = ""
      try {
        file = bytes(dir)
      } catch {
        file = ""
      }
      seen.push({ type: event.type, text: JSON.stringify(event), file })
    })
    opened.push(runtime)
    return runtime
  }
  const first = make()
  t.after(async () => {
    try {
      for (const runtime of [...opened].reverse())
        await within(
          runtime.close().catch(() => undefined),
          10_000,
        )
    } finally {
      await provider.stop()
      rmSync(root, { recursive: true, force: true })
    }
    assert.equal(provider.requests.length, 0, "the owned destination received a request")
  })
  return {
    runtime: first,
    adapter,
    dir,
    seen,
    async reopen() {
      await opened
        .at(-1)!
        .close()
        .catch(() => undefined)
      return make()
    },
    async reseed(edit: (doc: Doc) => void) {
      await opened
        .at(-1)!
        .close()
        .catch(() => undefined)
      const doc = JSON.parse(readFileSync(statePath(dir), "utf8")) as Doc
      edit(doc)
      writeFileSync(statePath(dir), JSON.stringify(doc) + "\n")
      return make()
    },
  }
}

const worker = (runtime: NativeRuntime, name: string) => runtime.deploy("user", { name, template: "general" }).id
type Patch = { status?: string }
type Update = (actor: string, task: string, change: Patch, options?: { operation_id?: string }) => unknown
const cancel = (runtime: NativeRuntime, task: string) =>
  (runtime.updateTask as unknown as Update).call(
    runtime,
    "user",
    task,
    { status: "cancelled" },
    { operation_id: "op-k1" },
  )

/** A message a worker really took in a turn: a delivered row that requires an acknowledgement. */
async function delivered(t: TestContext, priority: "important" | "normal" = "important") {
  const w = await world(t)
  const a = worker(w.runtime, "A")
  const b = worker(w.runtime, "B")
  w.runtime.start()
  const id = w.runtime.sendMessage(MASTER_ID, a, "please note this", priority, null, null)
  await waitFor(() => rowOf(w.dir, id)?.status === "delivered", "the delivery")
  await w.runtime.idle(10_000)
  w.runtime.flush()
  return { w, a, b, id }
}
/** A row that is still queued: its owner is paused, so it never took it. */
async function queued(t: TestContext) {
  const w = await world(t)
  const a = worker(w.runtime, "A")
  w.runtime.setPaused("user", a, true)
  const id = w.runtime.sendMessage(MASTER_ID, a, "not taken yet", "important", null, null)
  w.runtime.flush()
  assert.equal(rowOf(w.dir, id).status, "queued", "SETUP: the row is still queued")
  return { w, a, id }
}

function loseAck(t: TestContext, match: (document: string) => boolean) {
  const original = fs.renameSync
  let fired = false
  t.mock.method(fs, "renameSync", (from: string, to: string) => {
    if (!String(to).endsWith("state.json") || fired || !match(readFileSync(String(from), "utf8")))
      return original(from, to)
    fired = true
    original(from, to)
    throw new Error("the acknowledgement was lost")
  })
  syncBuiltinESMExports()
  t.after(() => {
    try {
      t.mock.restoreAll()
    } finally {
      syncBuiltinESMExports()
    }
  })
  return () => fired
}
function refuseNextWrite(runtime: NativeRuntime): () => void {
  const lease = (runtime as unknown as { lease: { fenced: (fn: () => void, retries?: number) => void } }).lease
  const original = lease.fenced.bind(lease)
  let armed = true
  lease.fenced = (fn, retries) => {
    if (!armed) return original(fn, retries)
    armed = false
    throw new Error("disk went away")
  }
  return () => {
    armed = false
    lease.fenced = original
  }
}

// =========================================================================================================================
// A valid acknowledgement
// =========================================================================================================================

test("CONTROL (red before K1):a valid acknowledgement of a delivered row is saved when it returns and heard only after it is saved", async (t) => {
  const { w, a, id } = await delivered(t)
  const replacements = countReplacements(t)
  const heard = w.seen.length
  w.runtime.acknowledge(a, id) // no flush: what is on disk now is what a crash right now would leave
  assert.equal(replacements(), 1, "exactly one replacement of the saved state carried it")
  const row = rowOf(w.dir, id)
  assert.equal(row.status, "acknowledged", "committed before it returned")
  assert.equal(typeof row.acked_at, "number")
  assert.ok(row.acked_at >= row.delivered_at, "a real time, after the delivery")
  const event = w.seen.slice(heard).find((entry) => entry.type === "message_status")
  assert.ok(event, "the change was announced")
  assert.match(
    event.file,
    new RegExp(`"id":"${id}"[^}]*"status":"acknowledged"|"status":"acknowledged"[^}]*"id":"${id}"`),
    "after it was saved",
  )
})

test("CONTROL (red before K1):a repeat for the same recipient does nothing: no new time, no write, no event, also after a restart", async (t) => {
  const { w, a, id } = await delivered(t)
  const replacements = countReplacements(t)
  w.runtime.acknowledge(a, id)
  const first = rowOf(w.dir, id).acked_at as number
  const saved = bytes(w.dir)
  const made = replacements()
  const heard = w.seen.length
  w.runtime.acknowledge(a, id)
  w.runtime.acknowledge(a, id) // back to back
  assert.equal(replacements(), made, "no replacement of the saved state (identical bytes alone could hide a rewrite)")
  assert.equal(bytes(w.dir), saved, "nothing was written")
  assert.equal(
    w.seen.slice(heard).filter((entry) => entry.type === "message_status").length,
    0,
    "and nothing was announced",
  )
  const again = await w.reopen()
  again.acknowledge(a, id)
  again.flush()
  assert.equal(rowOf(w.dir, id).acked_at, first, "the time is the first one, after a restart too")
})

test("CONTROL: an optional acknowledgement of a delivered row that requires none is still supported", async (t) => {
  const { w, a, id } = await delivered(t, "normal")
  assert.equal(rowOf(w.dir, id).requires_ack, false, "SETUP: this row requires no acknowledgement")
  w.runtime.acknowledge(a, id)
  w.runtime.flush()
  assert.equal(rowOf(w.dir, id).status, "acknowledged")
})

// =========================================================================================================================
// What an acknowledgement is refused for
// =========================================================================================================================

test("CONTROL (red before K1):a row that is still queued is refused and not touched", async (t) => {
  const { w, a, id } = await queued(t)
  const before = bytes(w.dir)
  const outcome = attempt(() => w.runtime.acknowledge(a, id))
  assert.ok(outcome.error instanceof RuntimeError, `refused, not ${String(outcome.error)}`)
  w.runtime.flush()
  assert.equal(bytes(w.dir), before)
  assert.equal(rowOf(w.dir, id).status, "queued", "an acknowledgement is never a delivery")
  assert.equal(rowOf(w.dir, id).acked_at, null)
})

test("CONTROL (red before K1):the retired dispatch of a cancelled task (a dropped row) is refused and stays a recorded drop", async (t) => {
  const w = await world(t)
  const a = worker(w.runtime, "A")
  w.runtime.setPaused("user", a, true)
  w.runtime.createTask("user", {
    title: "work",
    description: "do it",
    criteria: [],
    priority: "normal",
    depends_on: [],
    assign_to: a,
  })
  w.runtime.flush()
  const task = (disk(w.dir).tasks as Doc[])[0]!
  const row = task.assignment.dispatch as string
  cancel(w.runtime, task.id)
  w.runtime.flush()
  assert.equal(rowOf(w.dir, row).status, "dropped", "SETUP: the cancel retired the dispatch")
  const before = bytes(w.dir)
  const outcome = attempt(() => w.runtime.acknowledge(a, row))
  assert.ok(outcome.error instanceof RuntimeError, `refused, not ${String(outcome.error)}`)
  w.runtime.flush()
  assert.equal(bytes(w.dir), before, "nothing changed")
  assert.equal(rowOf(w.dir, row).status, "dropped")
  assert.ok(String(rowOf(w.dir, row).drop_reason).length > 0)
  assert.equal((disk(w.dir).tasks as Doc[])[0]!.control.kind, "cancelled", "and the control is as it was")
})

test("CONTROL: another agent cannot acknowledge the row, and gets the same answer as for a missing row", async (t) => {
  const { w, b, id } = await delivered(t)
  const before = bytes(w.dir)
  const forged = attempt(() => w.runtime.acknowledge(b, id))
  const missing = attempt(() => w.runtime.acknowledge(b, "msg_" + "0".repeat(20)))
  assert.ok(typed("not_found")(forged.error), String(forged.error))
  assert.equal(
    (forged.error as Error).message,
    (missing.error as Error).message,
    "no difference that tells a row exists",
  )
  w.runtime.flush()
  assert.equal(bytes(w.dir), before)
  assert.equal(rowOf(w.dir, id).status, "delivered")
})

test("CONTROL (red before K1):an id that two retained rows share is refused and neither row is touched", async (t) => {
  const { w, a, id } = await delivered(t)
  const runtime = await w.reseed((doc) => {
    const row = (doc.messages as Doc[]).find((m) => m.id === id)!
    ;(doc.messages as Doc[]).push({ ...row, content: "the same id, another row" })
  })
  runtime.flush()
  const before = bytes(w.dir)
  const outcome = attempt(() => runtime.acknowledge(a, id))
  assert.ok(typed("conflict")(outcome.error), `a typed conflict, not ${String(outcome.error)}`)
  runtime.flush()
  assert.equal(bytes(w.dir), before)
})

test("CONTROL (red before K1):a delivered row with a malformed delivery is refused and never repaired as a new delivery", async (t) => {
  const { w, a, id } = await delivered(t)
  const runtime = await w.reseed((doc) => {
    ;(doc.messages as Doc[]).find((m) => m.id === id)!.delivered_at = null
  })
  runtime.flush()
  const before = bytes(w.dir)
  const outcome = attempt(() => runtime.acknowledge(a, id))
  assert.ok(typed("conflict")(outcome.error), `a typed conflict, not ${String(outcome.error)}`)
  runtime.flush()
  assert.equal(bytes(w.dir), before, "the row is exactly as it was")
  assert.equal(rowOf(w.dir, id).delivered_at, null)
})

test("CONTROL (red before K1):a row that is delivered only in memory (the saved state still shows it queued) is refused", async (t) => {
  const { w, a, id } = await queued(t)
  const live = (w.runtime as unknown as { messages: Doc[] }).messages.find((m) => m.id === id)!
  live.status = "delivered"
  live.delivered_at = Date.now()
  const before = bytes(w.dir)
  const outcome = attempt(() => w.runtime.acknowledge(a, id))
  assert.ok(typed("conflict")(outcome.error), `a typed conflict, not ${String(outcome.error)}`)
  assert.equal(bytes(w.dir), before, "nothing was written on top of a delivery that was never saved")
  assert.equal(live.status, "delivered", "and memory was not moved on")
  assert.equal(live.acked_at ?? null, null)
})

test("CONTROL: a closed owner refuses the acknowledgement and changes nothing", async (t) => {
  const { w, a, id } = await delivered(t)
  await w.runtime.close()
  const before = bytes(w.dir)
  const outcome = attempt(() => w.runtime.acknowledge(a, id))
  assert.ok(outcome.error instanceof RuntimeError, String(outcome.error))
  assert.equal(bytes(w.dir), before)
})

// =========================================================================================================================
// Failure of the write
// =========================================================================================================================

test("CONTROL (red before K1):a definite refusal of the write leaves the row delivered, and the retry commits exactly once", async (t) => {
  const { w, a, id } = await delivered(t)
  const before = bytes(w.dir)
  const restore = refuseNextWrite(w.runtime)
  const outcome = attempt(() => w.runtime.acknowledge(a, id))
  restore()
  assert.ok(outcome.error instanceof Error, "the refusal is the answer, not a success")
  assert.equal(bytes(w.dir), before)
  const live = (w.runtime as unknown as { messages: Doc[] }).messages.find((m) => m.id === id)!
  assert.equal(live.status, "delivered", "memory did not move")
  w.runtime.acknowledge(a, id)
  assert.equal(rowOf(w.dir, id).status, "acknowledged")
  const stamp = rowOf(w.dir, id).acked_at
  w.runtime.acknowledge(a, id)
  assert.equal(rowOf(w.dir, id).acked_at, stamp, "committed exactly once")
})

test("CONTROL (red before K1):a proven late commit is saved with a warning, announced once and idempotent after", async (t) => {
  const { w, a, id } = await delivered(t)
  const fired = loseAck(t, (document) => /"status":"acknowledged"/.test(document))
  const heard = w.seen.length
  const outcome = attempt(() => w.runtime.acknowledge(a, id))
  assert.equal(fired(), true, "the replacement happened while the acknowledgement ran and its confirmation was lost")
  assert.equal(
    outcome.error,
    null,
    `the exact bytes are on disk, so it is a success with a warning, not ${String(outcome.error)}`,
  )
  const stamp = rowOf(w.dir, id).acked_at
  assert.equal(rowOf(w.dir, id).status, "acknowledged")
  assert.equal(w.seen.slice(heard).filter((entry) => entry.type === "message_status").length, 1, "announced once")
  w.runtime.acknowledge(a, id)
  assert.equal(rowOf(w.dir, id).acked_at, stamp)
})

test("CONTROL (red before K1):an unknown outcome freezes the owner: a second acknowledgement issues nothing and a reopen finds exactly one", async (t) => {
  const { w, a, id } = await delivered(t)
  const fired = loseAck(t, (document) => /"status":"acknowledged"/.test(document))
  ;(w.runtime as unknown as { confirmWrite: () => string }).confirmWrite = () => "unknown"
  const first = attempt(() => w.runtime.acknowledge(a, id))
  assert.equal(fired(), true, "SETUP: the replacement happened and the readback proves nothing")
  assert.ok(first.error instanceof UnconfirmedWriteError, `an unconfirmed answer, not ${String(first.error)}`)
  const stamp = rowOf(w.dir, id).acked_at
  const second = attempt(() => w.runtime.acknowledge(a, id))
  assert.ok(second.error instanceof RuntimeError, "the frozen owner issues no second acknowledgement")
  assert.equal(rowOf(w.dir, id).acked_at, stamp, "no second time was written")
  const again = await w.reopen()
  again.acknowledge(a, id)
  assert.equal(rowOf(w.dir, id).acked_at, stamp, "a reopen finds exactly the one that was saved")
})

test("CONTROL (red before K1):an observer that throws or comes back in from the event neither breaks nor repeats the acknowledgement", async (t) => {
  const { w, a, id } = await delivered(t)
  let reentered = 0
  w.runtime.subscribe((event) => {
    if (event.type !== "message_status") return
    reentered++
    w.runtime.acknowledge(a, id) // comes back in
    throw new Error("an observer that fails")
  })
  assert.doesNotThrow(() => w.runtime.acknowledge(a, id))
  const stamp = rowOf(w.dir, id).acked_at
  assert.equal(rowOf(w.dir, id).status, "acknowledged")
  assert.equal(reentered, 1, "heard once")
  w.runtime.acknowledge(a, id)
  assert.equal(rowOf(w.dir, id).acked_at, stamp)
})

// =========================================================================================================================
// An acknowledgement settles nothing
// =========================================================================================================================

test("CONTROL: acknowledging a delivered dispatch of a cancelled task changes no control, effect, status or dependent", async (t) => {
  const w = await world(t)
  const a = worker(w.runtime, "A")
  w.runtime.start()
  w.runtime.createTask("user", {
    title: "first",
    description: "do it",
    criteria: [],
    priority: "normal",
    depends_on: [],
    assign_to: a,
  })
  w.runtime.flush()
  const first = (disk(w.dir).tasks as Doc[])[0]!
  w.runtime.createTask("user", {
    title: "after",
    description: "next",
    criteria: [],
    priority: "normal",
    depends_on: [first.id],
    assign_to: a,
  })
  await waitFor(() => rowOf(w.dir, first.assignment.dispatch).status === "delivered", "the delivery")
  await w.runtime.idle(10_000)
  w.runtime.flush()
  cancel(w.runtime, first.id)
  w.runtime.flush()
  const control = JSON.stringify((disk(w.dir).tasks as Doc[]).find((task) => task.id === first.id)!.control)
  const dependent = JSON.stringify((disk(w.dir).tasks as Doc[]).find((task) => task.title === "after"))
  w.runtime.acknowledge(a, first.assignment.dispatch)
  w.runtime.flush()
  assert.equal(
    rowOf(w.dir, first.assignment.dispatch).status,
    "acknowledged",
    "the row is acknowledged and nothing more",
  )
  const after = (disk(w.dir).tasks as Doc[]).find((task) => task.id === first.id)!
  assert.equal(JSON.stringify(after.control), control, "the control and its effects are as they were")
  assert.equal(after.status, "cancelled")
  assert.equal(
    JSON.stringify((disk(w.dir).tasks as Doc[]).find((task) => task.title === "after")),
    dependent,
    "no dependent moved",
  )
})

// =========================================================================================================================
// Through the real tool in the controlled native runner
// =========================================================================================================================

test("a worker acknowledges through the real acknowledge_message tool, and the file already holds it when the tool's answer reaches the model", async (t) => {
  const answers: string[] = []
  const onDisk: Array<string | undefined> = []
  const place = { dir: "", id: "" }
  const w = await world(t, (request): Reply => {
    if (isMaster(request)) return { text: "Noted." }
    const last = request.messages.at(-1)
    if (last?.role === "tool") {
      // This is the tool boundary: the model is being handed the answer, and what the saved state holds at this very moment is read.
      answers.push(last.content)
      onDisk.push(rowOf(place.dir, place.id)?.status)
      return { text: "Done." }
    }
    const message = /msg_[0-9a-f]{20}/.exec(lastUser(request))?.[0]
    return /acknowledge with acknowledge_message/.test(lastUser(request)) && message
      ? { calls: [{ name: "acknowledge_message", args: { message_id: message } }] }
      : { text: "Nothing to do." }
  })
  place.dir = w.dir
  const a = worker(w.runtime, "A")
  w.runtime.start()
  const id = w.runtime.sendMessage(MASTER_ID, a, "please act now", "important", null, null)
  place.id = id
  await waitFor(() => answers.length === 1, "the tool's answer")
  assert.deepEqual(answers, ["Acknowledged."])
  assert.deepEqual(onDisk, ["acknowledged"], "committed before the answer left the tool")
  await w.runtime.idle(10_000)
  assert.ok(rowOf(w.dir, id).acked_at >= rowOf(w.dir, id).delivered_at)
})

// =========================================================================================================================
// R1: the proof is the CURRENT owning file, on the first acknowledgement and on a repeat
// =========================================================================================================================

test("CONTROL (red before K1):a state file that was removed under a live lease is not recreated by an acknowledgement, first or repeated", async (t) => {
  const { w, a, id } = await delivered(t)
  rmSync(statePath(w.dir), { force: true })
  const first = attempt(() => w.runtime.acknowledge(a, id))
  assert.ok(typed("conflict")(first.error), `a typed conflict, not ${String(first.error)}`)
  assert.equal(existsSync(statePath(w.dir)), false, "a delivery that is not there any more was not resurrected")
  // The same on a repeat: an acknowledgement that was valid, then the file went away.
  const kept = await delivered(t)
  kept.w.runtime.acknowledge(kept.a, kept.id)
  rmSync(statePath(kept.w.dir), { force: true })
  const repeat = attempt(() => kept.w.runtime.acknowledge(kept.a, kept.id))
  assert.ok(typed("conflict")(repeat.error), `a repeat is not answered from a cache: ${String(repeat.error)}`)
  assert.equal(existsSync(statePath(kept.w.dir)), false)
})

test("CONTROL (red before K1):a state file that was replaced by another is neither relied on nor rewritten, first or repeated", async (t) => {
  const { w, a, id } = await delivered(t)
  const foreign =
    JSON.stringify({
      schema_version: 1,
      agents: [],
      tasks: [],
      messages: [],
      notes: [],
      notifications: [],
      stats: {},
    }) + "\n"
  writeFileSync(statePath(w.dir), foreign)
  const first = attempt(() => w.runtime.acknowledge(a, id))
  assert.ok(typed("conflict")(first.error), `a typed conflict, not ${String(first.error)}`)
  assert.equal(bytes(w.dir), foreign, "the other writer's state was not rewritten")
  const kept = await delivered(t)
  kept.w.runtime.acknowledge(kept.a, kept.id)
  writeFileSync(statePath(kept.w.dir), foreign)
  const repeat = attempt(() => kept.w.runtime.acknowledge(kept.a, kept.id))
  assert.ok(typed("conflict")(repeat.error), `a repeat is not answered from a cache: ${String(repeat.error)}`)
  assert.equal(bytes(kept.w.dir), foreign)
})

test("CONTROL (red before K1):a row whose creation or routing differs from the saved one is refused, though its time and recipient match", async (t) => {
  for (const change of [
    (row: Doc) => (row.from = "user"),
    (row: Doc) => (row.created_at = (row.created_at as number) - 5),
    (row: Doc) => (row.hops = 3),
    (row: Doc) => (row.priority = "urgent"),
  ]) {
    const { w, a, id } = await delivered(t)
    const live = (w.runtime as unknown as { messages: Doc[] }).messages.find((m) => m.id === id)!
    change(live) // only in memory: the owning file still holds the real row
    const before = bytes(w.dir)
    const outcome = attempt(() => w.runtime.acknowledge(a, id))
    assert.ok(typed("conflict")(outcome.error), `a typed conflict, not ${String(outcome.error)}`)
    assert.equal(bytes(w.dir), before)
  }
})

// =========================================================================================================================
// R2: an acknowledgement releases nothing, and the rows that need one are kept
// =========================================================================================================================

test("CONTROL: an acknowledgement of a row of an interrupted turn leaves the interruption pending and the owner held", async (t) => {
  const gate = (() => {
    let release: () => void = () => undefined
    const opened = new Promise<void>((resolve) => (release = resolve))
    t.after(() => release())
    return { opened, release }
  })()
  const w = await world(t, async (request): Promise<Reply> => {
    if (isMaster(request)) return { text: "Noted." }
    await new Promise<void>((resolve) => {
      void gate.opened.then(resolve)
      request.signal?.addEventListener("abort", () => resolve(), { once: true })
    })
    return { text: "Done." }
  })
  const a = worker(w.runtime, "A")
  w.runtime.start()
  const id = w.runtime.sendMessage(MASTER_ID, a, "please act now", "important", null, null)
  await waitFor(() => rowOf(w.dir, id)?.status === "delivered", "the delivery")
  await waitFor(() => w.adapter.requests.some((request) => !isMaster(request)), "the held turn")
  w.runtime.emergencyStop()
  await waitFor(() => w.runtime.interruptionViews(a).some((view) => view.decision === null), "the interruption")
  w.runtime.flush()
  const status = w.runtime.agent(a)!.status
  w.runtime.acknowledge(a, id)
  w.runtime.flush()
  assert.equal(rowOf(w.dir, id).status, "acknowledged", "the row is acknowledged")
  assert.equal(
    w.runtime.interruptionViews(a).filter((view) => view.decision === null).length,
    1,
    "and the interruption still waits for an explicit decision",
  )
  assert.equal(w.runtime.agent(a)!.status, status, "the owner was not released")
})

test("CONTROL: delivered rows that still need an acknowledgement are never trimmed, whatever else history pressure removes", async (t) => {
  const { w, a, id } = await delivered(t)
  const template = rowOf(w.dir, id)
  const rows: Doc[] = []
  for (let i = 0; i < 50; i++)
    rows.push({
      ...template,
      id: "msg_" + (i + 1).toString(16).padStart(20, "0"),
      created_at: 1_000 + i,
      acked_at: null,
    })
  for (let i = 0; i < 2_000; i++)
    rows.push({
      ...template,
      id: "msg_" + (i + 5_000).toString(16).padStart(20, "0"),
      created_at: 10_000 + i,
      requires_ack: false,
      status: "acknowledged",
      acked_at: template.delivered_at,
    })
  const trimmed = (w.runtime as unknown as { trimmed(list: Doc[]): Doc[] }).trimmed(rows)
  assert.ok(trimmed.length <= 2_000, "the retained rows stay within the cap")
  const kept = new Set(trimmed.map((row) => row.id))
  for (let i = 0; i < 50; i++)
    assert.ok(kept.has("msg_" + (i + 1).toString(16).padStart(20, "0")), `required row ${i} is still there`)
  void a
})

// =========================================================================================================================
// C1: consistency of the rows, the file at the fence, and a backlog over the cap
// =========================================================================================================================

const CONTRADICTIONS: Array<[string, (row: Doc) => void]> = [
  ["a drop reason on a delivered row", (row) => (row.drop_reason = "dropped once")],
  ["a creation time that is not a time", (row) => (row.created_at = "yesterday")],
  ["a delivery before the creation", (row) => (row.delivered_at = (row.created_at as number) - 10)],
]
for (const [what, edit] of CONTRADICTIONS) {
  test(`CONTROL (red before C1):${what}: refused on the first call, in the saved row and in the live row alike, and nothing is repaired`, async (t) => {
    // In the saved row (and so in the live one after a restart).
    const saved = await delivered(t)
    const runtime = await saved.w.reseed((doc) => edit((doc.messages as Doc[]).find((m) => m.id === saved.id)!))
    runtime.flush()
    const before = bytes(saved.w.dir)
    const first = attempt(() => runtime.acknowledge(saved.a, saved.id))
    assert.ok(typed("conflict")(first.error), `a typed conflict, not ${String(first.error)}`)
    runtime.flush()
    assert.equal(bytes(saved.w.dir), before, "the row is exactly as it was")
    // In the live row only (the saved one is consistent).
    const live = await delivered(t)
    edit((live.w.runtime as unknown as { messages: Doc[] }).messages.find((m) => m.id === live.id)!)
    const after = bytes(live.w.dir)
    const second = attempt(() => live.w.runtime.acknowledge(live.a, live.id))
    assert.ok(typed("conflict")(second.error), `a typed conflict, not ${String(second.error)}`)
    assert.equal(bytes(live.w.dir), after, "nothing was written over a live row that contradicts the saved one")
  })
}

test("CONTROL (C1, already refused): an acknowledged row whose acknowledgement is before its delivery is refused on a repeat, unchanged", async (t) => {
  const { w, a, id } = await delivered(t)
  w.runtime.acknowledge(a, id)
  const runtime = await w.reseed((doc) => {
    const row = (doc.messages as Doc[]).find((m) => m.id === id)!
    row.acked_at = (row.delivered_at as number) - 5
  })
  runtime.flush()
  const before = bytes(w.dir)
  const outcome = attempt(() => runtime.acknowledge(a, id))
  assert.ok(
    typed("conflict")(outcome.error),
    `a repeat is not answered for a contradictory row: ${String(outcome.error)}`,
  )
  runtime.flush()
  assert.equal(bytes(w.dir), before)
})

test("CONTROL (red before C1):a clock that reads earlier than the delivery makes the acknowledgement refused, not stamped with an invented time", async (t) => {
  const { w, a, id } = await delivered(t)
  const delivery = rowOf(w.dir, id).delivered_at as number
  const runtime = await w.reseed((doc) => {
    ;(doc.messages as Doc[]).find((m) => m.id === id)!.delivered_at = Date.now() + 3_600_000
  })
  runtime.flush()
  assert.ok((rowOf(w.dir, id).delivered_at as number) > delivery, "SETUP: the delivery reads as later than now")
  const before = bytes(w.dir)
  const outcome = attempt(() => runtime.acknowledge(a, id))
  assert.ok(typed("conflict")(outcome.error), `a typed conflict, not ${String(outcome.error)}`)
  runtime.flush()
  assert.equal(bytes(w.dir), before)
  assert.equal(rowOf(w.dir, id).acked_at, null, "no time was invented")
})

test("CONTROL (red before C1):the file removed on entry to the existing fence (after the projection) is not recreated by the acknowledgement", async (t) => {
  const { w, a, id } = await delivered(t)
  const lease = (w.runtime as unknown as { lease: { fenced: (fn: () => void, retries?: number) => void } }).lease
  const original = lease.fenced.bind(lease)
  let removed = false
  lease.fenced = (fn, retries) => {
    if (!removed) {
      removed = true
      rmSync(statePath(w.dir), { force: true }) // the file goes away between the projection and the replacement
    }
    return original(fn, retries)
  }
  const outcome = attempt(() => w.runtime.acknowledge(a, id))
  lease.fenced = original
  assert.equal(removed, true, "SETUP: the file was removed on entry to the fence")
  assert.ok(outcome.error instanceof RuntimeError, `refused, not ${String(outcome.error)}`)
  assert.equal(existsSync(statePath(w.dir)), false, "the writer did not resurrect it")
})

/** `count` required rows that were delivered to A, oldest first, as a legacy backlog over the cap could hold. */
function backlog(count: number, a: string, template: Doc): Doc[] {
  return Array.from({ length: count }, (_, i) => ({
    ...template,
    id: "msg_" + (i + 1).toString(16).padStart(20, "0"),
    to: a,
    created_at: 1_000 + i,
    delivered_at: 1_000_000 + i,
    acked_at: null,
    status: "delivered",
    requires_ack: true,
  }))
}

test("CONTROL (red before C1):an over-limit backlog in which the new acknowledgement would be the row trimming evicts is refused, with no false event, and the row stays recoverable", async (t) => {
  const { w, a, id } = await delivered(t)
  const template = rowOf(w.dir, id)
  const rows = backlog(2_001, a, template)
  const runtime = await w.reseed((doc) => {
    doc.messages = rows
  })
  runtime.flush()
  const target = rows[0]!.id as string
  const before = bytes(w.dir)
  const heard = w.seen.length
  const outcome = attempt(() => runtime.acknowledge(a, target))
  assert.ok(outcome.error instanceof RuntimeError, `refused safely, not ${String(outcome.error)}`)
  assert.equal(
    w.seen.slice(heard).some((entry) => entry.type === "message_status"),
    false,
    "no event for an acknowledgement that was not kept",
  )
  runtime.flush()
  const saved = (disk(w.dir).messages as Doc[]).find((m) => m.id === target)
  assert.ok(saved !== undefined, "the original row is still there")
  assert.equal(saved.status, "delivered", "and still awaits its acknowledgement")
  assert.equal(bytes(w.dir).length > 0 && before.length > 0, true)
})

test("CONTROL (C1): a backlog that fits drains normally: the acknowledgement is kept exactly once and the rest are untouched", async (t) => {
  const { w, a, id } = await delivered(t)
  const template = rowOf(w.dir, id)
  const rows = backlog(1_999, a, template)
  const runtime = await w.reseed((doc) => {
    doc.messages = rows
  })
  runtime.flush()
  const target = rows[0]!.id as string
  runtime.acknowledge(a, target)
  const saved = disk(w.dir).messages as Doc[]
  assert.equal(saved.filter((m) => m.id === target).length, 1)
  assert.equal(saved.find((m) => m.id === target)!.status, "acknowledged")
  assert.equal(saved.filter((m) => m.status === "delivered").length, 1_998, "every other row is untouched")
})
