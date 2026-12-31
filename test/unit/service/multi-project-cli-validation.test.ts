/**
 * The projects CLI as values (OC21-A36 S1B): the whole-invocation validation, the reprojection of what a peer says, the bounded
 * validation of directory pages and of an observation, the monotonic budget and the closed failure. No service, no file, no network and
 * no process: the real client over the real protected channel is in multi-project-cli.test.ts. A fake peer here is only a function.
 */
import assert from "node:assert/strict"
import { test } from "node:test"
import { ServiceError } from "../../../src/service/protocol.js"
import {
  agentsOf,
  bindStatus,
  boundedCall,
  deadlineOf,
  displayName,
  lifecycleIdentity,
  projectsFlag,
  projectsOf,
  projectsProof,
  readDirectory,
  safeFailure,
  storedFacts,
  validateProjectsInvocation,
} from "../../../src/service/project-service-cli.js"
import { validateRegistryInvocation } from "../../../src/service/workspace-service-cli.js"

const WS = "a".repeat(32)
const MARK = "ZZ-RAW-TOKEN-ZZ"

// ---------------------------------------------------------------------------------------------------------------------------
// The whole invocation, before anything is touched

test("validation: every documented form passes, with --json first or after the whole command", () => {
  const valid: string[][] = [
    ["projects", "list"],
    ["--json", "projects", "list"],
    ["projects", "list", "--json"],
    ["projects", "list", "--timeout", "5000", "--json"],
    ["projects", "list", "--json", "--timeout", "5000"],
    ["projects", "observe", "--workspace", WS, "--generation", "1", "--expected-revision", "0"],
    // A generation is any positive safe integer (the registry's revision cap does not apply to it), a revision is capped.
    ["projects", "observe", "--workspace", WS, "--generation", "1000000001", "--expected-revision", "1000000000"],
    ["projects", "observe", "--workspace", WS, "--generation", "9007199254740991", "--expected-revision", "0"],
    ["projects", "observe", "--workspace", WS, "--generation", "1", "--expected-revision", "1000000001"],
    ["projects", "observe", "--workspace", WS, "--generation", "1", "--expected-revision", "9007199254740991"],
    [
      "--json",
      "projects",
      "observe",
      "--workspace",
      WS,
      "--generation",
      "7",
      "--expected-revision",
      "12",
      "--timeout",
      "900",
    ],
    ["projects", "observe", "--expected-revision", "3", "--generation", "2", "--workspace", WS, "--json"],
    ["run", "--secure", "--registry", "--agents", "--projects"],
    ["start", "--secure", "--registry", "--agents", "--projects", "--timeout", "3000"],
    ["status", "--secure", "--registry", "--agents", "--projects", "--json"],
    ["--json", "status", "--projects", "--agents", "--registry", "--secure"],
    // Not related: left to the existing parsing, untouched.
    ["status"],
    ["status", "--secure"],
    ["registry", "status"],
    ["stop"],
  ]
  for (const tokens of valid) assert.equal(validateProjectsInvocation(tokens), null, tokens.join(" "))
})

