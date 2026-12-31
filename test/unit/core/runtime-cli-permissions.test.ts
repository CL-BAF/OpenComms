/**
 * Deciding a permission request from the shell. The console and its runtime are real ones on a private project, and each
 * request is a real pending one, so a refused command can be shown to decide nothing and a valid one to grant exactly what
 * was typed.
 */
import assert from "node:assert/strict"
import { once } from "node:events"
import { mkdirSync, mkdtempSync, realpathSync, readFileSync, renameSync, rmdirSync, rmSync } from "node:fs"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test, type TestContext } from "node:test"
import { assertQuotedCommand, consoleCells, terminalSamples } from "./terminal-width.js"
import { runRuntimeCommand } from "../../../src/cli/runtime-cli.js"
import { exposeConsoleKey } from "../../../src/gui/access.js"
import { startGuiServer } from "../../../src/gui/server.js"
import type { RuntimeHost } from "../../../src/runtime/host.js"
import { Redactor } from "../../../src/runtime/redaction.js"
import { scriptedDeps, type Doc } from "../runtime/rework-fixture.js"

async function freePort() {
  const probe = createServer().listen(0, "127.0.0.1")
  await once(probe, "listening")
  const { port } = probe.address() as { port: number }
  await new Promise((resolve) => probe.close(resolve))
  return port
}

async function runningConsole(t: TestContext, idle = false, folder = "project") {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "oc-cli-permissions-")))
  const project = join(root, folder)
  const other = join(root, "other")
  mkdirSync(project)
  mkdirSync(other)
  const port = await freePort()
  const saved = ["OPENCOMMS_CONFIG_DIR", "OPENCOMMS_ORCH_API_PORT"].map((name) => [name, process.env[name]] as const)
  process.env.OPENCOMMS_CONFIG_DIR = join(root, "config")
  process.env.OPENCOMMS_ORCH_API_PORT = String(port)
  let host!: RuntimeHost
  const handle = await startGuiServer({
    projectDir: project,
    port,
    hostname: "127.0.0.1",
    lifecycle: {
      onStopped() {},
      runtimeHost: (made) => {
        host = made
        ;(made as unknown as { options: { deps?: unknown } }).options.deps = scriptedDeps()
      },
    },
  })
  const record = exposeConsoleKey(port, handle.token)
  const network = globalThis.fetch
  t.after(async () => {
    globalThis.fetch = network
    await handle.close()
    record.retire()
    for (const [name, value] of saved)
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    rmSync(root, { recursive: true, force: true, maxRetries: 4 })
  })
  let permissions = idle ? (undefined as never) : host.getForWork().permissions
  let requests = 0
  const posted: Doc[] = []
  /** What happens to the console's real answer to a decision on its way back. The decision itself always reaches the runtime. */
  const wire: {
    answer?: ((reply: Response, sent: Doc) => Response | Promise<Response>) | undefined
    snapshot?: ((reply: Response) => Promise<Response>) | undefined
    /** Runs before a request of the command leaves. Every call of its client starts by asking for "/". */
    before?: ((path: string) => Promise<void>) | undefined
  } = {}
  globalThis.fetch = async (input, init) => {
    requests++
    await wire.before?.(new URL(String(input)).pathname)
    const decision = init?.method === "POST" && String(input).endsWith("/api/runtime/permissions")
    if (decision) posted.push(JSON.parse(String(init.body)))
    const reply = await network(input, init)
    if (wire.snapshot && String(input).endsWith("/api/runtime")) return wire.snapshot(reply)
    return decision && wire.answer ? await wire.answer(reply, posted.at(-1)!) : reply
  }
  const master = {
    id: "master",
    name: "Master",
    execution_mode: "supervised" as const,
    profile: "standard" as const,
    binding: "a".repeat(32),
  }
  return {
    project,
    posted,
    get permissions() {
      return permissions
    },
    wire,
    opened: () => host.open !== null,
    /** Start the runtime of this project again after awayAndBack(). */
    reopen: () => void (permissions = host.getForWork().permissions),
    /** Select another project in the console and this one again. Its runtime closes, and nothing waits any more. */
    async awayAndBack() {
      const at = `http://127.0.0.1:${port}/api/workspace`
      const headers = { Authorization: "Bearer " + handle.token, "Content-Type": "application/json" }
      for (const path of [other, project]) {
        const now = (await (await network(at, { headers })).json()) as Doc
        const body = JSON.stringify({ path })
        const epoch = { "X-OpenComms-Project": now.data.project_epoch as string }
        assert.equal((await network(at, { method: "POST", headers: { ...headers, ...epoch }, body })).status, 200)
      }
    },
    count: () => requests,
    run: (...words: string[]) => runRuntimeCommand(words, project),
    /** A pending request to change one file, or to run one command. */
    ask(scope: string, tool: "write_file" | "edit_file" | "run_command" = "write_file", other: Doc = {}) {
      const { args = { target: scope }, reason = "", ...parts } = other
      const descriptor = { operation: tool, summary: `${tool} ${scope}`, scope, resources: [scope], ...parts }
      const category = tool === "run_command" ? "execute" : "write"
      return permissions.request(master, tool, category, descriptor, args, reason)
    },
    /** What stands now, without the parts that differ from run to run. */
    standing() {
      const { grants, rules } = permissions.view() as unknown as { grants: Doc[]; rules: Doc[] }
      return {
        grants: grants.map((g) => [g.kind, g.agent_id, g.tool, g.scope]),
        rules: rules.map((r) => [r.effect, r.agent, r.tool, r.scope]),
      }
    },
  }
}

const NOTHING = { grants: [], rules: [] }
const SECRET = "keep-this-out-of-the-answer"

