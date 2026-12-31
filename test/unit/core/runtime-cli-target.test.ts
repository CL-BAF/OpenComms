/**
 * Which project and console a runtime command addresses (OC21-A22-T). Disposable fixtures only: an empty project A with a real
 * console, an empty project B, a disposable configuration folder, and injected clients that count every effect. Nothing here
 * reads a real credential, calls a provider or touches a service outside these fixtures.
 *
 * The rule under test: a project or port that was SUPPLIED is the target, in either spelling and before or after the verb. If it
 * is malformed, unusable or conflicting the command refuses before any effect, and it never answers from the working folder or
 * the environment's console instead.
 */
import assert from "node:assert/strict"
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { test, type TestContext } from "node:test"
import { runRuntimeCommand } from "../../../src/cli/runtime-cli.js"
import type { TestClient } from "../../../src/cli/console-client.js"
import { openConsole, sandbox } from "./console-lifecycle-fixture.js"

/** The working folder is A for a test, then restored: the old behaviour fell back to it. */
function inFolder(box: ReturnType<typeof sandbox>, dir: string) {
  const before = process.cwd()
  process.chdir(dir)
  // The sandbox removes its folders in reverse order of registration, so this runs before that removal.
  box.cleanup(() => process.chdir(before))
}

/** Everything the CLI could do besides asking the console: a refused target must do none of it. */
function guards() {
  const counts = { fetch: 0, stdin: 0 }
  const client: TestClient = {
    fetch: async () => {
      counts.fetch++
      throw new Error("no request may be made")
    },
  }
  const stdin = async () => {
    counts.stdin++
    return "a-secret-that-must-never-be-read"
  }
  return { counts, client, stdin }
}

const treeOf = (dir: string): string[] =>
  existsSync(dir) ? readdirSync(dir, { recursive: true }).map(String).sort() : []

interface Outcome {
  code: number
  ok: boolean | null
  text: string
}
async function run(
  argv: string[],
  project: string | undefined,
  extra: { client?: TestClient; stdin?: () => Promise<string> } = {},
): Promise<Outcome> {
  const result = await runRuntimeCommand(argv, project, extra.client ?? null, extra.stdin)
  let ok: boolean | null = null
  try {
    ok = (JSON.parse(result.output) as { ok?: boolean }).ok ?? null
  } catch {
    ok = null
  }
  return { code: result.code, ok, text: result.output }
}

/** Every string value and every key of a parsed JSON value, at any depth (arrays and nested objects included). */
function walk(value: unknown, strings: string[] = [], keys: string[] = []): { strings: string[]; keys: string[] } {
  if (typeof value === "string") strings.push(value)
  else if (Array.isArray(value)) for (const item of value) walk(item, strings, keys)
  else if (value !== null && typeof value === "object")
    for (const [key, item] of Object.entries(value)) {
      keys.push(key)
      walk(item, strings, keys)
    }
  return { strings, keys }
}
/** A path compared the way the platform compares it: one slash convention, and case folded. */
const normalPath = (text: string) => text.split(String.fromCharCode(92)).join("/").toLowerCase()

/**
 * What a refusal must NOT carry: no result envelope data, no settings, runtime or project fields at any depth, and no path of
 * project A in ANY parsed string, however deeply nested and whichever slash convention or letter case it uses. The check is on
 * parsed values, because serialized JSON doubles the backslashes of a Windows path.
 */
function assertNoData(result: Outcome, A: string, label: string): void {
  const body = JSON.parse(result.text) as Record<string, unknown>
  assert.equal(body["ok"], false, label + ": ok false")
  const { strings, keys } = walk(body)
  for (const key of [
    "data",
    "settings_revision",
    "providers",
    "master",
    "settings",
    "agents",
    "tasks",
    "project",
    "runtime",
  ])
    assert.equal(keys.includes(key), false, label + ": no " + key)
  const wanted = normalPath(A)
  for (const text of strings)
    assert.equal(normalPath(text).includes(wanted), false, label + ": no project path in a value")
}

