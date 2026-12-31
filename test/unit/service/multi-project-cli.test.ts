/**
 * The projects CLI through the REAL entry point (OC21-A36 S1B): `node main.js service ...` as a child process, in both roles.
 *
 * A. The child starts, reports, repeats and stops its OWN private service on a brand new disposable profile, with the REAL folder
 *    access inspection (nothing stubbed there). The service is ended only by `service stop` (a graceful, authenticated stop of the
 *    exact instance), never by a process id, and never an unproven detached process.
 * B. An in process protected service (the S1 fixture: a stubbed folder ACL report and stubbed clocks, said so there, plus the
 *    projectInspect counter) with the CLI child as the CLIENT of list and observe, so every read of a project can be counted.
 *
 * Every profile is a brand new exclusive folder with its teardown owned from the first moment, an owned loopback only, and no
 * destination at all except an owned ephemeral listener whose request count is asserted in the test. The service starts no runtime.
 */
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { createHash } from "node:crypto"
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs"
import { join, relative } from "node:path"
import { performance } from "node:perf_hooks"
import { fileURLToPath } from "node:url"
import { test, type TestContext } from "node:test"
import { SecureClient } from "../../../src/service/secure-transport.js"
import { readDiscovery } from "../../../src/service/state.js"
import { FakeProvider } from "../runtime/fake-provider.js"
import { op, profile, ready } from "./multi-project-fixture.js"

const MAIN = fileURLToPath(new URL("../../../src/cli/main.js", import.meta.url))

interface Ran {
  code: number | null
  out: string
  err: string
}
/** The real CLI as a child with this profile. A hard bound, and only THIS handle is ever ended, only if it is still running. */
function cli(base: string, args: string[], ms = 60_000): Promise<Ran> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [MAIN, ...args], {
      env: { ...process.env, OPENCOMMS_CONFIG_DIR: base },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    })
    let out = ""
    let err = ""
    child.stdout.on("data", (chunk: Buffer) => (out += chunk.toString()))
    child.stderr.on("data", (chunk: Buffer) => (err += chunk.toString()))
    const timer = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) child.kill()
      reject(new Error("The CLI child did not finish within its bound."))
    }, ms)
    child.once("error", (error) => {
      clearTimeout(timer)
      reject(error)
    })
    // "close" comes after stdout and stderr have been drained and closed, so nothing printed last can be missed.
    child.once("close", (code) => {
      clearTimeout(timer)
      resolve({ code, out, err })
    })
  })
}
const last = (ran: Ran) => JSON.parse(ran.out.trim().split("\n").at(-1) ?? "null") as Record<string, any>
/** Like last, but a missing or malformed reply is null and never proof of anything. */
const parseLast = (ran: Ran): Record<string, any> | null => {
  try {
    const value = JSON.parse(ran.out.trim().split("\n").at(-1) ?? "null") as unknown
    return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, any>) : null
  } catch {
    return null
  }
}

/** Every file under a folder (relative name and bytes), optionally leaving names out, as one digest and a sorted list. */
function digest(dir: string, skip: string[] = []): { hash: string; files: string[] } {
  const files: string[] = []
  const hash = createHash("sha256")
  const walk = (path: string) => {
    for (const name of readdirSync(path).sort()) {
      const full = join(path, name)
      const rel = relative(dir, full).replace(/\\/g, "/")
      if (skip.includes(rel)) continue
      if (statSync(full).isDirectory()) {
        files.push(rel + "/")
        hash.update("d:" + rel)
        walk(full)
      } else {
        files.push(rel)
        hash.update("f:" + rel + ":" + readFileSync(full).toString("base64"))
      }
    }
  }
  if (existsSync(dir)) walk(dir)
  return { hash: hash.digest("hex"), files }
}

const SERVICE_KEYS = ["generation", "incarnation", "service_id"]
const START_KEYS = ["agents", "code", "ok", "projects", "registry", "secure", "service", "started", "will_not"]

// ---------------------------------------------------------------------------------------------------------------------------
// A. The CLI starts, reports, repeats and stops its OWN private service

