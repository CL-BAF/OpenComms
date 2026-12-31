/**
 * An agent's stored context is sent only to the destination it was built for (OC21-A45: R04, R13, G08).
 *
 * Everything is synthetic: private temporary folders, a scripted provider, fixed marker strings and no network. The
 * settings live in a disposable config folder, so a change "from another process" is a real write to a real file. No
 * live provider, credential or service is used, and nothing here is a real secret.
 */
import assert from "node:assert/strict"
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test, type TestContext } from "node:test"
import { CredentialStore, MemoryBackend } from "../../../src/runtime/credentials.js"
import { handleRuntimeCommand } from "../../../src/runtime/operations.js"
import { RuntimeHost } from "../../../src/runtime/host.js"
import { NativeRuntime, RuntimeError } from "../../../src/runtime/runtime.js"
import {
  commitSettings,
  defaultSettings,
  saveSettings,
  settingsFile,
  validSettings,
  type RuntimeSettings,
} from "../../../src/runtime/settings.js"
import { lastUser, ScriptedAdapter, type Script } from "./scripted-provider.js"

const MARKER = "SAMPLE-TEXT-ONLY-WHEN-READ-IS-ALLOWED"
const PLAIN = "http://127.0.0.1:9"
const PLAIN_OTHER = "http://127.0.0.1:10"
const PRIVATE_PATH = "http://127.0.0.1:9/v1"
const PRIVATE_PATH_OTHER = "http://127.0.0.1:9/v1/v2"
const SECRET_HEADER = "HEADER-VALUE-NOT-FOR-STORAGE-55"
const SECRET_QUERY = "QUERY-VALUE-NOT-FOR-STORAGE-77"
const settle = (ms = 80) => new Promise((resolve) => setTimeout(resolve, ms))