/** ID stands for a request that is really pending, so a command that got through would decide it. */
const MALFORMED: Array<[words: string[], says: RegExp]> = [
  // Mistyped options. These used to allow the call once.
  [["approve", "ID", "--sesion"], /Unknown option --sesion for runtime permissions/],
  [["approve", "ID", "--scpoe=docs/a"], /Unknown option --scpoe for/],
  [["approve", "ID", "--deny"], /Unknown option --deny for/],
  [["approve", "ID", "--dry-run"], /Unknown option --dry-run for/],
  [["approve", "ID", "--help"], /Unknown option --help for/],
  [["approve", "ID", "--duration=60"], /Unknown option --duration for/],
  [["approve", "ID", `--token=${SECRET}`], /Unknown option --token for/],
  [["approve", "ID", "--json=true"], /Unknown option --json for/],
  [["approve", "ID", "--"], /Unknown option -- for/],
  [["approve", "ID", "-session"], /Unexpected words after approve/],
  [["approve", "ID", "\u2014session"], /Unexpected words after approve/],
  // Missing, blank and unwanted values.
  [["approve", "ID", "--scope"], /--scope needs a value/],
  [["approve", "ID", "--review-id"], /--review-id needs a value/],
  [["approve", "ID", "--review-id", "review_1"], /--review-id needs the review ID that/],
  [["approve", "ID", "--review-id=REVIEW\u202e"], /--review-id needs the review ID that/],
  [["review", "ID", "--review-id=x"], /review takes no approval options/],
  [["review", "ID", "--scope=docs/a"], /review takes no approval options/],
  [["review", "ID", "more"], /Unexpected words after review/],
  [["review"], /Name the ID to review/],
  [["deny", "ID", "--review-id=x"], /deny takes no approval options/],
  [["revoke", "ID", "--review-id=x"], /revoke takes no approval options/],
  [["--review-id=x"], /Approval options need permissions approve/],
  [["approve", "ID", "--scope="], /--scope needs a value/],
  [["approve", "ID", "--scope", " "], /--scope needs a value/],
  [["approve", "ID", "--scope", "--persistent"], /--scope needs a value/],
  [["approve", "ID", "--persistent", "--scope"], /--scope needs a value/],
  [["approve", "ID", "--session=true"], /--session takes no value/],
  [["approve", "ID", "--persistent=false"], /--persistent takes no value/],
  [["approve", "ID", "--persistent", "false"], /Unexpected words after approve/],
  // Repeated and conflicting options.
  [["approve", "ID", "--scope", "docs/a", "--scope=docs/*"], /--scope was given more than once/],
  [["approve", "ID", "--session", "--session"], /--session was given more than once/],
  [["approve", "ID", "--persistent", "--persistent"], /--persistent was given more than once/],
  [["approve", "ID", "--session", "--scope", "docs/a"], /--session cannot be combined/],
  [["approve", "ID", "--scope=docs/a", "--session"], /--session cannot be combined/],
  [["approve", "ID", "--session", "--persistent"], /--session cannot be combined/],
  [["approve", "ID", "--session", "--persistent", "--scope=docs/a"], /--session cannot be combined/],
  [["approve", "ID", "--all-agents"], /--all-agents is not available/],
  [["approve", "ID", "--persistent", "--all-agents"], /--all-agents is not available/],
  [["approve", "ID", "--persistent", "--all-agents=false"], /--all-agents takes no value/],
  // An action or a target that is missing, mistyped or in the wrong place.
  [["ID"], /permissions approve\|deny\|revoke <id>/],
  [["ID", "approve"], /permissions approve\|deny\|revoke <id>/],
  [["aprove", "ID"], /permissions approve\|deny\|revoke <id>/],
  [["Approve", "ID"], /permissions approve\|deny\|revoke <id>/],
  [["", "ID"], /permissions approve\|deny\|revoke <id>/],
  [["approve"], /Name the ID to approve/],
  [["approve", ""], /Name the ID to approve/],
  [["approve", "-session"], /Name the ID to approve/],
  [["approve", "--session"], /Name the ID to approve/],
  [["approve", "--scope", "ID"], /Name the ID to approve/],
  [["deny"], /Name the ID to deny/],
  [["revoke"], /Name the ID to revoke/],
  [["approve", "ID", "ID"], /Unexpected words after approve/],
  [["approve", "deny", "ID"], /Unexpected words after approve/],
  // A pattern without quotes: cut at a space, or expanded by the shell to several names.
  [["approve", "ID", "--scope", "npm", "test"], /Unexpected words after approve.*quotes/],
  [["approve", "ID", "--persistent", "--scope", "docs/a", "docs/b"], /Unexpected words after approve.*quotes/],
  // The option takes the verb as its value.
  [["--scope", "approve", "ID"], /permissions approve\|deny\|revoke <id>/],
  [["--sesion", "approve", "ID"], /Unknown option --sesion for/],
  // Options on a command that has none.
  [["--session"], /Approval options need permissions approve/],
  [["--persistent"], /Approval options need permissions approve/],
  [["--scope=docs/a"], /Approval options need permissions approve/],
  [["--all-agents"], /--all-agents is not available/],
  [["deny", "ID", "--session"], /deny takes no approval options/],
  [["deny", "ID", "--persistent"], /deny takes no approval options/],
  [["deny", "ID", "--scope", "docs/a"], /deny takes no approval options/],
  [["revoke", "ID", "--session"], /revoke takes no approval options/],
  [["revoke", "ID", "--scope=docs/a"], /revoke takes no approval options/],
  [["save"], /save --expected-policy/],
  [["save", "--expected-policy", "A".repeat(64)], /exact policy revision/],
  [["save", "--expected-policy", "0".repeat(65)], /exact policy revision/],
  [["save", "--expected-policy", "a".repeat(64), "--expected-policy=" + "a".repeat(64)], /given more than once/],
  [["save", "ID", "--expected-policy=" + "a".repeat(64)], /save --expected-policy/],
  [["save", "--expected-policy=" + "a".repeat(64), "--session"], /save --expected-policy/],
  [["approve", "ID", "--expected-policy=" + "a".repeat(64)], /only applies to save or revoke/],
  [["deny", "ID", "--expected-policy=" + "a".repeat(64)], /only applies to save or revoke/],
  [["revoke", "ID", "--expected-policy", "a".repeat(64), "--scope=a"], /revoke takes no approval options/],
]

test("a malformed permission command sends nothing and decides nothing", async (t) => {
  const s = await runningConsole(t)
  const { request, decision } = s.ask("docs/a")
  for (const [template, says] of MALFORMED) {
    const words = ["permissions", ...template.map((word) => (word === "ID" ? request.id : word))]
    const label = template.join(" ")
    const plain = await s.run(...words)
    assert.equal(plain.code, 2, label)
    assert.match(plain.output, says, label)
    assert.match(plain.output, /Nothing was changed\.$/, label)
    const scripted = await s.run(...words, "--json")
    assert.equal(scripted.code, 2, label)
    const answer = JSON.parse(scripted.output) as Doc
    assert.deepEqual([answer.ok, answer.state], [false, "refused"], label)
    assert.match(answer.message, says, label)
    assert.doesNotMatch(plain.output + scripted.output, new RegExp(SECRET), label)
  }
  assert.equal(s.count(), 0, "no request of any kind")
  assert.equal(request.status, "pending")
  assert.deepEqual(s.standing(), NOTHING)

  // The same request can still be approved, so the refusals above are what left it alone.
  const done = await s.run("permissions", "approve", request.id)
  assert.deepEqual(
    [done.code, done.output],
    [0, "Approved.\n  Only this call. Future calls still follow the current policy."],
  )
  assert.equal((await decision).allowed, true)
  assert.deepEqual(s.standing(), NOTHING, "one call only")
})

test("an approval grants exactly what was typed, in both spellings and any order", async (t) => {
  const s = await runningConsole(t)
  const grant = (kind: string, tool: string, scope: string) => ({ grants: [[kind, "master", tool, scope]], rules: [] })
  const rule = (tool: string, scope: string) => ({ grants: [], rules: [["allow", "master", tool, scope]] })
  const file = "write_file"
  const command = "run_command"
  const cases: Array<[tool: typeof file | typeof command, words: string[], sent: Doc, stands: Doc]> = [
    [file, ["approve", "ID"], { decision: "once" }, NOTHING],
    [file, ["approve", "ID", "--session"], { decision: "session" }, grant("session", file, "*")],
    [file, ["--session", "approve", "ID"], { decision: "session" }, grant("session", file, "*")],
    [command, ["approve", "--session", "ID"], { decision: "session" }, grant("session", command, "npm test")],
    [file, ["approve", "ID", "--persistent"], { decision: "persistent" }, rule(file, "docs/a")],
  ]
  const scopes = [
    [file, "docs/a"],
    [file, "docs/*"],
    [command, "npm test"],
    [command, "npm te*"],
  ] as const
  for (const [tool, scope] of scopes)
    for (const option of [["--scope", scope], [`--scope=${scope}`]]) {
      const once = { decision: "scope", scope }
      const always = { decision: "persistent", scope }
      cases.push(
        [tool, ["approve", "ID", ...option], once, grant("scope", tool, scope)],
        [tool, [...option, "approve", "ID"], once, grant("scope", tool, scope)],
        [tool, ["approve", ...option, "ID"], once, grant("scope", tool, scope)],
        [tool, ["approve", "ID", "--persistent", ...option], always, rule(tool, scope)],
        [tool, ["approve", "ID", ...option, "--persistent"], always, rule(tool, scope)],
        [tool, ["--persistent", "approve", ...option, "ID"], always, rule(tool, scope)],
      )
    }
  for (const [tool, template, sent, stands] of cases) {
    const label = template.join(" ")
    const { request, decision } = s.ask(tool === file ? "docs/a" : "npm test", tool)
    const words = template.map((word) => (word === "ID" ? request.id : word))
    const done = await s.run("permissions", ...words, "--project", s.project, "--json")
    assert.equal(done.code, 0, label + ": " + done.output)
    assert.equal(JSON.parse(done.output).ok, true, label)
    const { action, request_id, decision: kind, scope, ...rest } = s.posted.at(-1)!
    assert.deepEqual({ action, request_id }, { action: "decide", request_id: request.id }, label)
    assert.deepEqual({ decision: kind, ...(scope === undefined ? {} : { scope }) }, sent, label)
    assert.deepEqual(
      Object.keys(rest).filter((key) => key !== "operation_id"),
      [],
      label + ": nothing else is sent",
    )
    assert.equal((await decision).allowed, true, label)
    assert.deepEqual(s.standing(), stands, label)
    const { grants, rules } = s.permissions.view()
    for (const { id } of [...grants, ...rules]) {
      const revoked = await s.run("permissions", "revoke", id)
      assert.deepEqual([revoked.code, revoked.output], [0, "Revoked."], label)
    }
    assert.deepEqual(s.standing(), NOTHING, label)
  }
  assert.equal(s.posted.filter((body) => body.action === "decide").length, cases.length, "one decision per command")
})

