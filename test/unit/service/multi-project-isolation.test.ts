/**
 * The passive multi project view on the protected user service (OC21-A36 S1), through the REAL elected service, the real protected
 * channel and real clients. See multi-project-fixture.ts for exactly what is real and what is stubbed (the folder access report and the
 * clocks). The project states below are written by real runtimes that are closed (or, for the busy one, left holding its lease) in
 * disposable roots with an in memory credential store and a scripted adapter. The SERVICE starts no runtime, no provider and no model,
 * holds no lease, takes no queue item and writes nothing into any project, and every case that reads checks exactly that.
 */
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs"
import { join, relative } from "node:path"
import { test } from "node:test"
import { CredentialStore, MemoryBackend } from "../../../src/runtime/credentials.js"
import { NativeRuntime } from "../../../src/runtime/runtime.js"
import { defaultSettings, validSettings } from "../../../src/runtime/settings.js"
import { SecureClient } from "../../../src/service/secure-transport.js"
import { ServiceServer } from "../../../src/service/server.js"
import { readDiscovery } from "../../../src/service/state.js"
import { Actor, type WorkspaceRegistry } from "../../../src/service/workspaces.js"
import { FakeProvider } from "../runtime/fake-provider.js"
import { ScriptedAdapter } from "../runtime/scripted-provider.js"
import {
  asClient,
  codeIs,
  issue,
  op,
  profile,
  ready,
  refusedWith,
  releaseAll,
  world,
  type Directory,
  type Row,
} from "./multi-project-fixture.js"

// ---------------------------------------------------------------------------------------------------------------------------
// Helpers

const ROW_KEYS = ["generation", "history_only", "name", "owner", "root_status", "selected", "view", "workspace_id"]
const OBSERVE_KEYS = [
  "generation",
  "name",
  "owner",
  "registry_revision",
  "root_status",
  "selected",
  "stored",
  "view",
  "workspace_id",
]
const STORED_KEYS = [
  "activation",
  "agents",
  "ledger",
  "runtime_holder",
  "source",
  "stop_recorded",
  "storage",
  "unknown",
  "work_waiting",
]

/** Every file under a folder (relative name and bytes), optionally leaving some names out, as one digest and a sorted list. */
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

/** The only destination any fixture runtime is configured with: an owned ephemeral listener that must never receive a request. */
const settings = (base: string) => {
  const s = defaultSettings()
  s.providers = [
    {
      id: "fake",
      kind: "openai-compatible",
      base_url: base,
      credential: { source: "none" },
      default_model: "scripted-model",
    },
  ]
  s.master.provider = "fake"
  s.master.model = "scripted-model"
  return validSettings(s)
}
const runtimeIn = (root: string, base: string, adapter = new ScriptedAdapter(() => ({ text: "ok" }))) => {
  const valid = settings(base)
  const runtime = new NativeRuntime({
    projectDir: root,
    loadSettings: () => valid,
    saveSettings: (next) => next,
    credentials: new CredentialStore(new MemoryBackend(), {}),
    adapterFor: () => adapter,
  })
  return { runtime, adapter }
}

