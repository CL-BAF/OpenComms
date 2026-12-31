/**
 * Deploying a worker from the shell. The console is a real one on a private project whose runtime is not running, so a
 * refused command can be shown to send nothing and start nothing. Workers and the master are scripted.
 */
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { once } from "node:events"
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync } from "node:fs"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test, type TestContext } from "node:test"
import { fileURLToPath } from "node:url"
import { runRuntimeCommand } from "../../../src/cli/runtime-cli.js"
import { exposeConsoleKey } from "../../../src/gui/access.js"
import { startGuiServer } from "../../../src/gui/server.js"
import type { RuntimeHost } from "../../../src/runtime/host.js"
import { handleRuntimeCommand } from "../../../src/runtime/operations.js"
import { scriptedDeps, type Doc } from "../runtime/rework-fixture.js"

async function freePort() {
  const probe = createServer().listen(0, "127.0.0.1")
  await once(probe, "listening")
  const { port } = probe.address() as { port: number }
  await new Promise((resolve) => probe.close(resolve))
  return port
}

async function idleConsole(t: TestContext, folder = "project") {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "oc-cli-deploy-")))
  const project = join(root, folder)
  mkdirSync(project)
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
  let requests = 0
  const posted: Doc[] = []
  globalThis.fetch = (input, init) => {
    requests++
    if (init?.method === "POST" && String(input).endsWith("/api/runtime/agents"))
      posted.push(JSON.parse(String(init.body)))
    return network(input, init)
  }
  /** A passive read. It never opens the runtime. */
  const state = async () => {
    const answer = await handleRuntimeCommand(host, "runtime_state", {})
    assert.ok(answer.ok, answer.message)
    const data = answer.data as Doc
    return {
      activation: data.activation as string,
      workers: ((data.agents ?? []) as Doc[]).filter((agent) => !agent.is_master),
    }
  }
  return {
    root,
    project,
    posted,
    state,
    count: () => requests,
    files: () => readdirSync(project, { recursive: true }).map(String).sort(),
    run: (...words: string[]) => runRuntimeCommand(words, project),
  }
}

const VALID = ["agents", "deploy", "--template", "general", "--name", "Writer"]
const SECRET = "keep-this-out-of-the-answer"

const MALFORMED: Array<[words: string[], says: RegExp]> = [
  [[...VALID, "--permission-profile", "read_only"], /Unknown option --permission-profile for runtime agents deploy/],
  [[...VALID, "--profil=read_only"], /Unknown option --profil for/],
  [[...VALID, "--read-only"], /Unknown option --read-only for/],
  [[...VALID, "--tools", "read_file"], /Unknown option --tools for/],
  [[...VALID, "--max-cost", "1"], /Unknown option --max-cost for/],
  [[...VALID, "--communication=none"], /Unknown option --communication for/],
  [[...VALID, "--isolate"], /Unknown option --isolate for/],
  [[...VALID, "--help"], /Unknown option --help for/],
  [[...VALID, `--api-key=${SECRET}`], /Unknown option --api-key for/],
  [[...VALID, "--profile"], /--profile needs a value/],
  [[...VALID, "--profile="], /--profile needs a value/],
  [[...VALID, "--profile", "--isolated"], /--profile needs a value/],
  [[...VALID, "--model", " "], /--model needs a value/],
  [["agents", "deploy", "--template", "general", "--name", ""], /--name needs a value/],
  [[...VALID, "--profile", "standard", "--profile=read_only"], /--profile was given more than once/],
  [[...VALID, "--isolated", "--isolated"], /--isolated was given more than once/],
  [[...VALID, "--isolated=true"], /--isolated takes no value/],
  [[...VALID, "--isolated", "false"], /Unexpected words after deploy/],
  [[...VALID, "--objective", "Fix", "the", SECRET], /Unexpected words after deploy.*quotes/],
  [[...VALID, "-profile", "read_only"], /Unexpected words after deploy/],
  [[...VALID, "\u2014profile", "read_only"], /Unexpected words after deploy/],
  [["agents", "deploy", "--name", "Writer"], /Name the template with --template/],
  [["agents", "deploy"], /Name the template with --template/],
  // The unknown option takes the verb, and this used to print the list of agents with exit code 0.
  [["agents", "--read-only", "deploy", "--template", "general"], /Unknown option --read-only for/],
  [["agents", "--read-only", "deploy", "--template", "general", "--objective", "Fix", "the", "docs"], /Unknown option/],
  [["agents", "--profile", "deploy", "--template", "general"], /Write deploy directly after agents/],
]