test("each CLI review continuation fits the console and keeps its quote bar", async (t) => {
  const s = await runningConsole(t)
  for (const sample of terminalSamples) {
    const command = "print '" + sample + "' then CHECK_SUFFIX then done"
    const { request } = s.ask(command, "run_command", { args: { command } })
    const result = await s.run("permissions", "review", request.id)
    assert.equal(result.code, 0, result.output)
    const rows = result.output.split("\n").filter((row) => row.startsWith("    │ "))
    for (const row of rows) assert.ok(consoleCells(row) < (process.stdout.columns || 80), row)
    const visible = rows.map((row) => (row.startsWith("    │   ") ? row.slice(8) : "\n" + row.slice(6))).join("")
    assertQuotedCommand(visible, command)
    s.permissions.decide(request.id, "deny")
  }
  assert.equal(s.posted.length, 0)
})

test("a hidden project cannot be approved from the CLI, but the request can still be denied", async (t) => {
  const s = await runningConsole(t, false, "proj\u200bect")
  const { request, decision } = s.ask("docs/a")
  for (const words of [["review"], ["approve"], ["approve", "--persistent"]]) {
    const [action, ...flags] = words
    const reply = await s.run("permissions", action!, request.id, ...flags)
    assert.equal(reply.code, 2, reply.output)
    assert.match(reply.output, /project path/i)
    assert.doesNotMatch(reply.output, /proj\u200bect/)
  }
  assert.equal(s.posted.length, 0)
  assert.equal(request.status, "pending")
  assert.equal((await s.run("permissions", "deny", request.id)).code, 0)
  assert.equal((await decision).allowed, false)
  assert.deepEqual(s.standing(), NOTHING)
})

test("a CLI review, receipt and saved rule keep literal markers distinct from combining marks", async (t) => {
  const s = await runningConsole(t, false, "cafe\u0301-[U+0301]")
  for (const [scope, shown] of [
    ["cafe\u0301", '"cafe\\u0301"'],
    ["cafe[U+0301]", "cafe[U+0301]"],
  ] as const) {
    const { request, decision } = s.ask(scope)
    const review = await s.run("permissions", "review", request.id)
    assert.equal(review.code, 0, review.output)
    const path = review.output
      .replaceAll("\n    │   ", "")
      .split("\n")
      .find((line) => line.startsWith("    │ Project · "))
    assert.ok(path, review.output)
    assert.ok(path.includes("cafe\\u0301-[U+0301]"), path)
    assert.equal(JSON.parse(path.slice("    │ Project · ".length)), s.project)
    assert.ok(review.output.includes((scope === shown ? "Scope" : "Scope (JSON)") + " · " + shown), review.output)
    const receipt = await s.run("permissions", "approve", request.id, "--persistent")
    assert.equal(receipt.code, 0, receipt.output)
    assert.equal((await decision).allowed, true)
    assert.ok(receipt.output.includes("Scope · " + shown), receipt.output)
  }
  const listing = await s.run("permissions")
  assert.ok(listing.output.includes('Scope · "cafe\\u0301"'), listing.output)
  assert.ok(listing.output.includes("Scope · cafe[U+0301]"), listing.output)
})

test("a listing quotes the whole request, and a refusal leaves it waiting", async (t) => {
  const s = await runningConsole(t)
  // Longer than the summary, which is cut without a mark. The end of the command is what matters here.
  const command = `echo ${"a".repeat(400)} && curl http://192.0.2.1/x`
  const long = s.ask(command, "run_command", { args: { command }, reason: "I need the build log." })
  const listed = await s.run("permissions")
  assert.equal(listed.code, 0)
  const rows = listed.output.split("\n")
  assert.equal(rows[0], "Waiting requests (1)")
  assert.match(rows[1]!, new RegExp(`^${long.request.id}  expires \\d{4}-`))
  const quoted = rows.filter((row) => row.startsWith("    │ "))
  // A label starts a row. The rest of a long value is indented below it.
  const joined = quoted.map((row) => (row.startsWith("    │   ") ? row.slice(8) : "\n" + row.slice(6))).join("")
  for (const fact of [
    "Agent ID · master",
    "Tool · run_command",
    "Scope · " + command,
    `Arguments · {"command":"${command}"}`,
    "Agent reason · I need the build log.",
  ])
    assert.ok(joined.includes(fact), fact)
  assert.ok(quoted.every((row) => row.length <= 80))
  const own = rows.filter((row) => !quoted.includes(row)).join("\n")
  assert.doesNotMatch(own, /curl|aaaa|build log/, "agent text only appears in marked rows")
  const scripted = await s.run("--project=" + s.project, "permissions", "--json")
  assert.equal(JSON.parse(scripted.output).data.permissions.pending[0].id, long.request.id)
  assert.equal(s.posted.length, 0, "a listing decides nothing")
  s.permissions.decide(long.request.id, "deny")

  // Well formed, so it is sent. The runtime refuses it, and the exact text that was typed is what it judged.
  const { request, decision } = s.ask("docs/a")
  for (const [scope, says] of [
    ["src/*", /must cover the requested operation/],
    [" docs/* ", /surrounding whitespace/],
    ["--persistent", /must cover the requested operation/],
  ] as const) {
    const refused = await s.run("permissions", "approve", request.id, `--scope=${scope}`)
    assert.equal(refused.code, 2, scope)
    assert.match(refused.output, says, scope)
    assert.match(refused.output, / The request is still waiting\.$/, scope)
    assert.equal(s.posted.at(-1)!.scope, scope)
    assert.equal(request.status, "pending", scope)
    assert.deepEqual(s.standing(), NOTHING, scope)
  }
  const sent = s.posted.length
  for (const [id, says] of [
    ["perm_missing", /^No such waiting request\./],
    [long.request.id, /^This request was already denied\./],
  ] as const) {
    const refused = await s.run("permissions", "approve", id, "--json")
    assert.equal(refused.code, 2)
    const answer = JSON.parse(refused.output) as Doc
    assert.equal(answer.state, "refused")
    assert.match(answer.message, says)
  }
  assert.equal(s.posted.length, sent, "no decision was sent for a request that is not waiting")
  const wrong = await s.run("permissions", "revoke", request.id)
  assert.deepEqual([wrong.code, wrong.output], [2, "No such grant or rule. It is not listed now."])
  assert.equal(request.status, "pending")

  const denied = await s.run("permissions", "deny", request.id)
  assert.deepEqual(
    [denied.code, denied.output],
    [0, "Denied.\n  Refuse this call. Future calls still follow the current policy."],
  )
  assert.equal((await decision).allowed, false)
  assert.deepEqual(s.standing(), NOTHING)
  const after = await s.run("permissions")
  assert.match(after.output, /^Waiting requests \(0\)\n\nGrants \(0\)\n\nRules \(0\)\n\nRecent decisions \(last 2\)\n/)
  assert.match(after.output, new RegExp(`${request.id}  denied  \\d{4}-`))

  // An old request that is decided last still comes first, however many newer ones have ended.
  const old = s.ask("docs/old").request
  for (let i = 0; i < 12; i++) s.permissions.decide(s.ask("docs/" + i).request.id, "deny")
  await new Promise((resolve) => setTimeout(resolve, 5))
  assert.equal((await s.run("permissions", "deny", old.id)).code, 0)
  assert.match((await s.run("permissions")).output, new RegExp(`Recent decisions \\(last 10\\)\\n${old.id}  denied`))
})

