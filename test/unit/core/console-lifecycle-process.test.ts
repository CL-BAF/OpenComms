/**
 * The real thing, end to end (OC21-A22-S): private `gui --server` child processes on held random loopback ports with a disposable
 * configuration folder and empty projects, driven only through the real CLI (`runtime stop|status`). Nothing here touches a live
 * console, a real configuration, a provider or a host, and no process is ever signalled by this test except through a child it
 * started itself, at cleanup.
 */
import assert from "node:assert/strict"
import { spawn, spawnSync, type ChildProcess } from "node:child_process"
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { request } from "node:http"
import { createServer } from "node:net"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { test, type TestContext } from "node:test"
import { runRuntimeCommand } from "../../../src/cli/runtime-cli.js"
import { loadWorkspacePreferences, rememberWorkspaceProject } from "../../../src/gui/workspace.js"
import { newConsoleKey } from "../../../src/gui/access.js"
import { sandbox, sleep } from "./console-lifecycle-fixture.js"

const MAIN = fileURLToPath(new URL("../../../src/cli/main.js", import.meta.url))

async function freePort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const server = createServer()
    server.listen(0, "127.0.0.1", () => {
      const port = (server.address() as import("node:net").AddressInfo).port
      server.close(() => resolve(port))
    })
    server.on("error", reject)
  })
}

interface Child {
  child: ChildProcess
  port: number
  record: string
  exited: Promise<number | null>
  dispose(): Promise<void>
  output: () => string
}

function env(box: ReturnType<typeof sandbox>, port: number) {
  return { ...process.env, OPENCOMMS_CONFIG_DIR: box.config, OPENCOMMS_ORCH_API_PORT: String(port) }
}

async function startConsole(
  t: TestContext,
  box: ReturnType<typeof sandbox>,
  project: string | null,
  port: number,
  ...flags: string[]
): Promise<Child> {
  const child = spawn(
    process.execPath,
    [MAIN, "gui", "--server", "--port", String(port), ...flags, ...(project ? ["--project", project] : [])],
    {
      cwd: project ?? box.second,
      env: env(box, port),
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    },
  )
  let text = ""
  child.stdout!.on("data", (chunk: Buffer) => (text += chunk.toString("utf8")))
  child.stderr!.on("data", (chunk: Buffer) => (text += chunk.toString("utf8")))
  const exited = new Promise<number | null>((resolve) => child.once("exit", (code) => resolve(code)))
  // On Windows the child's current directory stays in use until it has actually exited.
  const closed = new Promise<void>((resolve) => child.once("close", () => resolve()))
  const dispose = async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill() // only a child this test started
    await closed
  }
  box.cleanup(dispose)
  const deadline = Date.now() + 20_000
  let record = ""
  while (!record) {
    const match = /Private access key file: (.+)\r?\n/.exec(text)
    if (match) record = match[1]!.trim()
    else if (child.exitCode !== null || Date.now() > deadline) throw new Error("The console did not start: " + text)
    else await sleep(50)
  }
  void t
  return { child, port, record, exited, dispose, output: () => text }
}

function cli(box: ReturnType<typeof sandbox>, port: number, ...args: string[]) {
  const run = spawnSync(process.execPath, [MAIN, ...args], { env: env(box, port), encoding: "utf8", timeout: 60_000 })
  return { code: run.status, out: (run.stdout ?? "") + (run.stderr ?? "") }
}

const records = (box: ReturnType<typeof sandbox>, port: number) =>
  existsSync(join(box.config, "sessions"))
    ? readdirSync(join(box.config, "sessions")).filter((name) => name.startsWith("console-" + port + "-"))
    : []

async function refused(port: number): Promise<boolean> {
  try {
    await fetch("http://127.0.0.1:" + port + "/", { signal: AbortSignal.timeout(2000) })
    return false
  } catch (error) {
    return JSON.stringify(error, Object.getOwnPropertyNames(error as object)).includes("ECONNREFUSED")
  }
}

async function instanceOf(box: ReturnType<typeof sandbox>, child: Child): Promise<string> {
  const key = readFileSync(child.record, "utf8").trim()
  const response = await fetch("http://127.0.0.1:" + child.port + "/api/capabilities", {
    headers: { Authorization: "Bearer " + key },
    signal: AbortSignal.timeout(5000),
  })
  void box
  return ((await response.json()) as { data: { instance_id: string } }).data.instance_id
}

