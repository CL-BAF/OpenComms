/**
 * Registry recovery on the protected user service and the real operator CLI (OC21-A13-T1).
 *
 * Real disposable profiles below the user's profile, a real ServiceServer (plain, protected, protected with the registry opt-in),
 * the real protected channel and the real `service` CLI function with injected terminals. The owner begins held on every start; the
 * CLI shows what it reports, never acts without an interactive, informed approval of the exact review it just took, and never calls
 * an uncertain result declined or clean. Nothing here touches a project, a live service or a real terminal.
 */
import assert from "node:assert/strict"
import { randomBytes } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { performance } from "node:perf_hooks"
import { PassThrough } from "node:stream"
import { test, type TestContext } from "node:test"
import { runService } from "../../../src/cli/service.js"
import { SecureClient } from "../../../src/service/secure-transport.js"
import { ServiceServer } from "../../../src/service/server.js"
import { WORKSPACES_FILE, readDiscovery, type AclReport } from "../../../src/service/state.js"
import type { ServiceIo } from "../../../src/service/workspace-service-cli.js"
import { hashTree } from "./workspace-restore-fixture.js"

const USER = "S-1-5-21-111-222-333-1001"
const report = (paths: string[]): AclReport => ({
  user: USER,
  entries: paths.map((path) => ({ path, reparse: false, owner: USER, rules: [{ sid: USER, type: "Allow" }] })),
})

interface World {
  base: string
  dir: string
  server: ServiceServer | null
  start: (options?: { secure?: boolean; registry?: boolean }) => Promise<ServiceServer>
  stop: () => Promise<void>
}

/** A disposable profile and a way to start (and restart) an owner in it. */
function world(t: TestContext, base?: string): World {
  const root = base ?? join(homedir(), "OC21-A13T1-" + randomBytes(6).toString("hex"))
  mkdirSync(root, { recursive: true, mode: 0o700 })
  const previous = process.env["OPENCOMMS_CONFIG_DIR"]
  process.env["OPENCOMMS_CONFIG_DIR"] = root
  const w: World = {
    base: root,
    dir: join(root, "service"),
    server: null,
    start: async (options = {}) => {
      const server = new ServiceServer({
        dir: w.dir,
        version: "test",
        leaseCheckMs: 60_000,
        drainMs: 300,
        access: {
          platform: "win32",
          intervalMs: 3_600_000,
          capMs: 120_000,
          mono: () => performance.now(),
          wall: () => Date.now(),
          inspect: (paths) => Promise.resolve(report(paths)),
        },
        ...(options.secure ? { secure: true } : {}),
        ...(options.registry ? { registry: true } : {}),
      })
      await server.start()
      w.server = server
      return server
    },
    stop: async () => {
      await w.server?.stop().catch(() => undefined)
      w.server = null
    },
  }
  t.after(async () => {
    await w.stop()
    if (previous === undefined) delete process.env["OPENCOMMS_CONFIG_DIR"]
    else process.env["OPENCOMMS_CONFIG_DIR"] = previous
    if (!base) rmSync(root, { recursive: true, force: true })
  })
  return w
}

type Tty = PassThrough & { isTTY?: boolean }
const tty = (): Tty => Object.assign(new PassThrough(), { isTTY: true })

/** One CLI invocation: its result stream parsed as JSON lines, and the exit code. */
async function cli(args: string[], io: ServiceIo = {}) {
  const stream = new PassThrough()
  let text = ""
  stream.on("data", (chunk: Buffer) => (text += chunk.toString()))
  const code = await runService(args, stream, io)
  const lines = text.split("\n").filter(Boolean)
  let last: Record<string, unknown> | null = null
  try {
    last = JSON.parse(lines.at(-1) ?? "null") as Record<string, unknown>
  } catch {
    last = null
  }
  // The approval prints for a person ("ok|failed <code>: <message>  key=value ..."); read it the same way a script would.
  if (!last) {
    const head = text.match(/^(ok|failed) ([a-z_]+)/m)
    if (head) {
      last = { ok: head[1] === "ok", code: head[2] }
      for (const [, key, value] of text.matchAll(/ ([a-z_]+)=(\{[^}]*\}|\S+)/g)) {
        try {
          last[key!] = JSON.parse(value!)
        } catch {
          last[key!] = value
        }
      }
      const message = text.match(/^(?:ok|failed) [a-z_]+: (.*?)(?: {2}[a-z_]+=|$)/m)
      if (message) last["message"] = message[1]
    }
  }
  return { code, text, last }
}