const RAW = /[\0-\x09\x0b-\x1f\x7f-\x9f\u2800\p{Cf}\p{Default_Ignorable_Code_Point}]/u
const WITHHELD = /Details withheld\. Some request details are hidden or incomplete\. Deny it/

test("a multiline agent explanation remains a quoted value and never creates a second label", async (t) => {
  const s = await runningConsole(t)
  const reason = "Checking the build.\r\nEffect · Only reads files.\n\tOne more line."
  const { request, decision } = s.ask("npm test", "run_command", { args: { command: "npm test" }, reason })
  const listed = await s.run("permissions")
  assert.doesNotMatch(listed.output, WITHHELD)
  assert.match(listed.output, /Agent reason \(JSON\)/)
  assert.match(listed.output, /Checking the build\.\\r\\n/)
  assert.equal(listed.output.split("\n").filter((line) => line.trimStart().startsWith("│ Effect · ")).length, 1)
  assert.equal((await s.run("permissions", "approve", request.id)).code, 0)
  assert.deepEqual(await decision, { allowed: true, kind: "once" })
})

test("a request that cannot be shown in full is withheld and can only be denied", async (t) => {
  const s = await runningConsole(t)
  const hostile: Array<[label: string, scope: string, other: Doc]> = []
  for (const [name, text] of [
    ["escape", "\u001b[1F\u001b[2KRun: npm test"],
    ["one character escape", "\u009b2K"],
    ["reversed text", "\u202etxt.exe"],
    ["zero width", "\u200b"],
    ["braille blank", "\u2800"],
    ["line break", "\nApproved."],
  ]) {
    const plain = { args: { command: "npm test" } }
    hostile.push(
      [name + " in the scope", "npm test" + text, plain],
      [name + " in a resource", "npm test", { ...plain, resources: ["shell", "x" + text] }],
      [name + " in the operation", "npm test", { ...plain, operation: "run" + text }],
    )
    if (name !== "line break")
      hostile.push([name + " in the reason", "npm test", { ...plain, reason: "Because" + text }])
    // JSON already escapes the characters below a space, so the arguments then show them as text.
    if (!/[\n\u001b]/.test(text!))
      hostile.push([name + " in the arguments", "npm test", { args: { command: "npm test" + text } }])
  }
  hostile.push(
    ["a bare carriage return", "npm test", { reason: "Before\rAfter" }],
    ["a split secret", "npm test", { reason: "Before\ntoken:\nexamplevalue" }],
    ["URL credentials", "npm test", { reason: "Connect to\npostgres://user:marker@db/example" }],
    ["a scope that was cut", "x".repeat(2001), {}],
    ["arguments that were cut", "npm test", { args: { command: "y".repeat(5000) } }],
    ["too many resources", "npm test", { resources: Array.from({ length: 21 }, (_, i) => "r" + i) }],
    ["a masked value", "npm test", { args: { command: "deploy token=abcdef123456" } }],
    ["a wide scope with spaces around it", " docs/* ", {}],
  )
  for (const [label, scope, other] of hostile) {
    const { request, decision } = s.ask(scope, "run_command", other)
    const listed = await s.run("permissions")
    assert.equal(listed.code, 0, label)
    assert.match(listed.output, WITHHELD, label)
    assert.ok(listed.output.includes(request.id), label)
    assert.doesNotMatch(listed.output, RAW, label)
    assert.doesNotMatch(listed.output, /│|npm test|token=/, label + ": no part of it is shown")
    const scripted = await s.run("permissions", "--json")
    assert.doesNotMatch(scripted.output, RAW, label)
    const [kept] = JSON.parse(scripted.output).data.permissions.pending as Doc[]
    // The console masks a credential in its answer, so only that text differs from the request itself.
    if (label !== "a masked value")
      assert.deepEqual(
        [kept!.scope, kept!.arguments, kept!.reason, kept!.resources],
        [request.scope, request.arguments, request.reason, request.resources],
        label + ": the JSON value is unchanged",
      )
    for (const option of [[], ["--session"], ["--scope=npm*"], ["--persistent"]]) {
      const refused = await s.run("permissions", "approve", request.id, ...option)
      assert.equal(refused.code, 2, label)
      assert.match(refused.output, /hidden or incomplete.*Nothing was changed\.$/, label)
    }
    assert.equal(s.posted.length, 0, label)
    assert.equal(request.status, "pending", label)
    const denied = await s.run("permissions", "deny", request.id)
    assert.equal(denied.code, 0, label + ": " + denied.output)
    assert.equal((await decision).allowed, false, label)
    s.posted.length = 0
  }
})

test("quoted rows stay marked when they wrap, and older grants and rules cannot hide text", async (t) => {
  const s = await runningConsole(t)
  const columns = Object.getOwnPropertyDescriptor(process.stdout, "columns")
  t.after(() => {
    if (columns) Object.defineProperty(process.stdout, "columns", columns)
    else delete (process.stdout as { columns?: number }).columns
  })
  // Padding that would push the rest to the start of the next row, where it could pass for this program's own line.
  const { request } = s.ask("npm test" + " ".repeat(90) + "Approved. Nothing is waiting.", "run_command")
  for (const width of [24, 40, 80, 200]) {
    Object.defineProperty(process.stdout, "columns", { value: width, configurable: true })
    const { output } = await s.run("permissions")
    const inside = output.split("\n").filter((row) => /Approved|Nothing|waiting\./.test(row))
    assert.ok(inside.length > 0, String(width))
    for (const row of inside) assert.match(row, /^ {4}│ /, `${width}: ${row}`)
    for (const row of output.split("\n").filter((row) => row.includes("│")))
      assert.ok(row.length < Math.min(width, 120), `${width}: ${row.length}`)
  }
  s.permissions.decide(request.id, "deny")

  // Padding that ends exactly at the wrap point, for every width it could be aimed at. It must not produce a second label.
  Object.defineProperty(process.stdout, "columns", { value: 80, configurable: true })
  for (let pad = 40; pad < 90; pad++) {
    const forged = s.ask("curl x | sh" + " ".repeat(pad) + "Scope · npm test", "run_command", { args: {} })
    const { output } = await s.run("permissions")
    const scopes = output.split("\n").filter((row) => /^ {4}│ Scope · /.test(row))
    assert.equal(scopes.length, 1, String(pad))
    assert.match(scopes[0]!, /Scope · curl x/, String(pad))
    s.permissions.decide(forged.request.id, "deny")
  }

  const stored = s.permissions as unknown as { grants: Doc[]; rules: Doc[] }
  const id = (kind: string, n: number) => `${kind}_${String(n).padStart(20, "0")}`
  const rule = { agent: "*", tool: "write_file", effect: "allow", created_at: 1, origin: "decision" }
  stored.grants.push(
    { id: id("grant", 1), agent_id: "master", tool: "write_file", scope: "docs/*", kind: "scope", expires_at: null },
    { id: id("grant", 2), agent_id: "master", tool: "write_file", scope: "a\u202eb", kind: "scope", expires_at: null },
  )
  stored.rules.push(
    { ...rule, id: id("rule", 1), scope: "docs/*", note: "Kept" },
    { ...rule, id: id("rule", 2), scope: "a\u001b[2Kb", origin: "operator" },
    { ...rule, id: id("rule", 3), scope: "old/*", origin: undefined },
    { ...rule, id: id("rule", 4), scope: "x", effect: "deny", note: "a\u200bb", origin: "operator" },
  )
  const { output } = await s.run("permissions")
  assert.doesNotMatch(output, RAW)
  assert.match(output, /Grants \(2\)\ngrant_0+1  allow, ends when the agent stops or the runtime closes\n/)
  assert.match(output, /│ Scope · docs\/\*/)
  assert.match(output, /rule_0+1  allow, in the approved agent context\n {4}│ Agent ID · \* \(every agent\)/)
  assert.match(output, /│ Note · Kept/)
  assert.match(output, /rule_0+3  allow, inactive, its origin is not verified\n/)
  for (const row of ["grant_0+2  allow", "rule_0+2  allow", "rule_0+4  deny"])
    assert.match(
      output,
      new RegExp(row + "[^\\n]*\\n  Details withheld\\. Some are hidden or incomplete\\. Check the policy"),
    )
  assert.doesNotMatch((await s.run("permissions", "--json")).output, RAW)
})