test("browser setup commands select only the requested view and leave the last project closed", async (t) => {
  const box = sandbox(t)
  rememberWorkspaceProject(box.first)
  for (const [flags, view, project] of [
    [["--network"], "network", null],
    [["--providers"], "runtime-settings", null],
    [[], null, null],
    [["--network"], "network", box.second],
  ] as const) {
    const port = await freePort()
    const child = await startConsole(t, box, project, port, ...flags)
    const url = "http://127.0.0.1:" + port
    const page = await fetch(url)
    assert.equal(page.status, 200)
    const html = await page.text()
    if (view) assert.ok(html.includes('<body data-initial-view="' + view + '">'))
    else assert.ok(html.includes("<body>"))
    assert.ok(page.headers.get("content-security-policy")?.includes("nonce-"))
    const key = readFileSync(child.record, "utf8").trim()
    const response = await fetch(url + "/api/workspace", { headers: { Authorization: "Bearer " + key } })
    assert.equal(response.status, 200)
    const { data } = (await response.json()) as { data: { current_project: string | null } }
    const expected = project ?? (view ? null : box.first)
    assert.equal(data.current_project, expected)
    assert.ok(child.output().includes(expected ? "Project: " + expected : "No project selected yet."))
    assert.equal(loadWorkspacePreferences().last_project, project ?? box.first)
    await child.dispose()
    assert.equal(await refused(port), true)
  }
})

test("browser setup rejects conflicting or repeated views before starting a server", async (t) => {
  const box = sandbox(t)
  const port = await freePort()
  for (const extra of ["--providers", "--network"]) {
    const invalid = cli(box, port, "gui", "--server", "--port", String(port), "--network", extra)
    assert.equal(invalid.code, 2, invalid.out)
    assert.match(invalid.out, /Choose either --network or --providers|Only one --network/)
    assert.equal(records(box, port).length, 0)
  }
})

test("a real console starts, repeats refused, reports status, stops through the CLI, exits, frees its port and record, and restarts once", async (t) => {
  const box = sandbox(t)
  const port = await freePort()
  const first = await startConsole(t, box, box.first, port)
  assert.equal(records(box, port).length, 1)
  const firstInstance = await instanceOf(box, first)
  // A repeat start on the same port neither replaces nor duplicates the running console's record.
  const repeat = spawnSync(
    process.execPath,
    [MAIN, "gui", "--server", "--port", String(port), "--project", box.first],
    {
      env: env(box, port),
      encoding: "utf8",
      timeout: 20_000,
    },
  )
  assert.equal(records(box, port).length, 1, "still exactly one record")
  assert.equal(await instanceOf(box, first), firstInstance, "the original console is the one answering")
  void repeat
  // Status is a passive read of the running console.
  const status = cli(box, port, "runtime", "status", "--json", "--project", box.first, "--port", String(port))
  const parsed = JSON.parse(status.out)
  assert.equal(parsed.data.console_stop, undefined, "not fenced before a stop")
  // Stop.
  const stopped = cli(box, port, "runtime", "stop", "--project", box.first, "--port", String(port))
  assert.equal(stopped.code, 0, stopped.out)
  assert.match(stopped.out, /Console stopped/)
  assert.doesNotMatch(stopped.out, /agents stopped|nothing runs/i, "no claim about agents or anything else")
  assert.match(stopped.out, /Listener: gone\. Discovery record: retired\./)
  assert.equal(await first.exited, 0, "the process ended cleanly")
  assert.equal(records(box, port).length, 0, "its record is gone")
  assert.equal(await refused(port), true, "its port is free")
  // A restart on the same port is a new lifetime with exactly one record.
  const second = await startConsole(t, box, box.first, port)
  assert.equal(records(box, port).length, 1)
  assert.notEqual(await instanceOf(box, second), firstInstance)
  const json = cli(box, port, "runtime", "stop", "--json", "--project", box.first, "--port", String(port))
  const outcome = JSON.parse(json.out)
  assert.equal(json.code, 0)
  assert.deepEqual([outcome.ok, outcome.state, outcome.listener, outcome.record], [true, "stopped", "gone", "retired"])
  assert.equal(outcome.steps.length, 4)
  assert.equal(await second.exited, 0)
  assert.equal(records(box, port).length, 0)
})

