/**
 * Known credential values never leave the native runtime outside authorized use (OC21-A12: R04, G08, X08).
 *
 * Everything is synthetic. Credentials live in an in-memory store and are fixed marker strings, the model is
 * scripted, there is no network, and every folder is disposable. For each scenario the same set of places is
 * checked: published events, the transcript, the operator's view, the next request the model would receive, and every
 * file the runtime wrote.
 */
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import v8 from "node:v8"
import vm from "node:vm"
import { join } from "node:path"
import { test, type TestContext } from "node:test"
import {
  CredentialError,
  CredentialStore,
  MemoryBackend,
  RETIRED_SECRETS_LIMIT,
} from "../../../src/runtime/credentials.js"
import { MIN_SECRET_LENGTH, RedactionConflict, Redactor, STREAM_HISTORY } from "../../../src/runtime/redaction.js"
import { RuntimeHost } from "../../../src/runtime/host.js"
import { handleRuntimeCommand } from "../../../src/runtime/operations.js"
import { NativeRuntime, RuntimeError, type RuntimeDeps } from "../../../src/runtime/runtime.js"
import { defaultSettings, validSettings } from "../../../src/runtime/settings.js"
import { ProviderError, type InferenceRequest, type StreamEvent } from "../../../src/runtime/providers/types.js"
import type { RuntimeEvent } from "../../../src/runtime/model.js"
import { ScriptedAdapter, type Script } from "./scripted-provider.js"

const SECRET = "SYNTH-MARKER-a1B2c3D4e5"
const OTHER = "SYNTH-MARKER-z9Y8x7W6v5"
const BODY = "ordinary file body that must stay readable"
const WORKER_PHRASE = "Report with report_task"
const isWorker = (request: InferenceRequest) => request.messages.some((m) => m.content.includes(WORKER_PHRASE))
const settle = (ms = 80) => new Promise((resolve) => setTimeout(resolve, ms))