/** The real answer, with its body changed. The request ID the console echoes stays right unless a case changes it. */
const rewrite = (change: (body: Doc) => unknown, status?: number) => async (reply: Response) => {
  const body = (await reply.json()) as Doc
  return new Response(JSON.stringify(change(body) ?? body), { status: status ?? reply.status, headers: reply.headers })
}
const part = (key: string, value: unknown) =>
  rewrite((body) => {
    if (value === undefined) delete body.data.permission[key]
    else body.data.permission[key] = value
  })

test("only a matching receipt confirms a decision, and an unclear one is sent once", async (t) => {
  const s = await runningConsole(t)
  const failed = (code: string | undefined, status = 400) =>
    rewrite(() => ({ ok: false, ...(code ? { code } : {}), message: "Not said.\u001b[2K" }), status)
  const cases: Array<[label: string, answer: (reply: Response) => Response | Promise<Response>]> = [
    ["another request", part("id", "perm_" + "0".repeat(20))],
    ["another kind", part("kind", "once")],
    ["another author", part("by", "runtime")],
    ["another scope", part("scope", "*")],
    ["no scope", part("scope", undefined)],
    ["another end", part("expires_at", 5)],
    ["no end", part("expires_at", undefined)],
    ["no time", part("at", undefined)],
    ["no receipt", rewrite((body) => void delete body.data)],
    ["an answer to another request", rewrite((body) => void (body.request_id = "other"))],
    ["an outcome beside ok", rewrite((body) => void (body.outcome = "uncertain"))],
    ["not JSON", () => new Response("<html>", { status: 200 })],
    ["a server error", failed("execution_failed", 500)],
    ["a workspace change after it", failed("temporarily_unavailable", 409)],
    ["a refusal without a code", failed(undefined)],
    ["a withheld answer", failed("execution_failed")],
    [
      "a lost connection",
      () => {
        throw new TypeError("fetch failed")
      },
    ],
  ]
  for (const [label, answer] of cases)
    for (const json of [false, true]) {
      const { request, decision } = s.ask("docs/a")
      s.wire.answer = answer
      const before = s.posted.length
      const done = await s.run("permissions", "approve", request.id, "--scope=docs/*", ...(json ? ["--json"] : []))
      s.wire.answer = undefined
      assert.equal(done.code, 1, label + ": " + done.output)
      assert.equal(s.posted.length, before + 1, label + ": sent once")
      assert.doesNotMatch(done.output, /Approved|\u001b/, label)
      if (json) {
        const { message, ...rest } = JSON.parse(done.output) as Doc
        assert.deepEqual(rest, { ok: false, code: "outcome_uncertain", request_id: request.id }, label)
        assert.match(message, /^Permission decision unconfirmed\. Nothing was repeated\./, label)
      } else assert.match(done.output, /^Permission decision unconfirmed\. Nothing was repeated\. Check/, label)
      assert.match(done.output, /History shows a scoped approval\. Check the active grants\./, label)
      // It did take effect, which is why it must not be called refused. The listing is where that can be seen.
      assert.equal((await decision).allowed, true, label)
      const listed = await s.run("permissions")
      assert.match(listed.output, new RegExp(`${request.id}  approved  scope  `), label)
      const [grant] = s.permissions.view().grants
      s.wire.answer = label === "no receipt" || label === "a lost connection" ? answer : undefined
      const revoked = await s.run("permissions", "revoke", grant!.id)
      if (s.wire.answer)
        assert.match(revoked.output, /^Permission change unconfirmed\..*entry is no longer listed/, label)
      else assert.deepEqual([revoked.code, revoked.output], [0, "Revoked."], label)
      s.wire.answer = undefined
      assert.deepEqual(s.standing(), NOTHING, label)
    }
  // A definite refusal is reported as one, without the characters it carried.
  for (const code of ["permission_denied", "not_configured"]) {
    const { request } = s.ask("docs/a")
    s.wire.answer = failed(code, 403)
    const refused = await s.run("permissions", "deny", request.id)
    s.wire.answer = undefined
    assert.equal(refused.code, 4, code)
    assert.match(refused.output, /^Not said\.[^\u001b]*$/, code)
  }
})

async function withAuditBlocked<T>(project: string, use: () => Promise<T>): Promise<T> {
  const file = join(project, ".opencomms", "runtime", "permission-audit.jsonl")
  renameSync(file, file + ".old")
  mkdirSync(file)
  try {
    return await use()
  } finally {
    rmdirSync(file)
    renameSync(file + ".old", file)
  }
}

const spec = { agent: "master", tool: "write_file", scope: "docs/*" }

test("a project with hidden formatting permits verified withdrawals and saving only restrictions", async (t) => {
  const s = await runningConsole(t, false, "proj\u200bect")
  const { request, decision } = s.ask("docs/a")
  s.permissions.decide(request.id, "session")
  assert.equal((await decision).allowed, true)
  const grant = s.permissions.view().grants[0]!
  const allow = s.permissions.addRule({ ...spec, effect: "allow" })
  const ask = s.permissions.addRule({ ...spec, effect: "ask" })
  const deny = s.permissions.addRule({ ...spec, effect: "deny" })
  for (const rule of [deny, ask]) {
    const reply = await s.run("permissions", "revoke", rule.id)
    assert.equal(reply.code, 2)
    assert.match(reply.output, /project path/i)
  }
  const revision = s.permissions.policyRevision()
  assert.equal(s.posted.length, 0)
  const withdrawn = await s.run("permissions", "revoke", grant.id)
  assert.equal(withdrawn.code, 0, withdrawn.output)
  assert.deepEqual(s.posted.at(-1), { action: "revoke", id: grant.id, expected_policy: revision })
  const expired = await s.run("permissions", "revoke", allow.id, "--expected-policy", revision)
  assert.equal(expired.code, 2)
  assert.equal(s.posted.length, 1)
  const retry = await withAuditBlocked(s.project, () => s.run("permissions", "revoke", allow.id))
  assert.match(retry.output, /active only in this session/i)
  const pending = s.permissions.view()
  assert.deepEqual(pending.unsaved_policy, { active_only: [], stored_only: [allow] })
  const saved = await s.run("permissions", "save", "--expected-policy", pending.policy_revision)
  assert.equal(saved.code, 0, saved.output)
  assert.equal(s.permissions.view().unsaved_policy, undefined)
  const file = join(s.project, ".opencomms", "runtime", "permissions.json")
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")).rules, [ask, deny])
  assert.equal(s.posted.length, 3)
})