test("with no console running the command says so and signals nothing", async (t) => {
  const box = sandbox(t)
  const port = await freePort()
  const result = cli(box, port, "runtime", "stop", "--project", box.first, "--port", String(port))
  assert.equal(result.code, 1)
  assert.match(result.out, /No console is running/)
})

test("a console of another root is refused, stays up, and the right root stops it; a stale record beside it is never touched", async (t) => {
  const box = sandbox(t)
  const portA = await freePort()
  const portB = await freePort()
  // A stale record of a process that is not there, and a foreign key, sit in the sessions folder before anything starts.
  const consoleA = await startConsole(t, box, box.first, portA)
  const stale = join(box.config, "sessions", "console-" + portB + "-4194303.key")
  writeFileSync(stale, newConsoleKey() + "\n", { mode: 0o600 })
  const consoleB = await startConsole(t, box, box.second, portB)
  const wrong = cli(box, portB, "runtime", "stop", "--project", box.first, "--port", String(portB))
  assert.equal(wrong.code, 3, wrong.out)
  assert.match(wrong.out, /different project/)
  assert.equal(consoleB.child.exitCode, null, "the console of the other root is still running")
  assert.equal(await refused(portB), false)
  const right = cli(box, portB, "runtime", "stop", "--project", box.second, "--port", String(portB))
  assert.equal(right.code, 0, right.out)
  assert.equal(await consoleB.exited, 0)
  assert.equal(existsSync(stale), true, "the stale record was neither signalled nor removed")
  assert.equal(consoleA.child.exitCode, null, "the first console was never touched")
  assert.equal(cli(box, portA, "runtime", "stop", "--project", box.first, "--port", String(portA)).code, 0)
  assert.equal(await consoleA.exited, 0)
})

test("a held in-flight request makes the real stop unsettled; the console stays fenced, status says so, and a later stop succeeds", async (t) => {
  const box = sandbox(t)
  const port = await freePort()
  const real = await startConsole(t, box, box.first, port)
  const key = readFileSync(real.record, "utf8").trim()
  const workspace = (await (
    await fetch("http://127.0.0.1:" + port + "/api/workspace", { headers: { Authorization: "Bearer " + key } })
  ).json()) as { data: { project_epoch: string } }
  const text = JSON.stringify({ path: box.second })
  let release!: () => void
  const held = {
    reply: new Promise<number>((done, fail) => {
      const req = request(
        "http://127.0.0.1:" + port + "/api/workspace",
        {
          method: "POST",
          headers: {
            Authorization: "Bearer " + key,
            "Content-Type": "application/json",
            "Content-Length": Buffer.byteLength(text),
            "X-OpenComms-Project": workspace.data.project_epoch,
          },
        },
        (res) => {
          res.resume()
          res.on("end", () => done(res.statusCode ?? 0))
        },
      )
      req.on("error", fail)
      req.flushHeaders()
      release = () => req.end(text)
    }),
    release: () => release(),
  }
  await sleep(200)
  const unsettled = cli(box, port, "runtime", "stop", "--project", box.first, "--port", String(port))
  assert.equal(unsettled.code, 3, unsettled.out)
  assert.match(unsettled.out, /did not settle/)
  assert.match(unsettled.out, /mutations=1/)
  assert.equal(real.child.exitCode, null, "the console is still running")
  const fenced = cli(box, port, "runtime", "status", "--json", "--project", box.first, "--port", String(port))
  const parsed = JSON.parse(fenced.out)
  assert.equal(parsed.data.ready, false)
  assert.equal(parsed.data.console_stop.phase, "stopping")
  assert.equal(parsed.data.console_stop.last.outcome, "unsettled")
  const start = cli(box, port, "runtime", "start", "--json", "--project", box.first, "--port", String(port))
  assert.equal(start.code, 3, "start never succeeds against a fenced console")
  assert.equal(JSON.parse(start.out).activation_request, undefined)
  held.release()
  assert.equal(await held.reply, 503, "the delayed body arrived after the fence and did nothing")
  const retry = cli(box, port, "runtime", "stop", "--project", box.first, "--port", String(port))
  assert.equal(retry.code, 0, retry.out)
  assert.equal(await real.exited, 0)
  assert.equal(records(box, port).length, 0)
})