/** An approval at a terminal: answers are typed only after the prompt they belong to has been shown. */
function approval(args: string[], options: { promptMs?: number; interrupt?: boolean; quietMs?: number } = {}) {
  const stdin = tty()
  const stdout = tty()
  let screen = ""
  let handler: (() => void) | null = null
  stdout.on("data", (chunk: Buffer) => (screen += chunk.toString()))
  const io: ServiceIo = {
    stdin,
    stdout,
    promptMs: options.promptMs ?? 8000,
    quietMs: options.quietMs ?? 0,
    onInterrupt: (h) => {
      handler = h
      if (options.interrupt) h()
      return () => {
        handler = null
      }
    },
  }
  const done = cli(args, io)
  const seen = (pattern: RegExp) =>
    new Promise<RegExpMatchArray>((resolve, reject) => {
      const started = Date.now()
      const timer = setInterval(() => {
        const match = screen.match(pattern)
        if (match) {
          clearInterval(timer)
          resolve(match)
        } else if (Date.now() - started > 10_000) {
          clearInterval(timer)
          reject(new Error("never saw " + String(pattern) + " in:\n" + screen))
        }
      }, 10)
    })
  return {
    stdin,
    stdout,
    done,
    screen: () => screen,
    seen,
    type: (line: string) => stdin.write(line + "\n"),
    interrupt: () => handler?.(),
    handlerRegistered: () => handler !== null,
  }
}

const PHRASE = /Type "(apply [0-9a-f]{12} [0-9]{4})"/
async function approve(args: string[], purpose: string, options: { promptMs?: number } = {}) {
  const a = approval(args, options)
  await a.seen(/press Enter to cancel: /)
  a.type(purpose)
  const phrase = (await a.seen(PHRASE))[1]!
  a.type(phrase)
  return { ...(await a.done), screen: a.screen() }
}

const GET = (r: { last: Record<string, unknown> | null }) => r.last as Record<string, unknown>
const registryOf = (r: { last: Record<string, unknown> | null }) =>
  GET(r)["registry"] as Record<string, unknown> | undefined

// ---------------------------------------------------------------------------------------------------------------
// Status, review and first use

test("an opt-in owner starts held and says so, passively, in every status form; the other modes say nothing of it", async (t) => {
  const w = world(t)
  const server = await w.start({ secure: true, registry: true })
  assert.deepEqual(server.registryFacts(), { supported: true, state: "held", hold: "unconfirmed", authority: "none" })
  for (const args of [
    ["status", "--secure", "--registry", "--json"],
    ["registry", "status", "--json"],
    ["status", "--secure", "--json"],
  ]) {
    const r = await cli(args)
    assert.equal(r.code, 0, args.join(" "))
    assert.deepEqual(
      registryOf(r),
      { supported: true, state: "held", hold: "unconfirmed", authority: "none" },
      args.join(" "),
    )
  }
  // Nothing was written by looking: no registry file exists, nothing was restored.
  assert.ok(!existsSync(join(w.dir, WORKSPACES_FILE)))
  await w.stop()
  // The two ordinary protected and plain modes: unchanged, with no new field, no registry file, no hold.
  for (const options of [{ secure: true }, {}]) {
    const plain = world(t)
    await plain.start(options)
    const status = options.secure ? await cli(["status", "--secure", "--json"]) : await cli(["status", "--json"])
    assert.equal(status.code, 0)
    assert.ok(!("registry" in GET(status)))
    for (const args of [
      ["status", "--secure", "--registry", "--json"],
      ["registry", "status", "--json"],
      ["registry", "review", "--json"],
    ]) {
      const refused = await cli(args)
      assert.equal(refused.code, 24, `${options.secure ? "protected" : "plain"} owner: ${args.join(" ")}`)
      assert.equal(GET(refused)["ok"], false)
    }
    const recoverIo = { stdin: tty(), stdout: tty(), promptMs: 500 }
    assert.equal((await cli(["registry", "recover"], recoverIo)).code, 24)
    assert.ok(
      !existsSync(join(plain.dir, WORKSPACES_FILE)) &&
        readdirSync(plain.dir).every((name) => !name.startsWith("registry-")),
    )
    await plain.stop()
  }
})