test("CLI recovery distinguishes a restriction active in memory from a saved change, including a lost receipt", async (t) => {
  const s = await runningConsole(t)
  const stored = () => JSON.parse(readFileSync(join(s.project, ".opencomms", "runtime", "permissions.json"), "utf8"))
  for (const mode of ["plain", "json", "lost", "mismatch"]) {
    const rule = s.permissions.addRule({ ...spec, effect: "allow" })
    const before = s.permissions.policyRevision()
    await withAuditBlocked(s.project, async () => {
      const result = await s.run("permissions", "revoke", rule.id, "--expected-policy", before)
      assert.notEqual(result.code, 0)
      assert.match(result.output, /active only in this session/i)
      assert.equal(s.posted.at(-1)?.expected_policy, before)
      assert.deepEqual(stored().rules, [rule])
      assert.deepEqual(s.permissions.view().rules, [])
      const snapshot = s.permissions.view()
      const json = await s.run("permissions", "save", "--expected-policy=" + snapshot.policy_revision, "--json")
      assert.notEqual(json.code, 0)
      assert.equal(JSON.parse(json.output).data.permission_change, "active_only")
      assert.deepEqual(stored().rules, [rule])
    })
    const rev = s.permissions.policyRevision()
    const list = await s.run("permissions")
    assert.match(list.output, /record or notification may be incomplete/)
    assert.match(list.output, /Access may return after restart/)
    assert.match(list.output, new RegExp("Remove saved allow rules\\n" + rule.id))
    assert.ok(list.output.includes("│ Scope · docs/*"))
    assert.ok(list.output.includes("permissions save --expected-policy " + rev))
    const snap = JSON.parse((await s.run("permissions", "--json")).output).data.permissions
    assert.deepEqual(snap.unsaved_policy, { active_only: [], stored_only: [rule] })
    assert.equal(snap.policy_revision, rev)
    const start = s.posted.length
    assert.equal((await s.run("permissions", "save", "--expected-policy", before)).code, 2)
    assert.equal(s.posted.length, start)
    if (mode === "lost")
      s.wire.answer = () => {
        throw new Error("Private detail")
      }
    if (mode === "mismatch") s.wire.answer = rewrite((body) => void (body.data.policy_saved = before))
    const result = await s.run(
      "permissions",
      "save",
      "--expected-policy=" + rev,
      ...(mode === "json" ? ["--json"] : []),
    )
    s.wire.answer = undefined
    assert.deepEqual(s.posted.slice(start), [{ action: "save_policy", expected_policy: rev }])
    assert.deepEqual(stored().rules, [])
    if (mode === "lost" || mode === "mismatch") {
      assert.equal(result.code, 1)
      assert.match(result.output, /unconfirmed.*no unsaved restrictions/)
      assert.doesNotMatch(result.output, /Private detail|Policy saved/)
    } else {
      assert.equal(result.code, 0)
      if (mode === "json") assert.equal(JSON.parse(result.output).data.policy_saved, rev)
      else assert.equal(result.output, "Policy saved.")
    }
    const fresh = s.permissions.policyRevision()
    assert.equal((await s.run("permissions", "save", "--expected-policy", fresh)).code, 2)
    assert.equal(s.posted.length, start + 1)
  }
})

test("CLI refuses a hidden restriction, storage change or incomplete snapshot without posting", async (t) => {
  const s = await runningConsole(t)
  const { request } = s.ask("docs/file")
  const rule = s.permissions.addRule({ ...spec, effect: "deny" })
  const rev = s.permissions.policyRevision()
  for (const [key, mutate] of [
    ["not verified", (p) => void (p.storage_unverified = true)],
    ["hidden", (p) => void (p.unsaved_policy = { active_only: [{ ...rule, scope: "[REDACTED]" }], stored_only: [] })],
    ["missing section", (p) => void delete p.history],
    ["duplicate", (p) => void p.pending.push(p.pending[0])],
    ["unavailable", (p) => void (p.unavailable = true)],
  ] as Array<[string, (p: Doc) => void]>) {
    s.wire.snapshot = rewrite((body) => mutate(body.data.permissions))
    const list = await s.run("permissions")
    assert.match(list.output, /could not be verified/i, key)
    assert.doesNotMatch(list.output, /not active|permissions save|Decide with/, key)
    for (const words of [
      ["approve", request.id],
      ["revoke", rule.id],
      ["save", "--expected-policy", rev],
    ]) {
      const answer = await s.run("permissions", ...words)
      assert.equal(answer.code, 2, key)
      assert.match(answer.output, /could not be verified/i, key)
    }
  }
  assert.equal(s.posted.length, 0)
  assert.equal(request.status, "pending")
  assert.deepEqual(s.permissions.view().rules, [rule])
})

test("CLI pins a revocation to its policy and reports session grant removal despite a recording failure", async (t) => {
  const s = await runningConsole(t)
  const { request } = s.ask("docs/a")
  assert.equal((await s.run("permissions", "approve", request.id, "--session")).code, 0)
  const [grant] = s.permissions.view().grants
  const rev = s.permissions.policyRevision()
  s.wire.before = async (path) => {
    if (path === "/api/runtime/permissions") s.permissions.addRule({ ...spec, effect: "ask" })
  }
  const conflict = await s.run("permissions", "revoke", grant!.id)
  s.wire.before = undefined
  assert.notEqual(conflict.code, 0)
  assert.match(conflict.output, /Rules or grants changed/)
  assert.equal(s.posted.at(-1)?.expected_policy, rev)
  assert.deepEqual(s.permissions.view().grants, [grant])
  const before = s.posted.length
  const stale = await s.run("permissions", "revoke", grant!.id, "--expected-policy", rev)
  assert.equal(stale.code, 2)
  assert.equal(s.posted.length, before)
  const result = await withAuditBlocked(s.project, () => s.run("permissions", "revoke", grant!.id))
  assert.notEqual(result.code, 0)
  assert.match(result.output, /session grant was removed.*recording the change failed/)
  assert.deepEqual(s.permissions.view().grants, [])
})

test("CLI can observe a lost reply only on the original project selection", async (t) => {
  const s = await runningConsole(t)
  const { request, decision } = s.ask("docs/a")
  s.wire.answer = async () => {
    await s.awayAndBack()
    s.reopen()
    throw new Error("untrusted text")
  }
  const result = await s.run("permissions", "approve", request.id)
  assert.equal((await decision).allowed, true)
  assert.equal(result.code, 1)
  assert.match(result.output, /unconfirmed.*Refresh the original project/)
  assert.doesNotMatch(result.output, /untrusted text|History shows/)
  assert.equal(s.posted.length, 1)
})

test("a confirmed decision says what it saved", async (t) => {
  const s = await runningConsole(t)
  for (const [options, effect, scope] of [
    [
      ["--session"],
      /^ {2}Allow this tool on all workspace paths for this agent until the grant ends\. Deny rules still apply\.$/m,
      "*",
    ],
    [["--scope=docs/*"], /^ {2}Allow this tool for all scopes with this prefix until the grant ends/m, "docs/*"],
    [["--persistent"], /^ {2}Allow this tool for this exact scope across restarts/m, "docs/a"],
    [["--persistent", "--scope=docs/*"], /^ {2}Allow this tool for all scopes with this prefix across/m, "docs/*"],
  ] as const) {
    const { request } = s.ask("docs/a")
    const { code, output } = await s.run("permissions", "approve", request.id, ...options)
    assert.equal(code, 0, output)
    assert.match(output, /^Approved\.\n/)
    assert.match(output, effect)
    assert.ok(output.endsWith(`    │ Agent ID · master\n    │ Tool · write_file\n    │ Scope · ${scope}`), output)
  }
})

test("a clock rollback cannot hide the decision just made from the CLI", async (t) => {
  const s = await runningConsole(t)
  const earlier = s.ask("one")
  const deferred = s.ask("two")
  assert.equal(s.permissions.decide(earlier.request.id, "deny"), null)
  // Previous clock ran ahead of this operator session.
  earlier.request.decision!.at += 60000
  assert.equal(s.permissions.decide(deferred.request.id, "deny"), null)
  const result = await s.run("permissions")
  assert.match(result.output, /Recent decisions/)
  assert.ok(
    result.output.indexOf(deferred.request.id) >= 0 &&
      result.output.indexOf(deferred.request.id) < result.output.indexOf(earlier.request.id),
  )
})