test("the real CLI entry addresses exactly the supplied target: = forms, duplicates, blanks and unknown options never default or stop the wrong console", async (t) => {
  const box = sandbox(t)
  const port = await freePort()
  const other = await freePort()
  const real = await startConsole(t, box, box.first, port)
  const alive = async () => {
    assert.equal(real.child.exitCode, null, "the original console is still running")
    assert.equal(await refused(port), false, "and its listener still answers")
  }
  const here = (...args: string[]) => {
    const run = spawnSync(process.execPath, [MAIN, "runtime", "stop", ...args], {
      env: env(box, port), // the environment names the REAL console's port: it must never be used for a supplied --port
      cwd: box.first, // and the working folder is the real console's project: it must never be used for a supplied --project
      encoding: "utf8",
      timeout: 60_000,
    })
    return { code: run.status, out: (run.stdout ?? "") + (run.stderr ?? "") }
  }
  // The regression: another project named with = syntax (previously read as "no project", i.e. the working folder).
  const wrongEquals = here("--project=" + box.second, "--port", String(port), "--json")
  assert.equal(wrongEquals.code, 3, wrongEquals.out)
  assert.equal(JSON.parse(wrongEquals.out).state, "refused")
  await alive()
  const wrongSpace = here("--project", box.second, "--port=" + port)
  assert.equal(wrongSpace.code, 3, wrongSpace.out)
  await alive()
  // A supplied port is used as given: nothing listens on `other`, whatever the environment says.
  const otherPort = here("--port=" + other, "--json", "--project", box.first)
  assert.equal(JSON.parse(otherPort.out).state, "not_running")
  const otherPortSpaced = here("--port", String(other), "--project=" + box.first)
  assert.match(otherPortSpaced.out, /No console is running on port/)
  await alive()
  const refusals: Array<[string, string[]]> = [
    ["duplicate project", ["--project", box.first, "--project", box.second]],
    ["mixed duplicate project", ["--project", box.first, "--project=" + box.second]],
    ["duplicate port", ["--port", String(port), "--port", String(other)]],
    ["mixed duplicate port", ["--port=" + port, "--port", String(other)]],
    ["missing project value", ["--project"]],
    ["flag as project value", ["--project", "--json"]],
    ["blank project (=)", ["--project="]],
    ["blank project (word)", ["--project", ""]],
    ["whitespace project", ["--project", "   "]],
    ["missing port value", ["--port"]],
    ["blank port (=)", ["--port="]],
    ["non-numeric port", ["--port=abc"]],
    ["zero port", ["--port", "0"]],
    ["too-large port", ["--port", "70000"]],
    ["unknown targeting flag", ["--pid", "123"]],
    ["unknown flag with =", ["--host=127.0.0.1"]],
    ["misspelled project", ["--projct", box.first]],
    ["stray word", ["4919"]],
    ["second stop word", ["stop"]],
  ]
  for (const [name, args] of refusals) {
    for (const json of [false, true]) {
      const result = here(...args, ...(json ? ["--json"] : []))
      assert.equal(result.code, 2, name + ": " + result.out)
      if (json) {
        const parsed = JSON.parse(result.out) // the entry's own guard or the stop command's: either way machine-readable
        assert.equal(parsed.ok, false, name + " is machine-readable and not ok")
      } else assert.ok(result.out.trim().length > 0, name + " says why")
    }
    await alive()
  }
  // Valid usage keeps working in every accepted spelling.
  const right = here("--project=" + box.first, "--port=" + port, "--json")
  assert.equal(right.code, 0, right.out)
  const parsed = JSON.parse(right.out)
  assert.deepEqual([parsed.ok, parsed.state, parsed.listener, parsed.record], [true, "stopped", "gone", "retired"])
  assert.equal(await real.exited, 0)
})