/**
 * A real service started by `service start`, with a graceful, authenticated `service stop` owned by the profile's teardown. The stop
 * is never answered with a process id, and a failed or timed out status is NOT proof that nothing is running: it is a failure.
 * Settled means a stop that reported success or a stop that found nothing running, AND then no announced owner and a status that
 * says not_running, all inside a bound.
 */
async function ownService(t: TestContext) {
  const { base, onClose } = profile(t)
  const stop = async () => {
    const stopped = await cli(base, ["service", "stop", "--json", "--timeout", "30000"])
    const out = parseLast(stopped)
    if (!(out?.["ok"] === true || out?.["code"] === "not_running"))
      throw new Error(`The private service did not stop gracefully (exit ${stopped.code}, ${String(out?.["code"])}).`)
    const until = performance.now() + 20_000
    for (;;) {
      const status = await cli(base, ["service", "status", "--json"])
      const said = parseLast(status)
      if (status.code === 10 && said?.["code"] === "not_running" && readDiscovery(join(base, "service")) === null)
        return
      if (performance.now() > until)
        throw new Error(
          `The private service was not shown to be gone (exit ${status.code}, ${String(said?.["code"])}).`,
        )
      await new Promise((resolve) => setTimeout(resolve, 200))
    }
  }
  onClose(stop)
  return { base, stop }
}

test("start: --projects starts its own private service held, status and a repeat start report it, and nothing extra is printed", async (t) => {
  const { base } = await ownService(t)
  const started = await cli(base, [
    "service",
    "start",
    "--secure",
    "--registry",
    "--agents",
    "--projects",
    "--json",
    "--timeout",
    "40000",
  ])
  const out = last(started)
  assert.equal(started.code, 0, started.out + started.err)
  assert.deepEqual(Object.keys(out).sort(), START_KEYS)
  assert.deepEqual([out["ok"], out["code"], out["started"], out["secure"]], [true, "running", true, true])
  assert.deepEqual(Object.keys(out["service"]).sort(), SERVICE_KEYS)
  assert.deepEqual(out["projects"], {
    supported: true,
    mode: "passive",
    state: "held",
    hold: out["projects"].hold,
    actions: ["list", "observe"],
  })
  assert.equal(out["projects"].state, "held", "a new owner begins held")
  assert.ok(Array.isArray(out["will_not"]) && out["will_not"].length >= 4)
  assert.deepEqual(Object.keys(out["registry"]).sort(), ["authority", "hold", "state", "supported"])
  assert.deepEqual(Object.keys(out["agents"]).sort(), ["hold", "state", "supported"])
  // Status states the same capability and nothing else, and says what the service will not do.
  const status = last(
    await cli(base, ["service", "status", "--secure", "--registry", "--agents", "--projects", "--json"]),
  )
  assert.deepEqual([status["ok"], status["projects"].mode, status["projects"].state], [true, "passive", "held"])
  assert.deepEqual(status["service_id"], out["service"].service_id)
  assert.deepEqual(status["incarnation"], out["service"].incarnation)
  assert.deepEqual(status["will_not"], out["will_not"])
  // A repeat start is the same service, not started again, and reports the same agreed facts.
  const again = last(
    await cli(base, ["service", "start", "--secure", "--registry", "--agents", "--projects", "--json"]),
  )
  assert.deepEqual([again["ok"], again["code"], again["started"]], [true, "already_running", false])
  assert.equal(again["service"].incarnation, out["service"].incarnation)
  assert.deepEqual(Object.keys(again["service"]).sort(), SERVICE_KEYS)
  // Held means held: the directory is refused with its own typed reason, not reported as supported or as nothing.
  const list = await cli(base, ["service", "projects", "list", "--json"])
  const refusal = last(list)
  assert.deepEqual([refusal["ok"], refusal["code"], refusal["reason"]], [false, "unavailable", "held"])
  assert.equal(list.code, 19)
  assert.equal(JSON.stringify(refusal).includes("view"), false)
})