/** A success: an envelope with ok true, or for settings the raw settings fields and revision (that command has no ok key). */
function assertSuccess(words: string[], result: Outcome, label: string): void {
  assert.equal(result.code, 0, label + ": " + result.text.slice(0, 200))
  const body = JSON.parse(result.text) as Record<string, unknown>
  if (words[0] === "settings") {
    assert.equal(typeof body["settings_revision"], "string", label + ": the settings revision")
    assert.equal(Array.isArray(body["providers"]), true, label + ": the providers")
    assert.equal(typeof body["master"], "object", label + ": the master")
    assert.equal("ok" in body, false, label + ": settings has no ok key")
  } else assert.equal(body["ok"], true, label + ": ok true")
}

/** Commands that read the selected project's console. Each has a JSON form. */
const READS: string[][] = [
  ["agents"],
  ["tasks"],
  ["permissions"],
  ["providers"],
  ["settings"],
  ["transcript", "master"],
]
/** Commands that would write or read secrets: only ever run against the counting guards. */
const EFFECTS: string[][] = [
  ["credential", "set", "TOKEN"],
  ["credential", "list"],
  ["credential", "delete", "TOKEN"],
  ["providers", "add", "--id", "x", "--kind", "openai-compatible", "--url", "http://127.0.0.1:9/v1"],
  ["master", "--provider", "x", "--model", "m"],
  ["tasks", "cancel", "task_1"],
  ["agents", "stop", "agt_1"],
  ["permissions", "approve", "perm_1"],
]

/** Where the target words go: after the verb arguments (as main moves a spaced pair) and before the verb. */
const place = (words: string[], target: string[], where: "after" | "before") =>
  where === "after" ? [...words, "--json", ...target] : [...target, ...words, "--json"]

async function twoRoots(t: TestContext) {
  const box = sandbox(t)
  const a = await openConsole(t, box, { settleMs: 300, stepMs: 400 }, box.first)
  inFolder(box, box.first) // the working folder AND the environment's console are A
  return { box, a, A: box.first, B: box.second }
}

test("an unknown leading option cannot consume permissions and dispatch later words as a separate command", async (t) => {
  const { A } = await twoRoots(t)
  for (const words of [...EFFECTS, ["chat", "unused", "--no-wait"]]) {
    const g = guards()
    const result = await run(["--project", A, "--misplaced", "permissions", ...words, "--json"], undefined, g)
    assert.deepEqual(g.counts, { fetch: 0, stdin: 0 }, words.join(" "))
    assert.equal(result.code, 2)
    assert.equal(result.ok, false)
  }
  for (const words of [
    ["permissionz", "approve", "perm_a"],
    ["--misplaced", "permissions"],
    ["--json", "permissions", "approve", "perm_a"],
  ]) {
    const g = guards()
    const result = await run([...words, "--json"], A, g)
    assert.deepEqual(g.counts, { fetch: 0, stdin: 0 })
    assert.equal(result.code, 2)
    assert.equal(result.ok, false)
  }
})

test("the wrong project in either spelling, placed anywhere, and a 0 port never return A's data", async (t) => {
  const { A, B } = await twoRoots(t)
  const wrong: Array<[string, string[], number[]]> = [
    ["spaced B", ["--project", B], [3]],
    ["=B", ["--project=" + B], [3]],
    ["empty =", ["--project="], [2]],
    ["--port 0", ["--port", "0"], [2]],
    ["--port=0", ["--port=0"], [2]],
    ["A then =B", ["--project", A, "--project=" + B], [2]],
    ["=B then A", ["--project=" + B, "--project", A], [2]],
  ]
  let returnedA = 0
  let total = 0
  for (const words of READS) {
    for (const [name, target, codes] of wrong) {
      for (const where of ["after", "before"] as const) {
        const result = await run(place(words, target, where), undefined)
        total++
        if (result.code === 0) returnedA++
        // The console answers a different project with 409. settings maps that to exactly 1 (it passes the refusal through and has
        // no local file fallback on a 409), every other read to 3. Malformed syntax is exactly 2 for all of them.
        const expected = words[0] === "settings" && codes.includes(3) ? [1] : codes
        assert.deepEqual(
          [result.code],
          expected,
          `${words.join(" ")} ${name} ${where}: exit ${result.code} ${result.text.slice(0, 160)}`,
        )
        assertNoData(result, A, `${words.join(" ")} ${name} ${where}`)
      }
    }
  }
  assert.equal(returnedA, 0, `0 of ${total} variants returned A's data`)
})