test("validation: near spellings, repeats, partial combinations, misplaced and extra words fail closed without echoing a raw token", () => {
  const ok = ["--secure", "--registry", "--agents"]
  const invalid: string[][] = [
    ["status", ...ok, "--project"],
    ["status", ...ok, "--projectsx"],
    ["status", ...ok, "--projects=1"],
    ["status", ...ok, "--projects", MARK],
    ["status", ...ok, "--projects", "--projects"],
    ["status", ...ok, "--projects", "--json", "--json"],
    ["--json", "status", ...ok, "--projects", "--json"],
    ["start", ...ok, "--projects", "--timeout"],
    ["start", ...ok, "--projects", "--timeout", "--json"],
    ["start", ...ok, "--projects", "--timeout", "x"],
    ["start", ...ok, "--projects", "--timeout", "1000000"],
    ["run", ...ok, "--projects", "--timeout", "100"],
    ["stop", ...ok, "--projects"],
    ["stop", "--registry", "--projects"],
    ["registry", "status", "--projects"],
    ["agents", "list", "--projects"],
    ["status", ...ok, "--projects", MARK],
    ["projects"],
    ["projects", MARK],
    ["projects", "list", MARK],
    ["projects", "list", "--workspace", WS],
    ["projects", "list", "--timeout"],
    ["projects", "list", "--timeout", "--json"],
    ["projects", "list", "--timeout", "100", "--timeout", "100"],
    ["projects", "--json", "list"],
    ["projects", "list", "--json", "--json"],
    ["--json", "--json", "projects", "list"],
    ["--projects", "projects", "list"],
    ["projects", "list", "--projects"],
    ["projects", "observe"],
    ["projects", "observe", "--workspace", WS],
    ["projects", "observe", "--workspace", WS, "--generation", "1"],
    ["projects", "observe", "--generation", "1", "--expected-revision", "1"],
    ["projects", "observe", "--workspace", "--timeout", "100", "--generation", "1", "--expected-revision", "1"],
    ["projects", "observe", "--workspace", "--json", WS, "--generation", "1", "--expected-revision", "1"],
    ["projects", "observe", "--workspace", WS, "--generation", "--json", "1", "--expected-revision", "1"],
    ["projects", "observe", "--workspace", WS, "--generation", "1", "--expected-revision", "--json", "1"],
    ["projects", "observe", "--workspace", WS, "--workspace", WS, "--generation", "1", "--expected-revision", "1"],
    ["projects", "observe", "--workspace", WS.toUpperCase(), "--generation", "1", "--expected-revision", "1"],
    ["projects", "observe", "--workspace", "a".repeat(31), "--generation", "1", "--expected-revision", "1"],
    ["projects", "observe", "--workspace", "a".repeat(33), "--generation", "1", "--expected-revision", "1"],
    ["projects", "observe", "--workspace", "g".repeat(32), "--generation", "1", "--expected-revision", "1"],
    ["projects", "observe", "--workspace", WS, "--generation", "0", "--expected-revision", "1"],
    ["projects", "observe", "--workspace", WS, "--generation", "-1", "--expected-revision", "1"],
    ["projects", "observe", "--workspace", WS, "--generation", "1.5", "--expected-revision", "1"],
    ["projects", "observe", "--workspace", WS, "--generation", "0x10", "--expected-revision", "1"],
    ["projects", "observe", "--workspace", WS, "--generation", "9007199254740992", "--expected-revision", "1"],
    ["projects", "observe", "--workspace", WS, "--generation", "01", "--expected-revision", "1"],
    ["projects", "observe", "--workspace", WS, "--generation", "1", "--expected-revision", "01"],
    ["projects", "observe", "--workspace", WS, "--generation", "12345678901234567", "--expected-revision", "1"],
    ["projects", "observe", "--workspace", WS, "--generation", "1", "--expected-revision", "9007199254740992"],
    ["projects", "observe", "--workspace", WS, "--generation", "1", "--expected-revision", "12345678901234567"],
    ["projects", "observe", "--workspace", WS, "--generation", "1", "--expected-revision", MARK],
    ["projects", "observe", "--workspace", WS, "--generation", "1", "--expected-revision", "1", MARK],
    ["projects", "observe", "--workspace", WS, "--generation", "1", "--expected-revision", "1", "--selection", WS],
  ]
  for (const tokens of invalid) {
    const out = validateProjectsInvocation(tokens)
    assert.ok(out && out.ok === false, tokens.join(" "))
    assert.equal(JSON.stringify(out).includes(MARK), false, "a raw token was echoed: " + tokens.join(" "))
    assert.match(String(out!.message), /Nothing was started or changed\./)
  }
  // A partial combination is its own refusal: the protected channel, the registry and the catalog are all required.
  for (const partial of [
    ["--projects"],
    ["--secure", "--projects"],
    ["--secure", "--registry", "--projects"],
    ["--registry", "--agents", "--projects"],
    ["--agents", "--projects"],
  ]) {
    const out = validateProjectsInvocation(["status", ...partial])
    assert.equal(out?.code, "secure_unavailable", partial.join(" "))
  }
})

test("validation: the exact option helper, and the registry validator accepts the combination narrowly", () => {
  assert.deepEqual(projectsFlag(["--projects"]), { requested: true })
  assert.deepEqual(projectsFlag([]), { requested: false })
  for (const bad of [["--projects", "--projects"], ["--projects=1"], ["--project"], ["--projectsx"]])
    assert.ok(projectsFlag(bad).refusal, bad.join(" "))
  // The existing registry validator is not weakened: --projects is allowed only in its own place and never alone with another typo.
  assert.equal(validateRegistryInvocation(["status", "--secure", "--registry", "--agents", "--projects"]), null)
  assert.equal(
    validateRegistryInvocation(["start", "--secure", "--registry", "--agents", "--projects", "--timeout", "100"]),
    null,
  )
  assert.equal(validateRegistryInvocation(["run", "--secure", "--registry", "--agents", "--projects"]), null)
  for (const tokens of [
    ["status", "--secure", "--registry", "--projectz"],
    ["status", "--secure", "--registry", "--projects", "--projects"],
    ["registry", "status", "--projects"],
    ["run", "--secure", "--registry", "--projects", "--timeout", "100"],
  ])
    assert.ok(validateRegistryInvocation(tokens), tokens.join(" "))
})

// ---------------------------------------------------------------------------------------------------------------------------
// Facts: field by field, agreeing, from closed sets

const registry = (state: "held" | "released", hold: string | null = null) => ({
  supported: true,
  state,
  hold,
  authority: "none",
})
const agents = (state: "held" | "released", hold: string | null = null) => ({ supported: true, state, hold })
const projects = (state: "held" | "released", hold: string | null = null) => ({
  supported: true,
  mode: "passive",
  state,
  hold,
  actions: ["list", "observe"],
})
const status = (over: Record<string, unknown> = {}) => ({
  registry: registry("released"),
  agents: agents("released"),
  projects: projects("released"),
  ...over,
})