test("start: an opted out or older owner is never replaced, stopped or asked for more, and the refusal is a fixed sentence", async (t) => {
  const { base, stop } = await ownService(t)
  // A plain owner (no secure channel at all) and then a protected one without the project option.
  const plain = last(await cli(base, ["service", "start", "--json", "--timeout", "40000"]))
  assert.equal(plain["ok"], true)
  const incarnation = plain["service"].incarnation
  const refused = await cli(base, ["service", "start", "--secure", "--registry", "--agents", "--projects", "--json"])
  const out = last(refused)
  assert.deepEqual([out["ok"], out["code"]], [false, "secure_unavailable"])
  assert.equal(refused.code, 24)
  const still = last(await cli(base, ["service", "status", "--json"]))
  assert.equal(still["service"].incarnation, incarnation, "the running service was replaced")
  await stop()
  // A protected owner started WITHOUT --projects: asked for it, it is not replaced and nothing is claimed.
  const opted = last(
    await cli(base, ["service", "start", "--secure", "--registry", "--agents", "--json", "--timeout", "40000"]),
  )
  assert.equal(opted["ok"], true, JSON.stringify(opted))
  assert.equal(opted["projects"], undefined)
  const without = await cli(base, ["service", "start", "--secure", "--registry", "--agents", "--projects", "--json"])
  const no = last(without)
  assert.deepEqual([no["ok"], no["code"]], [false, "secure_unavailable"])
  assert.match(String(no["message"]), /stop it and start it with --secure --registry --agents --projects/)
  const statusNo = await cli(base, ["service", "status", "--secure", "--registry", "--agents", "--projects", "--json"])
  assert.equal(last(statusNo)["code"], "secure_unavailable")
  const plainStatus = last(await cli(base, ["service", "status", "--secure", "--registry", "--agents", "--json"]))
  assert.equal(plainStatus["incarnation"], opted["service"].incarnation, "the owner was replaced by a projects request")
  assert.equal(plainStatus["projects"], undefined)
  // The projects commands are refused for the same reason, with the same fixed sentence and no data.
  const list = await cli(base, ["service", "projects", "list", "--json"])
  assert.equal(last(list)["code"], "secure_unavailable")
  assert.equal(list.code, 24)
})

test("malformed invocations are refused before the service is touched, and a refusal never echoes a token", async (t) => {
  const { base } = await ownService(t)
  const before = digest(base)
  const marker = "ZZ-RAW-TOKEN-ZZ"
  const ok = ["--secure", "--registry", "--agents"]
  const bad: string[][] = [
    ["service", "start", ...ok, "--projects", "--projects", "--json"],
    ["service", "start", ...ok, "--projectsx", "--json"],
    ["service", "status", "--projects", "--json"],
    ["service", "status", "--secure", "--projects", "--json"],
    ["service", "run", "--projects", "--json"],
    ["service", "stop", "--projects", "--json"],
    ["service", "start", ...ok, "--projects", marker, "--json"],
    ["service", "projects", "--json"],
    ["service", "projects", "list", marker, "--json"],
    [
      "service",
      "projects",
      "observe",
      "--workspace",
      "--timeout",
      "--generation",
      "1",
      "--expected-revision",
      "1",
      "--json",
    ],
    [
      "service",
      "projects",
      "observe",
      "--workspace",
      "a".repeat(32),
      "--generation",
      "0",
      "--expected-revision",
      "1",
      "--json",
    ],
    [
      "service",
      "projects",
      "observe",
      "--workspace",
      "a".repeat(32),
      "--generation",
      "1",
      "--expected-revision",
      "--json",
      "1",
    ],
    ["service", "projects", "list", "--json", "--json"],
  ]
  for (const args of bad) {
    const ran = await cli(base, args)
    assert.ok([21, 24].includes(ran.code ?? -1), `${args.join(" ")} exited ${ran.code}`)
    const out = last(ran)
    assert.equal(out["ok"], false)
    assert.equal(
      ran.out.includes(marker) || ran.err.includes(marker),
      false,
      "a raw token was echoed: " + args.join(" "),
    )
  }
  assert.deepEqual(digest(base), before, "a refused invocation touched the profile")
  assert.equal(existsSync(join(base, "service")), false, "a refused invocation created the service folder")
})