type Kind = "idle" | "queued" | "stopped" | "busy"
/** Writes a real saved state of one kind in a root. A busy one stays open, holding its lease, until the test ends. */
async function stateOf(
  kind: Kind,
  root: string,
  base: string,
  onClose: (fn: () => Promise<unknown> | unknown) => void,
): Promise<ScriptedAdapter | null> {
  if (kind === "busy") {
    const { runtime, adapter } = runtimeIn(root, base, new ScriptedAdapter(() => ({ hang: true })))
    // Closed by the profile's own teardown, newest first, BEFORE the folder is removed.
    onClose(() => runtime.close())
    runtime.start()
    runtime.chat("long work")
    const until = Date.now() + 8000
    while (adapter.requests.length < 1) {
      if (Date.now() > until) throw new Error("the busy fixture never reached its request")
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    return adapter
  }
  const { runtime } = runtimeIn(root, base)
  if (kind === "queued") runtime.chat("queued work that nothing may consume")
  if (kind === "stopped") {
    runtime.start()
    runtime.emergencyStop()
  }
  runtime.flush()
  await runtime.close()
  return null
}

const registryOf = (w: { server: ServiceServer }) =>
  (w.server as unknown as { workspace: { registry: WorkspaceRegistry } }).workspace.registry
const slotsOf = (w: { server: ServiceServer }) =>
  (w.server as unknown as { projectService: { owners: { size: number } } }).projectService.owners.size
const operatorActor = (w: { dir: string }) => {
  const discovery = readDiscovery(w.dir)!
  return Actor.fromVerified({
    service_id: discovery.service_id,
    service_generation: discovery.generation,
    client_id: "operator-console",
    session: "session-for-the-test",
    connection_order: 1,
    principal: "operator",
    authorize: () => true,
  })
}
const sortedIds = (ids: string[]) => [...ids].sort()

// ---------------------------------------------------------------------------------------------------------------------------
// Opt in, cold opt out, partial configurations, scopes and the holds

test("opt in: a service without the project option offers nothing, the scope cannot be granted and no status fact exists", async (t) => {
  const r = await ready(t, { projects: false })
  const status = (await r.operator.call("service.status", {})) as {
    projects?: unknown
    agents?: unknown
    registry?: unknown
  }
  assert.equal(status.projects, undefined)
  assert.ok(status.agents && status.registry)
  for (const name of ["project.list", "project.observe", "project.activate"])
    await assert.rejects(r.operator.call(name, {}), codeIs("unsupported"), name)
  await assert.rejects(
    r.operator.call("principal.issue", {
      operation_id: op(),
      client_id: "client-nope-01",
      scope: ["workspace", "project_observe"],
    }),
    codeIs("bad_request"),
  )
  const plain = await issue(r.operator, "client-plain-01", ["workspace"])
  const client = await asClient(r.w, plain)
  t.after(() => client.close())
  await assert.rejects(client.call("project.list", {}), codeIs("unsupported"))
})

test("opt in: asked for without the protected channel, the registry or the agent catalog it refuses to start and starts nothing", async (t) => {
  const { base, onClose } = profile(t)
  void onClose
  const dir = join(base, "service")
  const combos: Array<Record<string, boolean>> = [
    { projects: true },
    { projects: true, secure: true },
    { projects: true, registry: true },
    { projects: true, agents: true },
    { projects: true, secure: true, registry: true },
    { projects: true, secure: true, agents: true },
    { projects: true, registry: true, agents: true },
  ]
  for (const combo of combos) {
    const server = new ServiceServer({ dir, version: "test", ...combo })
    await assert.rejects(server.start(), codeIs("secure_unavailable"), JSON.stringify(combo))
    assert.equal(readDiscovery(dir), null, "nothing was started: " + JSON.stringify(combo))
  }
})

test("opt in: the project port cannot be passed through the secure options, and status reports exactly what is offered", async (t) => {
  const r = await ready(t)
  const status = (await r.operator.call("service.status", {})) as {
    projects: { supported: boolean; mode: string; state: string; hold: unknown; actions: string[] }
  }
  assert.deepEqual(status.projects, {
    supported: true,
    mode: "passive",
    state: "released",
    hold: null,
    actions: ["list", "observe"],
  })
  // An option smuggled through the secure settings is stripped, never honored: a plain registry and agents owner has no project op.
  const { base } = profile(t)
  const server = new ServiceServer({
    dir: join(base, "service"),
    version: "test",
    secure: { projects: { handle: () => ({ smuggled: true }) } } as never,
    registry: true,
    agents: true,
    access: {
      platform: "win32",
      intervalMs: 3_600_000,
      capMs: 120_000,
      inspect: (paths) =>
        Promise.resolve({
          user: "S-1-5-21-111-222-333-1001",
          entries: paths.map((path) => ({
            path,
            reparse: false,
            owner: "S-1-5-21-111-222-333-1001",
            rules: [{ sid: "S-1-5-21-111-222-333-1001", type: "Allow" as const }],
          })),
        }),
    },
  })
  t.after(() => server.stop().catch(() => undefined))
  await server.start()
  const operator = await SecureClient.operator({ timeoutMs: 5000 })
  t.after(() => operator.close())
  await assert.rejects(operator.call("project.list", {}), codeIs("unsupported"))
  assert.equal(((await operator.call("service.status", {})) as { projects?: unknown }).projects, undefined)
})

test("held: before the registry and the catalog are released nothing is shown, even on a guessed identifier", async (t) => {
  const w = await world(t)
  const operator = await SecureClient.operator({ timeoutMs: 5000 })
  t.after(() => operator.close())
  const held = (await operator.call("service.status", {})) as { projects: { state: string; hold: string } }
  assert.equal(held.projects.state, "held")
  await assert.rejects(operator.call("project.list", {}), refusedWith("held"))
  await assert.rejects(
    operator.call("project.observe", { workspace_id: "guessed-id-0001", expected_generation: 1, view: "a".repeat(32) }),
    refusedWith("held"),
  )
  void w
})

test("scopes: project_observe needs workspace in the same grant, a client needs both, and reserved and unknown actions are refused", async (t) => {
  const r = await ready(t)
  const ws = await r.enroll("one")
  await assert.rejects(
    r.operator.call("principal.issue", {
      operation_id: op(),
      client_id: "client-bad-0001",
      scope: ["project_observe"],
    }),
    codeIs("bad_request"),
  )
  await assert.rejects(
    r.operator.call("principal.issue", {
      operation_id: op(),
      client_id: "client-bad-0002",
      scope: ["project_observe", "status"],
    }),
    codeIs("bad_request"),
  )
  const full = await r.observer("client-full-001", [ws])
  const lacking: Array<[string, string[]]> = [
    ["client-wsonly-1", ["workspace"]],
    ["client-status-1", ["status"]],
    ["client-disc-001", ["workspace", "agent_discover"]],
    ["client-report-1", ["agent_report"]],
  ]
  for (const [name, scope] of lacking) {
    const grant = await issue(r.operator, name, scope)
    const client = await asClient(r.w, grant)
    t.after(() => client.close())
    await assert.rejects(client.call("project.list", {}), refusedWith("scope"), name)
    await assert.rejects(
      client.call("project.observe", { workspace_id: ws.id, expected_generation: 1, view: "a".repeat(32) }),
      refusedWith("scope"),
      name,
    )
  }
  for (const action of ["activate", "detach", "task", "stop", "drain", "receipts", "resume"]) {
    await assert.rejects(r.operator.call("project." + action, {}), refusedWith("reserved"), action)
    await assert.rejects(
      full.client.call("project." + action, { workspace_id: ws.id }),
      refusedWith("reserved"),
      action,
    )
  }
  for (const name of ["project.", "project.List", "project.x", "project.list.more"])
    await assert.rejects(r.operator.call(name, {}), refusedWith("unsupported"), name)
  await assert.rejects(r.operator.call("project.list", { extra: 1 }), refusedWith("invalid"))
})

// ---------------------------------------------------------------------------------------------------------------------------
// Independent clients, the directory and the exact view

test("two clients with their own grants, four roots with the same label: independent selections, no cross root facts, an exact wire allowlist", async (t) => {
  const r = await ready(t)
  const roots = [
    await r.enroll("same"),
    await r.enroll("same", "p2"),
    await r.enroll("same", "p3"),
    await r.enroll("same", "p4"),
  ]
  const [a, b, c, d] = roots
  const one = await r.observer("client-one-0001", [a!, b!])
  const two = await r.observer("client-two-0001", [c!, d!])
  await one.select(a!)
  await two.select(c!)
  const mine = await one.list()
  const yours = await two.list()
  assert.deepEqual(sortedIds(mine.projects.map((p) => p.workspace_id)), sortedIds([a!.id, b!.id]))
  assert.deepEqual(sortedIds(yours.projects.map((p) => p.workspace_id)), sortedIds([c!.id, d!.id]))
  assert.deepEqual(
    mine.projects.map((p) => [p.workspace_id === a!.id, p.selected]).filter(([isA]) => isA),
    [[true, true]],
  )
  // The wire carries an allowlist and nothing else: no root, identity, selector, key or grant generation, ever.
  for (const row of [...mine.projects, ...yours.projects]) {
    assert.deepEqual(Object.keys(row).sort(), ROW_KEYS)
    assert.deepEqual(Object.keys(row.owner).sort(), ["active", "slot"])
    assert.equal(row.owner.active, false)
  }
  assert.deepEqual(Object.keys(mine).sort(), ["offset", "page", "projects", "registry_revision", "source", "total"])
  const row = mine.projects.find((p) => p.workspace_id === a!.id)!
  const seen = (await one.observe(a!, row.view)) as Record<string, unknown> & { stored: Record<string, unknown> }
  assert.deepEqual(Object.keys(seen).sort(), OBSERVE_KEYS)
  assert.deepEqual(Object.keys(seen.stored).sort(), STORED_KEYS)
  const wire = JSON.stringify([mine, yours, seen])
  for (const root of roots) {
    assert.equal(wire.includes(root!.root), false, "a path reached the wire")
    assert.equal(wire.toLowerCase().includes(root!.root.toLowerCase().replace(/\\/g, "\\\\")), false)
  }
  for (const secret of [
    one.grant.grant_id,
    one.grant.key,
    two.grant.grant_id,
    two.grant.key,
    "grant_generation",
    "identity",
  ])
    assert.equal(wire.includes(secret), false, "internal data reached the wire: " + secret)
  // No cross root facts: the other client's roots and its exact view are refused as if they did not exist.
  await assert.rejects(two.observe(a!, row.view), refusedWith("not_visible"))
  await assert.rejects(two.observe({ id: "x".repeat(16), generation: 1 }, row.view), refusedWith("not_visible"))
  await assert.rejects(one.observe(c!, yours.projects[0]!.view), refusedWith("not_visible"))
  // Changing one client's selection changes nothing for the other.
  const before = await two.list()
  await one.select(b!)
  const after = await two.list()
  assert.deepEqual(
    before.projects.map((p) => [p.workspace_id, p.selected]),
    after.projects.map((p) => [p.workspace_id, p.selected]),
  )
})

test("observe: the exact view from list is required, and A to B to A, a reconnect and a changed registry all end it", async (t) => {
  const r = await ready(t)
  const [a, b] = [await r.enroll("alpha"), await r.enroll("beta")]
  const c = await r.observer("client-view-001", [a, b])
  await c.select(a)
  const first = (await c.list()).projects.find((p) => p.workspace_id === a.id)!
  // Required arguments: nothing without the view, a wrong generation, a malformed view, a view for another registration.
  await assert.rejects(
    c.client.call("project.observe", { workspace_id: a.id, expected_generation: a.generation }),
    refusedWith("invalid"),
  )
  await assert.rejects(
    c.client.call("project.observe", { workspace_id: a.id, view: first.view }),
    refusedWith("invalid"),
  )
  await assert.rejects(c.observe(a, "nothex"), refusedWith("invalid"))
  await assert.rejects(
    c.observe({ id: a.id, generation: a.generation + 1 }, first.view),
    refusedWith("stale_generation"),
  )
  await assert.rejects(c.observe(a, "0".repeat(32)), refusedWith("stale_view"))
  assert.ok(await c.observe(a, first.view))
  // A to B to A: the same registration, the same slot, the same names, and the first view is still dead.
  await c.select(b)
  // While B is selected, A is not selected: that is the answer, whatever view is shown. After B to A the OLD views are stale.
  await assert.rejects(c.observe(a, first.view), refusedWith("not_selected"))
  const whileB = (await c.list()).projects.find((p) => p.workspace_id === a.id)!
  await assert.rejects(c.observe(a, whileB.view), refusedWith("not_selected"))
  await c.select(a)
  await assert.rejects(c.observe(a, first.view), refusedWith("stale_view"))
  await assert.rejects(c.observe(a, whileB.view), refusedWith("stale_view"))
  const second = (await c.list()).projects.find((p) => p.workspace_id === a.id)!
  assert.notEqual(second.view, first.view)
  assert.ok(await c.observe(a, second.view))
  // A reconnect of the same grant is a newer connection: the old view and the old connection are over, a fresh list works.
  const again = await asClient(r.w, c.grant)
  t.after(() => again.close())
  // Before it attaches, the new connection is not the client's registry session: it sees nothing, by the registry's own check.
  await assert.rejects(again.call("project.list", {}), refusedWith("stale_session"))
  await again.call("workspace.attach", { operation_id: op(), expected_revision: await r.revision() })
  await assert.rejects(
    again.call("project.observe", { workspace_id: a.id, expected_generation: a.generation, view: second.view }),
    refusedWith("stale_view"),
  )
  await assert.rejects(c.observe(a, second.view), (error) => (error as { code?: string }).code !== undefined)
  const fresh = ((await again.call("project.list", {})) as Directory).projects.find((p) => p.workspace_id === a.id)!
  assert.ok(
    await again.call("project.observe", { workspace_id: a.id, expected_generation: a.generation, view: fresh.view }),
  )
  // Any change to the registry (here an unrelated grant) ends an outstanding view.
  const other = await r.enroll("gamma")
  await assert.rejects(
    again.call("project.observe", { workspace_id: a.id, expected_generation: a.generation, view: fresh.view }),
    refusedWith("stale_view"),
  )
  void other
})

test("operator: it names two different targets on one connection without a persisted selection and changes no client selection", async (t) => {
  const r = await ready(t)
  const [a, b, c] = [await r.enroll("alpha"), await r.enroll("beta"), await r.enroll("gamma")]
  const one = await r.observer("client-oper-001", [a, b])
  await one.select(a)
  const selectionBefore = await one.client.call("workspace.selection", {})
  const listed = await r.opList()
  assert.equal(listed.total, 3)
  assert.deepEqual(sortedIds(listed.projects.map((p) => p.workspace_id)), sortedIds([a.id, b.id, c.id]))
  assert.ok(
    listed.projects.every((p) => p.selected === false),
    "an operator has no persisted selection",
  )
  const viewOf = (ws: { id: string }) => listed.projects.find((p) => p.workspace_id === ws.id)!.view
  const first = (await r.operator.call("project.observe", {
    workspace_id: a.id,
    expected_generation: a.generation,
    view: viewOf(a),
  })) as { workspace_id: string }
  const second = (await r.operator.call("project.observe", {
    workspace_id: c.id,
    expected_generation: c.generation,
    view: viewOf(c),
  })) as { workspace_id: string }
  assert.deepEqual([first.workspace_id, second.workspace_id], [a.id, c.id])
  // A view for one target is not a view for another, and an operator cannot observe a stale one.
  await assert.rejects(
    r.operator.call("project.observe", { workspace_id: b.id, expected_generation: b.generation, view: viewOf(a) }),
    refusedWith("stale_view"),
  )
  await assert.rejects(
    r.operator.call("project.observe", { workspace_id: a.id, expected_generation: a.generation, view: "f".repeat(32) }),
    refusedWith("stale_view"),
  )
  assert.deepEqual(await one.client.call("workspace.selection", {}), selectionBefore)
  assert.equal(((await one.list()).projects.find((p) => p.workspace_id === a.id) as Row).selected, true)
  // An operator cannot lend its identity: a client's own list is only what the client's grants show.
  assert.deepEqual(sortedIds((await one.list()).projects.map((p) => p.workspace_id)), sortedIds([a.id, b.id]))
})

test("directory pages: stable reads cover every row exactly once, and a change, another client or another instance mid sequence refuses", async (t) => {
  const r = await ready(t)
  const made = []
  for (let n = 0; n < 20; n++) made.push(await r.enroll("project-" + String(n).padStart(2, "0")))
  const ids = sortedIds(made.map((m) => m.id))
  const collect = async (list: (args?: Record<string, unknown>) => Promise<Directory>) => {
    const seen: string[] = []
    let page = await list({ limit: 8 })
    for (;;) {
      seen.push(...page.projects.map((p) => p.workspace_id))
      if (page.next === undefined) break
      page = await list({ limit: 8, offset: page.next, page: page.page, revision: page.registry_revision })
    }
    return seen
  }
  const stable = await collect(r.opList)
  assert.deepEqual(stable, ids, "every row once, in a stable order")
  const first = await r.opList({ limit: 8 })
  assert.equal(first.next, 8)
  // A continuation without its token, with another revision or with the token of another connection is refused.
  await assert.rejects(r.opList({ limit: 8, offset: 8 }), refusedWith("stale_view"))
  await assert.rejects(
    r.opList({ limit: 8, offset: 8, page: first.page, revision: first.registry_revision + 1 }),
    refusedWith("stale_view"),
  )
  await assert.rejects(
    r.opList({ limit: 8, offset: 8, page: "0".repeat(32), revision: first.registry_revision }),
    refusedWith("stale_view"),
  )
  const second = await r.operator.call("project.list", {
    limit: 8,
    offset: 8,
    page: first.page,
    revision: first.registry_revision,
  })
  assert.ok(second)
  // A registry change in the middle of a sequence refuses the continuation, and a fresh start works.
  await r.enroll("late-arrival")
  await assert.rejects(
    r.opList({ limit: 8, offset: 8, page: first.page, revision: first.registry_revision }),
    refusedWith("stale_view"),
  )
  assert.equal((await collect(r.opList)).length, 21)
  // Another client (different principal, session and connection) cannot reuse the first page's token.
  const client = await r.observer("client-page-001", made.slice(0, 12))
  const mine = await client.list({ limit: 8 })
  assert.equal(mine.next, 8)
  const theirs = await r.opList({ limit: 8 })
  await assert.rejects(
    client.list({ limit: 8, offset: 8, page: theirs.page, revision: theirs.registry_revision }),
    refusedWith("stale_view"),
  )
  // After a restart the incarnation differs. The restarted owner is held, which is itself proven, and an old page is not current.
  const oldPage = await r.opList({ limit: 8 })
  await r.w.restart()
  const operator2 = await SecureClient.operator({ timeoutMs: 5000 })
  t.after(() => operator2.close())
  await assert.rejects(operator2.call("project.list", { limit: 8 }), refusedWith("held"))
  await releaseAll(operator2)
  // The old page continuation against the NEW instance is really tried, and it is refused whatever its inputs look like.
  await assert.rejects(
    operator2.call("project.list", { limit: 8, offset: 8, page: oldPage.page, revision: oldPage.registry_revision }),
    refusedWith("stale_view"),
  )
  // Then full coverage with fresh pages. The registrations are history only after a restart, so the rows are the same set.
  const covered: string[] = []
  let again = (await operator2.call("project.list", { limit: 8 })) as Directory
  for (;;) {
    covered.push(...again.projects.map((p) => p.workspace_id))
    if (again.next === undefined) break
    again = (await operator2.call("project.list", {
      limit: 8,
      offset: again.next,
      page: again.page,
      revision: again.registry_revision,
    })) as Directory
  }
  assert.equal(covered.length, new Set(covered).size, "a row repeated")
  assert.equal(covered.length, 21, "every registration appeared exactly once on the fresh pages")
})

test("limits: 64 registrations list in pages of at most 24 KB, slots stay at the registry's bound, and withdrawal reclaims without a read", async (t) => {
  const r = await ready(t)
  const made = []
  for (let n = 0; n < 64; n++) made.push(await r.enroll("p" + String(n).padStart(2, "0")))
  const keep = made.slice(0, 2)
  const restricted = await r.observer("client-limit-001", keep)
  const all: Directory["projects"] = []
  let page = await r.opList({ limit: 16 })
  for (;;) {
    all.push(...page.projects)
    assert.ok(Buffer.byteLength(JSON.stringify(page)) <= 24 * 1024 + 512, "a page is bounded")
    assert.ok(page.projects.length <= 16)
    if (page.next === undefined) break
    page = await r.opList({ limit: 16, offset: page.next, page: page.page, revision: page.registry_revision })
  }
  assert.equal(all.length, 64)
  assert.equal(new Set(all.map((p) => p.workspace_id)).size, 64)
  assert.equal(slotsOf(r.w), 64, "one slot per registration, never more")
  await assert.rejects(r.opList({ limit: 17 }), refusedWith("invalid"))
  await assert.rejects(r.opList({ limit: 0 }), refusedWith("invalid"))
  // A restricted observer looking at two roots does not retire anyone else's slot.
  assert.equal((await restricted.list()).projects.length, 2)
  assert.equal(slotsOf(r.w), 64)
  // Withdrawal of 40 registrations, none of them ever read again, is reclaimed by the next call from any principal.
  for (const ws of made.slice(24)) await r.remove(ws)
  assert.equal((await restricted.list()).projects.length, 2)
  assert.equal(slotsOf(r.w), 24, "withdrawn registrations kept no slot")
  assert.equal((await r.opList()).total, 24)
})

// ---------------------------------------------------------------------------------------------------------------------------
// The saved state, read passively: 100 checks and nothing changes

test("100 passive checks over a stopped, a queued, a busy and an idle project: stored facts only and zero writes, leases, queue changes or calls", async (t) => {
  const r = await ready(t)
  // The only destination any fixture runtime knows is an owned ephemeral listener, and it must end the test with no request.
  const origin = await new FakeProvider().start()
  r.w.onClose(() => origin.stop())
  const kinds: Kind[] = ["stopped", "queued", "busy", "idle"]
  const roots = [] as Array<{ id: string; generation: number; root: string; kind: Kind }>
  let busy: ScriptedAdapter | null = null
  for (const kind of kinds) {
    const ws = await r.enroll("same-label", "kind-" + kind)
    busy = (await stateOf(kind, ws.root, origin.base, r.w.onClose)) ?? busy
    roots.push({ ...ws, kind })
  }
  // Four independent clients, each attached, granted and SELECTED before anything is measured: a selection is a write, so none
  // happens inside the measurement.
  const clients = [] as Array<Awaited<ReturnType<typeof r.observer>>>
  for (const ws of roots) {
    const c = await r.observer("client-" + ws.kind + "-001", [ws])
    await c.select(ws)
    clients.push(c)
  }
  // Settle: let the live busy runtime finish what it does by itself after setup, then take every baseline.
  await new Promise((resolve) => setTimeout(resolve, 400))
  const adapterCalls = busy!.requests.length
  assert.equal(adapterCalls, 1, "setup made exactly the one request that left the busy runtime holding its lease")
  const serviceFiles = (name: string) => readFileSync(join(r.w.dir, name)).toString("base64")
  const registryBefore = [serviceFiles("workspaces.json"), serviceFiles("agents.json")]
  const serviceBefore = digest(r.w.dir, ["discovery.json", "state.json", "service.lock"])
  const snapshot = () => roots.map((ws) => digest(ws.root))
  const before = snapshot()
  const leaseOf = (ws: { root: string }) =>
    readFileSync(join(ws.root, ".opencomms", "runtime", "runtime.lock")).toString("base64")
  const leaseBefore = roots.filter((ws) => ws.kind === "busy").map(leaseOf)
  const expected: Record<Kind, (s: Record<string, unknown>) => void> = {
    idle: (s) =>
      assert.deepEqual(
        [s["activation"], s["storage"], s["work_waiting"], s["stop_recorded"]],
        ["inactive", "read", false, false],
      ),
    queued: (s) => assert.deepEqual([s["activation"], s["storage"], s["work_waiting"]], ["inactive", "read", true]),
    stopped: (s) => assert.deepEqual([s["activation"], s["storage"], s["stop_recorded"]], ["inactive", "read", true]),
    busy: (s) =>
      assert.deepEqual([s["activation"], s["runtime_holder"]], ["owned_elsewhere", "lease_present_unproven"]),
  }
  let checks = 0
  for (let round = 0; round < 25; round++) {
    for (let n = 0; n < roots.length; n++) {
      const ws = roots[n]!
      const c = clients[n]!
      const row = (await c.list()).projects.find((p) => p.workspace_id === ws.id)!
      const seen = (await c.observe(ws, row.view)) as { stored: Record<string, unknown>; owner: { active: boolean } }
      assert.equal(seen.stored["source"], "stored")
      assert.equal(seen.owner.active, false)
      expected[ws.kind](seen.stored)
      checks++
    }
  }
  assert.equal(checks, 100)
  assert.deepEqual(
    [serviceFiles("workspaces.json"), serviceFiles("agents.json")],
    registryBefore,
    "the registry or the catalog was written by a read",
  )
  assert.deepEqual(
    digest(r.w.dir, ["discovery.json", "state.json", "service.lock"]),
    serviceBefore,
    "a stable service record changed (names and bytes)",
  )
  assert.deepEqual(snapshot(), before, "a project folder changed: a write, a lease, a queue change or a new file")
  assert.deepEqual(roots.filter((ws) => ws.kind === "busy").map(leaseOf), leaseBefore, "a lease was taken or changed")
  assert.equal(busy!.requests.length, adapterCalls, "an adapter request was made after setup")
  assert.equal(r.w.inspected.length, 100, "one read of one project per observation, and none for a directory")
  // On the normal path, in the test: the owned destination received nothing at all, from the setup runtimes or from the service.
  assert.equal(origin.requests.length, 0, "a request reached the owned destination")
})

test("a directory never reads a project: listing every registration reads no saved state at all", async (t) => {
  const r = await ready(t)
  const made = []
  for (let n = 0; n < 5; n++) made.push(await r.enroll("p" + n))
  const c = await r.observer("client-nodir-001", made)
  for (let n = 0; n < 10; n++) {
    await r.opList()
    await c.list()
  }
  assert.equal(r.w.inspected.length, 0)
})

test("a denied, withdrawn or unselected principal causes no read of any project file", async (t) => {
  const r = await ready(t)
  const [a, b] = [await r.enroll("alpha"), await r.enroll("beta")]
  const c = await r.observer("client-deny-0001", [a, b])
  await c.select(a)
  const bRow = (await c.list()).projects.find((p) => p.workspace_id === b.id)!
  await assert.rejects(c.observe(b, bRow.view), refusedWith("not_selected"))
  await assert.rejects(c.observe({ id: "z".repeat(16), generation: 1 }, bRow.view), refusedWith("not_visible"))
  const stranger = await r.observer("client-stranger-1", [])
  await assert.rejects(stranger.observe(a, bRow.view), refusedWith("not_visible"))
  await r.remove(b)
  await assert.rejects(c.observe(b, bRow.view), refusedWith("not_visible"))
  assert.equal(r.w.inspected.length, 0)
})

// ---------------------------------------------------------------------------------------------------------------------------
// Freshness, expiry, revocation and a change in the middle of the one read

test("grant expiry and revocation: an expired or revoked principal sees nothing, with no wall clock wait", async (t) => {
  const r = await ready(t)
  const ws = await r.enroll("alpha")
  const short = await r.observer("client-short-001", [ws], ["workspace", "project_observe"], 5000)
  await short.select(ws)
  const view = (await short.list()).projects[0]!.view
  assert.ok(await short.observe(ws, view))
  r.w.clock.grants += 6000
  await assert.rejects(short.list(), (error) => (error as { code?: string }).code !== undefined)
  await assert.rejects(asClient(r.w, short.grant))
  // Revocation by the operator ends a live principal at its next request.
  const live = await r.observer("client-revoke-001", [ws])
  await live.select(ws)
  assert.ok(await live.list())
  await r.operator.call("principal.revoke", { operation_id: op(), grant_id: live.grant.grant_id })
  await assert.rejects(live.list(), (error) => (error as { code?: string }).code !== undefined)
  // A registry grant revoked while the principal stays valid removes the row and refuses a guessed observe. The grant generation is
  // the operator's own fact from its grant reply: it is used here and it is never in anything a client is sent.
  const kept = await r.observer("client-regrant-01", [ws])
  await kept.select(ws)
  const row = (await kept.list()).projects[0]!
  await r.call("workspace.revoke", {
    operation_id: op(),
    client_id: "c-" + kept.grant.grant_id,
    workspace_id: ws.id,
    expected_generation: ws.generation,
    expected_grant_generation: kept.grantGenerations[ws.id]!,
    expected_revision: await r.revision(),
  })
  assert.deepEqual((await kept.list()).projects, [])
  await assert.rejects(kept.observe(ws, row.view), refusedWith("not_visible"))
  assert.equal(r.w.inspected.length, 1, "only the one authorized observation before the revocations read a project")
})

/** A world with one client that has selected its one registration and holds a current view of it. */
async function selected(t: Parameters<typeof ready>[0]) {
  const r = await ready(t)
  const ws = await r.enroll("alpha")
  const other = await r.enroll("beta")
  const c = await r.observer("client-mid-0001", [ws, other])
  await c.select(ws)
  const fresh = async () => (await c.list()).projects.find((p) => p.workspace_id === ws.id)!.view
  return { r, ws, other, c, fresh }
}

test("mid read, grant expiry: the principal expires during the one read, nothing leaves, and the control without a change succeeds", async (t) => {
  const { r, ws, c, fresh } = await selected(t)
  assert.ok(await c.observe(ws, await fresh()), "control: no change, the read succeeds")
  const view = await fresh()
  r.w.onInspect.current = () => void (r.w.clock.grants += 24 * 3600_000 + 1)
  const reads = r.w.inspected.length
  await assert.rejects(c.observe(ws, view), (error) => (error as { code?: string }).code !== undefined)
  assert.equal(r.w.inspected.length, reads + 1, "the read happened and its content was withheld")
})

test("mid read, folder proof: the access proof ages out during the one read, the service fails closed and shows no content", async (t) => {
  const { r, ws, c, fresh } = await selected(t)
  assert.ok(await c.observe(ws, await fresh()), "control: no change, the read succeeds")
  const view = await fresh()
  r.w.onInspect.current = () => void (r.w.clock.access += 10 * 60_000)
  await assert.rejects(c.observe(ws, view), codeIs("unavailable"))
})

test("mid read, withdrawal: the registration is withdrawn during the one read by the real registry, and nothing leaves", async (t) => {
  const { r, ws, c, fresh } = await selected(t)
  assert.ok(await c.observe(ws, await fresh()), "control: no change, the read succeeds")
  const view = await fresh()
  r.w.onInspect.current = () => {
    r.w.onInspect.current = null
    const registry = registryOf(r.w)
    const out = registry.remove(operatorActor(r.w), {
      operation_id: op(),
      workspace_id: ws.id,
      expected_generation: ws.generation,
      expected_revision: registry.revision(),
    })
    assert.equal(out.ok, true, JSON.stringify(out))
  }
  await assert.rejects(c.observe(ws, view), refusedWith("changed"))
  assert.equal(
    (await c.list()).projects.some((p) => p.workspace_id === ws.id),
    false,
  )
})

/**
 * The LAST guard comes after the registry and catalog validation that follows the inspection. The catalog's hold is read in that
 * validation, so a change made THERE (and nowhere earlier) is caught only if the principal and the service boundary are asked after
 * it. Each case first proves the control, and the instrumentation fires only once the one read has happened.
 */
function afterInspection(r: { w: Awaited<ReturnType<typeof ready>>["w"] }, change: () => void) {
  const agents = (r.w.server as unknown as { agentService: { facts: () => unknown } }).agentService
  const original = agents.facts.bind(agents)
  let armed = false
  r.w.onInspect.current = () => void (armed = true)
  agents.facts = () => {
    if (armed) {
      armed = false
      change()
    }
    return original()
  }
}

test("last guard, principal: a grant that expires during the final catalog validation after the read returns no content", async (t) => {
  const { r, ws, c, fresh } = await selected(t)
  assert.ok(await c.observe(ws, await fresh()), "control: no change, the read succeeds")
  const view = await fresh()
  afterInspection(r, () => void (r.w.clock.grants += 24 * 3600_000 + 1))
  const reads = r.w.inspected.length
  await assert.rejects(c.observe(ws, view), (error) => (error as { code?: string }).code !== undefined)
  assert.equal(r.w.inspected.length, reads + 1, "the project was read and the content was withheld at the last guard")
})

test("last guard, folder proof: the access proof ages out during the final catalog validation after the read and nothing leaves", async (t) => {
  const { r, ws, c, fresh } = await selected(t)
  assert.ok(await c.observe(ws, await fresh()), "control: no change, the read succeeds")
  const view = await fresh()
  afterInspection(r, () => void (r.w.clock.access += 10 * 60_000))
  const reads = r.w.inspected.length
  await assert.rejects(c.observe(ws, view), codeIs("unavailable"))
  assert.equal(r.w.inspected.length, reads + 1, "the project was read and the content was withheld at the last guard")
})

test("last guard, directory: a principal that expires during the final hold check returns no page", async (t) => {
  const { r, c } = await selected(t)
  assert.equal((await c.list()).projects.length, 2, "control: no change, the page is returned")
  const agents = (r.w.server as unknown as { agentService: { facts: () => unknown } }).agentService
  const original = agents.facts.bind(agents)
  let calls = 0
  // The directory asks the catalog hold at the start (once) and once again at its end: the end is the one that changes the world.
  agents.facts = () => {
    calls++
    if (calls === 2) r.w.clock.grants += 24 * 3600_000 + 1
    return original()
  }
  await assert.rejects(c.list(), (error) => (error as { code?: string }).code !== undefined)
})

test("removal and replacement: a withdrawn registration is dead for every view, and the same root enrolled again is another registration", async (t) => {
  const r = await ready(t)
  const [a, b] = [await r.enroll("alpha"), await r.enroll("beta")]
  const one = await r.observer("client-remove-01", [a, b])
  await one.select(a)
  const dead = (await one.list()).projects.find((p) => p.workspace_id === a.id)!
  const kept = (await one.list()).projects.find((p) => p.workspace_id === b.id)!
  assert.equal(slotsOf(r.w), 2)
  await r.remove(a)
  await assert.rejects(one.observe(a, dead.view), refusedWith("not_visible"))
  assert.deepEqual(
    (await one.list()).projects.map((p) => p.workspace_id),
    [b.id],
  )
  assert.equal(slotsOf(r.w), 1, "the withdrawn registration's slot was released")
  // The same root enrolled again is a new registration with a new identifier, and the old client has no access to it.
  const replacement = await r.enroll("alpha")
  assert.notEqual(replacement.id, a.id)
  assert.equal(replacement.root, a.root)
  assert.deepEqual(
    (await one.list()).projects.map((p) => p.workspace_id),
    [b.id],
  )
  await assert.rejects(one.observe(replacement, dead.view), refusedWith("not_visible"))
  await assert.rejects(one.observe(a, dead.view), refusedWith("not_visible"))
  // Operator view of the replacement, with the old id and old view still dead.
  const listed = await r.opList()
  const row = listed.projects.find((p) => p.workspace_id === replacement.id)!
  assert.ok(
    await r.operator.call("project.observe", {
      workspace_id: replacement.id,
      expected_generation: replacement.generation,
      view: row.view,
    }),
  )
  await assert.rejects(
    r.operator.call("project.observe", { workspace_id: a.id, expected_generation: a.generation, view: dead.view }),
    refusedWith("not_visible"),
  )
  void kept
})

test("an unready root is listed with its status and is never inspected, and a client's selection of it is gone", async (t) => {
  const r = await ready(t)
  const ws = await r.enroll("alpha")
  const c = await r.observer("client-unready-01", [ws])
  await c.select(ws)
  const { rmSync } = await import("node:fs")
  rmSync(ws.root, { recursive: true, force: true })
  const row = (await c.list()).projects[0]!
  assert.notEqual(row.root_status, "ready")
  assert.equal(row.selected, false, "the registry no longer reports a selection of a root that is not ready")
  await assert.rejects(c.observe(ws, row.view), refusedWith("not_selected"))
  // An operator that names the target is refused for the root, not for a selection.
  const listed = (await r.opList()).projects[0]!
  await assert.rejects(
    r.operator.call("project.observe", { workspace_id: ws.id, expected_generation: ws.generation, view: listed.view }),
    refusedWith("root_not_ready"),
  )
  assert.equal(r.w.inspected.length, 0)
})

test("restart and shutdown: a new client after a restart sees fresh views, the old ones are dead, and a stopped service shows nothing", async (t) => {
  const r = await ready(t)
  const [a, b] = [await r.enroll("alpha"), await r.enroll("beta")]
  const one = await r.observer("client-restart-01", [a, b])
  await one.select(a)
  const old = (await one.list()).projects.find((p) => p.workspace_id === a.id)!
  await r.w.restart()
  await assert.rejects(
    one.list(),
    (error) => (error as { code?: string }).code !== undefined,
    "the old connection ended with the old incarnation",
  )
  const operator = await SecureClient.operator({ timeoutMs: 5000 })
  t.after(() => operator.close())
  // The restarted owner begins held: nothing is shown until the registry and the catalog are released again.
  await assert.rejects(operator.call("project.list", {}), refusedWith("held"))
  const review = (await operator.call("registry.review", {})) as {
    decision: string
    operation_id: string
    purposes: string[]
  }
  await operator.call("registry.recover", {
    decision: review.decision,
    purpose: review.purposes[0],
    operation_id: review.operation_id,
  })
  await assert.rejects(operator.call("project.list", {}), refusedWith("held"), "the catalog is still held")
  const review2 = (await operator.call("agent.review", {})) as { decision: string; purposes: string[] }
  await operator.call("agent.release", { decision: review2.decision, purpose: review2.purposes[0], operation_id: op() })
  const revision = async () => ((await operator.call("workspace.revision", {})) as { revision: number }).revision
  // The old registrations are not what they were: an old view of one of them is refused for whatever reason the registry now has.
  const after = (await operator.call("project.list", {})) as Directory
  const same = after.projects.find((p) => p.workspace_id === a.id)
  assert.notEqual(same?.view, old.view, "a view survived the restart")
  await assert.rejects(
    operator.call("project.observe", { workspace_id: a.id, expected_generation: a.generation, view: old.view }),
    (error) => (error as { code?: string }).code === "principal_refused",
  )
  // A new registration, a new client with a new grant: its views are its own.
  const root = r.w.project("gamma")
  const seen = (await operator.call("workspace.resolve", { root })) as { root: string; identity: string }
  const made = (await operator.call("workspace.enroll", {
    operation_id: op(),
    root: seen.root,
    expected_identity: seen.identity,
    expected_revision: await revision(),
    name: "gamma",
  })) as { data: { workspace_id: string; generation: number } }
  const gamma = { id: made.data.workspace_id, generation: made.data.generation }
  const grant = await issue(operator, "client-after-0001", ["workspace", "project_observe"])
  const fresh = await asClient(r.w, grant)
  t.after(() => fresh.close())
  await fresh.call("workspace.attach", { operation_id: op(), expected_revision: await revision() })
  await operator.call("workspace.grant", {
    operation_id: op(),
    grant_id: grant.grant_id,
    workspace_id: gamma.id,
    expected_generation: gamma.generation,
    expected_revision: await revision(),
  })
  await fresh.call("workspace.select", {
    operation_id: op(),
    expected_revision: await revision(),
    workspace_id: gamma.id,
    expected_generation: gamma.generation,
  })
  const listed = (await fresh.call("project.list", {})) as Directory
  assert.deepEqual(
    listed.projects.map((p) => p.workspace_id),
    [gamma.id],
  )
  await assert.rejects(
    fresh.call("project.observe", { workspace_id: a.id, expected_generation: a.generation, view: old.view }),
    refusedWith("not_visible"),
  )
  assert.ok(
    await fresh.call("project.observe", {
      workspace_id: gamma.id,
      expected_generation: gamma.generation,
      view: listed.projects[0]!.view,
    }),
  )
  // Shutdown: nothing is offered, every slot is released and the connections are gone.
  await r.w.server.stop()
  assert.equal(slotsOf(r.w), 0)
  await assert.rejects(fresh.call("project.list", {}), (error) => (error as { code?: string }).code !== undefined)
})