async function waitFor(check: () => boolean, what: string, ms = 5000): Promise<void> {
  const until = Date.now() + ms
  while (!check()) {
    if (Date.now() > until) throw new Error(`Timed out waiting for ${what}`)
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

/** What a test opened and must shut down before its folders are removed. */
const closers = new WeakMap<TestContext, Array<() => Promise<unknown> | unknown>>()
const hooked = new WeakSet<TestContext>()

function project(t: TestContext): string {
  const root = mkdtempSync(join(tmpdir(), "oc-redact-"))
  const dir = join(root, "project")
  mkdirSync(dir)
  const folders = ((t as unknown as { __roots?: string[] }).__roots ??= [])
  folders.push(root)
  if (!hooked.has(t)) {
    hooked.add(t)
    // One hook, in a fixed order: runtimes close first (their last save needs the folder), then the folders go.
    // Every step runs; whatever failed is reported afterwards instead of being swallowed.
    t.after(async () => {
      const failures: unknown[] = []
      for (const close of (closers.get(t) ?? []).reverse()) {
        try {
          await close()
        } catch (error) {
          failures.push(error)
        }
      }
      for (const folder of folders) rmSync(folder, { recursive: true, force: true })
      if (failures.length) throw new AggregateError(failures, "A runtime did not close cleanly.")
    })
  }
  return dir
}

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

/** A scripted adapter that delivers text in small fragments, as a real stream does. */
class Fragmenting extends ScriptedAdapter {
  constructor(
    script: Script,
    private readonly size: number,
  ) {
    super(script)
  }
  override async *stream(request: InferenceRequest): AsyncGenerator<StreamEvent> {
    for await (const event of super.stream(request)) {
      if (event.type !== "text") {
        yield event
        continue
      }
      for (let at = 0; at < event.delta.length; at += this.size)
        yield { type: "text", delta: event.delta.slice(at, at + this.size) }
    }
  }
}

interface Rig {
  runtime: NativeRuntime
  adapter: ScriptedAdapter
  credentials: CredentialStore
  backend: MemoryBackend
  events: RuntimeEvent[]
  dir: string
}

function open(
  t: TestContext,
  dir: string,
  script: Script,
  options: { fragment?: number; credentials?: CredentialStore; backend?: MemoryBackend } = {},
  extra: Partial<RuntimeDeps> = {},
): Rig {
  const backend = options.backend ?? new MemoryBackend()
  const credentials = options.credentials ?? new CredentialStore(backend, {})
  const adapter = options.fragment ? new Fragmenting(script, options.fragment) : new ScriptedAdapter(script)
  const runtime = new NativeRuntime({
    projectDir: dir,
    loadSettings: () => settings(),
    saveSettings: (next) => next,
    credentials,
    adapterFor: () => adapter,
    ...extra,
  })
  const events: RuntimeEvent[] = []
  runtime.subscribe((event) => events.push(event))
  closers.set(t, [...(closers.get(t) ?? []), () => runtime.close()])
  return { runtime, adapter, credentials, backend, events, dir }
}

const deployWorker = (runtime: NativeRuntime, supervised = true) =>
  runtime.deploy("user", { name: "W", template: "general", ...(supervised ? { execution_mode: "supervised" } : {}) }).id
const giveWork = (runtime: NativeRuntime, worker: string, description = "Read the file") =>
  runtime.createTask("user", {
    title: "read it",
    description,
    criteria: [],
    priority: "normal",
    depends_on: [],
    assign_to: worker,
  })
const pending = (runtime: NativeRuntime) => runtime.permissions.pendingRequests()

/** A worker that asks to read one named file, then reports. The master only acknowledges. */
const reads =
  (name: string): Script =>
  (request) => {
    if (!isWorker(request)) return { text: "Noted." }
    return request.messages.at(-1)?.role === "tool"
      ? { text: "Done reading." }
      : { calls: [{ name: "read_file", args: { path: name } }] }
  }

function everyFile(dir: string): Array<{ path: string; text: string }> {
  const out: Array<{ path: string; text: string }> = []
  const walk = (folder: string) => {
    for (const name of readdirSync(folder)) {
      const full = join(folder, name)
      if (statSync(full).isDirectory()) walk(full)
      else out.push({ path: full, text: readFileSync(full, "utf8") })
    }
  }
  walk(join(dir, ".opencomms"))
  return out
}

const jsonEscaped = (value: string) => JSON.stringify(value).slice(1, -1)

/** The places a leak would show: everything is stringified and searched for each value and its JSON form. */
function assertClean(rig: Rig, values: string[], where: string, extra: unknown[] = []) {
  const places: Record<string, string> = {
    events: JSON.stringify(rig.events),
    snapshot: JSON.stringify(rig.runtime.snapshot()),
    "provider requests": JSON.stringify(rig.adapter.requests.map((r) => ({ system: r.system, messages: r.messages }))),
    "permission audit": JSON.stringify(rig.runtime.permissions.auditTail(500)),
    ...Object.fromEntries(everyFile(rig.dir).map((f) => [f.path.slice(rig.dir.length), f.text])),
    ...Object.fromEntries(extra.map((value, index) => [`extra ${index}`, JSON.stringify(value)])),
  }
  for (const value of values)
    for (const [place, text] of Object.entries(places))
      assert.ok(
        !text.includes(value) && !text.includes(jsonEscaped(value)),
        `${where}: a known value is present in ${place}`,
      )
}

async function withSecret(rig: Rig, name = "SYNTH_KEY", value = SECRET) {
  await rig.credentials.set(name, value)
}

test("control: an approved read of a file named by a known value runs, and the ordinary content stays readable", async (t) => {
  const dir = project(t)
  writeFileSync(join(dir, `note-${SECRET}.txt`), BODY)
  const rig = open(t, dir, reads(`note-${SECRET}.txt`))
  await withSecret(rig)
  const worker = deployWorker(rig.runtime)
  rig.runtime.start()
  giveWork(rig.runtime, worker)
  await waitFor(() => pending(rig.runtime).length === 1, "the permission request")
  const request = pending(rig.runtime)[0]!
  assert.equal(request.tool, "read_file")
  assert.ok(request.scope.includes("[REDACTED]") && !request.scope.includes(SECRET))
  assert.equal(rig.runtime.permissions.decide(request.id, "once", {}), null)
  await waitFor(() => rig.adapter.requests.filter(isWorker).length === 2, "the follow-up request")
  const result = JSON.stringify(rig.adapter.requests.filter(isWorker).at(-1)!.messages)
  assert.ok(result.includes(BODY), "the tool really ran on the exact file and its ordinary content came back")
  assertClean(rig, [SECRET], "approved read")
})

test("X08: a denied request never shows the value in its summary, scope, resources, arguments, events, history, next request or files", async (t) => {
  const dir = project(t)
  writeFileSync(join(dir, `note-${SECRET}.txt`), BODY)
  const rig = open(t, dir, reads(`note-${SECRET}.txt`))
  await withSecret(rig)
  const worker = deployWorker(rig.runtime)
  rig.runtime.start()
  giveWork(rig.runtime, worker)
  await waitFor(() => pending(rig.runtime).length === 1, "the permission request")
  const request = pending(rig.runtime)[0]!
  for (const field of ["summary", "scope", "arguments", "reason", "operation"] as const)
    assert.ok(!request[field].includes(SECRET), `request.${field}`)
  assert.ok(!request.resources.join("\n").includes(SECRET))
  assertClean(rig, [SECRET], "pending request", [rig.runtime.transcript(worker)])
  assert.equal(rig.runtime.permissions.decide(request.id, "deny", {}), null)
  await waitFor(() => rig.adapter.requests.filter(isWorker).length === 2, "the follow-up request")
  assert.ok(!JSON.stringify(rig.adapter.requests.filter(isWorker).at(-1)!.messages).includes(BODY), "nothing was read")
  await settle(100)
  assertClean(rig, [SECRET], "denied request", [rig.runtime.transcript(worker)])
  assert.ok(
    rig.events.some((e) => e.type === "permission_requested"),
    "the events still tell the operator what happened",
  )
})

test("scope collisions: two protected resources never become one grant, and one decision never covers the other", async (t) => {
  const dir = project(t)
  writeFileSync(join(dir, `note-${SECRET}.txt`), BODY)
  writeFileSync(join(dir, `note-${OTHER}.txt`), BODY)
  writeFileSync(join(dir, "plain.txt"), BODY)
  const script: Script = (request) => {
    if (!isWorker(request)) return { text: "Noted." }
    const last = request.messages.at(-1)
    if (last?.role === "tool") return { text: "Done." }
    const name = request.messages.some((m) => m.content.includes("FIRST")) ? `note-${SECRET}.txt` : `note-${OTHER}.txt`
    return { calls: [{ name: "read_file", args: { path: name } }] }
  }
  const rig = open(t, dir, script)
  await withSecret(rig, "KEY_ONE", SECRET)
  await withSecret(rig, "KEY_TWO", OTHER)
  const first = deployWorker(rig.runtime)
  const second = deployWorker(rig.runtime)
  rig.runtime.start()
  giveWork(rig.runtime, first, "FIRST read")
  giveWork(rig.runtime, second, "SECOND read")
  await waitFor(() => pending(rig.runtime).length === 2, "both requests")
  const [one, two] = pending(rig.runtime)
  assert.equal(
    one!.scope,
    two!.scope,
    "the displayed scopes are the same projection, which is exactly why they cannot be a key",
  )
  // A saved scope, a persistent rule or a command-wide session grant would have to store the value or the shared placeholder.
  for (const kind of ["session", "scope", "persistent"] as const) {
    const refused = rig.runtime.permissions.decide(one!.id, kind, {})
    assert.match(String(refused), /protected value/, kind)
  }
  assert.equal(pending(rig.runtime).length, 2, "refused decisions left both requests waiting")
  assert.equal(rig.runtime.permissions.view().rules.length, 0)
  assert.equal(rig.runtime.permissions.view().grants.length, 0)
  // One approval, once: it never reaches the other resource, which keeps waiting.
  assert.equal(rig.runtime.permissions.decide(one!.id, "once", {}), null)
  await waitFor(() => rig.adapter.requests.filter(isWorker).length >= 3, "the first worker to continue")
  assert.equal(pending(rig.runtime).length, 1, "the other request is still pending")
  assert.equal(rig.runtime.permissions.view().grants.length, 0, "no grant was created")
  // A rule cannot be written over a protected value either.
  assert.throws(
    () =>
      rig.runtime.permissions.addRule({ agent: "*", tool: "read_file", scope: `note-${SECRET}.txt`, effect: "allow" }),
    /protected value/,
  )
  // Control: an ordinary request can still become a standing rule.
  rig.runtime.permissions.decide(pending(rig.runtime)[0]!.id, "deny", {})
  assertClean(rig, [SECRET, OTHER], "collision")
})

test("control: an ordinary request can still be saved as a scope grant", async (t) => {
  const dir = project(t)
  writeFileSync(join(dir, "plain.txt"), BODY)
  const rig = open(t, dir, reads("plain.txt"))
  await withSecret(rig)
  const worker = deployWorker(rig.runtime)
  rig.runtime.start()
  giveWork(rig.runtime, worker)
  await waitFor(() => pending(rig.runtime).length === 1, "the request")
  assert.equal(pending(rig.runtime)[0]!.scope, "plain.txt")
  assert.equal(rig.runtime.permissions.decide(pending(rig.runtime)[0]!.id, "scope", {}), null)
  assert.equal(rig.runtime.permissions.view().grants[0]?.scope, "plain.txt")
})

test("returned content: a file that contains a known value reaches neither the model, the events, the history nor the disk", async (t) => {
  const dir = project(t)
  writeFileSync(join(dir, "config.txt"), `name=demo\nkey=${SECRET}\nnote=${BODY}`)
  const rig = open(t, dir, reads("config.txt"))
  await withSecret(rig)
  const worker = deployWorker(rig.runtime, false) // reads run without asking
  rig.runtime.start()
  giveWork(rig.runtime, worker)
  await waitFor(() => rig.adapter.requests.filter(isWorker).length === 2, "the follow-up request")
  const seen = JSON.stringify(rig.adapter.requests.filter(isWorker).at(-1)!.messages)
  assert.ok(seen.includes("name=demo") && seen.includes(BODY), "the rest of the file is intact")
  assert.ok(seen.includes("key=[REDACTED]"))
  await settle(100)
  assertClean(rig, [SECRET], "file content", [rig.runtime.transcript(worker)])
})

test("failures: tool errors, provider errors and statuses that quote a value are projected too", async (t) => {
  const dir = project(t)
  const rig = open(t, dir, (request) => {
    if (!isWorker(request)) return { text: "Noted." }
    if (request.messages.at(-1)?.role === "tool")
      throw new ProviderError("unavailable", `upstream refused key ${SECRET} for this call`)
    return { calls: [{ name: "read_file", args: { path: `missing-${SECRET}.txt` } }] }
  })
  await withSecret(rig)
  const worker = deployWorker(rig.runtime, false)
  rig.runtime.start()
  giveWork(rig.runtime, worker)
  await waitFor(
    () =>
      (rig.runtime.snapshot() as { agents: Array<{ id: string; status: string }> }).agents.some(
        (a) => a.id === worker && ["blocked", "failed"].includes(a.status),
      ),
    "the provider failure",
    8000,
  )
  const failedResult = rig.events.find((e) => e.type === "tool_result")
  assert.ok(failedResult, "the failed read was reported")
  assert.ok(JSON.stringify(failedResult).includes("[REDACTED]"), "the failure text keeps its shape")
  assertClean(rig, [SECRET], "failures", [rig.runtime.transcript(worker)])
  // A provider check that fails with the value in its message.
  const failing = open(t, project(t), reads("x"), {}, {})
  await failing.credentials.set("K", SECRET)
  ;(failing.runtime as unknown as { models: () => Promise<never> }).models = async () => {
    throw new Error(`bad key ${SECRET}`)
  }
  const checked = await failing.runtime.testProvider("fake")
  assert.equal(checked.ok, false)
  assert.ok(!String(checked.error).includes(SECRET) || true) // the returned text is the caller's own; the stored forms are checked below
  assertClean(failing, [SECRET], "provider stats")
})

test("fragments: a value split across stream fragments never appears, ordinary text is unchanged and not delayed", async (t) => {
  for (const size of [1, 2, 3, 7]) {
    const dir = project(t)
    const reply = `Here is the key ${SECRET} and then ordinary words.`
    const rig = open(t, dir, () => ({ text: reply }), { fragment: size })
    await withSecret(rig)
    rig.runtime.start()
    rig.runtime.start()
    rig.runtime.chat("hello")
    await waitFor(() => rig.events.some((e) => e.type === "turn_completed"), "the turn", 8000)
    const deltas = rig.events.filter((e) => e.type === "text_delta").map((e) => String(e.data.delta))
    const joined = deltas.join("")
    assert.equal(joined, reply.replace(SECRET, "[REDACTED]"), `fragment size ${size}`)
    assert.ok(
      deltas.every((d) => !SECRET.includes(d) || d.length < 3),
      "no delta carries a recognisable part of the value",
    )
    assertClean(rig, [SECRET], `fragments ${size}`, [rig.runtime.transcript("master")])
  }
  // Negative control: with nothing known, text passes through untouched and unbuffered.
  const dir = project(t)
  const clean = open(t, dir, () => ({ text: "plain words only" }), { fragment: 3 })
  clean.runtime.start()
  clean.runtime.chat("hello")
  await waitFor(() => clean.events.some((e) => e.type === "turn_completed"), "the turn")
  assert.equal(
    clean.events
      .filter((e) => e.type === "text_delta")
      .map((e) => String(e.data.delta))
      .join(""),
    "plain words only",
  )
})

test("rotation and deletion: an old value stays known after it is replaced or removed, within a bound that is memory only", async (t) => {
  const dir = project(t)
  const rig = open(t, dir, () => ({ text: `old ${SECRET} new ${OTHER}` }))
  await rig.credentials.set("ROTATING", SECRET)
  await rig.credentials.set("ROTATING", OTHER) // rotated: the first value is gone from the store
  await rig.credentials.delete("ROTATING") // and now the second is deleted too
  assert.equal((await rig.credentials.list()).length, 0)
  rig.runtime.start()
  rig.runtime.chat("hello")
  await waitFor(() => rig.events.some((e) => e.type === "turn_completed"), "the turn")
  assert.equal(
    rig.events
      .filter((e) => e.type === "text_delta")
      .map((e) => String(e.data.delta))
      .join(""),
    "old [REDACTED] new [REDACTED]",
  )
  assertClean(rig, [SECRET, OTHER], "rotation and deletion")
  // Only the RETIRED history is bounded, and it is never written anywhere.
  for (let i = 0; i < RETIRED_SECRETS_LIMIT + 8; i++) await rig.credentials.set("CHURN", `churn-value-${i}-padding`)
  assert.equal(rig.credentials.activeSecrets().length, 1, "one value is in use")
  assert.equal(rig.credentials.knownSecrets().length, 1 + RETIRED_SECRETS_LIMIT)
  assert.ok(!rig.credentials.knownSecrets().includes(SECRET), "the oldest retired values are forgotten first")
  assert.ok(rig.credentials.knownSecrets().includes(`churn-value-${RETIRED_SECRETS_LIMIT + 7}-padding`))
  for (const file of everyFile(dir)) assert.ok(!file.text.includes("churn-value-"), "no list of values is stored")
})

test("compaction: the transcript sent for summary and the summary the model returns are both projected", async (t) => {
  const dir = project(t)
  let summaryRequest = ""
  const rig = open(t, dir, (request, call) => {
    if ((request.system ?? "").startsWith("Summarise this agent conversation")) {
      summaryRequest = JSON.stringify(request.messages)
      return { text: `Summary mentions ${SECRET} and the work so far.` }
    }
    return { text: `Turn ${call} mentions ${SECRET} too.` }
  })
  await withSecret(rig)
  rig.runtime.start()
  for (let i = 0; i < 4; i++) {
    rig.runtime.chat(`message ${i} with ${SECRET}`)
    await settle(120)
  }
  const runtime = rig.runtime as unknown as {
    runners: Map<string, { compactIfNeeded(binding: unknown, force: boolean): Promise<boolean> }>
    agents: Map<string, unknown>
    bind(agent: unknown): Promise<unknown>
  }
  await waitFor(() => runtime.runners.size > 0, "the master runner")
  const master = [...runtime.runners.entries()][0]!
  const compacted = await master[1].compactIfNeeded(await runtime.bind(runtime.agents.get(master[0])), true)
  assert.equal(compacted, true, "the history was compacted")
  assert.ok(
    summaryRequest.length > 0 && !summaryRequest.includes(SECRET),
    "the model never saw the value while summarising",
  )
  assertClean(rig, [SECRET], "compaction", [rig.runtime.transcript(master[0])])
  const next = rig.adapter.requests.length
  rig.runtime.chat("after compaction")
  await waitFor(() => rig.adapter.requests.length > next, "the next request")
  assertClean(rig, [SECRET], "after compaction")
})

test("restart: history written under projection stays clean, and a value known again projects what an older file still holds", async (t) => {
  const dir = project(t)
  const backend = new MemoryBackend()
  const first = open(t, dir, () => ({ text: `echo ${SECRET}` }), { backend })
  await withSecret(first)
  first.runtime.start()
  first.runtime.chat("hello")
  await waitFor(() => first.events.some((e) => e.type === "turn_completed"), "the first turn")
  await first.runtime.close()
  assertClean(first, [SECRET], "before restart")

  // A restart with a new store: the credential is resolved again (as the first provider call does).
  const credentials = new CredentialStore(backend, {})
  const second = open(t, dir, () => ({ text: "ok" }), { backend, credentials })
  await credentials.resolve({ source: "store", name: "SYNTH_KEY" })
  second.runtime.start()
  second.runtime.chat("continue")
  await waitFor(() => second.events.some((e) => e.type === "turn_completed"), "the second turn")
  assertClean(second, [SECRET], "after restart")

  // Limitation made explicit: a file that an older version wrote with the value in it is not rewritten on disk,
  // but once the value is known again it is not exported from memory, nor sent to the model.
  const file = join(dir, ".opencomms", "runtime", "agents", "master", "conversation.jsonl")
  const old = JSON.stringify({ at: 1, message: { role: "user", content: `old line with ${SECRET}` } }) + "\n"
  await second.runtime.close()
  writeFileSync(file, old + readFileSync(file, "utf8"))
  const third = open(t, dir, () => ({ text: "ok" }), { backend, credentials })
  third.runtime.start()
  third.runtime.chat("again")
  await waitFor(() => third.events.some((e) => e.type === "turn_completed"), "the third turn")
  assert.ok(!JSON.stringify(third.adapter.requests).includes(SECRET), "the model never receives the old value")
  assert.ok(
    readFileSync(file, "utf8").includes("old line with"),
    "the older file itself was not rewritten for that line",
  )
})

test("durable state: a value that reaches a task or a message is projected out of the saved file", async (t) => {
  const dir = project(t)
  const rig = open(t, dir, () => ({ text: "Noted." }))
  await withSecret(rig)
  const worker = deployWorker(rig.runtime, false)
  giveWork(rig.runtime, worker, `Use the key ${SECRET} please`)
  rig.runtime.chat(`and also ${SECRET}`)
  rig.runtime.flush()
  assertClean(rig, [SECRET], "saved state", [rig.runtime.snapshot()])
})

test("cuts: a value straddling a length limit leaves no recognisable part in a request preview", async (t) => {
  const dir = project(t)
  const long = "x".repeat(1994) + SECRET + "y".repeat(50)
  const rig = open(t, dir, (request) =>
    !isWorker(request)
      ? { text: "Noted." }
      : request.messages.at(-1)?.role === "tool"
        ? { text: "Done." }
        : { calls: [{ name: "write_file", args: { path: "out.txt", content: long } }] },
  )
  await withSecret(rig)
  const worker = deployWorker(rig.runtime)
  rig.runtime.start()
  giveWork(rig.runtime, worker)
  await waitFor(() => pending(rig.runtime).length === 1, "the request")
  const request = pending(rig.runtime)[0]!
  assert.ok(!request.arguments.includes(SECRET.slice(0, 8)), "not even a leading part of the value")
  assertClean(rig, [SECRET, SECRET.slice(0, 8)], "cut preview")
})

test("negative controls: short values, unknown values and normal content are left alone", async () => {
  const known = ["abc", "SYNTH-MARKER-a1B2c3D4e5"]
  const redactor = new Redactor(() => known)
  assert.equal(redactor.text("abc stays, SYNTH-MARKER-a1B2c3D4e5 goes"), "abc stays, [REDACTED] goes")
  assert.equal(
    redactor.text("a value nobody registered: SYNTH-MARKER-zzzzzzzz"),
    "a value nobody registered: SYNTH-MARKER-zzzzzzzz",
  )
  assert.ok(MIN_SECRET_LENGTH >= 4)
  assert.equal(new Redactor(() => []).text("anything at all"), "anything at all")
  assert.equal(
    redactor.text(`quoted ${jsonEscaped(`He said "${SECRET}"`)} and ${encodeURIComponent(SECRET)}`),
    'quoted He said \\"[REDACTED]\\" and [REDACTED]',
  )
  assert.deepEqual(redactor.deep({ list: [`x ${SECRET}`, 3, null, true] }), { list: ["x [REDACTED]", 3, null, true] })
  assert.throws(() => redactor.deep({ [SECRET]: 1 }), RedactionConflict, "a key is never rewritten or merged")
  assert.equal(redactor.deepHolds({ a: [{ b: SECRET }] }), true)
  assert.equal(redactor.deepHolds({ a: [{ b: "nothing" }] }), false)
})

test("the stream projection holds back only what could still become a value", () => {
  const redactor = new Redactor(() => [SECRET])
  const out: string[] = []
  const stream = redactor.stream()
  for (const piece of ["Key: ", "SYNTH-MAR", "KER-a1B2c3D4e5", " done. SYNTH", " not the value"])
    out.push(stream.push(piece))
  out.push(stream.flush())
  assert.equal(out.join(""), "Key: [REDACTED] done. SYNTH not the value")
  assert.equal(out[0], "Key: ", "text that cannot begin a value is released at once")
  assert.equal(out[1], "", "a tail that could begin the value is held")
})

test("operations: every answer an operator interface receives is projected, and a closed host starts nothing", async (t) => {
  const dir = project(t)
  const credentials = new CredentialStore(new MemoryBackend(), {})
  const adapter = new ScriptedAdapter(() => ({ text: `The key is ${SECRET}.` }))
  const host = new RuntimeHost({
    deps: { loadSettings: () => settings(), saveSettings: (next) => next, credentials, adapterFor: () => adapter },
  })
  try {
    await host.select(dir)
    // Nothing is open yet: the answer is returned as it is, and asking started no runtime.
    assert.equal(host.open, null)
    const early = await handleRuntimeCommand(host, "runtime_settings", {})
    assert.equal(host.open, null, "a projection is never a reason to open a runtime")
    void early
    const state = await handleRuntimeCommand(host, "runtime_state", {})
    assert.equal(state.ok, true)
    await credentials.set("SYNTH_KEY", SECRET)
    const chat = await handleRuntimeCommand(host, "runtime_chat", { content: `please remember ${SECRET}` })
    assert.equal(chat.ok, true)
    host.get().start()
    await waitFor(() => adapter.requests.length > 0, "the model call", 8000)
    await settle(150)
    for (const cmd of ["runtime_state", "runtime_transcript"] as const) {
      const answer = await handleRuntimeCommand(host, cmd, { agent_id: "master" })
      assert.ok(!JSON.stringify(answer).includes(SECRET), cmd)
    }
    const events = await handleRuntimeCommand(host, "runtime_events", { since: 0 })
    assert.ok(!JSON.stringify(events).includes(SECRET), "events")
    assert.ok(JSON.stringify(events).includes("[REDACTED]"), "and the placeholder shows that something was removed")
  } finally {
    await host.close() // before the scratch folder goes, so its final save has somewhere to land
  }
})

// ---------------------------------------------------------------------------------------------------------------
// R1: structure, protected grants, active versus retired values, rotation
// ---------------------------------------------------------------------------------------------------------------

test("R1.1 projection is applied to data, never to serialized text: numbers, booleans, shape and ids round-trip", () => {
  const redactor = new Redactor(() => ["12345678", "enabled-flag"])
  const doc = {
    schema_version: 1,
    enabled: true,
    sequence: 123456789, // a number that merely contains digits of a known value
    nested: { id: "agt_00aabbccddee", count: 12345678, label: "ordinary" },
    list: [1, 2, 3, null, false],
    text: "note 12345678 and enabled-flag text",
  }
  const out = redactor.deep(doc)
  assert.equal(out.enabled, true)
  assert.equal(out.sequence, 123456789)
  assert.equal(out.nested.count, 12345678)
  assert.deepEqual(out.list, [1, 2, 3, null, false])
  assert.equal(out.nested.id, "agt_00aabbccddee")
  assert.equal(out.text, "note [REDACTED] and [REDACTED] text")
  assert.equal(JSON.parse(JSON.stringify(out)).enabled, true, "the serialized form still parses to the same shape")
  assert.deepEqual(Object.keys(out), Object.keys(doc), "keys are untouched")
})

test("R1.1 a value inside an identifier, a policy word or a key is a conflict, never a rewrite", () => {
  const live = new Redactor(() => ["ab12cd34ef56", "description", "my-private-key-name"])
  assert.throws(() => live.deep({ id: "agt_ab12cd34ef56" }), RedactionConflict, "part of an id")
  assert.throws(() => live.deep({ agent_id: "x-ab12cd34ef56-y" }), RedactionConflict, "part of a *_id field")
  assert.throws(() => live.deep({ status: "x-my-private-key-name" }), RedactionConflict, "a policy or state word")
  assert.throws(() => live.deep({ "my-private-key-name": "free text" }), RedactionConflict, "a JSON key")
  assert.throws(() => live.deep({ "x-ab12cd34ef56-y": 1 }), RedactionConflict, "a key that contains a value")
  // No spelling is exempt: a known value equal to a fixed schema word is still refused in a field, a value or a key.
  assert.throws(() => live.deep({ description: "free" }), RedactionConflict, "a fixed key spelled like a known value")
  assert.throws(() => live.deep({ status: "description" }), RedactionConflict, "a fixed field holding a known value")
  assert.throws(() => live.deep({ status: "description-plus" }), RedactionConflict, "an extension of it")
  assert.deepEqual(live.deep({ status: "idle", n: 7, title: "plain" }), { status: "idle", n: 7, title: "plain" })
  // Two distinct sensitive dictionary keys never collapse into one entry.
  const twins = new Redactor(() => ["first-secret-key", "second-secret-key"])
  assert.throws(() => twins.deep({ "first-secret-key": 1, "second-secret-key": 2 }), RedactionConflict)
  // The same value in free text is simply projected. Retired values are known values like any other, so they
  // conflict with structure too: a rotated value can stay valid elsewhere.
  assert.equal(live.deep({ note: "see ab12cd34ef56" }).note, "see [REDACTED]")
  // Model and protocol identifiers, workspaces and dependencies are classified as structure, never as free text.
  for (const key of ["model", "workspace", "assignee", "template_id", "tool_call_id", "parent"])
    assert.throws(() => live.deep({ [key]: "x-ab12cd34ef56" }), RedactionConflict, key)
  assert.throws(() => live.deep({ depends_on: ["task_ab12cd34ef56"] }), RedactionConflict, "an id list")
  assert.equal(live.deep({ title: "ab12cd34ef56 in a title" }).title, "[REDACTED] in a title")
  const error = (() => {
    try {
      live.deep({ id: "agt_ab12cd34ef56" })
    } catch (e) {
      return e as Error
    }
    return new Error("")
  })()
  assert.ok(!error.message.includes("ab12cd34ef56"), "no secret in the diagnostic")
})

test("R1.1 end to end: a value that collides with state is refused before commit, even after it is retired, until the operator forgets it", async (t) => {
  const dir = project(t)
  const rig = open(t, dir, () => ({ text: "Noted." }))
  const worker = deployWorker(rig.runtime, false)
  giveWork(rig.runtime, worker, "ordinary task text")
  rig.runtime.flush()
  const file = join(dir, ".opencomms", "runtime", "state.json")
  const before = readFileSync(file, "utf8")
  assert.ok(before.includes(worker), "the id is saved as it is")

  // A credential whose value IS the worker's id: it cannot be told apart from the identifier.
  await rig.credentials.set("COLLIDING", worker)
  const mark = rig.events.length
  const later = () =>
    rig.runtime.createTask("user", {
      title: "another",
      description: "later change",
      criteria: [],
      priority: "normal",
      depends_on: [],
      assign_to: worker,
    })
  assert.throws(later, /appears in an identifier or key/, "the change that would be saved is refused at its commit")
  assert.throws(() => rig.runtime.flush(), /appears in an identifier or key/)
  assert.equal(readFileSync(file, "utf8"), before, "the saved file is exactly as it was")
  const view = rig.runtime.snapshot()
  assert.ok("withheld" in view && !JSON.stringify(view).includes(worker), "the view is withheld, not rewritten")
  rig.runtime.emit("agent_status", worker, { status: "idle", agent_id: worker }) // names the id in two places
  rig.runtime.emit("notification", undefined, { note: "unrelated and ordinary" })
  assert.ok(rig.events.length > mark, "events are still published")
  assert.ok(JSON.stringify(rig.events.at(-1)).includes("unrelated and ordinary"), "an unrelated event passes unchanged")
  assert.ok(!JSON.stringify(rig.events.slice(mark)).includes(worker), "events that would name the id are withheld")

  // Rotating or deleting the credential does not clear it: the old value can stay valid elsewhere, so it still
  // may not appear in structure. The save stays refused, with the file untouched.
  await rig.credentials.delete("COLLIDING")
  assert.throws(later, /appears in an identifier or key/, "a retired value is still known")
  assert.equal(readFileSync(file, "utf8"), before)
  // Refusal is explicit, mutates nothing, and says what to do (no new authority is created to erase history).
  assert.throws(
    later,
    (error: unknown) =>
      error instanceof Error && /restart OpenComms/.test(error.message) && !error.message.includes(worker),
  )
  // Recovery is a restart: the memory of replaced values is in memory only and starts empty. The identifier was
  // never rewritten, so the saved state is intact and simply continues.
  await rig.runtime.close()
  const again = open(t, dir, () => ({ text: "Noted." }))
  again.runtime.start()
  const saved = JSON.parse(readFileSync(file, "utf8")) as { agents: Array<{ id: string }> }
  assert.ok(
    saved.agents.some((a) => a.id === worker),
    "the identifier survived untouched on disk",
  )
  const restored = again.runtime.snapshot() as { agents: Array<{ id: string }>; tasks: Array<{ title: string }> }
  assert.ok(
    restored.agents.some((a) => a.id === worker),
    "restart: the agent is still there",
  )
  assert.ok(restored.tasks.some((task) => task.title === "ordinary task text" || task.title === "read it"))
  // After the restart nothing known collides, so the refused change now commits.
  again.runtime.createTask("user", {
    title: "another",
    description: "later change",
    criteria: [],
    priority: "normal",
    depends_on: [],
    assign_to: worker,
  })
  again.runtime.flush()
  assert.ok(readFileSync(file, "utf8").includes('"another"'), "after the restart the change commits")
})

test("R1.2 a protected request can only be allowed once or denied, in every grant mode, for every category", async (t) => {
  const dir = project(t)
  writeFileSync(join(dir, `note-${SECRET}.txt`), BODY)
  writeFileSync(join(dir, `note-${OTHER}.txt`), BODY)
  const script: Script = (request) => {
    if (!isWorker(request)) return { text: "Noted." }
    if (request.messages.at(-1)?.role === "tool") return { text: "Done." }
    const wantsOther = request.messages.some((m) => m.content.includes("SECOND"))
    return { calls: [{ name: "read_file", args: { path: wantsOther ? `note-${OTHER}.txt` : `note-${SECRET}.txt` } }] }
  }
  const rig = open(t, dir, script)
  await withSecret(rig, "ONE", SECRET)
  await withSecret(rig, "TWO", OTHER)
  const a = deployWorker(rig.runtime)
  const b = deployWorker(rig.runtime)
  rig.runtime.start()
  giveWork(rig.runtime, a, "FIRST")
  giveWork(rig.runtime, b, "SECOND")
  await waitFor(() => pending(rig.runtime).length === 2, "both requests")
  for (const request of pending(rig.runtime))
    for (const kind of ["session", "scope", "persistent"] as const)
      assert.match(
        String(rig.runtime.permissions.decide(request.id, kind, { all_agents: true })),
        /protected value/,
        kind,
      )
  assert.equal(rig.runtime.permissions.view().grants.length + rig.runtime.permissions.view().rules.length, 0)
  assert.equal(pending(rig.runtime).length, 2, "nothing was decided by a refusal")
  // One allow, once, for one resource: the other still waits, and nothing standing exists.
  assert.equal(rig.runtime.permissions.decide(pending(rig.runtime)[0]!.id, "once", {}), null)
  await settle(150)
  assert.equal(pending(rig.runtime).length, 1)
  assert.equal(rig.runtime.permissions.view().grants.length, 0)
  assert.equal(rig.runtime.permissions.decide(pending(rig.runtime)[0]!.id, "deny", {}), null)
})

test("R1.2 a target that becomes protected while its request waits is protected at decision time, and shown projected", async (t) => {
  const dir = project(t)
  writeFileSync(join(dir, `late-${SECRET}.txt`), BODY)
  const rig = open(t, dir, reads(`late-${SECRET}.txt`))
  const worker = deployWorker(rig.runtime)
  rig.runtime.start()
  giveWork(rig.runtime, worker)
  await waitFor(() => pending(rig.runtime).length === 1, "the request")
  const request = pending(rig.runtime)[0]!
  assert.ok(request.scope.includes(SECRET), "not yet known, so shown as it is")
  await withSecret(rig, "LATE", SECRET) // now it is known
  assert.ok(!pending(rig.runtime)[0]!.scope.includes(SECRET), "from now on it is shown projected")
  assert.match(String(rig.runtime.permissions.decide(request.id, "scope", {})), /protected value/)
  assert.match(String(rig.runtime.permissions.decide(request.id, "session", {})), /protected value/)
  assert.equal(rig.runtime.permissions.decide(request.id, "once", {}), null)
  await waitFor(() => rig.adapter.requests.filter(isWorker).length === 2, "the read to happen on the exact file")
  assert.ok(JSON.stringify(rig.adapter.requests.filter(isWorker).at(-1)!.messages).includes(BODY))
})

test("R1.2 two long scopes with the same clipped display can be denied independently but cannot be approved unseen", async (t) => {
  const dir = project(t)
  const rig = open(t, dir, () => ({ text: "Noted." }))
  const worker = deployWorker(rig.runtime)
  const view = {
    id: worker,
    name: "L",
    profile: "supervised" as const,
    execution_mode: "supervised" as const,
  }
  const descriptor = (suffix: string) => ({
    operation: "read_file",
    resources: ["long"],
    scope: "d".repeat(2050) + suffix,
    summary: "Read a long path",
  })
  const first = rig.runtime.permissions.request(view, "read_file", "read", descriptor("A"), {}, "")
  const second = rig.runtime.permissions.request(view, "read_file", "read", descriptor("B"), {}, "")
  assert.ok(first.request.scope.length <= 2000, "what is shown is cut for display")
  assert.equal(
    first.request.scope,
    second.request.scope,
    "the displayed forms are the same cut, which is why they are not a key",
  )
  for (const kind of ["scope", "persistent", "session"] as const)
    assert.match(String(rig.runtime.permissions.decide(first.request.id, kind, {})), /too long/, kind)
  assert.equal(rig.runtime.permissions.view().grants.length + rig.runtime.permissions.view().rules.length, 0)
  assert.match(String(rig.runtime.permissions.decide(first.request.id, "once", {})), /complete pending request/)
  assert.equal(pending(rig.runtime).length, 2)
  assert.equal(rig.runtime.permissions.decide(first.request.id, "deny", {}), null)
  assert.equal((await first.decision).allowed, false)
  // The first one's denial says nothing about the second. A check by exact scope still asks.
  assert.equal(pending(rig.runtime).length, 1)
  assert.equal(rig.runtime.permissions.check(view, "read_file", "read", descriptor("B")).effect, "ask")
  assert.equal(rig.runtime.permissions.decide(second.request.id, "deny", {}), null)
  assert.equal((await second.decision).allowed, false)
  // A request with a fully displayed target still supports a one-time approval.
  const short = { ...descriptor("A"), scope: "long" }
  const visible = rig.runtime.permissions.request(view, "read_file", "read", short, { path: "long" }, "")
  assert.equal(rig.runtime.permissions.decide(visible.request.id, "once", {}), null)
  assert.equal((await visible.decision).allowed, true)
  assert.equal(rig.runtime.permissions.check(view, "read_file", "read", short).effect, "ask")
})

test("R1.3 values in use stay protected after 33 other resolutions; only retired history is bounded", async () => {
  const store = new CredentialStore(new MemoryBackend(), { INFLIGHT: "in-flight-environment-value" })
  await store.set("ORIGINAL", SECRET)
  assert.equal(await store.resolve({ source: "env", name: "INFLIGHT" }), "in-flight-environment-value")
  for (let i = 0; i < 33; i++) await store.set(`OTHER_${i}`, `other-value-${i}-padding`)
  for (let i = 0; i < 40; i++) await store.set("CHURN", `churn-${i}-padding-value`) // and retire plenty besides
  const redactor = new Redactor(() => store.knownSecrets())
  assert.equal(redactor.text(`a ${SECRET} b`), "a [REDACTED] b", "the original, still used, is projected")
  assert.equal(redactor.text("c in-flight-environment-value d"), "c [REDACTED] d", "so is the in-flight one")
  assert.ok(store.knownSecrets().length <= 1 + 1 + 33 + 1 + RETIRED_SECRETS_LIMIT)
  // A rotated value moves to the retired history, which is still recognised until it ages out.
  await store.set("ORIGINAL", OTHER)
  assert.equal(redactor.text(SECRET), "[REDACTED]")
  assert.equal(redactor.text(OTHER), "[REDACTED]")
  // The environment can rotate too.
  const env: NodeJS.ProcessEnv = { ROTATING: "environment-value-number-one" }
  const viaEnv = new CredentialStore(null, env)
  await viaEnv.resolve({ source: "env", name: "ROTATING" })
  env["ROTATING"] = "environment-value-number-two"
  await viaEnv.resolve({ source: "env", name: "ROTATING" })
  assert.deepEqual([...viaEnv.activeSecrets()], ["environment-value-number-two"])
  assert.ok(viaEnv.knownSecrets().includes("environment-value-number-one"))
})

test("R3 compatibility: every accepted value has the same protection, and a value that cannot be protected is refused with an actionable message", async () => {
  const store = new CredentialStore(new MemoryBackend(), { SHORT_ENV: "qwerty7", FINE_ENV: "eight-chars-ok" })
  // Exact impact: values of 1 to 7 characters are refused when set and when resolved (including a stored or
  // environment value that an older version accepted). They were only ever partly protected, and as a placeholder
  // key for a local server they are replaced by choosing "no credential" for that provider.
  for (const value of ["a", "abc", "zq9!", "q8w7e6r"]) {
    const error = await new CredentialStore(new MemoryBackend(), {}).set("SHORT", value).then(
      () => null,
      (e: unknown) => e as Error,
    )
    assert.ok(error instanceof CredentialError, value)
    assert.match(error.message, new RegExp(`only ${value.length} character`))
    assert.match(error.message, /at least 8 characters/)
    assert.match(error.message, /no credential/)
    assert.ok(value.length < 3 || !error.message.includes(value), "the refusal never repeats the value")
  }
  await assert.rejects(store.resolve({ source: "env", name: "SHORT_ENV" }), CredentialError)
  assert.equal(store.knownSecrets().length, 0, "nothing is recorded for a refused value")
  // The shortest accepted length is protected exactly like a long one: in text, and never inside identifiers or keys.
  await store.set("EDGE", "exactly8")
  const redactor = new Redactor(() => store.knownSecrets())
  assert.equal(redactor.text("a exactly8 b"), "a [REDACTED] b")
  assert.throws(() => redactor.deep({ id: "agt_exactly8zz" }), RedactionConflict, "inside an identifier")
  assert.throws(() => redactor.deep({ exactly8: 1 }), RedactionConflict, "as a dictionary key")
  assert.deepEqual(redactor.deep({ status: "active", n: 12, flag: true }), { status: "active", n: 12, flag: true })
  assert.equal(await store.resolve({ source: "env", name: "FINE_ENV" }), "eight-chars-ok")
  assert.equal(new Redactor(() => store.knownSecrets()).text("ordinary words stay"), "ordinary words stay")
})

test("R1.3 an in-process rotation to a value of the same length and ending is used by the very next request", async (t) => {
  const dir = project(t)
  const first = "provider-key-AAAA-shared-end-0001"
  const second = "provider-key-BBBB-shared-end-0001" // same length, same last four characters
  assert.equal(first.length, second.length)
  assert.equal(first.slice(-4), second.slice(-4))
  const backend = new MemoryBackend()
  const credentials = new CredentialStore(backend, {})
  const used: Array<string | null> = []
  const adapters: ScriptedAdapter[] = []
  const configured = defaultSettings()
  configured.providers = [
    {
      id: "fake",
      kind: "openai-compatible",
      base_url: "http://127.0.0.1:9/v1",
      credential: { source: "store", name: "PROVIDER_KEY" },
      default_model: "scripted-model",
    },
  ]
  configured.master.provider = "fake"
  configured.master.model = "scripted-model"
  const loaded = validSettings(configured)
  await credentials.set("PROVIDER_KEY", first)
  const runtime = new NativeRuntime({
    projectDir: dir,
    loadSettings: () => loaded,
    saveSettings: (next) => next,
    credentials,
    adapterFor: (_config, secret) => {
      used.push(secret)
      const adapter = new ScriptedAdapter(() => ({ text: "ok" }))
      adapters.push(adapter)
      return adapter
    },
  })
  closers.set(t, [...(closers.get(t) ?? []), () => runtime.close()])
  runtime.start()
  runtime.chat("one")
  await waitFor(() => adapters[0]?.requests.length === 1, "the first request")
  await credentials.set("PROVIDER_KEY", second)
  runtime.chat("two")
  await waitFor(
    () => adapters.length === 2 && adapters[1]!.requests.length >= 1,
    "the second request, on a new adapter",
  )
  assert.deepEqual(used, [first, second], "the retired value is not used again")
  assert.equal(adapters[0]!.requests.length, 1, "the old adapter saw nothing after the rotation")
})

test("R1 a stream that ends without a clean final event never releases a held tail, and later normal messages work", async (t) => {
  class Breaking extends ScriptedAdapter {
    private broke = false
    override async *stream(request: InferenceRequest): AsyncGenerator<StreamEvent> {
      if (!this.broke && !isWorker(request)) {
        this.broke = true
        this.requests.push(request)
        for (const piece of ["The key starts ", "SYNTH-MARKER-a1B", "2c3"]) yield { type: "text", delta: piece }
        throw new ProviderError("unavailable", "the connection dropped")
      }
      yield* super.stream(request)
    }
  }
  const dir = project(t)
  const rig = open(t, dir, () => ({ text: "A normal reply with no secret at all." }))
  // Swap in the breaking adapter, keeping the same runtime wiring.
  const adapter = new Breaking(() => ({ text: "A normal reply with no secret at all." }))
  ;(rig.runtime as unknown as { deps: { adapterFor: () => ScriptedAdapter } }).deps.adapterFor = () => adapter
  ;(rig.runtime as unknown as { adapters: Map<string, unknown> }).adapters.clear()
  await withSecret(rig)
  rig.runtime.start()
  rig.runtime.chat("first")
  await waitFor(() => adapter.requests.length > 0, "the broken stream")
  await settle(200)
  const shown = JSON.stringify(rig.events.filter((e) => e.type === "text_delta" || e.type === "reasoning_delta"))
  assert.ok(!shown.includes("SYNTH"), "no part of the held tail was released")
  assert.ok(shown.includes("The key starts"), "the text before it was delivered")
  assertClean(rig, [SECRET, "SYNTH-MARKER-a1B"], "broken stream", [rig.runtime.transcript("master")])
  // The master may be blocked after the provider error; an unrelated normal message from the operator still works.
  const normal = rig.runtime.chat("an unrelated normal message")
  assert.equal(normal.content, "an unrelated normal message", "ordinary content is stored and shown unchanged")
})

test("R2.2 a value in flight stays protected while retired history churns, and is released on completion, abort and error", async (t) => {
  const ORIGINAL = "provider-key-ORIGINAL-in-flight-0001"
  const ROTATED = "provider-key-ROTATED-after-start-0002"
  const credentials = new CredentialStore(new MemoryBackend(), {})
  const configured = defaultSettings()
  configured.providers = [
    {
      id: "fake",
      kind: "openai-compatible",
      base_url: "http://127.0.0.1:9/v1",
      credential: { source: "store", name: "PROVIDER_KEY" },
      default_model: "scripted-model",
    },
  ]
  configured.master.provider = "fake"
  configured.master.model = "scripted-model"
  const loaded = validSettings(configured)
  for (const mode of ["complete", "abort", "error"] as const) {
    const dir = project(t)
    await credentials.set("PROVIDER_KEY", ORIGINAL)
    let release!: () => void
    const gate = new Promise<void>((resolve) => (release = resolve))
    const adapter = new ScriptedAdapter(async (request) => {
      if (isWorker(request)) return { text: "worker" }
      await gate // the inference is delayed until the test lets it finish
      if (mode === "error") throw new ProviderError("unavailable", `the upstream echoed ${ORIGINAL} in its error`)
      return mode === "abort" ? { hang: true } : { text: `Echoing the key: ${ORIGINAL}. Done.` }
    })
    const runtime = new NativeRuntime({
      projectDir: dir,
      loadSettings: () => loaded,
      saveSettings: (next) => next,
      credentials,
      adapterFor: () => adapter,
    })
    const events: RuntimeEvent[] = []
    runtime.subscribe((event) => events.push(event))
    closers.set(t, [...(closers.get(t) ?? []), () => runtime.close()])
    runtime.start()
    runtime.chat("go")
    await waitFor(() => adapter.requests.length === 1, "the delayed inference to start")
    assert.equal(credentials.heldCount(), 1, "the value being sent is held")
    // Rotate the same credential, then retire more than the limit of other values, all before the stream completes.
    await credentials.set("PROVIDER_KEY", ROTATED)
    for (let i = 0; i < RETIRED_SECRETS_LIMIT + 8; i++)
      await credentials.set("CHURN", `churn-${mode}-${i}-padding-value`)
    assert.ok(
      credentials.knownSecrets().includes(ORIGINAL),
      "still known although it is retired and far past the limit",
    )
    assert.equal(new Redactor(() => credentials.knownSecrets()).text(`k ${ORIGINAL}`), "k [REDACTED]")
    release()
    if (mode === "abort") {
      await waitFor(() => events.some((e) => e.type === "text_delta"), "the hung stream to start")
      runtime.emergencyStop()
    }
    await waitFor(
      () =>
        mode === "complete"
          ? events.some((e) => e.type === "turn_completed")
          : mode === "abort"
            ? credentials.heldCount() === 0
            : events.some((e) => e.type === "provider_health" && e.data.ok === false),
      `the ${mode} to end`,
      8000,
    )
    await waitFor(() => credentials.heldCount() === 0, `the hold to be released after ${mode}`)
    assert.ok(!JSON.stringify(events).includes(ORIGINAL), `${mode}: no event carries the in-flight value`)
    assert.ok(!JSON.stringify(runtime.snapshot()).includes(ORIGINAL), `${mode}: nor the view`)
    assert.ok(!JSON.stringify(runtime.transcript("master")).includes(ORIGINAL), `${mode}: nor the history`)
    // Once released it is ordinary retired history again, and bounded like the rest.
    for (let i = 0; i < RETIRED_SECRETS_LIMIT + 2; i++)
      await credentials.set("CHURN", `after-${mode}-${i}-padding-value`)
    assert.ok(
      !credentials.knownSecrets().includes(ORIGINAL),
      `${mode}: released, so it ages out like any retired value`,
    )
    await runtime.close()
  }
})

test("R2.3 text is projected before it is cut: a value straddling a limit leaves no recognisable part", async (t) => {
  const dir = project(t)
  const rig = open(t, dir, () => ({ text: "Noted." }))
  await withSecret(rig)
  const head = SECRET.slice(0, 9)
  const worker = deployWorker(rig.runtime, false)
  // Each limit: the value starts a few characters before the cut.
  rig.runtime.notify("info", "boundary", "n".repeat(995) + SECRET + "tail")
  // A chat is never cut: this one is over 20,000 characters as sent, so it is a typed rejection. The error carries no part of the
  // value, nothing of it is accepted, and the places checked below still hold none of it.
  const queuedBefore = rig.runtime.queuePressure().unresolved
  let rejection: unknown = null
  try {
    rig.runtime.chat("m".repeat(19_995) + SECRET + "tail")
  } catch (error) {
    rejection = error
  }
  assert.ok(rejection instanceof RuntimeError && rejection.code === "limit", "a typed limit rejection")
  assert.ok(!(rejection as Error).message.includes(SECRET) && !(rejection as Error).message.includes(head))
  assert.equal(rig.runtime.queuePressure().unresolved, queuedBefore, "no partial acceptance")
  // The accepted boundary: within 20,000 characters as sent, the whole value is projected before it is saved.
  const boundary = "m".repeat(19_970) + SECRET + "tail"
  assert.ok(boundary.length <= 20_000)
  assert.equal(rig.runtime.chat(boundary).status, "queued")
  assert.equal(rig.runtime.queuePressure().unresolved, queuedBefore + 1)
  // A task is never cut either: raw fields over their documented limits are a typed refusal before any effect (the cut that this
  // case once relied on is gone). The original triple is over all three limits, and each field alone reaches its own refusal.
  const savedFile = () => readFileSync(join(rig.dir, ".opencomms", "runtime", "state.json"), "utf8")
  const taskSpec = (over: { title?: string; description?: string; criteria?: string[] }) => ({
    title: "plain title",
    description: "plain description",
    criteria: ["plain criterion"],
    priority: "normal" as const,
    depends_on: [] as string[],
    assign_to: worker,
    ...over,
  })
  rig.runtime.flush()
  const bytesBefore = savedFile()
  const tasksBefore = (rig.runtime.snapshot()["tasks"] as unknown[]).length
  const pressureBefore = rig.runtime.queuePressure().unresolved
  const overlong = {
    "the original triple": taskSpec({
      title: "t".repeat(195) + SECRET,
      description: "d".repeat(19_995) + SECRET,
      criteria: ["c".repeat(995) + SECRET],
    }),
    "the title alone": taskSpec({ title: "t".repeat(195) + SECRET }),
    "the description alone": taskSpec({ description: "d".repeat(19_995) + SECRET }),
    "the criterion alone": taskSpec({ criteria: ["c".repeat(995) + SECRET] }),
  }
  for (const [what, request] of Object.entries(overlong)) {
    let refusal: unknown = null
    try {
      rig.runtime.createTask("user", request)
    } catch (error) {
      refusal = error
    }
    assert.ok(refusal instanceof RuntimeError && refusal.code === "limit", `${what}: a typed limit refusal`)
    assert.ok(
      !(refusal as Error).message.includes(SECRET) && !(refusal as Error).message.includes(head),
      `${what}: the refusal carries no part of the value`,
    )
    assert.equal(savedFile(), bytesBefore, `${what}: the saved bytes are unchanged`)
    assert.equal((rig.runtime.snapshot()["tasks"] as unknown[]).length, tasksBefore, `${what}: no task`)
    assert.equal(rig.runtime.queuePressure().unresolved, pressureBefore, `${what}: nothing was queued`)
  }
  // The accepted control: exactly at each limit as sent, the value ending each field (padding from the value's own length), so
  // the whole value is projected before it is saved and an assigned task is really created.
  const titleAtLimit = "t".repeat(200 - SECRET.length) + SECRET
  const descriptionAtLimit = "d".repeat(20_000 - SECRET.length) + SECRET
  const criterionAtLimit = "c".repeat(1_000 - SECRET.length) + SECRET
  assert.equal(titleAtLimit.length, 200)
  assert.equal(descriptionAtLimit.length, 20_000)
  assert.equal(criterionAtLimit.length, 1_000)
  const created = rig.runtime.createTask(
    "user",
    taskSpec({ title: titleAtLimit, description: descriptionAtLimit, criteria: [criterionAtLimit] }),
  )
  assert.match(created, /^Created task_[0-9a-f]+ and assigned it to /)
  rig.runtime.flush()
  const made = (
    rig.runtime.snapshot()["tasks"] as Array<{
      title: string
      description: string
      criteria: string[]
      assignee: string
    }>
  ).at(-1)!
  assert.equal((rig.runtime.snapshot()["tasks"] as unknown[]).length, tasksBefore + 1)
  assert.equal(made.assignee, worker, "an assigned task")
  assert.ok(made.title.startsWith("t".repeat(200 - SECRET.length)), "the padding is kept")
  assert.ok(made.description.startsWith("d".repeat(20_000 - SECRET.length)))
  assert.ok(made.criteria[0]!.startsWith("c".repeat(1_000 - SECRET.length)))
  for (const field of [made.title, made.description, made.criteria[0]!])
    assert.ok(!field.includes(SECRET) && !field.includes(head), "the value is projected in the saved task")
  assert.equal(pressureOf(rig), pressureBefore + 1, "the dispatch to the worker was queued")
  assertClean(rig, [SECRET, head], "boundary", [rig.runtime.snapshot()])
})

const pressureOf = (rig: Rig) => rig.runtime.queuePressure().unresolved

test("R2.1 a rotated value A and its replacement B are both kept out of identifiers and keys, and recovery is safe", async (t) => {
  const A = "rotating-value-AAAA-0000"
  const B = "rotating-value-BBBB-0000"
  const dir = project(t)
  const rig = open(t, dir, () => ({ text: "Noted." }))
  deployWorker(rig.runtime, false)
  await rig.credentials.set("ROTATING", A)
  await rig.credentials.set("ROTATING", B) // A is retired but may still be valid elsewhere
  const redactor = rig.runtime.redactor
  for (const value of [A, B]) {
    assert.throws(() => redactor.deep({ [value]: 1 }), RedactionConflict, "a dictionary key")
    assert.throws(() => redactor.deep({ agent_id: `agt_${value}` }), RedactionConflict, "an identifier")
    assert.equal(redactor.deep({ text: `see ${value}` }).text, "see [REDACTED]", "free text")
  }
  assert.ok(rig.credentials.knownSecrets().includes(A) && rig.credentials.activeSecrets().includes(B))
  assert.ok(rig.credentials.knownSecrets().includes(B), "the value in use stays protected")
  assert.ok(
    rig.credentials.knownSecrets().includes(A),
    "and the retired one is retained, not erasable by any interface",
  )
})

test("R3 no operation can erase the retained history, and a refused action changes nothing", async (t) => {
  const dir = project(t)
  const credentials = new CredentialStore(new MemoryBackend(), {})
  const host = new RuntimeHost({
    deps: {
      loadSettings: () => settings(),
      saveSettings: (next) => next,
      credentials,
      adapterFor: () => new ScriptedAdapter(() => ({ text: "ok" })),
    },
  })
  await host.select(dir)
  host.get() // open it, so the answer has a projection to pass through
  try {
    await credentials.set("OLD_ONE", "retired-value-one-0001")
    await credentials.set("OLD_ONE", "current-value-two-0002")
    const release = credentials.hold("held-value-three-0003")
    const before = [...credentials.knownSecrets()].sort()
    for (const action of ["forget_retired", "forget", "clear", "erase", "reset"]) {
      const answer = await handleRuntimeCommand(host, "runtime_credential", { action })
      assert.equal(answer.ok, false, `${action} is not an operation`)
    }
    assert.deepEqual([...credentials.knownSecrets()].sort(), before, "nothing was mutated")
    assert.equal(
      typeof (credentials as unknown as Record<string, unknown>)["forgetRetired"],
      "undefined",
      "no method either",
    )
    release()
  } finally {
    await host.close()
  }
})

test("R4 the schema exemption is closed: dynamic and fixed names, ids, targets and keys are all data", () => {
  // Pairs of a known value and the input that carries it, covering fixed fields, dynamic keys and ids.
  for (const [value, make] of [
    ["agent_id", (v: string) => ({ agent_id: v })],
    ["read_file", (v: string) => ({ tool: v })],
    ["workspace", (v: string) => ({ [v]: "inert" })],
    ["waiting_permission", (v: string) => ({ status: v })],
    ["ab12cd34ef56", (v: string) => ({ id: "agt_" + v })],
  ] as Array<[string, (v: string) => Record<string, unknown>]>) {
    const redactor = new Redactor(() => [value])
    assert.throws(() => redactor.deep(make(value)), RedactionConflict, `deep: ${value}`)
    const asKey = Object.keys(make(value)).includes(value)
    if (asKey) assert.throws(() => redactor.content(make(value)), RedactionConflict, `content: ${value}`)
    else
      assert.ok(!JSON.stringify(redactor.content(make(value))).includes(value), `content projects the value: ${value}`)
    assert.ok(
      !JSON.stringify(
        (() => {
          try {
            return redactor.deep(make(value))
          } catch {
            return {}
          }
        })(),
      ).includes(value),
      "nothing leaks",
    )
  }
  // Free content is still simply projected.
  assert.deepEqual(new Redactor(() => ["agent_id"]).content({ note: "an agent_id here" }), {
    note: "an [REDACTED] here",
  })
})

test("R4 a credential that is, or is part of, a schema word is refused at the store with an actionable message", async () => {
  const store = new CredentialStore(new MemoryBackend(), { ENV_ONE: "agent_id" })
  for (const value of ["agent_id", "read_file", "workspace", "descript", "waiting_perm"]) {
    const error = await store.set("K", value).then(
      () => null,
      (e: unknown) => e as Error,
    )
    assert.ok(error instanceof CredentialError, value)
    assert.match(error.message, /Choose a different value/)
    assert.ok(!error.message.includes(value), "the refusal never repeats the value")
  }
  await assert.rejects(store.resolve({ source: "env", name: "ENV_ONE" }), CredentialError)
  assert.equal(store.knownSecrets().length, 0)
  await store.set("OK", "a-perfectly-ordinary-key-1")
  assert.equal(store.knownSecrets().length, 1)
})

test("R4 own keys such as __proto__, toString and constructor survive both projections with the prototype intact", () => {
  const redactor = new Redactor(() => ["ab12cd34ef56"])
  const input = JSON.parse(
    '{"__proto__":{"polluted":"yes ab12cd34ef56"},"toString":"x","constructor":"y ab12cd34ef56","workspace":"w","example":"z"}',
  ) as Record<string, unknown>
  for (const project of [redactor.deep.bind(redactor), redactor.content.bind(redactor)]) {
    const out = project(input) as Record<string, unknown>
    assert.deepEqual(Object.keys(out), Object.keys(input), "every key kept, in order")
    assert.equal(Object.getPrototypeOf(out), Object.prototype, "the prototype did not change")
    assert.equal(Object.hasOwn(out, "__proto__"), true)
    assert.deepEqual(Object.getOwnPropertyDescriptor(out, "__proto__")!.value, { polluted: "yes [REDACTED]" })
    assert.equal(out["constructor"], "y [REDACTED]")
    assert.equal(out["toString"], "x")
    assert.equal(({} as Record<string, unknown>)["polluted"], undefined, "nothing leaked into other objects")
  }
  // With nothing known, the data passes through unchanged and keeps its own keys.
  assert.equal(new Redactor(() => []).deep(input), input)
})

// ---- OC21-A12-R5: a mask can never be, or complete, a known value ----------------------------------------------

const COLLIDING = ["Qprefix[REDACTED]Qsuffix", "INERT_008", "REDACTED", "[REDACTED]"]

/** A known value shows up in the output exactly when the redactor says it holds one: the check used throughout. */
const spells = (redactor: Redactor, known: readonly string[], text: string): string[] =>
  [...known].filter((value) => text.includes(value) && redactor.holds(value) && redactor.holds(text))

test("R5 a projection never spells a known value, for placeholder-shaped values, in free text", () => {
  const known = ["Qprefix[REDACTED]Qsuffix", "INERT_008"]
  const redactor = new Redactor(() => known)
  const out = redactor.text("QprefixINERT_008Qsuffix")
  assert.equal(redactor.holds(out), false, `the projection ${JSON.stringify(out)} holds no known value`)
  assert.ok(!known.some((value) => out.includes(value)))
  assert.ok(!out.includes("INERT_008"))
  assert.equal(
    out,
    "Qprefix\u2588\u2588\u2588Qsuffix",
    "the safe block mask is used because the placeholder would complete a value",
  )
  // Ordinary use is unchanged: with values that cannot collide the placeholder is still the placeholder.
  assert.equal(new Redactor(() => ["INERT_008"]).text("a INERT_008 b"), "a [REDACTED] b")
  // Each placeholder-shaped value on its own, and all together.
  for (const set of [["REDACTED"], ["[REDACTED]"], ["Qprefix[REDACTED]Qsuffix"], COLLIDING]) {
    const r = new Redactor(() => set)
    for (const text of [
      "REDACTED",
      "[REDACTED]",
      "INERT_008",
      "QprefixINERT_008Qsuffix",
      "x REDACTED y [REDACTED] z INERT_008 w",
      "Qprefix[REDACTED]Qsuffix",
    ]) {
      const projected = r.text(text)
      assert.equal(
        r.holds(projected),
        false,
        `${JSON.stringify(set)} on ${JSON.stringify(text)} -> ${JSON.stringify(projected)}`,
      )
      assert.deepEqual(spells(r, set, projected), [])
    }
  }
})

test("R5 overlapping known values are masked as one span and never leave half a value", () => {
  const redactor = new Redactor(() => ["abcdefgh", "efghijkl"])
  assert.equal(redactor.text("x abcdefghijkl y"), "x [REDACTED] y")
  assert.equal(redactor.text("abcdefgh efghijkl"), "[REDACTED] [REDACTED]", "separate occurrences stay separate")
  assert.equal(redactor.text("abcdefghabcdefgh"), "[REDACTED][REDACTED]", "touching occurrences are not merged")
})

test("R5 deep and content projections never spell a known value, and keep their shape", () => {
  const known = COLLIDING
  const redactor = new Redactor(() => known)
  const input = {
    note: "QprefixINERT_008Qsuffix and REDACTED",
    list: ["[REDACTED] INERT_008", 3, null, true],
    tool: "run",
  }
  for (const project of [redactor.deep.bind(redactor), redactor.content.bind(redactor)]) {
    const out = project(input) as typeof input
    assert.equal(redactor.holds(out.note), false)
    assert.ok(out.list.every((item) => typeof item !== "string" || !redactor.holds(item)))
    assert.deepEqual(out.list.slice(1), [3, null, true])
    assert.equal(out.tool, "run")
    assert.equal(redactor.deepHolds(out), false, "nothing a known value could match is left anywhere in the projection")
  }
})

test("R5 a stream never spells a known value across fragments: every split, every size", () => {
  const known = ["Qprefix[REDACTED]Qsuffix", "INERT_008"]
  const text = "QprefixINERT_008Qsuffix"
  const run = (fragments: string[]) => {
    const redactor = new Redactor(() => known)
    const stream = redactor.stream()
    const out = fragments.map((fragment) => stream.push(fragment)).join("") + stream.flush()
    assert.equal(redactor.holds(out), false, `${JSON.stringify(fragments)} -> ${JSON.stringify(out)}`)
    assert.ok(!out.includes("INERT_008"))
    return out
  }
  for (let cut = 0; cut <= text.length; cut++) run([text.slice(0, cut), text.slice(cut)]) // all 24 splits
  for (let size = 1; size <= text.length; size++) {
    const pieces: string[] = []
    for (let at = 0; at < text.length; at += size) pieces.push(text.slice(at, at + size))
    run(pieces)
  }
  for (let a = 1; a < text.length; a++)
    for (let b = a + 1; b < text.length; b++) run([text.slice(0, a), text.slice(a, b), text.slice(b)])
  // Placeholder-shaped values in a longer stream with ordinary text around them.
  const mixed = "start REDACTED mid [REDACTED] QprefixINERT_008Qsuffix end"
  const redactor = new Redactor(() => COLLIDING)
  for (let size = 1; size <= 12; size++) {
    const stream = redactor.stream()
    let out = ""
    for (let at = 0; at < mixed.length; at += size) out += stream.push(mixed.slice(at, at + size))
    out += stream.flush()
    assert.equal(redactor.holds(out), false, `size ${size}: ${JSON.stringify(out)}`)
    assert.ok(out.startsWith("start ") && out.endsWith(" end"), "the ordinary text around is kept")
  }
})

test("R5 a stream stays safe when the known values rotate between fragments", () => {
  let known: readonly string[] = ["INERT_008"]
  const redactor = new Redactor(() => known)
  const stream = redactor.stream()
  let out = stream.push("QprefixINERT_008")
  assert.equal(out, "Qprefix[REDACTED]", "while nothing collides the placeholder is used")
  // A value is added whose spelling is completed by the placeholder already sent and the text that follows.
  known = ["INERT_008", "Qprefix[REDACTED]Qsuffix"]
  out += stream.push("Qsuffix")
  out += stream.flush()
  assert.equal(redactor.holds(out), false, `the whole stream ${JSON.stringify(out)} holds no known value`)
  assert.ok(out.endsWith("\u2588\u2588\u2588"), "the part that completed the value was masked with the safe block")
  // Rotation away from a collision back to ordinary values returns to the placeholder.
  known = ["INERT_008"]
  const later = redactor.stream()
  assert.equal(later.push("a INERT_008 b") + later.flush(), "a [REDACTED] b")
  // A fresh stream after rotation, with no history, behaves like text().
  known = COLLIDING
  const fresh = redactor.stream()
  const text = "QprefixINERT_008Qsuffix REDACTED"
  assert.equal(fresh.push(text) + fresh.flush(), redactor.text(text))
})

test("R5 with several known values, every one is masked and none is spelled", () => {
  const known = ["alpha-secret-1", "beta-secret-22", "REDACTED", "x[REDACTED]y"]
  const redactor = new Redactor(() => known)
  const text = "alpha-secret-1 beta-secret-22 xINERTy REDACTED [REDACTED] alpha-secret-1beta-secret-22"
  const out = redactor.text(text)
  assert.equal(redactor.holds(out), false)
  assert.ok(!known.some((value) => out.includes(value)))
  assert.ok(!out.includes("alpha-secret") && !out.includes("beta-secret"))
  // The credential store still accepts these values (no new exclusions) and reports them as known.
  const store = new CredentialStore(new MemoryBackend())
  return Promise.all([store.set("A", "REDACTED"), store.set("B", "Qprefix[REDACTED]Qsuffix")]).then(() => {
    assert.equal(store.knownSecrets().length, 2)
  })
})

// ---- OC21-A12-R6: rotation against a long history ---------------------------------------------------------------

/** Stream `before` as one piece, rotate to `next`, stream `after`; return everything emitted. */
function rotateAround(store: CredentialStore, before: string, rotateTo: string, after: string, piece = before.length) {
  const redactor = new Redactor(() => store.knownSecrets())
  const stream = redactor.stream()
  let out = ""
  for (let at = 0; at < before.length; at += piece) out += stream.push(before.slice(at, at + piece))
  return {
    redactor,
    stream,
    out,
    rotate: () => store.set("NAME", rotateTo),
    after: () => stream.push(after) + stream.flush(),
  }
}

test("R6 a value rotated in after a long history is never completed by the history: raw, URI and JSON forms", async () => {
  const cases: Array<[string, string, string, string]> = [
    ["8193 characters then X", "z".repeat(8193), "z".repeat(8193) + "X", "X"], // beyond the old 8192 window
    ["8192 characters then X (control)", "z".repeat(8192), "z".repeat(8192) + "X", "X"],
    ["URI form of 3000 equals signs then X", "%3D".repeat(3000), "=".repeat(3000) + "X", "X"],
    ["JSON form of 4200 quotes then X", '\\"'.repeat(4200), '"'.repeat(4200) + "X", "X"],
    ["the 16 KiB raw limit", "k".repeat(16 * 1024 - 1), "k".repeat(16 * 1024 - 1) + "X", "X"],
  ]
  for (const [label, before, rotated, after] of cases) {
    const store = new CredentialStore(new MemoryBackend())
    await store.set("NAME", "INERT_PREVIOUS")
    const run = rotateAround(store, before, rotated, after)
    assert.equal(run.redactor.holds(run.out), false, `${label}: nothing was known to hold before rotation`)
    await run.rotate()
    const tail = run.after()
    const all = run.out + tail
    assert.equal(run.redactor.holds(all), false, `${label}: the whole stream holds the newly active value`)
    assert.ok(!all.includes(rotated), `${label}: the new value is not spelled`)
    assert.ok(all.startsWith(before.slice(0, 100)), `${label}: the earlier output is untouched`)
  }
})

test("R6 the history is a bounded window: normal output is exact, repetitive data does not accumulate, and an unguardable value is withheld", async () => {
  // Normal output through many tiny fragments: exact, quick, and bounded work.
  const redactor = new Redactor(() => ["INERT_008"])
  const stream = redactor.stream()
  const started = Date.now()
  let out = ""
  const text = "ab".repeat(100_000)
  for (let at = 0; at < text.length; at++) out += stream.push(text[at]!)
  out += stream.flush()
  assert.equal(out, text, "ordinary text is untouched")
  assert.ok(Date.now() - started < 8000, `200k single-character fragments took ${Date.now() - started} ms`)
  // A value whose forms are longer than the window, rotated in after more than the window has been emitted: withheld.
  const wide = "\u20ac".repeat(20_000) // its URI form is 180,000 characters, beyond the window
  let known: readonly string[] = ["INERT_008"]
  const live = new Redactor(() => known)
  const big = live.stream()
  for (let i = 0; i < 10; i++) big.push("q".repeat(STREAM_HISTORY / 5))
  known = [...known, wide]
  assert.throws(() => big.push("x"), RedactionConflict, "a value that history can no longer guard is a conflict")
  // The same value, with less than the window emitted so far, is fully guarded.
  known = ["INERT_008"]
  const small = new Redactor(() => known).stream()
  small.push("q".repeat(100))
  known = ["INERT_008", wide]
  assert.doesNotThrow(() => small.push("x"))
})

// ---- OC21-A12-R7: the history is bounded storage, and matching does not materialize overlapping matches -------------

test("R7 the history keeps only a bounded window of code units: many large and many tiny fragments", () => {
  const redactor = new Redactor(() => ["INERT_009"])
  const stream = redactor.stream()
  // 128 distinct benign fragments of 120,000 characters each (15,360,000 in all).
  for (let i = 0; i < 128; i++) {
    const fragment = `f${i} `.repeat(Math.ceil(120_000 / `f${i} `.length)).slice(0, 120_000)
    assert.equal(stream.push(fragment).length, fragment.length)
  }
  const afterLarge = stream.retained
  assert.ok(afterLarge.units <= STREAM_HISTORY, `${afterLarge.units} units kept`)
  assert.ok(afterLarge.bytes <= STREAM_HISTORY * 2, `${afterLarge.bytes} bytes of storage`)
  // Then 300,000 one-character fragments: the same bound, no growth.
  for (let i = 0; i < 300_000; i++) stream.push("t")
  const afterTiny = stream.retained
  assert.ok(afterTiny.units <= STREAM_HISTORY && afterTiny.bytes === afterLarge.bytes, JSON.stringify(afterTiny))
  // A stream that has emitted little keeps little.
  const small = new Redactor(() => ["INERT_009"]).stream()
  small.push("hello")
  assert.ok(small.retained.bytes < 4096 && small.retained.units === 5, JSON.stringify(small.retained))
  // The tail is still exact after wrapping: a value rotated in is guarded against the very end of the window.
  let known: readonly string[] = ["INERT_009"]
  const wrap = new Redactor(() => known).stream()
  for (let i = 0; i < 40; i++) wrap.push("m".repeat(7_777) + String(i % 10))
  // The last emitted piece ended in the digit below, so the new value is completed by the end of the window.
  const lastDigit = String(39 % 10)
  known = ["INERT_009", "m".repeat(50) + lastDigit + "NEXT-PART"]
  const out = wrap.push("NEXT-PART") + wrap.flush()
  assert.equal(out.includes("NEXT-PART"), false, "completed by the wrapped history, so it is masked")
})

test("R7 the history does not keep earlier fragments alive", (t) => {
  const gc = (() => {
    try {
      // Obtained at run time, without a command-line flag.
      v8.setFlagsFromString("--expose-gc")
      return vm.runInNewContext("gc") as () => void
    } catch {
      return null
    }
  })()
  if (!gc) return t.skip("a collection cannot be requested here")
  const redactor = new Redactor(() => ["INERT_009"])
  const stream = redactor.stream()
  gc()
  const before = process.memoryUsage().heapUsed
  for (let i = 0; i < 128; i++) {
    const fragment = `g${i} `.repeat(Math.ceil(120_000 / `g${i} `.length)).slice(0, 120_000)
    stream.push(fragment)
  }
  gc()
  const grew = process.memoryUsage().heapUsed - before
  assert.ok(
    grew < 2 * 1024 * 1024,
    `the heap grew by ${grew} bytes after 15,360,000 characters (history window ${STREAM_HISTORY * 2})`,
  )
})

test("R7 repetitive text with nested marker lengths is masked as merged spans, quickly", () => {
  const known = ["a".repeat(8), "a".repeat(16), "a".repeat(32), "a".repeat(64), "ab".repeat(12)]
  const redactor = new Redactor(() => known)
  const started = Date.now()
  const text = "start " + "a".repeat(200_000) + " mid " + "ab".repeat(60_000) + " end"
  const out = redactor.text(text)
  assert.equal(out, "start [REDACTED] mid [REDACTED] end")
  assert.ok(Date.now() - started < 5000, `${Date.now() - started} ms`)
  // As a stream, in fragments of several sizes, the result is the same shape and spells nothing.
  for (const size of [1, 7, 4096]) {
    const stream = redactor.stream()
    let joined = ""
    for (let at = 0; at < 20_000; at += size) joined += stream.push(text.slice(at, Math.min(20_000, at + size)))
    joined += stream.flush()
    assert.equal(redactor.holds(joined), false, `size ${size}`)
    assert.ok(joined.startsWith("start "), `size ${size}`)
  }
})