test("facts: a good answer is reprojected, and anything not exactly this shape is not a capability", () => {
  const good = projectsProof(status())!
  assert.deepEqual(good.projects, {
    supported: true,
    mode: "passive",
    state: "released",
    hold: null,
    actions: ["list", "observe"],
  })
  assert.deepEqual(good.agents, { supported: true, state: "released", hold: null })
  // Extra fields on the answer are never carried.
  const loud = projectsProof(status({ projects: { ...projects("released"), extra: "SECRET", nested: { a: 1 } } }))
  assert.equal(loud, null)
  const bad: Array<[string, Record<string, unknown>]> = [
    ["no projects", { projects: undefined }],
    ["null projects", { projects: null }],
    ["array projects", { projects: [] }],
    ["string projects", { projects: "yes" }],
    ["unsupported", { projects: { ...projects("released"), supported: false } }],
    ["another mode", { projects: { ...projects("released"), mode: "active" } }],
    ["more actions", { projects: { ...projects("released"), actions: ["list", "observe", "activate"] } }],
    ["swapped actions", { projects: { ...projects("released"), actions: ["observe", "list"] } }],
    ["held without a hold", { projects: projects("held") }],
    ["released with a hold", { projects: projects("released", "changed") }],
    ["a hold that is not text", { projects: { ...projects("held"), hold: 5 } }],
    ["no agents", { agents: undefined }],
    ["null agents", { agents: null }],
    ["array agents", { agents: [] }],
    ["agents with extras", { agents: { ...agents("released"), x: 1 } }],
    ["agents held without a hold", { agents: agents("held") }],
    ["no registry", { registry: undefined }],
    ["registry unconfirmed shape", { registry: { ...registry("released"), authority: "root" } }],
  ]
  for (const [what, over] of bad) assert.equal(projectsProof(status(over)), null, what)
  assert.equal(agentsOf({ agents: agents("held", "corrupt") })?.hold, "corrupt")
  assert.equal(projectsOf({ projects: projects("released") })?.state, "released")
})

test("facts: the holds agree across the registry, the catalog and the project view, and a hold is only ever a known word or unknown", () => {
  const held = (reg: string | null, cat: string | null, proj: string | null) =>
    status({
      registry: registry(reg ? "held" : "released", reg),
      agents: agents(cat ? "held" : "released", cat),
      projects: projects(reg || cat ? "held" : "released", proj),
    })
  assert.ok(projectsProof(held("unconfirmed", null, "unconfirmed")))
  assert.ok(projectsProof(held(null, "corrupt", "corrupt")))
  assert.ok(projectsProof(held("changed", "corrupt", "changed")), "the registry's hold comes first")
  assert.equal(projectsProof(held("unconfirmed", null, "changed")), null, "the holds must agree")
  assert.equal(projectsProof(held(null, "corrupt", "changed")), null)
  assert.equal(projectsProof(held(null, null, null))!.projects.state, "released")
  assert.equal(projectsProof(status({ projects: projects("held", "unconfirmed") })), null, "held with nothing held")
  assert.equal(
    projectsProof(status({ registry: registry("held", "unconfirmed") })),
    null,
    "released while the registry is held",
  )
  // An arbitrary word is the fixed unknown marker, on both sides, and it still agrees with itself.
  const odd = projectsProof(held(null, "SECRET WORD", "SECRET WORD"))!
  assert.equal(odd.agents.hold, "unknown")
  assert.equal(odd.projects.hold, "unknown")
  assert.equal(JSON.stringify(odd).includes("SECRET"), false)
})

test("facts: the status is bound to the operator, protocol 2 and the exact announced service, generation and incarnation", () => {
  const announced = { service_id: "s".repeat(32), generation: 3, incarnation: "i".repeat(32) }
  const answer = (over: Record<string, unknown> = {}) => ({
    role: "operator",
    protocol: 2,
    service_id: announced.service_id,
    generation: announced.generation,
    incarnation: announced.incarnation,
    ...status(),
    ...over,
  })
  assert.equal(bindStatus(answer(), announced).projects.state, "released")
  const refused = (over: Record<string, unknown>) =>
    assert.throws(
      () => bindStatus(answer(over), announced),
      (error) => safeFailure(error).ok === false,
    )
  for (const over of [
    { role: "client" },
    { protocol: 1 },
    { service_id: "x".repeat(32) },
    { generation: 4 },
    { incarnation: "x".repeat(32) },
    { projects: undefined },
  ])
    refused(over)
  // Held is held and not a failure to understand: it is its own typed refusal.
  let caught: unknown
  try {
    bindStatus(
      answer({ registry: registry("held", "unconfirmed"), projects: projects("held", "unconfirmed") }),
      announced,
    )
  } catch (error) {
    caught = error
  }
  const out = safeFailure(caught)
  assert.deepEqual([out.code, out["reason"]], ["unavailable", "held"])
})