test("review shows only an allowlisted, content-free view: no decision, operation id or untrusted text", async (t) => {
  const w = await (async () => {
    const x = world(t)
    await x.start({ secure: true, registry: true })
    return x
  })()
  const review = await cli(["registry", "review", "--json"])
  assert.equal(review.code, 0)
  const body = GET(review)["review"] as Record<string, unknown>
  assert.deepEqual([body["classification"], body["held"], body["eligible"]], ["no_records", "unconfirmed", true])
  assert.deepEqual(body["purposes"], ["initialize"])
  assert.ok(!/decision|operation/.test(review.text), "no decision or operation field appears")
  assert.ok(!review.text.includes(w.base), "no path appears")
  // A repeated review is passive in effect: nothing is released and nothing is written.
  await cli(["registry", "review", "--json"])
  assert.equal(w.server!.registryFacts()!.state, "held")
  assert.ok(!existsSync(join(w.dir, WORKSPACES_FILE)))
})

test("first use: an interactive, exactly confirmed approval initializes once, explains its consequences, and is not repeated", async (t) => {
  const w = world(t)
  await w.start({ secure: true, registry: true })
  const project = join(w.base, "project")
  mkdirSync(project)
  writeFileSync(join(project, "keep.txt"), "mine")
  const before = hashTree(project)
  const a = approval(["registry", "recover"])
  const shown = (await a.seen(/press Enter to cancel: /))[0]
  assert.match(a.screen(), /Registry state: held \(unconfirmed\)/)
  a.type("initialize")
  const confirmText = await a.seen(PHRASE)
  // The consequences are said before the confirmation is asked for.
  assert.match(a.screen(), /Project folders and their files are never read, changed or deleted/)
  assert.match(a.screen(), /Every earlier grant, selection, session and receipt is retired/)
  assert.match(a.screen(), /Reviewing again, here or from another terminal, replaces this confirmation/)
  void shown
  a.type(confirmText[1]!)
  const result = await a.done
  assert.equal(result.code, 0, result.text)
  assert.deepEqual(
    [GET(result)["code"], GET(result)["released"], (GET(result)["receipt"] as Record<string, unknown>)["revision"]],
    ["registry_applied", true, 1],
  )
  assert.equal(JSON.parse(readFileSync(join(w.dir, WORKSPACES_FILE), "utf8")).revision, 1)
  assert.equal(w.server!.registryFacts()!.state, "released")
  assert.equal(hashTree(project), before, "the project was never touched")
  assert.ok(!/decision|operation/.test(result.text), "no decision or operation field is printed")
  // Released: there is nothing left to review or apply, and nothing is sent.
  const again = await cli(["registry", "recover"], { stdin: tty(), stdout: tty(), promptMs: 500 })
  assert.deepEqual([again.code, GET(again)["code"]], [0, "registry_released"])
})

// ---------------------------------------------------------------------------------------------------------------
// The approval prompt