// ---------------------------------------------------------------------------------------------------------------------------
// B. The CLI as the client of a protected service

const SAFE_ROW = ["generation", "history_only", "name", "observable", "root_status", "workspace"]
const LIST_KEYS = ["code", "example", "observe_recipe", "ok", "projects", "registry_revision", "source", "total"]

test("list: 17 registrations with the same label, over two pages and a short last page, in one connection with nothing written or read", async (t) => {
  const r = await ready(t)
  const made = []
  for (let n = 0; n < 17; n++) made.push(await r.enroll("same", "p" + String(n).padStart(2, "0")))
  const client = await r.observer("client-cli-0001", made.slice(0, 3))
  await client.select(made[0]!)
  const selectionBefore = JSON.stringify(await client.client.call("workspace.selection", {}))
  const serviceFiles = (name: string) => readFileSync(join(r.w.dir, name)).toString("base64")
  const registryBefore = [serviceFiles("workspaces.json"), serviceFiles("agents.json")]
  const rootsBefore = made.map((ws) => digest(ws.root))
  const connectionsBefore = r.w.server.secureStats()!.connections
  const ran = await cli(r.w.base, ["service", "projects", "list", "--json"])
  assert.equal(ran.code, 0, ran.out + ran.err)
  const out = last(ran)
  assert.deepEqual(Object.keys(out).sort(), LIST_KEYS)
  assert.equal(out["total"], 17)
  assert.equal(out["projects"].length, 17)
  assert.deepEqual(
    out["projects"].map((p: { workspace: string }) => p.workspace),
    made.map((m) => m.id).sort(),
    "every registration once, in a stable order, across the two pages and the last short one",
  )
  assert.equal(new Set(out["projects"].map((p: { workspace: string }) => p.workspace)).size, 17)
  for (const row of out["projects"]) {
    assert.deepEqual(Object.keys(row).sort(), SAFE_ROW)
    assert.equal(row.name, "same")
    assert.equal(row.observable, true)
  }
  // The next step is built only from validated counters and a row that can really be observed, and a recipe for every other row.
  const first = out["projects"][0]
  assert.equal(
    out["example"],
    `opencomms service projects observe --workspace ${first.workspace} --generation ${first.generation} --expected-revision ${out["registry_revision"]}`,
  )
  assert.match(out["observe_recipe"], /--workspace <workspace> --generation <generation> --expected-revision \d+$/)
  // Nothing that could be a path, a selector, a view or a key reaches the output.
  const text = ran.out + ran.err
  for (const ws of made)
    assert.equal(text.toLowerCase().includes(ws.root.toLowerCase().replace(/\\/g, "\\\\")), false, "a path was printed")
  for (const secret of [client.grant.grant_id, client.grant.key, '"view"', "grant_generation", "selector"])
    assert.equal(text.includes(secret), false, "internal data was printed: " + secret)
  // Read only, in one connection that is closed again: nothing was written, no project file was read, and no other client changed.
  assert.deepEqual([serviceFiles("workspaces.json"), serviceFiles("agents.json")], registryBefore)
  assert.deepEqual(
    made.map((ws) => digest(ws.root)),
    rootsBefore,
  )
  assert.equal(r.w.inspected.length, 0, "a directory read a project")
  assert.equal(r.w.server.secureStats()!.connections, connectionsBefore, "the CLI connection was not closed")
  assert.equal(JSON.stringify(await client.client.call("workspace.selection", {})), selectionBefore)
  // The human form carries the same facts and still no view.
  const human = await cli(r.w.base, ["service", "projects", "list"])
  assert.equal(human.code, 0)
  assert.match(human.out, /^ok projects/)
  assert.equal(human.out.includes("view"), false)
})

test("list: an empty directory is correct, with no observe example and a plain note", async (t) => {
  const r = await ready(t)
  const out = last(await cli(r.w.base, ["service", "projects", "list", "--json"]))
  assert.deepEqual([out["ok"], out["total"], out["projects"]], [true, 0, []])
  assert.equal(out["example"], undefined)
  assert.match(out["note"], /No registration can be observed/)
})