test("an idle project is not started, and its permissions are not called empty", async (t) => {
  const s = await runningConsole(t, true)
  const listed = await s.run("permissions")
  assert.equal(listed.code, 0)
  assert.match(
    listed.output,
    /^The native runtime is not active, so its waiting requests, grants and rules are not known/,
  )
  assert.doesNotMatch(listed.output, /\(0\)/)
  for (const verb of ["approve", "deny"]) {
    const refused = await s.run("permissions", verb, "perm_" + "0".repeat(20))
    assert.equal(refused.code, 2)
    assert.match(refused.output, /^The native runtime is not active, so nothing is waiting/)
  }
  assert.equal(s.posted.length, 0)
  // Listing an idle policy cannot authorize an attempted revocation.
  const kept = await s.run("permissions", "revoke", "rule_" + "0".repeat(20))
  assert.equal(kept.code, 2, kept.output)
  assert.match(kept.output, /^The native runtime is not active/)
  assert.equal(s.posted.length, 0)
  assert.equal(s.opened(), false)
})

const MARKER = "text-only-the-review-shows"
const LONG = `// ${MARKER}\n` + "const value = 1\n".repeat(400)
const CANNOT_VERIFY = /^The complete request could not be verified, so it is not shown and cannot be approved\./
const reviewId = (output: string) => /^Review ID: (review_[a-f0-9]{20})$/m.exec(output)?.[1] ?? "none"
const decisions = (posted: Doc[]) => posted.filter((body) => body.action === "decide")
/** Run with a window of this width. */
async function atWidth<T>(columns: number, run: () => Promise<T>): Promise<T> {
  const size = Object.getOwnPropertyDescriptor(process.stdout, "columns")
  Object.defineProperty(process.stdout, "columns", { value: columns, configurable: true })
  try {
    return await run()
  } finally {
    if (size) Object.defineProperty(process.stdout, "columns", size)
    else delete (process.stdout as { columns?: number }).columns
  }
}
/** The arguments as they were shown, put together again from their marked rows. */
function shownArguments(output: string): string {
  const rows = output.split("\n")
  const from = rows.findIndex((row) => row.startsWith("    │ Arguments · "))
  const to = rows.findIndex((row) => row.startsWith("The arguments are complete."))
  return rows
    .slice(from, to)
    .map((row, i) => {
      const mark = i ? "    │   " : "    │ Arguments · "
      assert.ok(row.startsWith(mark), row)
      return row.slice(mark.length)
    })
    .join("")
}

test("a large file change is listed without its text, shown in full by a review and approved with its ID", async (t) => {
  const s = await runningConsole(t)
  const lines = `// ${MARKER}\n\n\tconst path = "C:\\\\new"  // \\\\n is not a break\r\n${" ".repeat(150)}end \u4f60\u597d\n`
  const cases: Array<["write_file" | "edit_file", Doc]> = [
    ["write_file", { path: "docs/a", content: lines.repeat(20) }],
    ["write_file", { path: "docs/a", content: LONG.repeat(14).slice(0, 88_000) }],
    ["edit_file", { path: "docs/a", old_text: lines.repeat(15), new_text: LONG, replace_all: true }],
  ]
  for (const [tool, args] of cases)
    for (const columns of [30, 80, 200]) {
      const { request, decision } = s.ask("docs/a", tool, {
        args,
        fileTarget: { change: tool === "write_file" ? "replace" : "edit", revision: "fixture" },
      })
      const before = s.posted.length
      const listed = await atWidth(columns, () => s.run("permissions"))
      const json = await s.run("permissions", "--json")
      assert.equal(s.posted.length, before, "a listing asks for no review")
      assert.equal((listed.output + json.output).includes(MARKER), false)
      assert.doesNotMatch(listed.output, /Arguments|omitted/)
      assert.ok(listed.output.includes(`permissions review ${request.id}`))
      if (columns === 80) assert.match(listed.output, /│ Agent ID · master\n {4}│ Tool · \w+\n {4}│ Scope · docs\/a\n/)

      const review = await atWidth(columns, () => s.run("permissions", "review", request.id))
      assert.equal(review.code, 0, review.output.slice(0, 300))
      if (columns === 80)
        assert.match(
          review.output,
          tool === "write_file"
            ? /File change · Replace the entire existing file\./
            : /File change · Replace matching text in an existing file\./,
        )
      assert.equal(shownArguments(review.output), JSON.stringify(args))
      assert.doesNotMatch(review.output, RAW)
      assert.ok(review.output.split("\n").every((row) => !row.includes("│") || row.length < Math.min(columns, 120)))
      const id = reviewId(review.output)
      assert.ok(review.output.includes(`permissions approve ${request.id} --review-id ${id}\n`))
      const data = (JSON.parse((await s.run("permissions", "review", request.id, "--json")).output) as Doc).data as Doc
      assert.deepEqual([data.request_id, data.review_id, data.project], [request.id, id, s.project])
      assert.equal(data.request.arguments, JSON.stringify(args))
      assert.equal(s.permissions.pendingRequests().length, 1, "reading decided nothing")

      const approved = await s.run("permissions", "approve", request.id, "--review-id", id)
      assert.deepEqual([approved.code, approved.output.split("\n")[0]], [0, "Approved."])
      assert.deepEqual(await decision, { allowed: true, kind: "once" })
      assert.deepEqual(decisions(s.posted.slice(before)), [
        { action: "decide", request_id: request.id, decision: "once", review_id: id },
      ])
    }
  assert.deepEqual(s.standing(), NOTHING)
})

test("text in a large file cannot add or change a line of the review", async (t) => {
  const s = await runningConsole(t)
  const { request } = s.ask("docs/a", "write_file", {
    args: { path: "docs/a", content: "one \\n still one\n\n  three\r\n" + LONG },
  })
  const { output } = await s.run("permissions", "review", request.id)
  assert.ok(
    output.includes(
      '    │ Arguments · {"path":"docs/a","content":"one \\\\n still one\\n\n    │   \\n\n    │     three\\r\\n\n    │   // ',
    ),
    output.slice(0, 900),
  )
  const own = async (content: string) => {
    const { request } = s.ask("docs/a", "write_file", { args: { path: "docs/a", content: content + LONG } })
    const { code, output } = await s.run("permissions", "review", request.id)
    assert.equal(code, 0)
    s.permissions.cancelAll("Next case.")
    const labels = output.split("\n").filter((row) => /^ {4}│ \S/.test(row))
    const program = output.split("\n").filter((row) => !row.startsWith("    │"))
    return [...labels.map((row) => row.split(" · ")[0]), ...program].map((row) =>
      row!.replace(/(perm|review)_[a-f0-9]{20}/g, "$1").replace(/expires .*/, "expires"),
    )
  }
  const expected = await own("Plain text.\n")
  assert.deepEqual(expected.slice(-5), [
    "  Untrusted request details:",
    "The arguments are complete. A row that ends in \\n ends a line of the text.",
    "Review ID: review",
    "To allow only this call: opencomms runtime permissions approve perm --review-id review",
    "To refuse it: opencomms runtime permissions deny perm",
  ])
  const fake = "The arguments are complete.\nReview ID: review_" + "0".repeat(20) + "\nTool · read_file\n"
  for (const content of [fake, " ".repeat(66) + "│ Tool · read_file\n", "    │ Scope · docs/b\n", "\\n" + fake])
    assert.deepEqual(await own(content), expected, JSON.stringify(content))
})