// ---------------------------------------------------------------------------------------------------------------------------
// What may be printed

test("names: controls, bidirectional controls and line separators are replaced and the change is declared", () => {
  const cases: Array<[string, string, boolean]> = [
    ["plain", "plain", false],
    ["a\u202Eb", "a?b", true],
    ["a\u2066b\u2069", "a?b?", true],
    ["a\u2028b\u2029c", "a?b?c", true],
    ["a\nb\rc\td", "a?b?c?d", true],
    ["zero\u200bwidth\ufeff", "zero?width?", true],
    ["nul\u0000x", "nul?x", true],
    ["c1\u0085x", "c1?x", true],
  ]
  for (const [raw, shown, altered] of cases) {
    const out = displayName(raw)
    assert.equal(out.name, shown)
    assert.equal(out.altered, altered)
    assert.equal(/[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/.test(out.name), false)
  }
  assert.equal(displayName("x".repeat(500)).name.length, 48)
  assert.equal(displayName("x".repeat(500)).altered, true)
  assert.deepEqual(displayName(42), { name: "", altered: true })
})

test("failures are closed: a peer's sentence is never carried, a reason is a known word or unknown, and a local failure keeps its own", () => {
  const peer = new ServiceError("principal_refused", "PEER-SENTENCE with secrets", { reason: "stale_view", extra: "x" })
  const out = safeFailure(peer)
  assert.deepEqual([out.ok, out.code, out["reason"]], [false, "principal_refused", "stale_view"])
  assert.equal(JSON.stringify(out).includes("PEER-SENTENCE"), false)
  assert.equal(safeFailure(new ServiceError("unavailable", "x", { reason: "any odd WORD" }))["reason"], "unknown")
  assert.equal(
    "reason" in safeFailure(new ServiceError("unavailable", "x", { reason: 5 })),
    false,
    "a reason that is not text is dropped",
  )
  assert.equal("reason" in safeFailure(new ServiceError("timeout", "x")), false)
  assert.equal(safeFailure(new Error("raw stack and PATH")).code, "unavailable")
  assert.equal(JSON.stringify(safeFailure(new Error("raw stack and PATH"))).includes("PATH"), false)
})

// ---------------------------------------------------------------------------------------------------------------------------
// The stored summary

const storedBase = (over: Record<string, unknown> = {}) => ({
  source: "stored",
  activation: "inactive",
  storage: "read",
  runtime_holder: "none_seen",
  agents: { read: 2, omitted: 0, exact: true },
  work_waiting: false,
  stop_recorded: false,
  ledger: "none",
  unknown: [],
  ...over,
})

test("stored: every consistent shape is projected, and every contradiction is refused", () => {
  const good: Array<Record<string, unknown>> = [
    storedBase(),
    storedBase({ work_waiting: true, stop_recorded: true, ledger: "ok" }),
    storedBase({ agents: { read: 2, omitted: 3, exact: false }, unknown: ["agents"] }),
    storedBase({ work_waiting: "unknown", unknown: ["work_waiting"] }),
    storedBase({ ledger: "unreadable", unknown: ["ledger"] }),
    storedBase({
      activation: "owned_elsewhere",
      runtime_holder: "lease_present_unproven",
      unknown: ["runtime_holder"],
    }),
    storedBase({ storage: "absent", agents: null, work_waiting: false, stop_recorded: false, ledger: "none" }),
    storedBase({
      activation: "unreadable",
      storage: "unreadable",
      runtime_holder: "unknown",
      agents: null,
      work_waiting: "unknown",
      stop_recorded: "unknown",
      ledger: "unknown",
      unknown: ["storage", "agents", "work_waiting", "stop_recorded", "ledger"],
    }),
    storedBase({
      activation: "owned_elsewhere",
      storage: "unknown",
      runtime_holder: "lease_present_unproven",
      agents: null,
      work_waiting: "unknown",
      stop_recorded: "unknown",
      ledger: "unknown",
      unknown: ["storage", "agents", "work_waiting", "stop_recorded", "ledger", "runtime_holder"],
    }),
  ]
  for (const value of good) assert.equal(storedFacts(value)["source"], "stored", JSON.stringify(value))
  const bad: Array<[string, Record<string, unknown>]> = [
    ["a false exact count", storedBase({ agents: { read: 2, omitted: 3, exact: true } })],
    ["an inexact count that says exact", storedBase({ agents: { read: 2, omitted: 0, exact: false } })],
    ["omitted agents with no unknown", storedBase({ agents: { read: 2, omitted: 3, exact: false } })],
    ["an unknown queue not listed", storedBase({ work_waiting: "unknown" })],
    ["a listed unknown that is not", storedBase({ unknown: ["work_waiting"] })],
    ["a damaged ledger not listed", storedBase({ ledger: "unreadable" })],
    [
      "a lease with no holder unknown",
      storedBase({ activation: "owned_elsewhere", runtime_holder: "lease_present_unproven" }),
    ],
    ["a lease claimed with no lease", storedBase({ runtime_holder: "lease_present_unproven" })],
    ["a lease claimed as another process", storedBase({ runtime_holder: "another_process" })],
    ["absent storage with data", storedBase({ storage: "absent", agents: { read: 1, omitted: 0, exact: true } })],
    ["absent storage that says waiting", storedBase({ storage: "absent", agents: null, work_waiting: true })],
    [
      "unreadable storage that knows the queue",
      storedBase({
        activation: "unreadable",
        storage: "unreadable",
        runtime_holder: "unknown",
        agents: null,
        work_waiting: false,
        stop_recorded: "unknown",
        ledger: "unknown",
        unknown: ["storage"],
      }),
    ],
    ["an unknown stop beside a definite boolean", storedBase({ stop_recorded: false, unknown: ["stop_recorded"] })],
    ["an unknown stop that is listed nowhere", storedBase({ stop_recorded: "unknown" })],
    ["an unknown ledger beside a definite one", storedBase({ ledger: "ok", unknown: ["ledger"] })],
    ["a definite queue beside its own name", storedBase({ work_waiting: true, unknown: ["work_waiting"] })],
    ["exact agents beside their own name", storedBase({ unknown: ["agents"] })],
    [
      "a duplicate unknown",
      storedBase({ agents: { read: 1, omitted: 1, exact: false }, unknown: ["agents", "agents"] }),
    ],
    ["an unknown name outside the set", storedBase({ unknown: ["whatever"] })],
    ["another source", storedBase({ source: "live" })],
    ["an extra field", { ...storedBase(), extra: 1 }],
    ["an activation outside the set", storedBase({ activation: "active" })],
    ["negative counts", storedBase({ agents: { read: -1, omitted: 0, exact: true } })],
    ["huge counts", storedBase({ agents: { read: 10 ** 9, omitted: 0, exact: true } })],
    ["a stop that is not boolean or unknown", storedBase({ stop_recorded: "yes" })],
    ["not an object", [] as unknown as Record<string, unknown>],
  ]
  for (const [what, value] of bad)
    assert.throws(
      () => storedFacts(value),
      (error) => safeFailure(error).ok === false,
      what,
    )
})

// ---------------------------------------------------------------------------------------------------------------------------
// The directory: bounded, validated pages from a fake peer

interface FakeRow {
  workspace_id: string
  name: string
  generation: number
  history_only: boolean
  root_status: string
  selected: boolean
  owner: { slot: string; active: boolean }
  view: string
}
const hex = (n: number) => n.toString(16).padStart(32, "0")
const fakeRow = (n: number, over: Partial<FakeRow> = {}): FakeRow => ({
  workspace_id: hex(n + 1),
  name: "same",
  generation: 1,
  history_only: false,
  root_status: "ready",
  selected: false,
  owner: { slot: "passive", active: false },
  view: hex(1000 + n),
  ...over,
})

/** A fake service that pages like the real one, with a hook that can bend each reply. */
function peer(
  rows: FakeRow[],
  bend: (
    reply: Record<string, unknown>,
    call: number,
    args: Record<string, unknown>,
  ) => Record<string, unknown> | void = () => undefined,
) {
  const calls: Array<Record<string, unknown>> = []
  const call = async (_op: string, args: Record<string, unknown>) => {
    calls.push(args)
    const offset = (args["offset"] as number | undefined) ?? 0
    const limit = (args["limit"] as number | undefined) ?? 8
    const slice = rows.slice(offset, offset + limit)
    const reply: Record<string, unknown> = {
      source: "directory",
      registry_revision: 7,
      page: hex(777),
      total: rows.length,
      offset,
      ...(offset + slice.length < rows.length ? { next: offset + slice.length } : {}),
      projects: slice,
    }
    return bend(reply, calls.length, args) ?? reply
  }
  return { call, calls }
}
const many = (count: number) => Array.from({ length: count }, (_, n) => fakeRow(n))

test("directory: empty, one page, an exact page, a partial last page and the full 64 are all read once and in order", async () => {
  for (const count of [0, 1, 15, 16, 17, 21, 32, 33, 64]) {
    const fake = peer(many(count))
    const directory = await readDirectory({ call: fake.call })
    assert.equal(directory.total, count, String(count))
    assert.equal(directory.rows.length, count, String(count))
    assert.equal(directory.revision, 7)
    assert.deepEqual(
      directory.rows.map((r) => r.workspace_id),
      many(count).map((r) => r.workspace_id),
    )
    assert.equal(fake.calls.length, Math.max(1, Math.ceil(count / 16)), "one call per page, no extra")
    // Every continuation names the offset already read, the first page's token and its revision, and nothing else.
    for (const [index, args] of fake.calls.entries()) {
      if (index === 0) assert.deepEqual(args, { limit: 16 })
      else assert.deepEqual(args, { limit: 16, offset: index * 16, page: hex(777), revision: 7 })
    }
  }
})

test("directory: a generation is any positive safe integer on the wire, and the registry revision keeps its own cap", async () => {
  for (const generation of [1, 1_000_000_001, 10 ** 12, Number.MAX_SAFE_INTEGER]) {
    const fake = peer([fakeRow(0, { generation })])
    assert.equal((await readDirectory({ call: fake.call })).rows[0]!.generation, generation)
  }
  for (const generation of [0, -1, 2 ** 53, 1.5]) {
    const fake = peer([fakeRow(0, { generation })])
    await assert.rejects(
      readDirectory({ call: fake.call }),
      (error) => safeFailure(error).ok === false,
      String(generation),
    )
  }
  // A registry revision is a non-negative safe integer on the wire: a read above 1e9 is valid, and above the safe range is refused.
  for (const registry_revision of [0, 1_000_000_001, Number.MAX_SAFE_INTEGER]) {
    const out = await readDirectory({ call: peer(many(2), (r) => ({ ...r, registry_revision })).call })
    assert.equal(out.revision, registry_revision)
  }
  for (const registry_revision of [-1, 2 ** 53, 1.5, "7"])
    await assert.rejects(
      readDirectory({ call: peer(many(2), (r) => ({ ...r, registry_revision })).call }),
      (error) => safeFailure(error).ok === false,
      String(registry_revision),
    )
})

test("directory: every invalid, partial, extra, churned or mixed reply ends with no data and no more calls than needed", async () => {
  const cases: Array<
    [string, FakeRow[], (reply: Record<string, unknown>, call: number) => Record<string, unknown> | void]
  > = [
    ["an extra key on the page", many(3), (r) => ({ ...r, extra: 1 })],
    ["a missing key on the page", many(3), (r) => (delete r["page"], r)],
    ["another source", many(3), (r) => ({ ...r, source: "other" })],
    ["a page that is not hex", many(3), (r) => ({ ...r, page: "nothex" })],
    ["a revision that is not whole", many(3), (r) => ({ ...r, registry_revision: 1.5 })],
    ["a total over the registry's own limit", many(3), (r) => ({ ...r, total: 65 })],
    ["rows not an array", many(3), (r) => ({ ...r, projects: "x" })],
    ["more rows than a page", many(20).slice(0, 20), (r) => ({ ...r, projects: many(17), total: 17 })],
    ["the wrong offset", many(40), (r, call) => (call === 2 ? { ...r, offset: 0 } : undefined)],
    [
      "a revision that changes between pages",
      many(40),
      (r, call) => (call === 2 ? { ...r, registry_revision: 8 } : undefined),
    ],
    [
      "a page token that changes between pages",
      many(40),
      (r, call) => (call === 2 ? { ...r, page: hex(1) } : undefined),
    ],
    ["a total that changes between pages", many(40), (r, call) => (call === 2 ? { ...r, total: 41 } : undefined)],
    ["a continuation that does not move", many(40), (r, call) => (call === 1 ? { ...r, next: 0 } : undefined)],
    ["a continuation that skips rows", many(40), (r, call) => (call === 1 ? { ...r, next: 20 } : undefined)],
    ["a continuation that is untrusted text", many(40), (r, call) => (call === 1 ? { ...r, next: "16" } : undefined)],
    [
      "an empty page before the end",
      many(40),
      (r, call) => (call === 2 ? { ...r, projects: [], next: 16 } : undefined),
    ],
    ["a last page that still says next", many(16), (r) => ({ ...r, next: 16 })],
    [
      "fewer rows than the total on the last page",
      many(20),
      (r, call) => (call === 2 ? { ...r, projects: [], total: 20 } : undefined),
    ],
    [
      "a repeated row",
      many(5),
      (r) => ({ ...r, projects: [...(r["projects"] as FakeRow[]).slice(0, 2), (r["projects"] as FakeRow[])[1]!] }),
    ],
    ["rows out of order", many(5), (r) => ({ ...r, projects: [...(r["projects"] as FakeRow[])].reverse() })],
    [
      "a row repeated across pages",
      many(40),
      (r, call) => (call === 2 ? { ...r, projects: many(40).slice(15, 31) } : undefined),
    ],
    [
      "an extra key on a row",
      many(2),
      (r) => ({ ...r, projects: (r["projects"] as FakeRow[]).map((p) => ({ ...p, path: "C:/x" })) }),
    ],
    [
      "a row id that is not 32 hex",
      many(2),
      (r) => ({ ...r, projects: [fakeRow(0, { workspace_id: "--timeout" })], total: 1 }),
    ],
    [
      "a row id in capitals",
      many(2),
      (r) => ({ ...r, projects: [fakeRow(0, { workspace_id: "A".repeat(32) })], total: 1 }),
    ],
    [
      "a name over the registry's 80",
      many(2),
      (r) => ({ ...r, projects: [fakeRow(0, { name: "x".repeat(81) })], total: 1 }),
    ],
    ["a generation of zero", many(2), (r) => ({ ...r, projects: [fakeRow(0, { generation: 0 })], total: 1 })],
    [
      "a generation that is not whole",
      many(2),
      (r) => ({ ...r, projects: [fakeRow(0, { generation: 1.5 })], total: 1 }),
    ],
    [
      "a selected row from an operator",
      many(2),
      (r) => ({ ...r, projects: [fakeRow(0, { selected: true })], total: 1 }),
    ],
    [
      "an active owner",
      many(2),
      (r) => ({ ...r, projects: [fakeRow(0, { owner: { slot: "passive", active: true } })], total: 1 }),
    ],
    [
      "an owner with extra data",
      many(2),
      (r) => ({
        ...r,
        projects: [fakeRow(0, { owner: { slot: "passive", active: false, pid: 1 } as never })],
        total: 1,
      }),
    ],
    [
      "a history row with a slot",
      many(2),
      (r) => ({ ...r, projects: [fakeRow(0, { history_only: true, root_status: "unverified" })], total: 1 }),
    ],
    [
      "a history row that is ready",
      many(2),
      (r) => ({
        ...r,
        projects: [fakeRow(0, { history_only: true, owner: { slot: "none", active: false } })],
        total: 1,
      }),
    ],
    [
      "a live row with no slot",
      many(2),
      (r) => ({ ...r, projects: [fakeRow(0, { owner: { slot: "none", active: false } })], total: 1 }),
    ],
    [
      "a root status outside the set",
      many(2),
      (r) => ({ ...r, projects: [fakeRow(0, { root_status: "weird" })], total: 1 }),
    ],
    ["a view that is not hex", many(2), (r) => ({ ...r, projects: [fakeRow(0, { view: "nope" })], total: 1 })],
    ["a reply that is not a directory at all", many(2), () => ({ ok: true })],
  ]
  for (const [what, rows, bend] of cases) {
    const fake = peer(rows, bend)
    await assert.rejects(
      readDirectory({ call: fake.call }),
      (error) => {
        const out = safeFailure(error)
        return out.ok === false && !JSON.stringify(out).includes("C:/x")
      },
      what,
    )
    assert.ok(fake.calls.length <= 5, `${what}: too many calls`)
  }
  // The registry may legitimately have an offline, replaced and history row: they are valid directory facts.
  const mixed = [
    fakeRow(0),
    fakeRow(1, { root_status: "offline" }),
    fakeRow(2, { root_status: "replaced" }),
    fakeRow(3, { history_only: true, root_status: "unverified", owner: { slot: "none", active: false } }),
  ]
  assert.equal((await readDirectory({ call: peer(mixed).call })).rows.length, 4)
})

test("directory: a peer that never stops paging is cut off after a bounded number of pages", async () => {
  let calls = 0
  const call = async (_op: string, args: Record<string, unknown>) => {
    calls++
    const offset = (args["offset"] as number | undefined) ?? 0
    return {
      source: "directory",
      registry_revision: 1,
      page: hex(5),
      total: 64,
      offset,
      next: offset + 1,
      projects: [fakeRow(offset)],
    }
  }
  await assert.rejects(readDirectory({ call }))
  assert.ok(calls <= 5, `${calls} calls`)
})

// ---------------------------------------------------------------------------------------------------------------------------
// One monotonic budget

test("budget: the clock is monotonic and elapsed, and a reply that arrives after the budget was spent is a timeout", async () => {
  let now = 1000
  const remaining = deadlineOf(500, () => now)
  assert.equal(remaining(), 500)
  now += 200
  assert.equal(remaining(), 300)
  // A wall clock moved backward changes nothing: only the injected monotonic clock counts.
  const realNow = Date.now
  Date.now = () => 1
  try {
    now += 299
    assert.equal(remaining(), 1)
  } finally {
    Date.now = realNow
  }
  now += 1
  assert.throws(
    () => remaining(),
    (error) => {
      const out = safeFailure(error)
      return out.code === "timeout" && out.ok === false
    },
  )
})

test("budget: the production call path asks again AFTER the reply, so a late reply never wins, with the control succeeding first", async () => {
  // The same wrapper every call of the command goes through, with a fake client whose reply takes "time" on the injected clock.
  const run = async (take: number, answer: unknown = { source: "directory" }) => {
    let now = 0
    const remaining = deadlineOf(100, () => now)
    const client = {
      call: async (_op: string, _args: Record<string, unknown>, timeoutMs?: number) => {
        // It was given only what was left, and the reply arrives after `take` more milliseconds.
        assert.equal(timeoutMs, 100)
        now += take
        return answer
      },
    }
    return boundedCall(client, remaining)("project.list", {})
  }
  assert.deepEqual(await run(50), { source: "directory" }, "control: a reply inside the budget is a result")
  await assert.rejects(run(150), (error) => safeFailure(error).code === "timeout")
  await assert.rejects(run(100), (error) => safeFailure(error).code === "timeout", "an exactly spent budget is spent")
  await assert.rejects(
    run(10, [1, 2]),
    (error) => safeFailure(error).code === "unavailable",
    "a reply that is not an object",
  )
  await assert.rejects(run(10, "text"), (error) => safeFailure(error).code === "unavailable")
  // A failure of the client is closed too: its sentence is not carried.
  const failing = boundedCall(
    {
      call: async () => {
        throw new ServiceError("principal_refused", "PEER-SENTENCE", { reason: "held" })
      },
    },
    deadlineOf(100, () => 0),
  )
  await assert.rejects(failing("x", {}), (error) => {
    const out = safeFailure(error)
    return out["reason"] === "held" && !JSON.stringify(out).includes("PEER-SENTENCE")
  })
})

test("budget: a directory whose LAST page arrives after the budget is spent returns no data at all", async () => {
  let now = 0
  const remaining = deadlineOf(100, () => now)
  let served = 0
  const rows = many(40)
  const client = {
    call: async (_op: string, args: Record<string, unknown>, _timeoutMs?: number) => {
      served++
      const offset = (args["offset"] as number | undefined) ?? 0
      const slice = rows.slice(offset, offset + 16)
      // Each page "takes" 30 ms on the injected clock, so the third and last page lands at 90 and a slower peer at 120.
      now += served === 3 ? 30 : 30
      return {
        source: "directory",
        registry_revision: 7,
        page: hex(777),
        total: rows.length,
        offset,
        ...(offset + slice.length < rows.length ? { next: offset + slice.length } : {}),
        projects: slice,
      }
    },
  }
  const ok = await readDirectory({ call: boundedCall(client, remaining) })
  assert.equal(ok.rows.length, 40, "control: all three pages inside the budget")
  now = 0
  served = 0
  const slow = {
    call: async (...a: Parameters<typeof client.call>) => ((now += served === 2 ? 70 : 0), client.call(...a)),
  }
  await assert.rejects(
    readDirectory({
      call: boundedCall(
        slow,
        deadlineOf(100, () => now),
      ),
    }),
    (error) => safeFailure(error).code === "timeout",
  )
})

// ---------------------------------------------------------------------------------------------------------------------------
// The lifecycle record a running service reports, against the verified handshake

test("lifecycle: only the identity the verified handshake proved is reported, and a record that disagrees or is malformed is nothing", () => {
  const id = "c".repeat(32)
  const inc = "d".repeat(32)
  const verified = { service_id: id, generation: 4, incarnation: inc }
  const record = (over: Record<string, unknown> = {}) => ({
    service_id: id,
    generation: 4,
    incarnation: inc,
    pid: 1234,
    version: "9.9.9",
    endpoint: { port: 1 },
    nested: { deep: ["SECRET-NESTED"] },
    ...over,
  })
  const good = lifecycleIdentity(record(), verified)
  assert.deepEqual(good, { service_id: id, generation: 4, incarnation: inc })
  // Nothing else the record said is ever returned: no pid, no version, no endpoint, no nested content.
  assert.equal(JSON.stringify(good).includes("SECRET-NESTED"), false)
  assert.deepEqual(Object.keys(good!).sort(), ["generation", "incarnation", "service_id"])
  // A service generation is a safe integer and not the registry's counter: a high one is valid, and it still has to match.
  const high = { ...verified, generation: 10 ** 12 }
  assert.deepEqual(lifecycleIdentity(record({ generation: 10 ** 12 }), high), {
    service_id: id,
    generation: 10 ** 12,
    incarnation: inc,
  })
  assert.equal(lifecycleIdentity(record({ generation: 10 ** 12 }), verified), null)
  const mismatches: Array<[string, unknown, typeof verified | undefined]> = [
    ["another id", record({ service_id: "e".repeat(32) }), verified],
    ["another generation", record({ generation: 5 }), verified],
    ["another incarnation", record({ incarnation: "e".repeat(32) }), verified],
    ["no verified handshake", record(), undefined],
    ["a record that is null", null, verified],
    ["a record that is an array", [], verified],
    ["a record that is text", "running", verified],
    ["an id that is not hex", record({ service_id: "not-a-hex-id" }), { ...verified, service_id: "not-a-hex-id" }],
    [
      "an incarnation that is not hex",
      record({ incarnation: "x".repeat(32) }),
      { ...verified, incarnation: "x".repeat(32) },
    ],
    ["a generation that is not whole", record({ generation: 1.5 }), { ...verified, generation: 1.5 }],
    ["a negative generation", record({ generation: -1 }), { ...verified, generation: -1 }],
    ["an unsafe generation", record({ generation: 2 ** 53 }), { ...verified, generation: 2 ** 53 }],
    ["a generation that is text", record({ generation: "4" }), { ...verified, generation: "4" } as never],
    ["a missing id", record({ service_id: undefined }), verified],
    ["an id that is an object", record({ service_id: { a: 1 } }), verified],
  ]
  for (const [what, value, handshake] of mismatches) assert.equal(lifecycleIdentity(value, handshake), null, what)
})