test("a malformed deployment sends nothing and leaves an idle project idle", async (t) => {
  const s = await idleConsole(t)
  const files = s.files()
  for (const [words, says] of MALFORMED) {
    const label = words.join(" ")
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
  assert.deepEqual(await s.state(), { activation: "inactive", workers: [] })
  assert.deepEqual(s.files(), files)

  // The same console and project accept the valid command, so the refusals above are what kept the project idle.
  const done = await s.run(...VALID, "--profile=read_only")
  assert.equal(done.code, 0, done.output)
  assert.match(done.output, /^Deployed Writer\. agt_[0-9a-f]{20}$/)
  const after = await s.state()
  assert.equal(after.activation, "active")
  assert.deepEqual(
    after.workers.map((agent) => [agent.name, agent.permission_profile]),
    [["Writer", "read_only"]],
  )
})

test("an ambiguous agent command cannot become a lifecycle action or a successful listing", async (t) => {
  const s = await idleConsole(t)
  const malformed = [
    ["--mystery=xyz"],
    ["approve", "nonexistent"],
    ["stop"],
    ["stop", "--template", "general", "worker"],
    ["--profile", "deploy", "restart", "worker"],
    ["--isolated", "pause", "worker"],
    ["stop", "worker", "extra"],
    ["stop", "-unknown"],
    ["pause", ""],
    ["resume", "worker", "--all-agents"],
    ...["stop", "pause", "resume", "restart"].map((verb) => ["--unknown", "deploy", verb, "worker"]),
  ]
  for (const words of malformed) {
    const reply = await s.run("agents", ...words, "--json")
    assert.equal(reply.code, 2, words.join(" "))
    assert.equal(JSON.parse(reply.output).state, "refused", words.join(" "))
  }
  assert.equal(s.count(), 0)
  assert.deepEqual(await s.state(), { activation: "inactive", workers: [] })
  const done = await s.run(...VALID, "--json")
  const id = JSON.parse(done.output).data.agent.id
  for (const action of ["pause", "resume", "restart", "stop"]) {
    const changed = await s.run("agents", action, id, "--json")
    assert.equal(changed.code, 0, changed.output)
    assert.deepEqual(s.posted.at(-1), { action, agent_id: id })
  }
})

test("every supported deployment option is sent as written, in both spellings", async (t) => {
  const s = await idleConsole(t)
  const revision = "sr1_" + "a".repeat(64)
  const full = {
    action: "deploy",
    template: "developer",
    name: "alice",
    provider: "anthropic",
    model: "claude-sonnet-5-5",
    objective: "Fix the failing auth test",
  }
  const options: Array<[string, string]> = [
    ["--template", full.template],
    ["--name", full.name],
    ["--provider", full.provider],
    ["--model", full.model],
    ["--objective", full.objective],
  ]
  const spaced = options.flat()
  const joined = options.map(([name, value]) => `${name}=${value}`)
  const cases: Array<[string[], Doc]> = [
    [["agents", "deploy", ...spaced], full],
    [["agents", "deploy", ...joined], full],
    [["agents", ...spaced, "deploy"], full],
    [[...joined, "agents", "deploy"], full],
    [["agents", "--isolated", "deploy", ...spaced], { ...full, isolated: true }],
    [
      [
        "agents",
        "deploy",
        ...spaced,
        "--profile",
        "read_only",
        "--expected-revision",
        revision,
        "--project",
        s.project,
      ],
      { ...full, permission_profile: "read_only", expected_revision: revision },
    ],
    [["agents", "deploy", "--template", "general"], { action: "deploy", template: "general", name: "general" }],
    [
      ["agents", "deploy", "--template", "general", "--objective=--profile is the word to document"],
      { action: "deploy", template: "general", name: "general", objective: "--profile is the word to document" },
    ],
  ]
  for (const [words, body] of cases) {
    const sent: Doc[] = []
    await runRuntimeCommand(words, s.project, {
      fetch: async (_url: unknown, init?: RequestInit) => {
        sent.push(JSON.parse(String(init?.body)))
        return Response.json({ ok: false, code: "execution_failed", data: { deployment: "refused" } }, { status: 400 })
      },
    } as never)
    assert.equal(sent.length, 1, words.join(" "))
    const { operation_id: _operation, request_id: _request, ...rest } = sent[0]!
    assert.deepEqual(rest, body, words.join(" "))
  }
})

test("a project folder named deploy can still list its agents", async (t) => {
  const s = await idleConsole(t, "deploy")
  const before = process.cwd()
  process.chdir(s.root)
  try {
    const listed = await runRuntimeCommand(["agents", "--project", "deploy"], undefined)
    assert.deepEqual([listed.code, listed.output], [0, "No agents."])
  } finally {
    process.chdir(before)
  }
  assert.equal((await s.state()).activation, "inactive")
})

test("the opencomms command itself refuses a mistyped profile and grants the one that was asked for", async (t) => {
  const s = await idleConsole(t)
  const main = fileURLToPath(new URL("../../../src/cli/main.js", import.meta.url))
  const start = async (...words: string[]) => {
    const args = [main, "runtime", ...words, "--project", s.project, "--json"]
    const child = spawn(process.execPath, args, { cwd: s.project, windowsHide: true, timeout: 30_000 })
    let out = ""
    child.stdout.on("data", (chunk) => (out += chunk))
    const [code] = await once(child, "close")
    return { code, answer: JSON.parse(out) as Doc }
  }
  for (const words of [["--permission-profile", "read_only"], ["--tools", "read_file"], ["--isolated=true"]]) {
    const refused = await start(...VALID, ...words)
    assert.deepEqual([refused.code, refused.answer.state], [2, "refused"], words.join(" "))
  }
  assert.deepEqual(await s.state(), { activation: "inactive", workers: [] })
  const done = await start(...VALID, "--profile=read_only")
  assert.deepEqual([done.code, done.answer.data.agent.permission_profile], [0, "read_only"])
  assert.equal((await s.state()).workers.length, 1)
})