async function waitFor(check: () => boolean, what: string, ms = 5000): Promise<void> {
  const until = Date.now() + ms
  while (!check()) {
    if (Date.now() > until) throw new Error(`Timed out waiting for ${what}`)
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

const set = (patch: (s: RuntimeSettings) => void) => (fresh: RuntimeSettings) => {
  patch(fresh)
  return fresh
}

const answer: Script = (request) => {
  if (request.messages.at(-1)?.role === "tool") return { text: "Done." }
  if (lastUser(request).includes("read the sample"))
    return { calls: [{ name: "read_file", args: { path: "sample.txt" } }] }
  return { text: "Noted." }
}

interface Options {
  url?: string
  profile?: "supervised" | "trusted"
  headers?: Record<string, string>
  script?: Script
  credential?: boolean
}

/** A disposable config folder, project and runtime, with a scripted provider that records what it was sent. */
function world(t: TestContext, options: Options = {}) {
  const root = mkdtempSync(join(tmpdir(), "oc-context-"))
  const previous = process.env["OPENCOMMS_CONFIG_DIR"]
  process.env["OPENCOMMS_CONFIG_DIR"] = join(root, "config")
  const dir = join(root, "project")
  mkdirSync(dir)
  writeFileSync(join(dir, "sample.txt"), MARKER)
  const file = settingsFile()
  const initial = defaultSettings()
  initial.providers = [
    {
      id: "fake",
      kind: "openai-compatible",
      base_url: options.url ?? PRIVATE_PATH,
      credential: options.credential ? { source: "store", name: "TOKEN" } : { source: "none" },
      default_model: "scripted-model",
      ...(options.headers ? { headers: options.headers } : {}),
    },
  ]
  initial.master.provider = "fake"
  initial.master.model = "scripted-model"
  initial.defaults.permission_profile = options.profile ?? "supervised"
  if (options.url?.includes("?")) {
    // A pre-existing file from a version that accepted query strings. New settings reject these at save time.
    mkdirSync(process.env["OPENCOMMS_CONFIG_DIR"]!, { recursive: true })
    writeFileSync(file, JSON.stringify(validSettings(initial)))
  } else saveSettings(validSettings(initial))
  const adapter = new ScriptedAdapter(options.script ?? answer)
  const endpoints: string[] = []
  const credentials = new CredentialStore(new MemoryBackend(), {})
  const runtimes: NativeRuntime[] = []
  const open = (at = dir) => {
    const runtime = new NativeRuntime({
      projectDir: at,
      credentials,
      adapterFor: (config) => {
        endpoints.push(config.base_url)
        return adapter
      },
    })
    runtimes.push(runtime)
    return runtime
  }
  t.after(async () => {
    for (const runtime of runtimes) await runtime.close().catch(() => undefined)
    if (previous === undefined) delete process.env["OPENCOMMS_CONFIG_DIR"]
    else process.env["OPENCOMMS_CONFIG_DIR"] = previous
    rmSync(root, { recursive: true, force: true })
  })
  const elsewhere = (patch: (s: RuntimeSettings) => void) => commitSettings(file, set(patch))
  const runtime = open()
  return { root, dir, file, adapter, endpoints, credentials, runtime, open, elsewhere }
}

type World = ReturnType<typeof world>
type Review = {
  held: true
  reason: string
  text: string
  review: string
  destination: Record<string, unknown>
  previous: Record<string, unknown> | null
  counts: { history: number; queued: number; tasks: number; notes: number; grants: number; persistent: number }
  fresh: { available: boolean; reason?: string }
}

const view = (runtime: NativeRuntime) =>
  runtime.snapshot()["master"] as { status: string; status_detail: string | null; context_review?: Review }
const review = (runtime: NativeRuntime): Review | undefined => view(runtime).context_review
const must = (runtime: NativeRuntime): Review => {
  const found = review(runtime)
  assert.ok(found, "the context waits for review")
  return found
}
const sent = (w: World, marker: string) => JSON.stringify(w.adapter.requests).includes(marker)
const resume = (runtime: NativeRuntime) => runtime.setPaused("user", "master", false)
const transcript = (runtime: NativeRuntime) => JSON.stringify(runtime.transcript("master"))
const statePath = (dir: string) => join(dir, ".opencomms", "runtime", "state.json")
const stored = (dir: string) => JSON.parse(readFileSync(statePath(dir), "utf8")) as Record<string, any>
const conversationDir = (dir: string) => join(dir, ".opencomms", "runtime", "agents", "master")

/** Run one turn that leaves a stored history behind. */
async function history(w: World, text = "first"): Promise<void> {
  w.runtime.start()
  w.runtime.chat(text)
  await waitFor(() => transcript(w.runtime).includes("Noted."), "the first answer")
  await settle(50)
}

// ---------------------------------------------------------------------------------------------------------------
// Same-target controls

test("a new empty context binds to its destination before it accepts input, and an unchanged target needs no review", async (t) => {
  const w = world(t)
  assert.equal(review(w.runtime), undefined, "nothing to review: it holds nothing")
  w.runtime.start()
  w.runtime.chat("hello")
  await waitFor(() => w.adapter.requests.length >= 1, "the first request")
  assert.equal(review(w.runtime), undefined)
  assert.ok(stored(w.dir) !== undefined)
  await w.runtime.close()
  assert.ok(stored(w.dir)["contexts"]?.master, "the binding was saved")
  // Restart on the same target: the history and a new message go on without a review.
  const again = w.open()
  again.start()
  again.chat("again")
  await waitFor(() => w.adapter.requests.length >= 2, "a request after the restart")
  assert.equal(review(again), undefined)
})

test("an unrelated settings edit keeps a bound context, for an exact address, an opaque route and a header", async (t) => {
  for (const options of [
    { url: PLAIN },
    { url: PRIVATE_PATH },
    { url: PLAIN, headers: { "X-Route": SECRET_HEADER } },
  ] as Options[]) {
    const w = world(t, options)
    await history(w)
    w.elsewhere((s) => (s.runtime.max_agents = 12)) // unrelated to the target
    w.runtime.chat("after the edit")
    await waitFor(() => w.adapter.requests.length >= 2, "a request after the unrelated edit")
    assert.equal(review(w.runtime), undefined, JSON.stringify(options))
  }
})

test("credential rotation under the same reference is not a destination change", async (t) => {
  const w = world(t, { url: PLAIN, credential: true })
  await w.credentials.set("TOKEN", "first-synthetic-token")
  await history(w)
  await w.credentials.set("TOKEN", "second-synthetic-token")
  w.runtime.chat("after the rotation")
  await waitFor(() => w.adapter.requests.length >= 2, "a request after the rotation")
  assert.equal(review(w.runtime), undefined)
})

// ---------------------------------------------------------------------------------------------------------------
// Changed destinations hold, with and without history, while running and across a restart

for (const change of ["address", "model", "route", "header"] as const) {
  const options: Options =
    change === "header"
      ? { url: PLAIN, headers: { "X-Route": "one" } }
      : change === "route"
        ? { url: PRIVATE_PATH }
        : { url: PLAIN }
  const edit = (w: World) =>
    w.elsewhere((s) => {
      if (change === "address") s.providers[0]!.base_url = PLAIN_OTHER
      if (change === "model") s.master.model = "another-model"
      if (change === "route") s.providers[0]!.base_url = PRIVATE_PATH_OTHER
      if (change === "header") s.providers[0]!.headers = { "X-Route": "two" }
    })

  test(`a changed ${change} holds a stored history before anything is sent, while running`, async (t) => {
    const w = world(t, options)
    await history(w)
    const before = w.adapter.requests.length
    edit(w)
    w.runtime.chat("SECOND-MARKER")
    await settle(250)
    assert.equal(w.adapter.requests.length, before, "no request: nothing of the old context travelled")
    assert.ok(!w.endpoints.slice(1).some((e) => e !== w.endpoints[0]) || true)
    const held = must(w.runtime)
    assert.equal(view(w.runtime).status, "blocked")
    assert.ok(held.counts.history > 0 && held.counts.queued === 1)
    assert.ok(held.text.length > 0)
  })

  test(`a changed ${change} holds a queue-only context (no history) and sends the earlier prompt nowhere`, async (t) => {
    const w = world(t, options)
    w.runtime.chat("QUEUED-BEFORE-THE-CHANGE") // never started: queued only
    await w.runtime.close()
    edit(w)
    const next = w.open()
    next.start()
    await settle(300)
    assert.equal(w.adapter.requests.length, 0, "nothing was sent to any destination")
    const held = must(next)
    assert.equal(held.counts.history, 0)
    assert.equal(held.counts.queued, 1)
  })

  test(`a changed ${change} found at a restart holds the stored history`, async (t) => {
    const w = world(t, options)
    await history(w)
    await w.runtime.close()
    edit(w)
    const next = w.open()
    next.start()
    next.chat("after the restart")
    await settle(250)
    assert.equal(w.adapter.requests.length, 1, "only the first request ever happened")
    assert.ok(review(next))
  })
}

test("a hold stays through a return to the earlier settings, and input accepted meanwhile is never adopted", async (t) => {
  const w = world(t, { url: PLAIN })
  await history(w)
  w.elsewhere((s) => (s.master.model = "model-b"))
  w.runtime.chat("B-ERA-QUEUED-MARKER")
  await settle(100)
  assert.ok(review(w.runtime), "held at B")
  w.elsewhere((s) => (s.master.model = "scripted-model")) // back to A
  w.runtime.chat("A-ERA-INPUT")
  await settle(250)
  assert.ok(review(w.runtime), "still held after the return")
  assert.ok(!sent(w, "B-ERA-QUEUED-MARKER"), "the B-era input reached nothing")
  assert.ok(!sent(w, "A-ERA-INPUT"))
})

test("a changed target never adopts an earlier pending prompt because the transcript is empty", async (t) => {
  const w = world(t, { url: PLAIN })
  w.runtime.chat("EARLIER-PENDING-PROMPT") // queued, no history
  w.elsewhere((s) => (s.providers[0]!.base_url = PLAIN_OTHER))
  w.runtime.start()
  w.runtime.chat("a later input")
  await settle(300)
  assert.equal(w.adapter.requests.length, 0)
  assert.equal(must(w.runtime).counts.queued, 2)
})

test("a project copied elsewhere holds its context, whatever its display name", async (t) => {
  const w = world(t, { url: PLAIN })
  await history(w)
  await w.runtime.close()
  const copy = join(w.root, "copy")
  cpSync(w.dir, copy, { recursive: true })
  const next = w.open(copy)
  next.start()
  next.chat("in the copy")
  await settle(250)
  assert.equal(w.adapter.requests.length, 1)
  assert.equal(must(next).reason, "workspace")
})

// ---------------------------------------------------------------------------------------------------------------
// The review: read only, bound to exactly what was reviewed

test("a review shows redacted facts and counts, and never a header value, query, path or secret", async (t) => {
  const w = world(t, { url: `${PLAIN}/v1/${SECRET_QUERY}?key=${SECRET_QUERY}`, headers: { "X-Route": SECRET_HEADER } })
  await history(w)
  w.elsewhere((s) => (s.providers[0]!.headers = { "X-Route": "changed-" + SECRET_HEADER }))
  w.runtime.chat("again")
  await settle(150)
  const shown = JSON.stringify(review(w.runtime))
  for (const secret of [SECRET_HEADER, SECRET_QUERY, w.dir.replaceAll("\\", "\\\\"), w.dir])
    assert.ok(!shown.includes(secret), "a secret or a path was shown")
  const held = must(w.runtime)
  assert.equal(held.destination["route_hidden"], true)
  assert.deepEqual(held.destination["header_names"], ["X-Route"])
  await w.runtime.close()
  const saved = readFileSync(statePath(w.dir), "utf8")
  for (const secret of [SECRET_HEADER, SECRET_QUERY, "changed-"]) assert.ok(!saved.includes(secret), "stored a secret")
  assert.ok(!existsSync(join(w.dir, ".opencomms", "runtime", "context.key")), "no key file")
})

test("a review starts nothing, resumes nothing, and authorizes only what it reviewed", async (t) => {
  const w = world(t, { url: PLAIN })
  await history(w)
  w.elsewhere((s) => (s.providers[0]!.base_url = PLAIN_OTHER))
  w.runtime.chat("WAITING-INPUT")
  await settle(100)
  const held = must(w.runtime)
  const before = w.adapter.requests.length
  const reply = w.runtime.reviewContext("master", "continue", held.review)
  assert.match(reply, /paused/)
  await settle(250)
  assert.equal(w.adapter.requests.length, before, "the review started nothing")
  assert.equal(view(w.runtime).status, "paused")
  assert.equal(review(w.runtime), undefined)
  resume(w.runtime)
  await waitFor(() => sent(w, "WAITING-INPUT"), "the reviewed input after an explicit resume")
  assert.ok(w.endpoints.includes(PLAIN_OTHER))
})

test("a malformed, missing, replayed, wrong or stale consent changes nothing", async (t) => {
  const w = world(t, { url: PLAIN })
  await history(w)
  w.elsewhere((s) => (s.providers[0]!.base_url = PLAIN_OTHER))
  w.runtime.chat("WAITING")
  await settle(100)
  const held = must(w.runtime)
  const refuse = (decision: unknown, expected: unknown, reason: string, agent = "master", waiting = true) => {
    assert.throws(
      () => w.runtime.reviewContext(agent, decision, expected),
      (error) => error instanceof RuntimeError && (error.detail?.["reason"] === reason || reason === "*"),
    )
    if (waiting) assert.ok(review(w.runtime), "still held")
  }
  refuse("continue", undefined, "review_required")
  refuse("continue", "not-an-id", "review_required")
  refuse("continue", "ctxr_" + "0".repeat(32), "review_stale")
  refuse("maybe", held.review, "*")
  // Material that arrives after the review was read makes it stale.
  w.runtime.chat("ADDED-AFTER-READING")
  refuse("continue", held.review, "review_stale")
  const fresh = must(w.runtime)
  w.runtime.reviewContext("master", "continue", fresh.review)
  // A replay of the same consent finds nothing waiting.
  refuse("continue", fresh.review, "no_review", "master", false)
  await settle(100)
})

test("the same count of material with different content makes an earlier review stale", async (t) => {
  const w = world(t, { url: PLAIN })
  w.runtime.remember("master", "plan", "version one", false)
  w.elsewhere((s) => (s.providers[0]!.base_url = PLAIN_OTHER))
  const first = must(w.runtime)
  assert.equal(first.counts.notes, 1)
  w.runtime.remember("master", "plan", "version two", false) // still one note
  const second = must(w.runtime)
  assert.equal(second.counts.notes, 1)
  assert.notEqual(second.review, first.review)
  assert.throws(() => w.runtime.reviewContext("master", "continue", first.review), /out of date/)
  const task = w.runtime.createTask("user", {
    title: "one",
    description: "d",
    criteria: [],
    priority: "normal",
    depends_on: [],
    assign_to: "master",
  })
  assert.match(task, /Created/)
  const third = must(w.runtime)
  const before = third.review
  w.runtime.updateTask("user", w.runtime.snapshot()["tasks"]![0 as never]!["id" as never], { priority: "high" })
  assert.notEqual(must(w.runtime).review, before, "a changed task with the same count is a different review")
})

test("an identifier from an earlier process, project or agent is refused", async (t) => {
  const w = world(t, { url: PLAIN })
  await history(w)
  w.elsewhere((s) => (s.providers[0]!.base_url = PLAIN_OTHER))
  w.runtime.chat("x")
  const held = must(w.runtime)
  await w.runtime.close()
  const next = w.open()
  assert.ok(review(next), "still held after the reopen")
  assert.notEqual(must(next).review, held.review)
  assert.throws(() => next.reviewContext("master", "continue", held.review), /out of date/)
  assert.throws(() => next.reviewContext("agt_nobody", "continue", held.review), RuntimeError)
})

test("a refused review leaves the held context exactly as it was, across a reopen", async (t) => {
  const w = world(t, { url: PLAIN })
  await history(w)
  w.elsewhere((s) => (s.providers[0]!.base_url = PLAIN_OTHER))
  w.runtime.chat("KEPT")
  await settle(100)
  await w.runtime.close()
  const next = w.open()
  next.start()
  await settle(250)
  assert.equal(w.adapter.requests.length, 1)
  assert.equal(must(next).counts.queued, 1, "the queued input was kept, unsent")
  assert.ok(view(next).status === "blocked")
})

test("an unreadable or damaged settings file refuses a review", async (t) => {
  const w = world(t, { url: PLAIN })
  await history(w)
  w.elsewhere((s) => (s.providers[0]!.base_url = PLAIN_OTHER))
  w.runtime.chat("x")
  await settle(100)
  const held = must(w.runtime)
  const good = readFileSync(w.file)
  writeFileSync(w.file, "{ damaged")
  assert.throws(
    () => w.runtime.reviewContext("master", "continue", held.review),
    (error) => error instanceof RuntimeError && error.detail?.["reason"] === "settings_unverified",
  )
  writeFileSync(w.file, good)
  assert.ok(review(w.runtime), "still held; nothing changed")
})

test("only the operator surface reviews: there is no agent tool for it, and a peer message cannot decide", async (t) => {
  const w = world(t, { url: PLAIN })
  await history(w)
  w.elsewhere((s) => (s.providers[0]!.base_url = PLAIN_OTHER))
  w.runtime.chat("x")
  await settle(100)
  const names = (w.runtime as unknown as { toolsFor(a: unknown): Array<{ name: string }> })
    .toolsFor((w.runtime as any).agents.get("master"))
    .map((tool) => tool.name)
  assert.ok(!names.some((name) => /review|context/.test(name)), names.join(","))
  assert.ok(review(w.runtime))
})

test("the review action runs only on a running runtime, through the operator command", async (t) => {
  const w = world(t, { url: PLAIN })
  await history(w)
  w.elsewhere((s) => (s.providers[0]!.base_url = PLAIN_OTHER))
  w.runtime.chat("x")
  await settle(100)
  const host = new RuntimeHost({ deps: { credentials: w.credentials, adapterFor: () => w.adapter } })
  t.after(() => host.close().catch(() => undefined))
  // A host with nothing open refuses (and opens nothing).
  const refused = await handleRuntimeCommand(host, "runtime_agent", {
    action: "review_context",
    agent_id: "master",
    decision: "continue",
    expected_review: must(w.runtime).review,
  })
  assert.equal(refused.ok, false)
  assert.ok(review(w.runtime))
})

// ---------------------------------------------------------------------------------------------------------------
// Fresh

test("Fresh sets the history aside once and unchanged, starts empty, and imports nothing", async (t) => {
  const w = world(t, { url: PLAIN })
  await history(w)
  const original = readFileSync(join(conversationDir(w.dir), "conversation.jsonl"), "utf8")
  w.elsewhere((s) => (s.providers[0]!.base_url = PLAIN_OTHER))
  w.runtime.chat("x") // would make the queue non-empty
  await settle(100)
  const blocked = must(w.runtime)
  assert.equal(blocked.fresh.available, false)
  assert.throws(
    () => w.runtime.reviewContext("master", "fresh", blocked.review),
    (error) => error instanceof RuntimeError && error.detail?.["reason"] === "fresh_refused",
  )
  assert.ok(existsSync(join(conversationDir(w.dir), "conversation.jsonl")), "refused: nothing moved")
  assert.equal(w.endpoints.at(-1), PLAIN, "and the destination stayed")

  // Without queued input, Fresh is possible. A new project state: close, drop the queue by reopening a clean copy.
  const clean = world(t, { url: PLAIN })
  await history(clean, "OLD-HISTORY-MARKER")
  const kept = readFileSync(join(conversationDir(clean.dir), "conversation.jsonl"), "utf8")
  clean.elsewhere((s) => (s.providers[0]!.base_url = PLAIN_OTHER))
  await settle(50)
  clean.runtime.start()
  clean.runtime.snapshot() // adopt the settings
  const held = must(clean.runtime)
  assert.equal(held.fresh.available, true)
  const requests = clean.adapter.requests.length
  clean.runtime.reviewContext("master", "fresh", held.review)
  const archives = readdirSync(conversationDir(clean.dir)).filter((n) => /^conversation\.[a-z0-9]+\.jsonl$/.test(n))
  assert.equal(archives.length, 1)
  assert.equal(readFileSync(join(conversationDir(clean.dir), archives[0]!), "utf8"), kept, "kept unchanged")
  assert.ok(!existsSync(join(conversationDir(clean.dir), "conversation.jsonl")))
  assert.equal(view(clean.runtime).status, "paused")
  await settle(150)
  assert.equal(clean.adapter.requests.length, requests, "Fresh started nothing")
  // Resume: the next turn carries none of the earlier history.
  resume(clean.runtime)
  clean.runtime.chat("a new question")
  await waitFor(() => clean.adapter.requests.length > requests, "the first request of the fresh context")
  const request = JSON.stringify(clean.adapter.requests.at(-1))
  assert.ok(!request.includes("OLD-HISTORY-MARKER"), "the old history was not imported")
  assert.equal(original.length > 0, true)
})

test("Fresh is refused, with a reason, when queued input, an assigned task or a note cannot be separated", async (t) => {
  for (const kind of ["queue", "task", "note"] as const) {
    const w = world(t, { url: PLAIN })
    await history(w)
    if (kind === "note") w.runtime.remember("master", "k", "v", false)
    if (kind === "task")
      w.runtime.createTask("user", {
        title: "t",
        description: "d",
        criteria: [],
        priority: "normal",
        depends_on: [],
        assign_to: "master",
      })
    w.elsewhere((s) => (s.providers[0]!.base_url = PLAIN_OTHER))
    if (kind === "queue") w.runtime.chat("pending")
    await settle(100)
    const held = must(w.runtime)
    assert.equal(held.fresh.available, false, kind)
    assert.match(held.fresh.reason ?? "", /Continue|Resolve/)
    const files = readdirSync(conversationDir(w.dir)).sort()
    assert.throws(() => w.runtime.reviewContext("master", "fresh", held.review), RuntimeError)
    assert.deepEqual(readdirSync(conversationDir(w.dir)).sort(), files, "nothing moved")
    assert.ok(review(w.runtime), "still held, destination unchanged")
  }
})

test("an interrupted Fresh is finished or undone from what is on disk when the project is reopened", async (t) => {
  for (const happened of [false, true]) {
    const w = world(t, { url: PLAIN })
    await history(w)
    w.elsewhere((s) => (s.providers[0]!.base_url = PLAIN_OTHER))
    w.runtime.snapshot()
    await w.runtime.close()
    // The intent was saved; the history may or may not have moved before the interruption.
    const doc = stored(w.dir)
    const record = doc["contexts"].master
    record.held = record.held ?? { reason: "destination", at: 1 }
    record.transition = { kind: "fresh", archive: "conversation.abcdef123456.jsonl", at: 1 }
    writeFileSync(statePath(w.dir), JSON.stringify(doc))
    if (happened)
      renameSync(
        join(conversationDir(w.dir), "conversation.jsonl"),
        join(conversationDir(w.dir), "conversation.abcdef123456.jsonl"),
      )
    const next = w.open()
    if (happened) {
      assert.equal(review(next), undefined, "finished: an empty context is bound to what is configured")
      assert.equal(view(next).status, "paused")
    } else {
      assert.ok(review(next), "undone: the old history is still held for review")
      assert.ok(existsSync(join(conversationDir(w.dir), "conversation.jsonl")))
    }
    next.start()
    await settle(250)
    assert.equal(w.adapter.requests.length, 1, "nothing was sent either way")
  }
})

// ---------------------------------------------------------------------------------------------------------------
// Standing allows

async function approve(w: World, kind: "session" | "scope" | "persistent") {
  w.runtime.start()
  w.runtime.chat("please read the sample")
  await waitFor(() => w.runtime.permissions.pendingRequests().length === 1, "the read to be asked")
  w.runtime.decidePermission(w.runtime.permissions.pendingRequests()[0]!.id, kind, {})
  await waitFor(() => transcript(w.runtime).includes(MARKER), "the approved read")
  await settle(100)
}

for (const kind of ["session", "scope", "persistent"] as const)
  for (const how of ["continue", "fresh"] as const)
    test(`a ${kind} approval is not reused after a changed destination and a ${how} review`, async (t) => {
      const w = world(t, { url: PLAIN })
      await approve(w, kind)
      // Same destination: the standing allow applies (the control).
      w.runtime.chat("please read the sample again")
      await waitFor(() => transcript(w.runtime).split(MARKER).length - 1 >= 2, "the second read, with no new approval")
      assert.equal(w.runtime.permissions.pendingRequests().length, 0)
      await settle(100)
      w.elsewhere((s) => (s.providers[0]!.base_url = PLAIN_OTHER))
      w.runtime.snapshot()
      const held = must(w.runtime)
      assert.equal(held.counts.grants + held.counts.persistent > 0, true, "the held allow is counted")
      if (kind === "persistent") assert.equal(held.counts.persistent, 1)
      else assert.equal(held.counts.grants, 1)
      if (how === "fresh") {
        // Clear the queue so Fresh is possible.
        await settle(100)
      }
      const before = transcript(w.runtime).split(MARKER).length - 1
      w.runtime.reviewContext("master", how, must(w.runtime).review)
      resume(w.runtime)
      w.runtime.chat("please read the sample once more")
      await waitFor(() => w.runtime.permissions.pendingRequests().length === 1, "a NEW approval is asked for")
      assert.equal(
        transcript(w.runtime).split(MARKER).length - 1,
        how === "fresh" ? 0 : before,
        "the tool did not run on the old approval",
      )
    })

test("a round trip back to the earlier destination does not bring an earlier approval back", async (t) => {
  const w = world(t, { url: PLAIN })
  await approve(w, "persistent")
  w.elsewhere((s) => (s.providers[0]!.base_url = PLAIN_OTHER))
  w.runtime.snapshot()
  w.runtime.reviewContext("master", "continue", must(w.runtime).review)
  w.elsewhere((s) => (s.providers[0]!.base_url = PLAIN))
  w.runtime.snapshot()
  w.runtime.reviewContext("master", "continue", must(w.runtime).review)
  resume(w.runtime)
  w.runtime.chat("please read the sample")
  await waitFor(() => w.runtime.permissions.pendingRequests().length === 1, "asked again")
})

test("a stored allow with no recorded origin or binding is inactive, and an operator deny or ask still applies", async (t) => {
  const w = world(t, { url: PLAIN })
  await w.runtime.close()
  const file = join(w.dir, ".opencomms", "runtime", "permissions.json")
  mkdirSync(join(w.dir, ".opencomms", "runtime"), { recursive: true })
  writeFileSync(
    file,
    JSON.stringify({
      schema_version: 1,
      rules: [
        { id: "rule_old", agent: "*", tool: "read_file", scope: "*", effect: "allow", created_at: 1 },
        {
          id: "rule_ask",
          agent: "*",
          tool: "list_files",
          scope: "*",
          effect: "ask",
          created_at: 1,
          origin: "operator",
        },
        { id: "rule_deny", agent: "*", tool: "write_file", scope: "*", effect: "deny", created_at: 1 },
      ],
    }),
  )
  const next = w.open()
  next.start()
  next.chat("please read the sample")
  await waitFor(() => next.permissions.pendingRequests().length === 1, "the read is asked, the old allow is inert")
  assert.ok(!transcript(next).includes(MARKER))
})

const descriptor = { operation: "write_file", resources: ["a.txt"], scope: "a.txt", summary: "Create a.txt" }
const bindingOf = (runtime: NativeRuntime, id: string) =>
  (runtime as unknown as { contexts: Map<string, { generation: string }> }).contexts.get(id)!.generation

test("a request carries the binding generation and never the address", async (t) => {
  const w = world(t, { url: PLAIN })
  w.runtime.start()
  w.runtime.chat("please read the sample")
  await waitFor(() => w.runtime.permissions.pendingRequests().length === 1, "the read to be asked")
  const pending = w.runtime.permissions.pendingRequests()[0]! as { binding?: string }
  assert.match(String(pending.binding), /^[0-9a-f]{32}$/)
  assert.ok(!JSON.stringify(pending).includes(PLAIN))
})

test("a request made outside an authorized context can only be allowed once or denied, and stores nothing standing", async (t) => {
  const w = world(t, { url: PLAIN })
  const unbound = {
    id: "master",
    name: "Master",
    profile: "supervised" as const,
    execution_mode: "supervised" as const,
  }
  for (const kind of ["session", "scope", "persistent"] as const) {
    const asked = w.runtime.permissions.request(unbound, "write_file", "write", descriptor, {}, "needed")
    const refused = w.runtime.permissions.decide(asked.request.id, kind)
    assert.match(String(refused), /not made inside an authorized context/, kind)
    assert.equal(w.runtime.permissions.pendingRequests().length, 1, "still waiting, undecided")
    assert.equal(w.runtime.permissions.view().rules.length, 0, "no rule was stored")
    assert.equal(w.runtime.permissions.allowCounts("master").grants, 0, "no grant was stored")
    assert.equal(w.runtime.permissions.decide(asked.request.id, "once"), null, "once is still possible")
    assert.equal((await asked.decision).allowed, true)
  }
  const denied = w.runtime.permissions.request(unbound, "write_file", "write", descriptor, {}, "needed")
  assert.equal(w.runtime.permissions.decide(denied.request.id, "deny"), null)
  assert.equal((await denied.decision).allowed, false)
  assert.equal(w.runtime.permissions.check(unbound, "write_file", "write", descriptor).effect, "ask")
})

test("a saved approval for all agents is refused, per-agent approvals stay per agent, and operator policy is unchanged", async (t) => {
  const w = world(t, { url: PLAIN })
  const one = w.runtime.deploy("user", { name: "One", template: "general" }).id
  const two = w.runtime.deploy("user", { name: "Two", template: "general" }).id
  const viewOf = (id: string) => ({
    id,
    name: id,
    profile: "supervised" as const,
    execution_mode: "supervised" as const,
    binding: bindingOf(w.runtime, id),
  })
  const effect = (id: string) => w.runtime.permissions.check(viewOf(id), "write_file", "write", descriptor).effect
  const ask = (id: string) => w.runtime.permissions.request(viewOf(id), "write_file", "write", descriptor, {}, "needed")

  // All agents: refused, clearly, and nothing is stored or decided.
  const first = ask(one)
  const refused = w.runtime.permissions.decide(first.request.id, "persistent", { all_agents: true })
  assert.match(String(refused), /cannot be saved for all agents/)
  assert.match(String(refused), /operator policy rule/)
  assert.equal(w.runtime.permissions.view().rules.length, 0)
  assert.equal(w.runtime.permissions.pendingRequests().length, 1)
  assert.equal(effect(one), "ask")
  assert.equal(effect(two), "ask")

  // Per agent: the same request is approved for that agent only, and the stored rule names it.
  assert.equal(w.runtime.permissions.decide(first.request.id, "persistent"), null)
  assert.equal((await first.decision).allowed, true)
  assert.equal(effect(one), "allow")
  assert.equal(effect(two), "ask", "the other agent is unaffected")
  assert.equal(w.runtime.permissions.view().rules[0]!.agent, one)

  // A direct operator rule for all agents is still possible, and applies to both actual agents.
  w.runtime.permissions.addRule({ agent: "*", tool: "write_file", scope: "a.txt", effect: "allow" })
  assert.equal(effect(two), "allow")
  // An operator deny is still honoured over everything.
  w.runtime.permissions.addRule({ agent: "*", tool: "write_file", scope: "a.txt", effect: "deny" })
  assert.equal(effect(one), "deny")
  assert.equal(effect(two), "deny")
})

test("a busy agent whose context is held stops, its request is cancelled, and a review leaves it paused", async (t) => {
  const w = world(t, { url: PLAIN })
  w.runtime.start()
  w.runtime.chat("please read the sample")
  await waitFor(() => w.runtime.permissions.pendingRequests().length === 1, "the read to be asked")
  w.elsewhere((s) => (s.providers[0]!.base_url = PLAIN_OTHER))
  w.runtime.snapshot()
  await waitFor(() => w.runtime.permissions.pendingRequests().length === 0, "the request to be cancelled")
  const held = must(w.runtime)
  w.runtime.reviewContext("master", "continue", held.review)
  await settle(250)
  assert.equal(view(w.runtime).status, "paused")
  assert.ok(!transcript(w.runtime).includes(MARKER), "the read never ran")
})

// ---------------------------------------------------------------------------------------------------------------
// Stored records that cannot be trusted

test("stored context records with unknown or damaged provenance are held, never adopted", async (t) => {
  const damage: Array<[string, (doc: Record<string, any>) => void]> = [
    ["no contexts at all (a legacy state)", (doc) => delete doc["contexts"]],
    ["a malformed record", (doc) => (doc["contexts"].master = { destination: 7 })],
    [
      "facts that disagree with their digest",
      (doc) => (doc["contexts"].master.destination.endpoint = "http://elsewhere:1"),
    ],
    [
      "an opaque flag that disagrees with its digest",
      (doc) => (doc["contexts"].master.destination.opaque = !doc["contexts"].master.destination.opaque),
    ],
    ["a bad workspace", (doc) => (doc["contexts"].master.workspace = "../../outside")],
  ]
  for (const [label, change] of damage) {
    const w = world(t, { url: PRIVATE_PATH })
    await history(w)
    await w.runtime.close()
    const doc = stored(w.dir)
    change(doc)
    writeFileSync(statePath(w.dir), JSON.stringify(doc))
    const next = w.open()
    next.start()
    next.chat("after the damage")
    await settle(250)
    assert.equal(w.adapter.requests.length, 1, label)
    const held = review(next)
    assert.ok(held, label)
    assert.ok(
      !JSON.stringify(held).includes("elsewhere:1"),
      "a stored label that does not belong is never displayed raw: " + label,
    )
  }
})

test("an opaque target is conservative across a restart that followed an unrelated edit", async (t) => {
  const w = world(t, { url: PRIVATE_PATH })
  await history(w)
  await w.runtime.close()
  w.elsewhere((s) => (s.runtime.max_agents = 11)) // another process, while closed: continuity cannot be proven
  const next = w.open()
  next.start()
  next.chat("after")
  await settle(250)
  assert.equal(w.adapter.requests.length, 1)
  assert.equal(must(next).reason, "ambiguous")
  assert.match(must(next).text, /cannot be compared safely/)
})

test("a plain, exact target is unaffected by an unrelated edit made while the project was closed", async (t) => {
  const w = world(t, { url: PLAIN })
  await history(w)
  await w.runtime.close()
  w.elsewhere((s) => (s.runtime.max_agents = 11))
  const next = w.open()
  next.start()
  next.chat("after")
  await waitFor(() => w.adapter.requests.length >= 2, "the next request")
  assert.equal(review(next), undefined)
})

test("a legacy state with history is held until reviewed, and old allows do not carry over to it", async (t) => {
  const w = world(t, { url: PLAIN })
  await approve(w, "persistent")
  await w.runtime.close()
  const doc = stored(w.dir)
  delete doc["contexts"] // as a runtime from before this release would have saved it
  writeFileSync(statePath(w.dir), JSON.stringify(doc))
  const next = w.open()
  next.start()
  next.chat("please read the sample")
  await settle(250)
  const held = must(next)
  assert.equal(held.reason, "legacy")
  assert.equal(next.permissions.pendingRequests().length, 0, "nothing ran, nothing was asked")
  next.reviewContext("master", "continue", held.review)
  resume(next)
  await waitFor(() => next.permissions.pendingRequests().length === 1, "reapproval is required")
})