test("start and status use exactly the selected project and port: a wrong or malformed target refuses, leaves the console inactive and starts nothing", async (t) => {
  const box = sandbox(t)
  const port = await freePort()
  const unused = await freePort()
  const real = await startConsole(t, box, box.first, port)
  const lock = join(box.first, ".opencomms", "runtime", "runtime.lock")
  const sessions = () => readdirSync(join(box.config, "sessions")).sort()
  const before = sessions()
  const run = (sub: string, args: string[], envPort: number = port) => {
    const result = spawnSync(process.execPath, [MAIN, "runtime", sub, ...args], {
      env: env(box, envPort),
      cwd: box.first, // the working folder is the real console's project: it must never stand in for a supplied target
      encoding: "utf8",
      timeout: 90_000,
    })
    return { code: result.status, out: (result.stdout ?? "") + (result.stderr ?? "") }
  }
  const inactive = () => {
    assert.equal(existsSync(lock), false, "the runtime of the console's own project was not activated")
    assert.deepEqual(sessions(), before, "no console was started and no record appeared")
    assert.equal(real.child.exitCode, null)
  }
  // The wrong project in both spellings, for both commands, in text and JSON.
  for (const sub of ["status", "start"]) {
    for (const target of [["--project", box.second], ["--project=" + box.second]]) {
      for (const json of [false, true]) {
        const result = run(sub, [...target, ...(json ? ["--json"] : [])])
        assert.notEqual(result.code, 0, sub + " " + target.join(" ") + ": " + result.out)
        if (json) assert.equal(JSON.parse(result.out).ok, false, sub + " JSON stays machine-readable")
        inactive()
      }
    }
  }
  // Malformed or unsupported targeting is refused before anything is sent, for both commands.
  const malformed: Array<[string, string[]]> = [
    ["duplicate project", ["--project", box.first, "--project=" + box.first]],
    ["blank project", ["--project="]],
    ["flag as project", ["--project", "--json"]],
    ["duplicate port", ["--port", String(port), "--port=" + port]],
    ["blank port", ["--port="]],
    ["bad port", ["--port=abc"]],
    ["unknown option", ["--pid", "1"]],
    ["stray word", ["4919"]],
  ]
  for (const sub of ["status", "start"]) {
    for (const [name, args] of malformed) {
      for (const json of [false, true]) {
        const result = run(sub, [...args, ...(json ? ["--json"] : [])])
        assert.notEqual(result.code, 0, sub + " " + name + ": " + result.out)
        if (json) assert.equal(JSON.parse(result.out).ok, false, sub + " " + name + " is machine-readable")
        inactive()
      }
    }
  }
  // An explicit port is used as given, whatever the environment says: status finds the console, and a wrong port finds nothing.
  const viaPort = run("status", ["--port=" + port, "--project=" + box.first, "--json"], unused)
  assert.equal(JSON.parse(viaPort.out).ok, true, viaPort.out)
  const spaced = run("status", ["--port", String(port), "--project", box.first, "--json"], unused)
  assert.equal(JSON.parse(spaced.out).ok, true, spaced.out)
  const wrongPort = run("status", ["--port=" + unused, "--project=" + box.first, "--json"])
  assert.equal(JSON.parse(wrongPort.out).ok, false)
  inactive()
  // A valid start activates the selected project once; repeating it keeps the same console identity and starts nothing new.
  const identity = await instanceOf(box, real)
  const started = run("start", ["--project=" + box.first, "--port=" + port, "--json"])
  assert.equal(started.code, 0, started.out)
  assert.equal(JSON.parse(started.out).active, true)
  assert.equal(existsSync(lock), true, "the selected project's runtime is now active")
  const repeated = run("start", ["--project", box.first, "--json"])
  assert.equal(repeated.code, 0, repeated.out)
  assert.equal(await instanceOf(box, real), identity, "the same console, not a new one")
  assert.deepEqual(sessions(), before, "and still exactly one record")
  assert.equal(real.child.exitCode, null)
  // A direct caller that supplies the project as context (no project words) keeps it for stop.
  process.env.OPENCOMMS_CONFIG_DIR = box.config
  process.env.OPENCOMMS_ORCH_API_PORT = String(port)
  const direct = await runRuntimeCommand(["stop", "--json"], box.first)
  assert.equal(direct.code, 0, direct.output)
  assert.equal(JSON.parse(direct.output).state, "stopped")
  assert.equal(await real.exited, 0)
})