test("observe: the exact id, generation and revision read once, and a stale, unknown, history or unready target is refused before any read", async (t) => {
  const r = await ready(t)
  const [a, b, c] = [await r.enroll("same"), await r.enroll("same", "other"), await r.enroll("same", "third")]
  const client = await r.observer("client-cli-0002", [a, b])
  await client.select(a)
  const selectionBefore = JSON.stringify(await client.client.call("workspace.selection", {}))
  const listing = last(await cli(r.w.base, ["service", "projects", "list", "--json"]))
  const revision = listing["registry_revision"] as number
  const observe = (id: string, generation: number, expected: number, extra: string[] = []) =>
    cli(r.w.base, [
      "service",
      "projects",
      "observe",
      "--workspace",
      id,
      "--generation",
      String(generation),
      "--expected-revision",
      String(expected),
      "--json",
      ...extra,
    ])
  const roots = [a, b, c].map((ws) => digest(ws.root))
  const good = await observe(a.id, a.generation, revision)
  assert.equal(good.code, 0, good.out + good.err)
  const seen = last(good)
  assert.deepEqual(
    [seen["ok"], seen["code"], seen["workspace"], seen["owner"]],
    [true, "observed", a.id, { slot: "passive", active: false }],
  )
  assert.equal(seen["stored"].source, "stored")
  assert.equal(seen["stored"].storage, "absent", "a project that never had a runtime has no saved state, and says so")
  assert.match(seen["note"], /not live telemetry/)
  assert.equal(r.w.inspected.length, 1, "exactly one read of one project")
  assert.deepEqual(r.w.inspected, [a.root])
  // A second target on a fresh connection: no persisted selection was made, and no client's selection moved.
  const other = await observe(c.id, c.generation, revision)
  assert.equal(last(other)["workspace"], c.id)
  assert.equal(r.w.inspected.length, 2)
  assert.equal(JSON.stringify(await client.client.call("workspace.selection", {})), selectionBefore)
  assert.deepEqual(
    [a, b, c].map((ws) => digest(ws.root)),
    roots,
    "a project changed",
  )
  // Refusals, each BEFORE any read.
  const reads = r.w.inspected.length
  const refusals: Array<[string, Promise<Ran>, string, number]> = [
    ["a stale revision", observe(a.id, a.generation, revision + 5), "stale_revision", 25],
    ["a stale generation", observe(a.id, a.generation + 1, revision), "stale_generation", 25],
    ["an unknown id", observe("f".repeat(32), 1, revision), "not_visible", 25],
  ]
  for (const [what, ran, reason, code] of refusals) {
    const done = await ran
    const out = last(done)
    assert.deepEqual([out["ok"], out["reason"], done.code], [false, reason, code], what)
    assert.equal(JSON.stringify(out).includes("stored"), false, what)
  }
  assert.equal(r.w.inspected.length, reads, "a refused observation read a project")
  // A registry change makes the revision stale for everyone who read before it.
  await r.enroll("late")
  const afterChange = last(await observe(a.id, a.generation, revision))
  assert.equal(afterChange["reason"], "stale_revision")
  // A root that is no longer ready is listed as it is and is not observed: no command is offered for it.
  const { rmSync } = await import("node:fs")
  rmSync(c.root, { recursive: true, force: true })
  const relist = last(await cli(r.w.base, ["service", "projects", "list", "--json"]))
  const row = relist["projects"].find((p: { workspace: string }) => p.workspace === c.id)
  assert.notEqual(row.root_status, "ready")
  assert.equal(row.observable, false)
  assert.ok(
    !String(relist["example"] ?? "").includes(c.id),
    "an example was given for a target that cannot be observed",
  )
  const unready = last(await observe(c.id, c.generation, relist["registry_revision"]))
  assert.equal(unready["reason"], "root_not_ready")
  assert.equal(r.w.inspected.length, reads)
})