test("malformed target-like words, blanks, files and missing directories are refused before any effect", async (t) => {
  const { box, A } = await twoRoots(t)
  const aFile = join(box.root, "a regular file")
  writeFileSync(aFile, "x")
  const bad: Array<[string, string[]]> = [
    ["--projects", ["--projects", A]],
    ["--project-x", ["--project-x", A]],
    ["--port:0", ["--port:0"]],
    ["--project with no value", ["--project"]],
    ["--project then a flag", ["--project", "--json"]],
    ["blank value", ["--project", "   "]],
    ["a regular file", ["--project", aFile]],
    ["a missing directory", ["--project=" + join(box.root, "does not exist")]],
    ["--port 0", ["--port", "0"]],
    ["--port=4919", ["--port=4919"]],
  ]
  const before = { config: treeOf(box.config), project: treeOf(A) }
  for (const words of [...READS, ...EFFECTS]) {
    for (const [name, target] of bad) {
      const g = guards()
      const result = await run([...words, "--json", ...target], undefined, { client: g.client, stdin: g.stdin })
      assert.equal(result.code, 2, `${words.join(" ")} ${name}: ${result.text.slice(0, 160)}`)
      assertNoData(result, A, `${words.join(" ")} ${name}`)
      assert.equal(g.counts.fetch, 0, `${words.join(" ")} ${name}: no request`)
      assert.equal(g.counts.stdin, 0, `${words.join(" ")} ${name}: no stdin read`)
    }
  }
  assert.deepEqual(treeOf(box.config), before.config, "no settings or credential file appeared")
  assert.deepEqual(treeOf(A), before.project, "nothing was written to the project")
})

test("a --port is refused for every command but start, stop and status, with the shell setting named", async (t) => {
  const { A } = await twoRoots(t)
  for (const words of [...READS, ["chat", "hello", "--no-wait"]]) {
    const g = guards()
    const result = await run([...words, "--json", "--port", "4000"], A, { client: g.client, stdin: g.stdin })
    assert.equal(result.code, 2, words.join(" "))
    assert.match(result.text, /OPENCOMMS_ORCH_API_PORT/, words.join(" ") + " explains the shell setting")
    assert.equal(g.counts.fetch, 0)
  }
  // The lifecycle commands keep it.
  const status = await run(
    ["status", "--json", "--port", String(process.env.OPENCOMMS_ORCH_API_PORT), "--project", A],
    undefined,
  )
  assert.equal(status.ok, true, status.text.slice(0, 200))
})

test("the same project in every accepted spelling, with spaces in the path, before or after the verb, and as a direct argument works", async (t) => {
  const { A } = await twoRoots(t)
  assert.ok(A.includes(" "), "the fixture path contains a space")
  for (const words of READS.filter((w) => w[0] !== "transcript")) {
    for (const where of ["after", "before"] as const) {
      for (const target of [["--project", A], ["--project=" + A]]) {
        const result = await run(place(words, target, where), undefined)
        assertSuccess(words, result, `${words.join(" ")} ${target[0]} ${where}`)
      }
    }
    const direct = await run([...words, "--json"], A) // a direct caller's own project
    assertSuccess(words, direct, words.join(" ") + " direct")
    const both = await run([...words, "--json", "--project", A], A) // the same project named twice, equally: not a conflict
    assertSuccess(words, both, words.join(" ") + " direct and named")
  }
  const conflict = await run(["agents", "--json", "--project", A], join(A, ".."))
  assert.equal(conflict.code, 2, "a direct project and a named one that differ are refused")
})