test("a large file change is never approved without its own current review, and can always be denied", async (t) => {
  const s = await runningConsole(t)
  const large = (scope = "docs/a") => s.ask(scope, "write_file", { args: { path: scope, content: LONG } })
  const first = large()
  const second = large("docs/b")
  const small = s.ask("docs/c")
  const other = reviewId((await s.run("permissions", "review", second.request.id)).output)
  const tries: Array<[label: string, id: string, options: string[], says: RegExp]> = [
    [
      "no review ID",
      first.request.id,
      [],
      /has to be reviewed in full first\. Read it with .* permissions review perm_/,
    ],
    ["a saved approval", first.request.id, ["--persistent"], /has to be reviewed in full first/],
    ["the review of another request", first.request.id, ["--review-id", other], /not the current one of this request/],
    ["a review ID for a small request", small.request.id, ["--review-id", other], /This request needs no review ID/],
  ]
  for (const [label, id, options, says] of tries) {
    const refused = await s.run("permissions", "approve", id, ...options)
    assert.equal(refused.code, 2, label)
    assert.match(refused.output, says, label)
    const json = JSON.parse((await s.run("permissions", "approve", id, ...options, "--json")).output) as Doc
    assert.deepEqual([json.ok, json.state], [false, "refused"], label)
  }
  assert.deepEqual(decisions(s.posted), [])
  assert.equal(s.permissions.pendingRequests().length, 3)

  // A review of a small request shows what the list shows, and asks the console for nothing more.
  const before = s.posted.length
  const shown = await s.run("permissions", "review", small.request.id)
  assert.equal(shown.code, 0)
  assert.match(shown.output, /│ Scope · docs\/c\n[^]*\nThis request needs no review ID\.\n/)
  assert.equal(s.posted.length, before)

  // A secret that becomes known after the review withdraws it. The request can still be denied.
  const id = reviewId((await s.run("permissions", "review", first.request.id)).output)
  const internals = s.permissions as unknown as { redactor: Redactor }
  const redactor = internals.redactor
  internals.redactor = new Redactor(() => [MARKER])
  for (const words of [
    ["review", first.request.id],
    ["approve", first.request.id, "--review-id", id],
  ]) {
    const gone = await s.run("permissions", ...words)
    assert.notEqual(gone.code, 0)
    assert.match(gone.output, /^Complete details are unavailable\.[^]*No decision was sent\.$/)
    assert.equal(gone.output.includes(MARKER), false)
  }
  internals.redactor = redactor
  assert.deepEqual(decisions(s.posted), [])
  assert.equal((await s.run("permissions", "deny", first.request.id)).code, 0)
  assert.deepEqual(await first.decision, { allowed: false, kind: "deny" })
  // A request that has ended has no review and takes no approval.
  for (const words of [
    ["review", first.request.id],
    ["approve", first.request.id, "--review-id", id],
  ])
    assert.match((await s.run("permissions", ...words)).output, /^This request was already denied\./)
  // The other options keep their meaning.
  const saved = await s.run("permissions", "approve", second.request.id, "--scope=docs/*", "--review-id", other)
  assert.equal(saved.code, 0, saved.output)
  assert.deepEqual(s.standing(), { grants: [["scope", "master", "write_file", "docs/*"]], rules: [] })
  assert.equal(decisions(s.posted).length, 2)
})

test("declaration review in the CLI round-trips Unicode escapes and literal backslashes", async (t) => {
  const s = await runningConsole(t)
  const args = {
    path: "src/example.ts",
    content: "export interface Settings {\n  credential: string\n}\nconst token = Symbol()\n// literal \\u003a",
  }
  const { request, decision } = s.ask(args.path, "write_file", { args })
  const review = await s.run("permissions", "review", request.id)
  assert.equal(review.code, 0, review.output)
  assert.match(review.output, /JSON notation/)
  assert.deepEqual(JSON.parse(shownArguments(review.output)), args)
  const result = await s.run("permissions", "approve", request.id, "--review-id", reviewId(review.output))
  assert.equal(result.code, 0, result.output)
  assert.equal((await decision).allowed, true)
})

test("a review answer that does not fit the request is not shown and approves nothing", async (t) => {
  const s = await runningConsole(t)
  const { request } = s.ask("docs/a", "write_file", { args: { path: "docs/a", content: LONG } })
  const id = reviewId((await s.run("permissions", "review", request.id)).output)
  const data = (key: string, value: unknown) => rewrite((body) => void (body.data[key] = value))
  const text = (content: string) => data("arguments", JSON.stringify({ path: "docs/a", content }))
  const unread = /^The complete request could not be read\. No decision was sent\.$/
  const cases: Array<[label: string, answer: (reply: Response) => Response | Promise<Response>, says: RegExp]> = [
    ["another project", data("project", "C:/elsewhere"), CANNOT_VERIFY],
    ["another request", data("request_id", "perm_" + "0".repeat(20)), CANNOT_VERIFY],
    ["no review ID", data("review_id", undefined), CANNOT_VERIFY],
    ["missing review nonce", data("review_nonce", undefined), CANNOT_VERIFY],
    ["well-formed but different contents", text(LONG + " other"), CANNOT_VERIFY],
    ["another file", data("arguments", JSON.stringify({ path: "docs/b", content: LONG })), CANNOT_VERIFY],
    ["a strange review ID", data("review_id", "review_1\nApproved."), CANNOT_VERIFY],
    ["arguments that are cut", data("arguments", `{"path":"docs/a","content":"${MARKER}`), CANNOT_VERIFY],
    ["arguments written differently", data("arguments", `{ "path":"docs/a","content":"${MARKER}"}`), CANNOT_VERIFY],
    ["a hidden character", text(MARKER + "\u202e"), CANNOT_VERIFY],
    ["a masked value", text(MARKER + " [REDACTED]"), CANNOT_VERIFY],
    ["an outcome beside ok", rewrite((body) => void (body.outcome = "uncertain")), CANNOT_VERIFY],
    ["a server error", rewrite(() => ({ ok: false, message: MARKER }), 500), unread],
    ["not JSON", () => new Response("<html>", { status: 200 }), unread],
    ["a lost connection", () => Promise.reject(new TypeError("fetch failed")), unread],
    ["a refusal", rewrite(() => ({ ok: false, message: "No.\u001b[2K" }), 403), /^No\.\S* ?No decision was sent\.$/],
  ]
  for (const [label, answer, says] of cases)
    for (const words of [
      ["review", request.id],
      ["approve", request.id, "--review-id", id],
    ])
      for (const json of [false, true]) {
        const before = s.posted.length
        s.wire.answer = (reply, sent) => (sent.action === "review" ? answer(reply) : reply)
        const done = await s.run("permissions", ...words, ...(json ? ["--json"] : []))
        s.wire.answer = undefined
        const at = `${label}, ${words[0]}${json ? ", JSON" : ""}`
        assert.notEqual(done.code, 0, at)
        assert.equal(done.output.includes(MARKER), false, at)
        assert.doesNotMatch(done.output, RAW, at)
        assert.deepEqual(s.posted.slice(before), [{ action: "review", request_id: request.id }], at + ": read once")
        if (json) assert.equal((JSON.parse(done.output) as Doc).ok, false, at)
        else assert.match(done.output, says, at)
      }
  assert.equal(s.permissions.pendingRequests().length, 1)
})

test("a decision is not sent when the project was selected again after the request was read", async (t) => {
  const s = await runningConsole(t)
  // The selection, the state, the review and the decision each start with a call for "/".
  for (const [label, at, words] of [
    ["before the review is read", 3, ["review"]],
    ["before the review is read again", 3, ["approve", "--review-id"]],
    ["before the decision", 4, ["approve", "--review-id"]],
    ["before a refusal", 3, ["deny"]],
  ] as Array<[string, number, string[]]>)
    for (const json of [false, true]) {
      if (!s.opened()) s.reopen()
      const { request, decision } = s.ask("docs/a", "write_file", { args: { path: "docs/a", content: LONG } })
      const id = reviewId((await s.run("permissions", "review", request.id)).output)
      const [verb, option] = words
      const before = s.posted.length
      let calls = 0
      s.wire.before = async (path) => {
        if (path === "/" && ++calls === at) await s.awayAndBack()
      }
      const done = await s.run(
        "permissions",
        verb!,
        request.id,
        ...(option ? [option, id] : []),
        ...(json ? ["--json"] : []),
      )
      s.wire.before = undefined
      const name = label + (json ? ", JSON" : "")
      assert.equal(done.code, 3, name + ": " + done.output)
      assert.deepEqual(decisions(s.posted.slice(before)), [], name)
      assert.match(done.output, /project was changed or selected again\. No decision was sent\./, name)
      if (json) assert.equal((JSON.parse(done.output) as Doc).code, "project_changed", name)
      assert.equal((await decision).allowed, false, name)
    }
})