test("observe: saved states are reported as stored facts, a lease as unproven and a damaged file as unreadable, never as healthy", async (t) => {
  const r = await ready(t)
  const origin = await new FakeProvider().start()
  r.w.onClose(() => origin.stop())
  const { NativeRuntime } = await import("../../../src/runtime/runtime.js")
  const { CredentialStore, MemoryBackend } = await import("../../../src/runtime/credentials.js")
  const { defaultSettings, validSettings } = await import("../../../src/runtime/settings.js")
  const { ScriptedAdapter } = await import("../runtime/scripted-provider.js")
  const open = (root: string, adapter: InstanceType<typeof ScriptedAdapter>) => {
    const s = defaultSettings()
    s.providers = [
      {
        id: "fake",
        kind: "openai-compatible",
        base_url: origin.base,
        credential: { source: "none" },
        default_model: "scripted-model",
      },
    ]
    s.master.provider = "fake"
    s.master.model = "scripted-model"
    const valid = validSettings(s)
    return new NativeRuntime({
      projectDir: root,
      loadSettings: () => valid,
      saveSettings: (n) => n,
      credentials: new CredentialStore(new MemoryBackend(), {}),
      adapterFor: () => adapter,
    })
  }
  const queued = await r.enroll("queued")
  const busy = await r.enroll("busy")
  const broken = await r.enroll("broken")
  const first = open(queued.root, new ScriptedAdapter(() => ({ text: "ok" })))
  first.chat("queued work that nothing may consume")
  first.flush()
  await first.close()
  const hanging = new ScriptedAdapter(() => ({ hang: true }))
  const holder = open(busy.root, hanging)
  r.w.onClose(() => holder.close())
  holder.start()
  holder.chat("long work")
  const until = Date.now() + 8000
  while (hanging.requests.length < 1) {
    if (Date.now() > until) throw new Error("the busy fixture never reached its request")
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  const { mkdirSync, writeFileSync } = await import("node:fs")
  mkdirSync(join(broken.root, ".opencomms", "runtime"), { recursive: true })
  writeFileSync(join(broken.root, ".opencomms", "runtime", "state.json"), "{ this is not json")
  const adapterCalls = hanging.requests.length
  const revision = last(await cli(r.w.base, ["service", "projects", "list", "--json"]))["registry_revision"] as number
  const seen = async (ws: { id: string; generation: number }) =>
    last(
      await cli(r.w.base, [
        "service",
        "projects",
        "observe",
        "--workspace",
        ws.id,
        "--generation",
        String(ws.generation),
        "--expected-revision",
        String(revision),
        "--json",
      ]),
    )
  const q = await seen(queued)
  assert.deepEqual([q["stored"].storage, q["stored"].work_waiting, q["stored"].activation], ["read", true, "inactive"])
  const b = await seen(busy)
  assert.deepEqual([b["stored"].activation, b["stored"].runtime_holder], ["owned_elsewhere", "lease_present_unproven"])
  assert.ok(b["stored"].unknown.includes("runtime_holder"))
  const x = await seen(broken)
  assert.deepEqual(
    [x["stored"].storage, x["stored"].work_waiting, x["stored"].stop_recorded, x["stored"].ledger],
    ["unreadable", "unknown", "unknown", "unknown"],
  )
  assert.equal(hanging.requests.length, adapterCalls, "an adapter request was made after setup")
  assert.equal(origin.requests.length, 0, "a request reached the owned destination")
})

/** The reviewed recovery of a restarted owner, by its NAMED purpose: the registry first, then the catalog. */
async function reviewedRelease(operator: SecureClient, purpose: "reopen" | "recover") {
  const review = (await operator.call("registry.review", {})) as {
    decision: string
    operation_id: string
    purposes: string[]
  }
  assert.ok(review.purposes.includes(purpose), `the review offers ${review.purposes.join(", ")}, not ${purpose}`)
  await operator.call("registry.recover", { decision: review.decision, purpose, operation_id: review.operation_id })
  const catalog = (await operator.call("agent.review", {})) as { decision: string; purposes: string[] }
  await operator.call("agent.release", { decision: catalog.decision, purpose: catalog.purposes[0], operation_id: op() })
}
const incarnationOf = (dir: string) =>
  (readFileSync(join(dir, "discovery.json"), "utf8").match(/"incarnation"\s*:\s*"([0-9a-f]{32})"/) ?? [])[1]

/**
 * What a restart does to registrations, from what was OBSERVED in this build: after the owner restarts and a reviewed release is
 * applied, by either named purpose (reopen or recover), the registrations come back kept only as HISTORY, one generation higher and
 * unverified, and neither purpose makes them current again. They become current only through the operator's own rebind, which gives
 * yet another generation. At no step is an old target revived, and no project file is read for a history registration.
 */
for (const purpose of ["reopen", "recover"] as const)
  test(`restart then a reviewed ${purpose}: the registrations are history, observation is refused with a typed reason, and only an operator rebind makes a new generation current`, async (t) => {
    const r = await ready(t)
    const a = await r.enroll("alpha")
    const before = last(await cli(r.w.base, ["service", "projects", "list", "--json"]))
    const oldRevision = before["registry_revision"] as number
    const oldIncarnation = incarnationOf(r.w.dir)
    await r.w.restart()
    const held = await cli(r.w.base, ["service", "projects", "list", "--json"])
    assert.deepEqual([last(held)["code"], last(held)["reason"], held.code], ["unavailable", "held", 19])
    const operator = await SecureClient.operator({ timeoutMs: 5000 })
    t.after(() => operator.close())
    await reviewedRelease(operator, purpose)
    assert.notEqual(incarnationOf(r.w.dir), oldIncarnation, "a new instance")
    const listed = last(await cli(r.w.base, ["service", "projects", "list", "--json"]))
    const current = listed["registry_revision"] as number
    assert.deepEqual(
      listed["projects"].map((p: Record<string, unknown>) => [
        p["workspace"],
        p["history_only"],
        p["observable"],
        p["root_status"],
      ]),
      [[a.id, true, false, "unverified"]],
      "the registration came back as history, unverified and not observable",
    )
    assert.equal(listed["projects"][0].generation, a.generation + 1, "one generation higher")
    assert.equal(listed["example"], undefined, "no example for a target that cannot be observed")
    assert.notEqual(current, oldRevision)
    const observe = (generation: number, revision: number) =>
      cli(r.w.base, [
        "service",
        "projects",
        "observe",
        "--workspace",
        a.id,
        "--generation",
        String(generation),
        "--expected-revision",
        String(revision),
        "--json",
      ])
    // Old numbers, old generation with the current revision, and the current numbers: each refused, each for its own typed reason.
    assert.equal(last(await observe(a.generation, oldRevision))["reason"], "stale_revision")
    assert.equal(last(await observe(a.generation, current))["reason"], "stale_generation")
    assert.equal(last(await observe(a.generation + 1, current))["reason"], "history_only")
    assert.equal(r.w.inspected.length, 0, "a history registration was read")
    // The operator's own rebind (the reviewed way to make a root current again) gives a NEW generation, and only that one observes.
    const resolved = (await operator.call("workspace.resolve", { root: a.root })) as { root: string; identity: string }
    const rebound = (await operator.call("workspace.reconcile", {
      operation_id: op(),
      workspace_id: a.id,
      mode: "rebind",
      expected_generation: a.generation + 1,
      expected_identity: resolved.identity,
      expected_revision: ((await operator.call("workspace.revision", {})) as { revision: number }).revision,
    })) as { data: { generation?: number } }
    const relisted = last(await cli(r.w.base, ["service", "projects", "list", "--json"]))
    const row = relisted["projects"].find((p: { workspace: string }) => p.workspace === a.id)
    assert.ok(row, "the rebound registration is listed")
    assert.equal(row.history_only, false)
    assert.equal(row.observable, true)
    assert.ok(
      row.generation > a.generation + 1,
      `a new generation (${row.generation}), not the history one, and not the first. ${JSON.stringify(rebound)}`,
    )
    const good = last(await observe(row.generation, relisted["registry_revision"]))
    assert.equal(good["workspace"], a.id)
    assert.equal(r.w.inspected.length, 1, "exactly the one read of the one current registration")
    // Every older number is still dead.
    for (const [generation, revision] of [
      [a.generation, oldRevision],
      [a.generation + 1, current],
      [a.generation, relisted["registry_revision"]],
    ] as const) {
      const old = last(await observe(generation, revision))
      assert.equal(old["ok"], false)
      assert.ok(["stale_revision", "stale_generation"].includes(old["reason"]), String(old["reason"]))
    }
    assert.equal(r.w.inspected.length, 1)
  })

test("same root, a changed label: removing a registration and enrolling the same root again is a NEW registration, and the old target stays dead", async (t) => {
  const r = await ready(t)
  const a = await r.enroll("alpha")
  const first = last(await cli(r.w.base, ["service", "projects", "list", "--json"]))
  await r.remove(a)
  const resolved = (await r.operator.call("workspace.resolve", { root: a.root })) as { root: string; identity: string }
  const rev = ((await r.operator.call("workspace.revision", {})) as { revision: number }).revision
  const made = (await r.operator.call("workspace.enroll", {
    operation_id: op(),
    root: resolved.root,
    expected_identity: resolved.identity,
    expected_revision: rev,
    name: "renamed",
  })) as { data: { workspace_id: string; generation: number } }
  const fresh = { id: made.data.workspace_id, generation: made.data.generation }
  assert.notEqual(fresh.id, a.id, "the same root got the same id back")
  const relisted = last(await cli(r.w.base, ["service", "projects", "list", "--json"]))
  assert.deepEqual(
    relisted["projects"].map((p: { workspace: string; name: string }) => [p.workspace, p.name]),
    [[fresh.id, "renamed"]],
    "only the new registration, under its new label",
  )
  const observe = (id: string, generation: number, revision: number) =>
    cli(r.w.base, [
      "service",
      "projects",
      "observe",
      "--workspace",
      id,
      "--generation",
      String(generation),
      "--expected-revision",
      String(revision),
      "--json",
    ])
  assert.equal(last(await observe(fresh.id, fresh.generation, relisted["registry_revision"]))["workspace"], fresh.id)
  assert.equal(r.w.inspected.length, 1)
  // The old id, with its old generation and the OLD revision or the current one, reaches nothing.
  for (const revision of [first["registry_revision"], relisted["registry_revision"]]) {
    const old = last(await observe(a.id, a.generation, revision))
    assert.equal(old["ok"], false)
    assert.ok(["not_visible", "stale_revision"].includes(old["reason"]), String(old["reason"]))
  }
  assert.equal(r.w.inspected.length, 1, "the old target was read")
})

test("a service that is not running, or whose profile announces nothing, is reported as such and nothing is started", async (t) => {
  const { base } = profile(t)
  const ran = await cli(base, ["service", "projects", "list", "--json"])
  const out = last(ran)
  assert.deepEqual([out["ok"], out["code"], ran.code], [false, "not_running", 10])
  assert.equal(existsSync(join(base, "service")), false, "a projects command created a service folder")
})

test("names are display only: a bidirectional control and a line separator in a registration name are replaced, declared and never printed raw", async (t) => {
  const r = await ready(t)
  const root = r.w.project("odd")
  const resolved = (await r.operator.call("workspace.resolve", { root })) as { root: string; identity: string }
  const rev = ((await r.operator.call("workspace.revision", {})) as { revision: number }).revision
  const name = "evil\u202ename\u2028next"
  await r.operator.call("workspace.enroll", {
    operation_id: op(),
    root: resolved.root,
    expected_identity: resolved.identity,
    expected_revision: rev,
    name,
  })
  const ran = await cli(r.w.base, ["service", "projects", "list", "--json"])
  const out = last(ran)
  const row = out["projects"][0]
  assert.equal(row.name, "evil?name?next")
  assert.equal(row.name_altered, true)
  assert.equal(/[\u202e\u2028\u2029]/.test(ran.out), false, "a control character reached the terminal")
  assert.equal(ran.out.trim().split("\n").length, 1, "the output is one line")
})