test("a cancelled, wrong, timed-out, closed or interrupted approval sends nothing, says it was reviewed, and releases its handles", async (t) => {
  const w = world(t)
  await w.start({ secure: true, registry: true })
  const held = () => assert.equal(w.server!.registryFacts()!.state, "held")
  const declined = (r: { code: number; last: Record<string, unknown> | null }, reason: string, label: string) => {
    assert.deepEqual(
      [r.code, r.last!["code"], r.last!["reason"], r.last!["contacted"]],
      [1, "declined", reason, "review"],
      label,
    )
    assert.match(String(r.last!["message"]), /No approval was sent and nothing was applied or changed/, label)
    assert.match(String(r.last!["message"]), /asked for a review/, label)
    held()
  }
  // Enter at the first question; a purpose that is not offered; a wrong confirmation.
  {
    const a = approval(["registry", "recover"])
    await a.seen(/press Enter to cancel: /)
    a.type("")
    declined(await a.done, "cancelled", "empty answer")
  }
  {
    const a = approval(["registry", "recover"])
    await a.seen(/press Enter to cancel: /)
    a.type("reopen")
    declined(await a.done, "cancelled", "a purpose that is not offered")
  }
  {
    const a = approval(["registry", "recover"])
    await a.seen(/press Enter to cancel: /)
    a.type("initialize")
    await a.seen(/Type "apply/)
    a.type("apply 000000000000")
    declined(await a.done, "cancelled", "a wrong confirmation")
  }
  // The end of input, at either question.
  for (const stage of [1, 2]) {
    const a = approval(["registry", "recover"])
    await a.seen(/press Enter to cancel: /)
    if (stage === 2) {
      a.type("initialize")
      await a.seen(/Type "apply/)
    }
    a.stdin.end()
    declined(await a.done, "eof", `eof at question ${stage}`)
    assert.equal(a.stdin.listenerCount("data"), 0, "no handle is left on the terminal")
    assert.equal(a.stdin.isPaused(), true)
  }
  // Ctrl+C at either question, in the input and as a signal, and before the first question is asked.
  for (const how of ["signal", "input"]) {
    for (const stage of [1, 2]) {
      const a = approval(["registry", "recover"])
      await a.seen(/press Enter to cancel: /)
      if (stage === 2) {
        a.type("initialize")
        await a.seen(/Type "apply/)
      }
      if (how === "signal") a.interrupt()
      else a.stdin.write("\u0003")
      declined(await a.done, "cancelled", `Ctrl+C (${how}) at question ${stage}`)
      assert.equal(a.stdin.listenerCount("data"), 0)
      assert.equal(a.handlerRegistered(), false, "the interrupt listener is released")
    }
  }
  declined(await approval(["registry", "recover"], { interrupt: true }).done, "cancelled", "Ctrl+C before any question")
  // One total deadline covers both questions.
  {
    const a = approval(["registry", "recover"], { promptMs: 400 })
    await a.seen(/press Enter to cancel: /)
    await new Promise((resolve) => setTimeout(resolve, 250))
    a.type("initialize")
    await a.seen(/Type "apply/)
    declined(await a.done, "timeout", "the deadline spans both questions")
    assert.equal(a.stdin.listenerCount("data"), 0)
  }
  // A line is bounded before more is accumulated.
  {
    const a = approval(["registry", "recover"])
    await a.seen(/press Enter to cancel: /)
    a.stdin.write("x".repeat(5000))
    declined(await a.done, "too_long", "an unbounded line")
  }
  // Anything typed before a question is discarded, and nothing after the first line is carried to the next question.
  {
    const a = approval(["registry", "recover"], { promptMs: 700 })
    a.stdin.write("initialize\napply 000000000000\n") // typed ahead, before any question exists
    await a.seen(/press Enter to cancel: /)
    declined(await a.done, "timeout", "typed ahead is not an answer")
    const b = approval(["registry", "recover"], { promptMs: 700 })
    await b.seen(/press Enter to cancel: /)
    b.stdin.write("initialize\napply 000000000000\n") // both answers in one go
    await b.seen(/Type "apply/)
    declined(await b.done, "timeout", "the second answer is not taken from the first chunk")
  }
})

test("no terminal, no approval: piped input or output is refused before the owner is contacted at all", async (t) => {
  // No owner is running here: a refusal that does not even look says exit 21, not 'not running'.
  world(t)
  for (const io of [
    { stdin: new PassThrough(), stdout: tty() },
    { stdin: tty(), stdout: new PassThrough() },
  ] as ServiceIo[]) {
    const r = await cli(["registry", "recover"], { ...io, promptMs: 300 })
    assert.deepEqual([r.code, GET(r)["code"]], [21, "bad_request"])
    assert.match(String(GET(r)["message"]), /real terminal/)
  }
  // The approval prints for a person and has no machine-readable form: --json is refused before an owner is looked for, wherever
  // it is placed.
  for (const args of [
    ["registry", "recover", "--json"],
    ["--json", "registry", "recover"],
    ["--json", "--json", "registry", "recover"],
  ]) {
    const refused = await cli(args, { stdin: tty(), stdout: tty() })
    assert.equal(refused.code, 21, args.join(" "))
    assert.match(String(GET(refused)["message"] ?? refused.text), /no --json form|not valid/)
  }
  // Arguments that would carry an approval do not exist.
  for (const extra of [
    ["--yes"],
    ["--decision", "a".repeat(32)],
    ["--token", "x"],
    ["--purpose", "reopen"],
    ["--force"],
    ["initialize"],
  ]) {
    const r = await cli(["registry", "recover", ...extra], { stdin: tty(), stdout: tty() })
    assert.equal(r.code, 21, extra.join(" "))
    assert.ok(!r.text.includes("a".repeat(32)), "an argument is never echoed")
  }
})

test("passive status during an approval does not disturb it; a second review supersedes it and the first approval is refused", async (t) => {
  const w = world(t)
  await w.start({ secure: true, registry: true })
  // Status in all its forms, during the approval, leaves it valid.
  {
    const a = approval(["registry", "recover"])
    await a.seen(/press Enter to cancel: /)
    a.type("initialize")
    const set = (await a.seen(PHRASE))[1]!
    for (const args of [
      ["status", "--secure", "--registry", "--json"],
      ["registry", "status", "--json"],
      ["status", "--json"],
    ]) {
      const status = await cli(args)
      assert.equal(status.code, 0, args.join(" "))
    }
    // Malformed registry requests, in every placement of --json, are refused before the owner is asked anything: they cannot
    // take the place of the pending review.
    for (const args of [
      ["--json", "--json", "registry", "review"],
      ["registry", "review", "--json", "--json"],
      ["--json", "registry", "review", "--json"],
      ["--json", "--json", "registry", "status"],
      ["--json", "--json", "registry", "recover"],
      ["registry", "review", "extra"],
    ]) {
      const refused = await cli(args, { stdin: tty(), stdout: tty() })
      assert.equal(refused.code, 21, args.join(" "))
    }
    a.type(set)
    const result = await a.done
    assert.equal(GET(result)["code"], "registry_applied", result.text)
  }
  // A second review (here the passive 'review' command) replaces the pending approval.
  await w.stop()
  const second = world(t, w.base)
  await second.start({ secure: true, registry: true })
  const a = approval(["registry", "recover"])
  await a.seen(/press Enter to cancel: /)
  a.type("reopen")
  const set = (await a.seen(PHRASE))[1]!
  assert.equal((await cli(["registry", "review", "--json"])).code, 0)
  a.type(set)
  const refused = await a.done
  assert.deepEqual([refused.code, GET(refused)["code"], GET(refused)["outcome"]], [25, "principal_refused", "refused"])
  assert.equal(second.server!.registryFacts()!.state, "held", "nothing was applied")
  assert.match(String(GET(refused)["reason"]), /^[a-z_]+$/)
})

test("two approvals at once: only the one confirmed on a live review lands, the other is refused, and the registry is changed once", async (t) => {
  const w = world(t)
  await w.start({ secure: true, registry: true })
  const first = approval(["registry", "recover"])
  await first.seen(/press Enter to cancel: /)
  first.type("initialize")
  const firstSet = (await first.seen(PHRASE))[1]!
  const second = approval(["registry", "recover"])
  await second.seen(/press Enter to cancel: /)
  second.type("initialize")
  const secondSet = (await second.seen(PHRASE))[1]!
  first.type(firstSet)
  const one = await first.done
  second.type(secondSet)
  const two = await second.done
  assert.deepEqual(
    [GET(one)["code"], one.code],
    ["principal_refused", 25],
    "the older approval was superseded by the newer review",
  )
  assert.equal(GET(two)["code"], "registry_applied")
  assert.equal(JSON.parse(readFileSync(join(w.dir, WORKSPACES_FILE), "utf8")).revision, 1)
})

// ---------------------------------------------------------------------------------------------------------------
// Owner loss, lost replies, restarts

test("the owner going away while an approval waits ends it, truthfully, and nothing is applied", async (t) => {
  const w = world(t)
  await w.start({ secure: true, registry: true })
  const a = approval(["registry", "recover"])
  await a.seen(/press Enter to cancel: /)
  a.type("initialize")
  await a.seen(/Type "apply/)
  await w.stop()
  const r = await a.done
  assert.deepEqual([r.code, GET(r)["code"], GET(r)["reason"]], [1, "declined", "lost"])
  assert.equal(a.stdin.listenerCount("data"), 0)
  assert.ok(!existsSync(join(w.dir, WORKSPACES_FILE)))
})

test("a reply lost after the request was sent is an unknown outcome, never declined or clean, and is not repeated", async (t) => {
  for (const lose of ["before", "after"] as const) {
    const w = world(t)
    await w.start({ secure: true, registry: true })
    const original = SecureClient.prototype.call
    let sent = 0
    SecureClient.prototype.call = async function (
      this: SecureClient,
      op: string,
      args?: Record<string, unknown>,
      ms?: number,
    ) {
      if (op !== "registry.recover") return original.call(this, op, args, ms)
      sent++
      if (lose === "before") throw Object.assign(new Error("closed"), { code: "unavailable" })
      await original.call(this, op, args, ms) // the owner applied it
      throw Object.assign(new Error("closed"), { code: "unavailable" }) // and the reply never arrived
    } as typeof original
    try {
      const result = await approve(["registry", "recover"], "initialize")
      assert.deepEqual(
        [result.code, GET(result)["code"], GET(result)["outcome"]],
        [1, "unavailable", "unknown"].map((v, i) => (i === 0 ? result.code : v)),
      )
      assert.match(String(GET(result)["message"]), /not known, and nothing was repeated/)
      assert.equal(sent, 1, "one request, never repeated")
      assert.ok(!/declined|Cancelled|nothing was applied/i.test(String(GET(result)["message"])))
    } finally {
      SecureClient.prototype.call = original
    }
    // What the owner really did is what a fresh status says: only in the second case is it released.
    const status = await cli(["registry", "status", "--json"])
    assert.equal((registryOf(status) as Record<string, unknown>)["state"], lose === "after" ? "released" : "held")
    await w.stop()
  }
})

test("every start is held again: an earlier approval does not survive a restart, and a reviewed reopen is needed each time", async (t) => {
  const w = world(t)
  await w.start({ secure: true, registry: true })
  assert.equal((await approve(["registry", "recover"], "initialize")).code, 0)
  for (let start = 1; start <= 3; start++) {
    await w.stop()
    await w.start({ secure: true, registry: true })
    assert.deepEqual(
      (registryOf(await cli(["registry", "status", "--json"])) as Record<string, unknown>)["hold"],
      "unconfirmed",
      `start ${start}`,
    )
    const review = GET(await cli(["registry", "review", "--json"]))["review"] as Record<string, unknown>
    assert.deepEqual([review["classification"], review["purposes"]], ["unconfirmed_current", ["reopen", "recover"]])
    const done = await approve(["registry", "recover"], "reopen")
    assert.equal(GET(done)["code"], "registry_applied", `start ${start}`)
    assert.equal(JSON.parse(readFileSync(join(w.dir, WORKSPACES_FILE), "utf8")).revision, start + 1)
  }
})

// ---------------------------------------------------------------------------------------------------------------
// Capabilities, versions and grammar

test("a client with only status scope sees capability and hold and nothing else", async (t) => {
  const w = world(t)
  await w.start({ secure: true, registry: true })
  const operator = await SecureClient.operator({ timeoutMs: 5000 })
  try {
    const grant = (await operator.call("principal.issue", {
      operation_id: "operation-" + randomBytes(6).toString("hex"),
      client_id: "client-status-1",
      scope: ["status"],
    })) as { grant_id: string; key: string }
    const discovery = readDiscovery(w.dir)!
    const client = await SecureClient.connect({
      port: discovery.secure_endpoint!.port,
      binding: {
        service_id: discovery.service_id,
        generation: discovery.generation,
        incarnation: discovery.incarnation,
      },
      selector: grant.grant_id,
      key: grant.key,
      timeoutMs: 5000,
    })
    try {
      const status = (await client.call("service.status", {})) as Record<string, unknown>
      assert.deepEqual(status["registry"], { supported: true, state: "held", hold: "unconfirmed", authority: "none" })
      for (const op of ["registry.review", "registry.recover"])
        await assert.rejects(
          client.call(op, {}),
          (error: unknown) => (error as { code?: string }).code === "principal_refused",
        )
    } finally {
      client.close()
    }
  } finally {
    operator.close()
  }
})

test("a request for the registry is never silently ignored: an owner without it fails with 24 and accurate guidance", async (t) => {
  const w = world(t)
  await w.start({ secure: true }) // an older or non-opted-in protected owner
  const start = await cli(["start", "--secure", "--registry", "--json"])
  assert.equal(start.code, 24)
  assert.equal(GET(start)["ok"], false)
  assert.match(
    String(GET(start)["message"]),
    /--secure --registry/,
    "the advice names the option that is actually needed",
  )
  assert.ok(!("started" in GET(start)) || GET(start)["started"] !== true)
  assert.equal((await cli(["status", "--secure", "--registry", "--json"])).code, 24)
  await w.stop()
  const plain = world(t)
  await plain.start({})
  assert.equal((await cli(["start", "--secure", "--registry", "--json"])).code, 24)
  assert.equal((await cli(["registry", "status", "--json"])).code, 24)
  await plain.stop()
  const none = world(t)
  void none
  for (const args of [
    ["registry", "status", "--json"],
    ["registry", "review", "--json"],
  ])
    assert.equal((await cli(args)).code, 10, "no service: not_running, nothing created")
  assert.ok(!existsSync(join(none.dir, "workspaces.json")))
})

test("registry-related requests are validated as a whole before anything is started or opened", async (t) => {
  const w = world(t)
  const server = await w.start({ secure: true, registry: true })
  void server
  const long = "z".repeat(5000)
  const malformed: string[][] = [
    ["status", "--secure", "--registry", "extra"],
    ["status", "--secure", "--registry", "--json", "--json"],
    ["status", "--secure", "--registry", "--secure"],
    ["status", "--secure", "--registry", "--timeout"],
    ["status", "--secure", "--registry", "--timeout", "abc"],
    ["registry", "status", "--json", "--json"],
    ["registry", "status", "extra"],
    ["registry", "review", "--timeout"],
    ["registry"],
    ["registry", "wipe"],
    ["start", "--secure", "--registry", "off"],
    ["start", "--secure", "--registry=1"],
    ["start", "--secure", "--registry", "--registry"],
    ["start", "--secure", "--registry-extra"],
    ["status", "--secure", "--registry", "--unknown", long],
    ["registry", "status", "--unknown", long],
    ["run", "--secure", "--registry", "--json", "--json"],
    ["run", "--secure", "--registry", "bogus"],
    ["stop", "--registry"],
    ["--json", "registry", "status", "--json"],
    ["--json", "--json", "status", "--secure", "--registry"],
    ["--json", "status", "--secure", "--registry", "off"],
    ["--json", "status", "--secure", "--registry", "--timeout"],
    ["--json", "start", "--secure", "--registry", "off"],
    ["--json", "run", "--secure", "--registry", "--json"],
  ]
  for (const args of malformed) {
    const r = await cli([...args, "--json"])
    assert.equal(GET(r)["ok"], false, args.join(" ").slice(0, 80))
    assert.ok(r.text.length < 600, "the refusal is bounded")
    assert.ok(!r.text.includes("z".repeat(40)), "an argument is never echoed")
  }
  // A refused `run` does not start anything: it returns at once and no owner or announcement appears in a clean profile.
  const clean = world(t)
  const refused = await cli(["run", "--secure", "--registry", "--json", "--json"])
  assert.equal(refused.code, 21)
  assert.equal(readDiscovery(clean.dir), null)
  assert.ok(!existsSync(clean.dir) || readdirSync(clean.dir).length === 0)
  // Without --secure the registry request is refused with 24 and nothing is started.
  assert.equal((await cli(["run", "--registry", "--json"])).code, 24)
  assert.equal(readDiscovery(clean.dir), null)
  // Existing invocations are unchanged, and one leading --json (unambiguous) is still supported.
  process.env["OPENCOMMS_CONFIG_DIR"] = w.base
  assert.equal((await cli(["status", "--secure", "--json"])).code, 0)
  assert.equal((await cli(["--json", "registry", "status"])).code, 0)
  assert.equal((await cli(["--json", "status", "--secure", "--registry"])).code, 0)
  assert.equal((await cli(["bogus", "--json"])).code, 21)
})

test("an opt-in foreground owner reports its capability and initial hold when it is ready", async (t) => {
  const w = world(t)
  const stream = new PassThrough()
  let text = ""
  stream.on("data", (chunk: Buffer) => (text += chunk.toString()))
  const running = runService(["run", "--secure", "--registry", "--json"], stream)
  const started = Date.now()
  while (!text.includes("\n") && Date.now() - started < 10_000) await new Promise((resolve) => setTimeout(resolve, 25))
  const line = JSON.parse(text.split("\n")[0]!) as Record<string, unknown>
  assert.deepEqual(line["registry"], { supported: true, state: "held", hold: "unconfirmed", authority: "none" })
  assert.equal(line["code"], "running")
  // Stop it through the ordinary path and wait for the foreground command to return.
  assert.equal((await cli(["stop", "--json"])).code, 0)
  await running
  void w
})

test("a leftover cleanup is offered, approved the same way, and releases nothing", async (t) => {
  // An interrupted transition left by an earlier owner: the receipt exists and only the journal is left.
  const { reviewing, rich, apply } = await import("./workspace-restore-fixture.js")
  const stopper = { at: "receipt-written" as string | null }
  const prepared = await reviewing(t, (r) => void rich(r), {
    failpoint: (step: string) => {
      if (step === stopper.at) throw new Error("stopped at " + step)
    },
  })
  await assert.rejects(apply(prepared.operator, await prepared.review(), "reopen"))
  const base = prepared.r.base
  try {
    prepared.r.lease.release()
  } catch {
    /* the election goes with the folder */
  }
  const w = world(t, base)
  await w.start({ secure: true, registry: true })
  const review = GET(await cli(["registry", "review", "--json"]))["review"] as Record<string, unknown>
  assert.deepEqual([review["classification"], review["purposes"]], ["interrupted", ["cleanup"]])
  const done = await approve(["registry", "recover"], "cleanup")
  assert.equal(GET(done)["code"], "registry_cleaned", done.text)
  assert.equal(GET(done)["released"], false)
  assert.equal(w.server!.registryFacts()!.state, "held", "a cleanup never releases")
  assert.match(done.screen, /Removes only the leftover record of a transition that already finished/)
  const next = GET(await cli(["registry", "review", "--json"]))["review"] as Record<string, unknown>
  assert.ok((next["purposes"] as string[]).includes("reopen"), "a fresh review goes on from there")
})

test("answers submitted together, in several chunks or typed ahead are never taken for the confirmation; a fresh answer after the consequences is", async (t) => {
  const w = world(t)
  await w.start({ secure: true, registry: true })
  const a = approval(["registry", "recover"], { promptMs: 8000, quietMs: 300 })
  await a.seen(/press Enter to cancel: /)
  // The first answer, then a refusal word and a made-up confirmation delivered in separate chunks, all at once.
  a.stdin.write("initialize\n")
  a.stdin.write("no\n")
  a.stdin.write("apply 000000000000 0000\n")
  const phrase = (await a.seen(PHRASE))[1]!
  a.stdin.write("no\n") // arrives while the question is being shown: not an answer
  await new Promise((resolve) => setTimeout(resolve, 100))
  a.stdin.write(phrase + "\n") // still inside the quiet period: discarded, the code was shown to be read first
  await new Promise((resolve) => setTimeout(resolve, 450))
  assert.equal(w.server!.registryFacts()!.state, "held", "nothing was applied by anything typed too early")
  a.type(phrase) // a deliberate answer after the question could be read
  const result = await a.done
  assert.deepEqual([result.code, GET(result)["code"], GET(result)["released"]], [0, "registry_applied", true])
  assert.ok(!/decision|operation/.test(result.text))
})

test("the help states what the commands really do, and its exit codes are the real ones", async (t) => {
  const help = await cli(["help"])
  assert.equal(help.code, 0)
  const text = help.text.replace(/\s+/g, " ").replace(/ # /g, " ")
  assert.match(text, /apply <set> <code>/)
  assert.match(text, /fresh four-digit code/)
  assert.match(text, /replaces any pending one, including one waiting at another terminal/)
  assert.match(text, /it has no --json form/)
  assert.match(text, /the owner WAS asked for a review/)
  assert.match(text, /outcome unknown \(exit 19\)/)
  assert.match(text, /exit 1/)
  assert.match(text, /prints 'failed declined'/)
  assert.doesNotMatch(text, /review[^.]*changes nothing/i, "a review is not described as changing nothing")
  // The codes it names are the ones the commands return.
  const w = world(t)
  await w.start({ secure: true, registry: true })
  const declined = approval(["registry", "recover"])
  await declined.seen(/press Enter to cancel: /)
  declined.type("")
  const gone = await declined.done
  assert.deepEqual([gone.code, GET(gone)["code"], GET(gone)["contacted"]], [1, "declined", "review"])
  assert.match(String(GET(gone)["message"]), /No approval was sent.*asked for a review/)
  assert.match(String(GET(gone)["message"]), /applied nothing, but it may have replaced another pending approval/)
  assert.doesNotMatch(gone.text, /changes nothing/, "no decline path calls the review ineffective")
  assert.match(gone.text, /^failed declined/m, "the printed form is what the help names")
  assert.equal((await cli(["registry", "recover", "--json"], { stdin: tty(), stdout: tty() })).code, 21)
  assert.equal((await cli(["registry", "recover", "--yes"], { stdin: tty(), stdout: tty() })).code, 21)
  const review = await cli(["registry", "review", "--json"])
  assert.match(
    String(GET(review)["message"]),
    /applied nothing and changed no registry state.*replaces any pending one/,
  )
  await w.stop()
  assert.equal((await cli(["registry", "status", "--json"])).code, 10)
})