test("literal chat words are sent unchanged: dashes, quoted target-like text and values are content, not options", async (t) => {
  const { A } = await twoRoots(t)
  const sent: string[] = []
  const client: TestClient = {
    fetch: async (url, init) => {
      const body = init?.method === "POST" ? (JSON.parse(String(init.body)) as { content?: string }) : null
      if (body?.content !== undefined) sent.push(body.content)
      const data = String(url).includes("/events") ? { seq: 0, events: [] } : { message_id: "msg_1" }
      return new Response(JSON.stringify({ ok: true, data, message: "ok" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })
    },
  }
  const text = "please use --project=B and --port 0 in the --text, then -x"
  const result = await run(["chat", text, "--no-wait", "--json"], A, { client })
  assert.equal(result.code, 0, result.text)
  assert.deepEqual(sent, [text], "the message reached the console exactly as typed")
  // But the exact target words are still target words in chat: a bad one is refused before sending.
  const g = guards()
  const refused = await run(["chat", "hello", "--project=", "--json"], A, { client: g.client })
  assert.equal(refused.code, 2)
  assert.equal(g.counts.fetch, 0)
})

test("simultaneous and sequential calls for different consoles do not leak a port, a project or a default between them", async (t) => {
  const box = sandbox(t)
  const a = await openConsole(t, box, { settleMs: 300, stepMs: 400 }, box.first)
  const b = await openConsole(t, box, { settleMs: 300, stepMs: 400 }, box.second)
  const third = join(box.root, "third project")
  mkdirSync(third)
  const c = await openConsole(t, box, { settleMs: 300, stepMs: 400 }, third)
  assert.equal(new Set([a.handle.port, b.handle.port, c.handle.port]).size, 3)
  inFolder(box, box.first)
  // The environment default is the console opened LAST (the third), so it differs from every explicit port used below: a call
  // that leaked its own port into the environment would change it, and one that ignored its own port would reach the third.
  const envPort = String(process.env.OPENCOMMS_ORCH_API_PORT)
  assert.equal(envPort, String(c.handle.port))
  const same = await Promise.all(
    [0, 1, 2, 3].map((i) =>
      i % 2
        ? run(["status", "--json", "--port", String(b.handle.port), "--project", box.second], undefined)
        : run(["status", "--json", "--port=" + a.handle.port, "--project=" + box.first], undefined),
    ),
  )
  for (const [i, result] of same.entries()) {
    assert.equal(result.ok, true, `call ${i}: ${result.text.slice(0, 200)}`)
    const view = JSON.parse(result.text) as { data?: { project?: string } }
    const expected = i % 2 ? box.second : box.first
    assert.equal(view.data?.project?.toLowerCase(), expected.toLowerCase(), `call ${i} answered for its own project`)
  }
  assert.equal(
    String(process.env.OPENCOMMS_ORCH_API_PORT),
    envPort,
    "the environment default was not changed by any call",
  )
  // A call for A's console while the default points at B's, then the reverse: each is judged only on its own words.
  const wrongPair = await run(["status", "--json", "--port", String(b.handle.port), "--project", box.first], undefined)
  assert.equal(wrongPair.ok, false, "B's console refuses A's project and does not answer for it")
  assert.equal(wrongPair.code, 3)
  assert.equal(String(process.env.OPENCOMMS_ORCH_API_PORT), envPort)
  // Read-only overlap for a non-lifecycle command: the shell default (the third console) and an explicit project at once. Both
  // responses are checked: the default one is refused for the working folder's project, the explicit one is answered.
  const [byDefault, named] = await Promise.all([
    run(["agents", "--json"], undefined),
    run(["agents", "--json", "--project", third], undefined),
  ])
  assert.equal(byDefault.code, 3, "the default console serves the third project, the working folder is A: refused")
  assertNoData(byDefault, box.first, "the default call")
  assertSuccess(["agents"], named, "the explicit call that matches the default console")
  assert.equal(String(process.env.OPENCOMMS_ORCH_API_PORT), envPort, "and the default is still the third console's")
  assert.equal(existsSync(join(box.second, ".opencomms")), false, "project B received no file from any call")
  assert.equal(existsSync(join(third, ".opencomms")), false, "nor did the third")
})

test("a blank direct project is refused even beside a --project form, with zero fetches and zero stdin; one valid target named twice is fine", async (t) => {
  const { A } = await twoRoots(t)
  const port = process.env.OPENCOMMS_ORCH_API_PORT
  // With the environment port deliberately unusable, reaching the client at all would show up as a different error.
  process.env.OPENCOMMS_ORCH_API_PORT = "0"
  try {
    for (const blank of ["", "   ", "\t"]) {
      for (const target of [[], ["--project=" + A], ["--project", A], ["--project=."], ["--project", "."]]) {
        const g = guards()
        const result = await run(["agents", "--json", ...target], blank, { client: g.client, stdin: g.stdin })
        const label = `blank ${JSON.stringify(blank)} with ${target.join(" ") || "no option"}`
        assert.equal(result.code, 2, label + ": " + result.text.slice(0, 160))
        assert.equal(result.ok, false, label)
        assert.match(result.text, /existing, accessible project directory/, label + " is refused locally")
        assert.equal(g.counts.fetch, 0, label + ": no request")
        assert.equal(g.counts.stdin, 0, label + ": no stdin read")
      }
    }
  } finally {
    if (port === undefined) delete process.env.OPENCOMMS_ORCH_API_PORT
    else process.env.OPENCOMMS_ORCH_API_PORT = port
  }
  // One valid target through the context and ONE option is not a conflict; two options still are.
  assert.equal((await run(["agents", "--json", "--project=" + A], A)).code, 0)
  assert.equal((await run(["agents", "--json", "--project", A], A)).code, 0)
  assert.equal((await run(["agents", "--json", "--project", A, "--project=" + A], A)).code, 2)
  assert.equal((await run(["agents", "--json", "--project=" + A, "--project=" + A], undefined)).code, 2)
})

test("the refusal guard itself catches data and a project path nested anywhere, on either platform", () => {
  const bs = String.fromCharCode(92)
  const windows = (...parts: string[]) => parts.join(bs)
  const A = windows("C:", "Users", "Someone", "My Project")
  const outcome = (body: unknown): Outcome => ({ code: 2, ok: false, text: JSON.stringify(body) })
  // A nested message with the path as Windows writes it (doubled in the serialized text), as a POSIX-style path, and in other case.
  for (const note of [
    "see " + windows("C:", "Users", "Someone", "My Project", "a.txt"),
    "see c:/users/someone/my project/a.txt",
    "SEE " + windows("C:", "USERS", "SOMEONE", "MY PROJECT"),
  ])
    assert.throws(
      () => assertNoData(outcome({ ok: false, message: "x", error: { details: [{ note }] } }), A, "nested"),
      /no project path/,
      note,
    )
  // Top-level and nested project, runtime and data fields.
  for (const extra of [
    { project: "p" },
    { runtime: {} },
    { error: { runtime: 1 } },
    { data: {} },
    { settings_revision: "r" },
  ])
    assert.throws(() => assertNoData(outcome({ ok: false, message: "x", ...extra }), A, "field"), /no /)
  // A clean refusal passes, including one that names another project's path.
  assert.doesNotThrow(() =>
    assertNoData(
      outcome({
        ok: false,
        code: 2,
        state: "refused",
        message: "Choose " + windows("C:", "Other", "Place") + ". Nothing was changed.",
      }),
      A,
      "clean",
    ),
  )
})
