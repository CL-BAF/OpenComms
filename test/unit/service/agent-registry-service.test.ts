/**
 * The agent catalog on the protected user service (OC21-A35 S5).
 *
 * Real disposable profiles, a real owner started --secure --registry --agents and released by the real reviewed recoveries, real protected
 * clients (operator, endpoint reporters, discovery readers, status-only) over real connections, the real CLI in process, and an actual
 * ServiceServer stop and start for the restart cases. Nothing launches an agent, calls a provider, dispatches work or writes a project;
 * project folders are only enrolled and observed.
 */
import assert from "node:assert/strict"
import { mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { performance } from "node:perf_hooks"
import { PassThrough } from "node:stream"
import { randomBytes } from "node:crypto"
import { test, type TestContext } from "node:test"
import { runService } from "../../../src/cli/service.js"
import { SecureClient } from "../../../src/service/secure-transport.js"
import { ServiceServer } from "../../../src/service/server.js"
import { readDiscovery, type AclReport } from "../../../src/service/state.js"

const USER = "S-1-5-21-111-222-333-1001"
const report = (paths: string[]): AclReport => ({
  user: USER,
  entries: paths.map((path) => ({ path, reparse: false, owner: USER, rules: [{ sid: USER, type: "Allow" }] })),
})
let counter = 0
const op = () => `operation-${String(++counter).padStart(8, "0")}-${randomBytes(4).toString("hex")}`
export const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

interface World {
  base: string
  dir: string
  clock: { value: number }
  server: ServiceServer
  restart: () => Promise<void>
  project: (name: string) => string
}

async function world(t: TestContext, opt: { registry?: boolean; agents?: boolean } = {}): Promise<World> {
  const registry = opt.registry ?? true
  const agents = opt.agents ?? true
  const base = realpathSync.native(
    (() => {
      const dir = join(homedir(), "OC21-A35S5-" + randomBytes(6).toString("hex"))
      mkdirSync(dir, { recursive: true, mode: 0o700 })
      return dir
    })(),
  )
  const previous = process.env["OPENCOMMS_CONFIG_DIR"]
  process.env["OPENCOMMS_CONFIG_DIR"] = base
  const clock = { value: 0 }
  const make = () =>
    new ServiceServer({
      dir: join(base, "service"),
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
      secure: { monotonic: () => performance.now() + clock.value },
      ...(registry ? { registry: true } : {}),
      ...(agents ? { agents: true } : {}),
    })
  const w: World = {
    base,
    dir: join(base, "service"),
    clock,
    server: make(),
    restart: async () => {
      await w.server.stop().catch(() => undefined)
      w.server = make()
      await w.server.start()
    },
    project: (name) => {
      const dir = join(base, "projects", name)
      mkdirSync(dir, { recursive: true })
      return realpathSync.native(dir)
    },
  }
  await w.server.start()
  t.after(async () => {
    await w.server.stop().catch(() => undefined)
    if (previous === undefined) delete process.env["OPENCOMMS_CONFIG_DIR"]
    else process.env["OPENCOMMS_CONFIG_DIR"] = previous
    rmSync(base, { recursive: true, force: true })
  })
  return w
}

interface Grant {
  grant_id: string
  key: string
  client_id: string
}
const issue = async (operator: SecureClient, client_id: string, scope: string[]) =>
  (await operator.call("principal.issue", { operation_id: op(), client_id, scope })) as Grant
const asClient = (w: World, grant: Grant) => {
  const discovery = readDiscovery(w.dir)!
  return SecureClient.connect({
    port: discovery.secure_endpoint!.port,
    binding: { service_id: discovery.service_id, generation: discovery.generation, incarnation: discovery.incarnation },
    selector: grant.grant_id,
    key: grant.key,
    timeoutMs: 5000,
  })
}
const refusedWith = (reason: string) => (error: unknown) =>
  (error as { code?: string }).code === "principal_refused" &&
  (error as { detail?: { reason?: string } }).detail?.reason === reason

/** Releases the workspace registry and then the agent catalog, each by its real reviewed approval. */
async function releaseAll(operator: SecureClient, agents = true) {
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
  if (!agents) return null
  const review2 = (await operator.call("agent.review", {})) as { decision: string; purposes: string[] }
  return operator.call("agent.release", {
    decision: review2.decision,
    purpose: review2.purposes[0],
    operation_id: op(),
  })
}

interface Page {
  view: string
  total: number
  next?: number
  agents: Array<{
    agent_id: string
    name: string
    availability: string
    facts: { issued: boolean; connected: boolean; reported: boolean; delivered: string; accepted: string }
    capabilities: Array<{ name: string; state: string; observed_ms_ago?: number }>
  }>
}

async function ready(t: TestContext, opt: { registry?: boolean; agents?: boolean } = {}) {
  const w = await world(t, opt)
  const operator = await SecureClient.operator({ timeoutMs: 5000 })
  t.after(() => operator.close())
  await releaseAll(operator, opt.agents ?? true)
  const call = (name: string, args: Record<string, unknown> = {}) => operator.call(name, args)
  const revision = async () => ((await call("agent.inventory", { limit: 1 })) as { revision: number }).revision
  const wsRevision = async () => ((await call("workspace.revision")) as { revision: number }).revision
  const enroll = async (name: string) => {
    const root = w.project(name)
    const seen = (await call("workspace.resolve", { root })) as { root: string; identity: string }
    const out = (await call("workspace.enroll", {
      operation_id: op(),
      root: seen.root,
      expected_identity: seen.identity,
      expected_revision: await wsRevision(),
      name,
    })) as {
      data: { workspace_id: string; generation: number }
    }
    return { id: out.data.workspace_id, generation: out.data.generation }
  }
  const grantRegistry = async (grant: Grant, ws: { id: string; generation: number }) =>
    call("workspace.grant", {
      operation_id: op(),
      grant_id: grant.grant_id,
      workspace_id: ws.id,
      expected_generation: ws.generation,
      expected_revision: await wsRevision(),
    }) as Promise<{ data: { grant_generation: number } }>
  const register = async (name: string, declared = ["review"]) =>
    (
      (await call("agent.register", {
        operation_id: op(),
        expected_revision: await revision(),
        name,
        mode: "linked",
        declared,
      })) as { data: { agent_id: string; generation: number } }
    ).data
  const member = async (agent: { agent_id: string }, ws: { id: string; generation: number }) =>
    (
      (await call("agent.grant_member", {
        operation_id: op(),
        expected_revision: await revision(),
        agent_id: agent.agent_id,
        workspace_id: ws.id,
        expected_workspace_generation: ws.generation,
      })) as { data: { membership_generation: number } }
    ).data.membership_generation
  /** An endpoint: its own grant (agent_report), a real connection, bound to the agent. */
  const endpoint = async (agent: { agent_id: string; generation: number }, name: string) => {
    const grant = await issue(operator, name, ["agent_report"])
    const client = await asClient(w, grant)
    t.after(() => client.close())
    const bound = (await call("agent.bind", {
      operation_id: op(),
      expected_revision: await revision(),
      agent_id: agent.agent_id,
      grant_id: grant.grant_id,
      expected_generation: agent.generation,
    })) as { data: { binding_generation: number } }
    return { grant, client, generation: bound.data.binding_generation }
  }
  return { w, operator, call, revision, wsRevision, enroll, grantRegistry, register, member, endpoint }
}

const cliRun = async (args: string[], io: Record<string, unknown> = {}) => {
  const stream = new PassThrough()
  let text = ""
  stream.on("data", (chunk: Buffer) => (text += chunk.toString()))
  const code = await runService(args, stream, io as never)
  let last: Record<string, unknown> | null = null
  try {
    last = JSON.parse(text.split(/\r?\n/).filter(Boolean).at(-1) ?? "null") as Record<string, unknown>
  } catch {
    last = null
  }
  return { code, text, last }
}

// ---------------------------------------------------------------------------------------------------------------

test("older modes are unchanged: --agents needs --secure --registry, and without it no agent scope, operation or status exists", async (t) => {
  // --agents without the registry never starts.
  const base = realpathSync.native(
    (() => {
      const dir = join(homedir(), "OC21-A35S5-" + randomBytes(6).toString("hex"))
      mkdirSync(dir, { recursive: true, mode: 0o700 })
      return dir
    })(),
  )
  const previous = process.env["OPENCOMMS_CONFIG_DIR"]
  process.env["OPENCOMMS_CONFIG_DIR"] = base
  t.after(() => {
    if (previous === undefined) delete process.env["OPENCOMMS_CONFIG_DIR"]
    else process.env["OPENCOMMS_CONFIG_DIR"] = previous
    rmSync(base, { recursive: true, force: true })
  })
  for (const options of [{ secure: true, agents: true }, { registry: true, agents: true }, { agents: true }] as const) {
    const server = new ServiceServer({ dir: join(base, "service"), version: "test", ...options })
    await assert.rejects(
      server.start(),
      (e) => (e as { code?: string }).code === "secure_unavailable",
      JSON.stringify(options),
    )
    assert.equal(readDiscovery(join(base, "service")), null, "nothing was started")
  }
  // The CLI validates the same rule before anything starts.
  for (const args of [
    ["run", "--agents"],
    ["run", "--secure", "--agents"],
    ["run", "--registry", "--agents"],
    ["start", "--agents", "--agents"],
    ["stop", "--agents"],
    ["run", "--secure", "--registry", "--agentsx"],
  ]) {
    const out = await cliRun([...args, "--json"])
    assert.ok([21, 24].includes(out.code), `${args.join(" ")} -> ${out.code}`)
  }
  // A registry owner WITHOUT agents offers nothing of it.
  const r = await ready(t, { agents: false })
  await assert.rejects(
    r.operator.call("principal.issue", { operation_id: op(), client_id: "client-agent-1", scope: ["agent_report"] }),
    (e) => (e as { code?: string }).code === "bad_request",
  )
  await assert.rejects(r.operator.call("agent.review", {}), (e) => (e as { code?: string }).code === "unsupported")
  const status = (await r.operator.call("service.status", {})) as { agents?: unknown; registry?: unknown }
  assert.equal(status.agents, undefined)
  assert.ok(status.registry)
})

test("scopes: report and discovery are separate; discovery needs workspace AND a current registration grant; workspace alone shows nothing", async (t) => {
  const r = await ready(t)
  const [w1, w2] = [await r.enroll("one"), await r.enroll("two")]
  const agent = await r.register("Specialist")
  await r.member(agent, w1)
  await r.member(agent, w2)
  // Issue rules: discovery never stands alone.
  await assert.rejects(
    issue(r.operator, "client-bad-0001", ["agent_discover"]),
    (e) => (e as { code?: string }).code === "bad_request",
  )
  const reader = await issue(r.operator, "client-reader-01", ["workspace", "agent_discover"])
  const workspaceOnly = await issue(r.operator, "client-wsonly-01", ["workspace"])
  const reporter = await issue(r.operator, "client-reporter1", ["agent_report"])
  const statusOnly = await issue(r.operator, "client-status-01", ["status"])
  const both = await issue(r.operator, "client-both-0001", ["workspace", "agent_discover", "agent_report"])
  void both
  await r.grantRegistry(reader, w1)
  await r.grantRegistry(workspaceOnly, w1)
  const open = async (grant: Grant) => {
    const c = await asClient(r.w, grant)
    t.after(() => c.close())
    return c
  }
  const readerClient = await open(reader)
  // Discovery: allowed for the reader on the registration it holds a grant for, and an empty answer elsewhere (same shape as unknown).
  const seen = (await readerClient.call("agent.discover", { workspace_id: w1.id })) as Page
  assert.deepEqual(
    seen.agents.map((a) => a.agent_id),
    [agent.agent_id],
  )
  for (const other of [w2.id, "n".repeat(16)])
    assert.deepEqual(((await readerClient.call("agent.discover", { workspace_id: other })) as Page).agents, [])
  // Workspace alone, report alone and status-only gain no agent data, and cannot reach the operator's operations.
  for (const grant of [workspaceOnly, reporter, statusOnly]) {
    const c = await open(grant)
    await assert.rejects(c.call("agent.discover", { workspace_id: w1.id }), refusedWith("scope"))
    for (const name of ["agent.review", "agent.inventory", "agent.register", "agent.attest", "agent.release"])
      await assert.rejects(c.call(name, {}), refusedWith("role"), name)
  }
  // A reader cannot report, and a reporter cannot read: the two scopes are distinct.
  await assert.rejects(
    readerClient.call("agent.report", { agent_id: agent.agent_id, binding_generation: 1, seq: 1 }),
    refusedWith("scope"),
  )
  const reporterClient = await open(reporter)
  await assert.rejects(
    reporterClient.call("agent.report", { agent_id: agent.agent_id, binding_generation: 1, seq: 1 }),
    refusedWith("stale_generation"),
    "scope ok, but it is not the bound endpoint",
  )
  // An agent id is not a credential: no operation takes it as one, and no extra argument is accepted.
  await assert.rejects(
    readerClient.call("agent.discover", { workspace_id: w1.id, agent_id: agent.agent_id }),
    refusedWith("invalid_request"),
  )
  await assert.rejects(
    readerClient.call("agent.discover", { workspace_id: w1.id, role: "operator" }),
    refusedWith("invalid_request"),
  )
  // The operator can ask about any registration and sees the same agent.
  assert.equal(((await r.call("agent.discover", { workspace_id: w2.id })) as Page).agents.length, 1)
  assert.deepEqual(
    Object.keys((await r.call("agent.review")) as object).includes("decision"),
    true,
    "the operator's review carries the one-use decision",
  )
  // Nothing was changed by any of it.
  const after = await r.revision()
  await readerClient.call("agent.discover", { workspace_id: w1.id })
  assert.equal(await r.revision(), after)
})

test("three agents on three roots with two real clients and real endpoints: issued, connected, reported and observed are separate facts", async (t) => {
  const r = await ready(t)
  const spaces = [await r.enroll("one"), await r.enroll("two"), await r.enroll("three")] as const
  const specialist = await r.register("Specialist")
  const second = await r.register("Specialist") // same display name, independent identity
  const third = await r.register("Third", ["plan"])
  for (const ws of spaces) await r.member(specialist, ws)
  await r.member(second, spaces[0])
  const thirdMembership = await r.member(third, spaces[2])
  const ep = await r.endpoint(specialist, "endpoint-spec-1")
  const reader1 = await issue(r.operator, "client-reader-01", ["workspace", "agent_discover"])
  const reader2 = await issue(r.operator, "client-reader-02", ["workspace", "agent_discover"])
  await r.grantRegistry(reader1, spaces[0])
  await r.grantRegistry(reader1, spaces[1])
  await r.grantRegistry(reader2, spaces[2])
  const c1 = await asClient(r.w, reader1)
  const c2 = await asClient(r.w, reader2)
  t.after(() => {
    c1.close()
    c2.close()
  })
  const view = async (c: SecureClient, ws: { id: string }) =>
    ((await c.call("agent.discover", { workspace_id: ws.id })) as Page).agents
  // Before anything: issued and connected, but nothing was reported or observed: never ready.
  let row = (await view(c1, spaces[0])).find((a) => a.agent_id === specialist.agent_id)!
  assert.deepEqual(
    [row.availability, row.facts.issued, row.facts.connected, row.facts.reported],
    ["unknown", true, true, false],
  )
  assert.equal((await view(c1, spaces[0])).length, 2, "two agents share the same display name in registration one")
  // A report from the real endpoint connection: reported, still not ready.
  await ep.client.call("agent.report", {
    agent_id: specialist.agent_id,
    binding_generation: ep.generation,
    seq: 1,
    claims: ["review"],
  })
  row = (await view(c1, spaces[0])).find((a) => a.agent_id === specialist.agent_id)!
  assert.deepEqual([row.availability, row.facts.reported], ["unknown", true], "a report alone is not verified support")
  assert.deepEqual(row.capabilities, [{ name: "review", state: "declared" }])
  // The operator attests for the reviewed connection and membership; only then is it ready, and only in that registration.
  const inventory = (await r.call("agent.inventory", { limit: 64 })) as {
    agents: Array<{ agent_id: string; endpoint: { connection: number | null } | null }>
  }
  const connection = inventory.agents.find((a) => a.agent_id === specialist.agent_id)!.endpoint!.connection!
  assert.ok(connection >= 1)
  const members = (await r.call("agent.members", { agent_id: specialist.agent_id, limit: 64 })) as {
    members: Array<{ workspace_id: string; membership_generation: number }>
  }
  const mg = (id: string) => members.members.find((m) => m.workspace_id === id)!.membership_generation
  await r.call("agent.attest", {
    agent_id: specialist.agent_id,
    capability: "review",
    scope: spaces[0].id,
    binding_generation: ep.generation,
    ttl_ms: 600_000,
    expected_connection: connection,
    expected_membership_generation: mg(spaces[0].id),
  })
  row = (await view(c1, spaces[0])).find((a) => a.agent_id === specialist.agent_id)!
  assert.equal(row.availability, "ready")
  assert.equal(
    (await view(c1, spaces[1])).find((a) => a.agent_id === specialist.agent_id)!.availability,
    "unknown",
    "evidence for one registration does not carry to another",
  )
  // Client 2 holds only registration three: it sees the third agent and the specialist's DECLARED shape there, nothing of one or two.
  const seen2 = await view(c2, spaces[2])
  assert.deepEqual(seen2.map((a) => a.name).sort(), ["Specialist", "Third"])
  assert.ok(!JSON.stringify(seen2).includes(spaces[0].id) && !JSON.stringify(seen2).includes(second.agent_id))
  assert.ok(
    !JSON.stringify(await c2.call("agent.discover", { workspace_id: spaces[2].id })).includes("revision"),
    "no catalog revision or global count on a client page",
  )
  // Observations of the service (delivered/accepted) are not on the wire at all: a client cannot make them, and the operator cannot either.
  for (const name of ["agent.verify", "agent.observe", "agent.verifier"])
    await assert.rejects(r.operator.call(name, {}), (e) => (e as { code?: string }).code === "principal_refused")
  void thirdMembership
})

const reader = async (
  r: Awaited<ReturnType<typeof ready>>,
  t: TestContext,
  name: string,
  spaces: Array<{ id: string; generation: number }>,
) => {
  const grant = await issue(r.operator, name, ["workspace", "agent_discover"])
  const grants: Array<{ id: string; grant_generation: number }> = []
  for (const ws of spaces)
    grants.push({ id: ws.id, grant_generation: (await r.grantRegistry(grant, ws)).data.grant_generation })
  const open = async () => {
    const c = await asClient(r.w, grant)
    t.after(() => c.close())
    return c
  }
  return { grant, grants, open }
}

test("a client's page identity survives time and unrelated edits, and refuses changed access, membership, capability, rebind, a new connection and mixed cursors", async (t) => {
  const r = await ready(t)
  const ws = await r.enroll("one")
  const agents = [await r.register("a1"), await r.register("a2"), await r.register("a3")]
  for (const a of agents) await r.member(a, ws)
  const elsewhere = await r.register("unrelated")
  const rd = await reader(r, t, "client-pager-001", [ws])
  const client = await rd.open()
  const ep = await r.endpoint(agents[0]!, "endpoint-page-1")
  await ep.client.call("agent.report", { agent_id: agents[0]!.agent_id, binding_generation: ep.generation, seq: 1 })
  const inv = (await r.call("agent.inventory", { limit: 64 })) as {
    agents: Array<{ agent_id: string; endpoint: { connection: number } | null }>
  }
  const connection = inv.agents.find((a) => a.agent_id === agents[0]!.agent_id)!.endpoint!.connection
  const members = (await r.call("agent.members", { agent_id: agents[0]!.agent_id })) as {
    members: Array<{ membership_generation: number }>
  }
  await r.call("agent.attest", {
    agent_id: agents[0]!.agent_id,
    capability: "review",
    scope: ws.id,
    binding_generation: ep.generation,
    ttl_ms: 600_000,
    expected_connection: connection,
    expected_membership_generation: members.members[0]!.membership_generation,
  })
  const first = (await client.call("agent.discover", { workspace_id: ws.id, limit: 1 })) as Page
  assert.deepEqual([first.agents.length, first.next, first.total], [1, 1, 3])
  // The observation belongs to ONE agent whatever its place in the order: read that agent's value by id, before and after real time.
  const observedMsAgo = async () => {
    const all = (await client.call("agent.discover", { workspace_id: ws.id, limit: 64 })) as Page
    return all.agents.find((a) => a.agent_id === agents[0]!.agent_id)!.capabilities.find((c) => c.name === "review")!
      .observed_ms_ago
  }
  const ago = await observedMsAgo()
  assert.equal(typeof ago, "number", "the attested agent shows a verified observation")
  // Real elapsed time AND unrelated edits (another agent registered, an unrelated attest): the traversal continues, and the values it
  // reports move (the identity of the page does not depend on them).
  await wait(150)
  await r.register("another unrelated")
  const second = (await client.call("agent.discover", {
    workspace_id: ws.id,
    limit: 1,
    offset: 1,
    view: first.view,
  })) as Page
  assert.equal(second.view, first.view)
  assert.equal(second.agents.length, 1)
  const again = (await client.call("agent.discover", { workspace_id: ws.id, limit: 1 })) as Page
  assert.equal(again.view, first.view, "the same reader sees the same identity across time and unrelated edits")
  const later = await observedMsAgo()
  assert.ok(later! >= ago! + 100, `the elapsed time really moved: ${String(ago)} -> ${String(later)}`)
  const third = (await client.call("agent.discover", {
    workspace_id: ws.id,
    limit: 1,
    offset: 2,
    view: first.view,
  })) as Page
  assert.deepEqual([third.agents.length, third.next], [1, undefined])
  // Mixed or unrecognized cursors are refused outright.
  const bad = async (args: Record<string, unknown>) =>
    assert.rejects(
      client.call("agent.discover", { workspace_id: ws.id, limit: 1, ...args }),
      refusedWith("invalid_request"),
      JSON.stringify(args),
    )
  await bad({ offset: 1 })
  await bad({ view: first.view })
  await bad({ offset: 0, view: first.view })
  await bad({ offset: 1, view: "nothex" })
  await bad({ offset: 1, view: first.view, revision: 4 })
  await bad({ offset: 1, revision: 4 })
  await bad({ offset: 1, view: first.view, extra: true })
  // An old view token never crosses these: each one is refused as a changed page.
  const stale = async (label: string) =>
    assert.rejects(
      client.call("agent.discover", { workspace_id: ws.id, limit: 1, offset: 1, view: first.view }),
      refusedWith("stale_revision"),
      label,
    )
  await assert.rejects(
    client.call("agent.discover", { workspace_id: ws.id, limit: 1, offset: 1, view: first.view, capability: "review" }),
    refusedWith("stale_revision"),
    "a changed capability filter",
  )
  // A visible agent's endpoint is rebound.
  const g2 = await issue(r.operator, "endpoint-page-2", ["agent_report"])
  await r.call("agent.rebind", {
    operation_id: op(),
    expected_revision: await r.revision(),
    agent_id: agents[0]!.agent_id,
    grant_id: g2.grant_id,
    expected_generation: ep.generation,
  })
  await stale("a rebind of a visible agent")
  // A fresh traversal starts anew, then the operator replaces the READER'S registration grant (same reader, same registration).
  const fresh = (await client.call("agent.discover", { workspace_id: ws.id, limit: 1 })) as Page
  assert.notEqual(fresh.view, first.view)
  const assignments = (await r.call("workspace.assignments", { limit: 64 })) as {
    assignments: Array<{ client_id: string; workspace_id: string; generation: number; grant_generation: number }>
  }
  const mine = assignments.assignments.find((a) => a.client_id === "c-" + rd.grant.grant_id)!
  await r.call("workspace.revoke", {
    operation_id: op(),
    client_id: mine.client_id,
    workspace_id: ws.id,
    expected_generation: mine.generation,
    expected_grant_generation: mine.grant_generation,
    expected_revision: await r.wsRevision(),
  })
  await r.grantRegistry(rd.grant, ws)
  await assert.rejects(
    client.call("agent.discover", { workspace_id: ws.id, limit: 1, offset: 1, view: fresh.view }),
    refusedWith("stale_revision"),
    "withdrawal and re-grant of the same reader's registration access",
  )
  const regranted = (await client.call("agent.discover", { workspace_id: ws.id, limit: 1 })) as Page
  assert.notEqual(regranted.view, fresh.view)
  // A changed membership: revoked and granted again.
  const mg = (await r.call("agent.members", { agent_id: agents[1]!.agent_id })) as {
    members: Array<{ membership_generation: number }>
  }
  await r.call("agent.revoke_member", {
    operation_id: op(),
    expected_revision: await r.revision(),
    agent_id: agents[1]!.agent_id,
    workspace_id: ws.id,
    expected_membership_generation: mg.members[0]!.membership_generation,
  })
  await assert.rejects(
    client.call("agent.discover", { workspace_id: ws.id, limit: 1, offset: 1, view: regranted.view }),
    refusedWith("stale_revision"),
    "a changed membership",
  )
  // A superseded connection: the newer connection of the same reader cannot continue the older one's traversal, and the older one ends.
  const sinceMembership = (await client.call("agent.discover", { workspace_id: ws.id, limit: 1 })) as Page
  const newer = await rd.open()
  await assert.rejects(
    newer.call("agent.discover", { workspace_id: ws.id, limit: 1, offset: 1, view: sinceMembership.view }),
    refusedWith("stale_revision"),
    "a new connection",
  )
  await assert.rejects(client.call("agent.discover", { workspace_id: ws.id, limit: 1 }))
  void elsewhere
})

test("disconnect, reconnect and rotation: a reconnect keeps the id but brings no prior readiness, an old connection's attestation and stale reports never count", async (t) => {
  const r = await ready(t)
  const ws = await r.enroll("one")
  const agent = await r.register("Specialist")
  await r.member(agent, ws)
  const ep = await r.endpoint(agent, "endpoint-recon-1")
  const rd = await reader(r, t, "client-recon-0001", [ws])
  const client = await rd.open()
  const row = async () => ((await client.call("agent.discover", { workspace_id: ws.id })) as Page).agents[0]!
  const reviewed = async () => {
    const inv = (await r.call("agent.inventory", { limit: 64 })) as {
      agents: Array<{ endpoint: { connection: number | null } | null }>
    }
    const members = (await r.call("agent.members", { agent_id: agent.agent_id })) as {
      members: Array<{ membership_generation: number }>
    }
    return { connection: inv.agents[0]!.endpoint!.connection, mg: members.members[0]!.membership_generation }
  }
  const attest = async (connection: number | null, mg: number) =>
    r.call("agent.attest", {
      agent_id: agent.agent_id,
      capability: "review",
      scope: ws.id,
      binding_generation: ep.generation,
      ttl_ms: 600_000,
      expected_connection: connection,
      expected_membership_generation: mg,
    })
  await ep.client.call("agent.report", { agent_id: agent.agent_id, binding_generation: ep.generation, seq: 5 })
  const first = await reviewed()
  await attest(first.connection, first.mg)
  assert.equal((await row()).availability, "ready")
  // Disconnect: the grant is still ISSUED, but nothing is connected: offline, never ready.
  ep.client.close()
  for (let i = 0; i < 60 && (await row()).facts.connected; i++) await wait(50)
  let v = await row()
  assert.deepEqual([v.availability, v.facts.issued, v.facts.connected], ["offline", true, false])
  // Reconnect the SAME grant: same agent id, a new connection, and no prior readiness (no report, no evidence of the earlier one).
  const again = await asClient(r.w, ep.grant)
  t.after(() => again.close())
  v = await row()
  assert.equal(v.agent_id, agent.agent_id)
  assert.deepEqual(
    [v.availability, v.facts.connected, v.facts.reported],
    ["unknown", true, false],
    "connected again, but nothing reported and nothing observed",
  )
  // An older report (sequence) is stale across the reconnect; a newer one is accepted, and it still is not ready without evidence.
  // The SAME sequence again is a replay: it answers, and it does not make the new connection "reported" (nothing renews).
  const same = (await again.call("agent.report", {
    agent_id: agent.agent_id,
    binding_generation: ep.generation,
    seq: 5,
  })) as { outcome: string }
  assert.equal(same.outcome, "replayed")
  assert.equal((await row()).facts.reported, false)
  await assert.rejects(
    again.call("agent.report", {
      agent_id: agent.agent_id,
      binding_generation: ep.generation,
      seq: 5,
      claims: ["review"],
    }),
    refusedWith("conflict"),
    "the same sequence with other content is a conflict",
  )
  await assert.rejects(
    again.call("agent.report", { agent_id: agent.agent_id, binding_generation: ep.generation, seq: 4 }),
    refusedWith("stale_report"),
  )
  // Evidence observed on the NEW connection before that connection has reported anything: the old connection's report does not count.
  const early = await reviewed()
  await attest(early.connection, early.mg)
  assert.deepEqual(
    [(await row()).availability, (await row()).facts.reported],
    ["unknown", false],
    "no report from THIS connection",
  )
  await again.call("agent.report", { agent_id: agent.agent_id, binding_generation: ep.generation, seq: 6 })
  assert.deepEqual([(await row()).availability, (await row()).facts.reported], ["ready", true])
  // The earlier attestation was for the earlier connection: attesting against it now is refused; a deliberate new one is accepted.
  await assert.rejects(attest(first.connection, first.mg), refusedWith("stale_generation"))
  const second = await reviewed()
  assert.ok(second.connection! > first.connection!)
  await attest(second.connection, second.mg)
  assert.equal((await row()).availability, "ready")
  // THE OTHER ORDER, on a fresh connection: the report arrives first and no fresh evidence exists. A new report alone cannot reuse the
  // earlier connection's evidence; the stale attestation still fails; only a fresh, deliberate one makes it ready.
  again.close()
  for (let i = 0; i < 60 && (await row()).facts.connected; i++) await wait(50)
  const third = await asClient(r.w, ep.grant)
  t.after(() => third.close())
  await third.call("agent.report", { agent_id: agent.agent_id, binding_generation: ep.generation, seq: 7 })
  assert.deepEqual(
    [(await row()).availability, (await row()).facts.reported],
    ["unknown", true],
    "reported on this connection, but the earlier connection's evidence does not carry over",
  )
  await assert.rejects(
    attest(second.connection, second.mg),
    refusedWith("stale_generation"),
    "a stale operator attestation still fails",
  )
  const freshest = await reviewed()
  assert.ok(freshest.connection! > second.connection!)
  await attest(freshest.connection, freshest.mg)
  assert.equal((await row()).availability, "ready")
  // A replaced membership: an attestation reviewed against the old membership generation is refused.
  await r.call("agent.revoke_member", {
    operation_id: op(),
    expected_revision: await r.revision(),
    agent_id: agent.agent_id,
    workspace_id: ws.id,
    expected_membership_generation: second.mg,
  })
  const regranted = await r.member(agent, ws)
  await assert.rejects(
    attest(freshest.connection, second.mg),
    refusedWith("stale_generation"),
    "current connection, old membership",
  )
  assert.ok(regranted > second.mg)
  // Rotation: the grant is revoked (not merely disconnected). Issued turns false; the new principal must be bound explicitly.
  await r.call("principal.revoke", { operation_id: op(), grant_id: ep.grant.grant_id })
  for (let i = 0; i < 60 && (await row()).facts.issued; i++) await wait(50)
  v = await row()
  assert.deepEqual([v.availability, v.facts.issued, v.facts.connected], ["offline", false, false])
  const fresh = await issue(r.operator, "endpoint-recon-2", ["agent_report"])
  const freshClient = await asClient(r.w, fresh)
  t.after(() => freshClient.close())
  await assert.rejects(
    freshClient.call("agent.report", { agent_id: agent.agent_id, binding_generation: ep.generation, seq: 99 }),
    refusedWith("stale_generation"),
    "an unbound endpoint cannot report as the agent",
  )
  await r.call("agent.rebind", {
    operation_id: op(),
    expected_revision: await r.revision(),
    agent_id: agent.agent_id,
    grant_id: fresh.grant_id,
    expected_generation: ep.generation,
  })
  await freshClient.call("agent.report", { agent_id: agent.agent_id, binding_generation: ep.generation + 1, seq: 1 })
  assert.deepEqual(
    [(await row()).availability, (await row()).facts.connected],
    ["unknown", true],
    "old evidence and presence did not move to the successor",
  )
})

const statusOf = async (operator: SecureClient) =>
  (await operator.call("service.status", {})) as {
    agents?: { state: string; hold: string | null }
    registry?: { state: string }
  }

test("an actual service restart: the catalog is held and never reads released while the registry or the catalog is held; a successor inherits nothing and old grants are refused", async (t) => {
  const r = await ready(t)
  const [w1, w2] = [await r.enroll("one"), await r.enroll("two")]
  const specialist = await r.register("Specialist")
  const other = await r.register("Specialist")
  await r.member(specialist, w1)
  await r.member(specialist, w2)
  await r.member(other, w1)
  const ep = await r.endpoint(specialist, "endpoint-boot-001")
  const rd1 = await reader(r, t, "client-boot-reader1", [w1])
  const rd2 = await reader(r, t, "client-boot-reader2", [w2])
  const c1 = await rd1.open()
  void rd2
  await ep.client.call("agent.report", { agent_id: specialist.agent_id, binding_generation: ep.generation, seq: 1 })
  assert.equal((await statusOf(r.operator)).agents?.state, "released")
  const oldGrants = [ep.grant, rd1.grant, rd2.grant]
  const stale = { operation: op(), revision: await r.revision() }
  void c1
  r.operator.close()
  await r.w.restart()
  // Old grants end with the owner: they cannot even connect.
  for (const grant of oldGrants) await assert.rejects(asClient(r.w, grant), `${grant.client_id} is refused`)
  const operator = await SecureClient.operator({ timeoutMs: 5000 })
  t.after(() => operator.close())
  // Both holds are visible, and "released" is never said: not while the registry is held, not while only the catalog is.
  let status = await statusOf(operator)
  assert.deepEqual([status.registry?.state, status.agents?.state], ["held", "held"])
  assert.equal(((await operator.call("agent.review", {})) as { state: string }).state, "registry_held")
  // The passive CLI review while the registry is held: no approval was issued, and it says so (and never that one started).
  const noApproval = await cliRun(["agents", "review", "--json"])
  assert.equal(noApproval.code, 0, noApproval.text)
  assert.equal(noApproval.last!["state"], "registry_held")
  assert.match(String(noApproval.last!["message"]), /No approval was started/)
  assert.doesNotMatch(String(noApproval.last!["message"]), /did start a short-lived approval/)
  assert.ok(!/"decision"/.test(noApproval.text))
  await assert.rejects(
    operator.call("agent.inventory", {}),
    refusedWith("held"),
    "held, never empty and never released",
  )
  const registryReview = (await operator.call("registry.review", {})) as {
    decision: string
    operation_id: string
    purposes: string[]
  }
  await operator.call("registry.recover", {
    decision: registryReview.decision,
    purpose: registryReview.purposes[0],
    operation_id: registryReview.operation_id,
  })
  status = await statusOf(operator)
  assert.deepEqual(
    [status.registry?.state, status.agents?.state],
    ["released", "held"],
    "the registry is released; the catalog still is not",
  )
  await assert.rejects(operator.call("agent.inventory", {}), refusedWith("held"))
  // The real operator case through the CLI: the stored set, the retained ids and the archive facts are shown, an approval WAS issued
  // (and the handle is not printed).
  const shown = await cliRun(["agents", "review", "--json"])
  assert.equal(shown.code, 0, shown.text)
  assert.deepEqual(
    [shown.last!["state"], shown.last!["purposes"], shown.last!["stored_epoch_matches"]],
    ["coherent", ["reopen"], false],
  )
  assert.deepEqual((shown.last!["retained_agent_ids"] as string[]).sort(), [specialist.agent_id, other.agent_id].sort())
  assert.deepEqual(shown.last!["archive"], {
    used: 0,
    total: 4,
    full: false,
    unaccounted: 0,
    already_kept: null,
    kept_as: null,
    needs_slot: null,
  })
  assert.deepEqual(shown.last!["preserves"], [], "a reopen replaces no record that needs keeping")
  assert.match(String(shown.last!["message"]), /did start a short-lived approval/)
  assert.ok(!/"decision"/.test(shown.text))
  // A set that is only coherent is reviewed, not adopted: the review shows the stored revision and epochs, then the reviewed reopen applies.
  const review = (await operator.call("agent.review", {})) as {
    state: string
    purposes: string[]
    decision: string
    stored_epoch_matches: boolean
    agent_ids: string[]
    consequences: Record<string, string[]>
  }
  assert.deepEqual([review.state, review.purposes, review.stored_epoch_matches], ["coherent", ["reopen"], false])
  assert.deepEqual(review.agent_ids.sort(), [specialist.agent_id, other.agent_id].sort())
  assert.ok(review.consequences["reopen"]!.length > 0)
  await operator.call("agent.release", { decision: review.decision, purpose: "reopen", operation_id: op() })
  assert.deepEqual((await statusOf(operator)).agents, { supported: true, state: "released", hold: null })
  // Proven ids survive; no endpoint, no readiness, no membership grant. Operations from before the restart are refused.
  const inventory = (await operator.call("agent.inventory", { limit: 64 })) as {
    agents: Array<{ agent_id: string; endpoint: unknown }>
  }
  assert.deepEqual(inventory.agents.map((a) => a.agent_id).sort(), [specialist.agent_id, other.agent_id].sort())
  assert.ok(inventory.agents.every((a) => a.endpoint === null))
  const members = (await operator.call("agent.members", { limit: 64 })) as {
    members: Array<{ inactive: boolean; current: boolean }>
  }
  assert.ok(members.members.length === 3 && members.members.every((m) => m.inactive && !m.current))
  await assert.rejects(
    operator.call("agent.register", {
      operation_id: stale.operation,
      expected_revision: stale.revision,
      name: "late",
      mode: "linked",
    }),
    refusedWith("stale_revision"),
  )
  // A successor of the same names: new principals. A fresh, current reader sees nothing inherited, and only an explicit new grant (after
  // the registration is revalidated) brings the agent back.
  const successor = await issue(operator, "client-boot-reader1", ["workspace", "agent_discover"])
  const succ = await asClient(r.w, successor)
  t.after(() => succ.close())
  const fact = (await operator.call("workspace.list", { limit: 16 })) as {
    workspaces: Array<{ id: string; generation: number; status: string }>
  }
  const target = fact.workspaces.find((w) => w.id === w1.id)!
  assert.equal(target.status, "unverified", "the registration is only history until it is revalidated")
  await assert.rejects(
    operator.call("agent.grant_member", {
      operation_id: op(),
      expected_revision: ((await operator.call("agent.inventory", { limit: 1 })) as { revision: number }).revision,
      agent_id: specialist.agent_id,
      workspace_id: w1.id,
      expected_workspace_generation: target.generation,
    }),
    refusedWith("conflict"),
  )
  assert.deepEqual(
    ((await succ.call("agent.discover", { workspace_id: w1.id })) as Page).agents,
    [],
    "no registry grant, nothing inherited",
  )
})

const tty = () => {
  const stdin = Object.assign(new PassThrough(), { isTTY: true })
  const stdout = Object.assign(new PassThrough(), { isTTY: true })
  let shown = ""
  stdout.on("data", (chunk: Buffer) => (shown += chunk.toString()))
  const until = async (needle: string) => {
    for (let i = 0; i < 400 && !shown.includes(needle); i++) await wait(10)
    assert.ok(shown.includes(needle), `expected "${needle}" in: ${shown.slice(-300)}`)
  }
  return { stdin, stdout, shown: () => shown, until }
}
const lostReply = (
  ops: string[],
  after: (name: string) => "lose" | "malformed" | "other-operation" | "wrong-connection" | "short-ttl",
) => {
  const original = SecureClient.prototype.call
  SecureClient.prototype.call = async function (
    this: SecureClient,
    name: string,
    args?: Record<string, unknown>,
    ms?: number,
  ) {
    if (!ops.includes(name)) return original.call(this, name, args, ms)
    const real = await original.call(this, name, args, ms) // the owner applied it
    const how = after(name)
    if (how === "lose") throw Object.assign(new Error("closed"), { code: "unavailable" })
    if (how === "malformed") return {}
    if (how === "wrong-connection")
      return { ...(real as object), connection: (real as { connection: number }).connection + 1 }
    if (how === "short-ttl") return { ...(real as object), expires_in_ms: 1 }
    return {
      ...(real as object),
      receipt: { operation_id: "op-" + "0".repeat(16), outcome: "applied", revision: 1, kind: "x" },
    }
  } as typeof original
  return () => {
    SecureClient.prototype.call = original
  }
}

test("CLI: passive views redact the decision; release is a reviewed approval with denial; edits and attestations never claim success without a verifying receipt", async (t) => {
  const w = await world(t)
  const operator = await SecureClient.operator({ timeoutMs: 5000 })
  t.after(() => operator.close())
  await releaseAll(operator, false) // the registry only: the catalog is still held
  // Passive review: typed facts, no decision, no raw spread.
  const review = await cliRun(["agents", "review", "--json"])
  assert.equal(review.code, 0, review.text)
  assert.deepEqual([review.last!["state"], review.last!["purposes"]], ["unused", ["initialize"]])
  assert.ok(!("decision" in review.last!) && !/"decision"/.test(review.text), "the one-use decision is never printed")
  assert.match(String(review.last!["message"]), /expires after 60 seconds and works once.*at most 8 pending/)
  // Release needs a real terminal and has no --json form.
  assert.equal((await cliRun(["agents", "release", "--json"])).code, 21)
  assert.equal((await cliRun(["agents", "release"])).code, 21, "piped input is refused before anything is sent")
  // Denial: the right purpose, a wrong confirmation: nothing is applied, and it says so.
  let term = tty()
  let run = cliRun(["agents", "release"], {
    stdin: term.stdin,
    stdout: term.stdout,
    quietMs: 0,
    onInterrupt: () => () => undefined,
  })
  await term.until("Type the purpose")
  term.stdin.write("initialize\n")
  await term.until("to confirm")
  term.stdin.write("apply nope 0000\n")
  let out = await run
  assert.equal(out.code, 1)
  assert.match(out.text, /^failed declined/m)
  assert.equal((await statusOf(operator)).agents?.state, "held")
  assert.ok(!/decision/i.test(term.shown()), "the approval never prints the decision")
  for (const needle of [
    "Epoch: stored",
    "History:",
    "Agent ids that would be kept",
    "Records that would be replaced",
    "Archive slots used",
    "Stored revision",
  ])
    assert.ok(term.shown().includes(needle), `the confirmation shows: ${needle}`)
  // A lost reply after the request was sent is an unknown outcome, never "applied" and never repeated (here it WAS applied).
  term = tty()
  let calls = 0
  const restore = lostReply(["agent.release"], () => (++calls, "lose"))
  try {
    run = cliRun(["agents", "release"], {
      stdin: term.stdin,
      stdout: term.stdout,
      quietMs: 0,
      onInterrupt: () => () => undefined,
    })
    await term.until("Type the purpose")
    term.stdin.write("initialize\n")
    await term.until('Type "apply')
    const phrase = /Type "(apply [^"]+)"/.exec(term.shown())![1]!
    term.stdin.write(phrase + "\n")
    out = await run
  } finally {
    restore()
  }
  assert.equal(out.code, 19)
  assert.match(out.text, /^failed unavailable.*outcome=unknown/m)
  assert.equal(calls, 1, "sent exactly once")
  assert.doesNotMatch(out.text, /^ok |outcome=applied|agents_released/m)
  assert.equal((await statusOf(operator)).agents?.state, "released", "(it was applied; the CLI could not know)")
  // Edits through the CLI: a verified receipt is success; stale, lost, malformed and mismatched replies are not.
  const revision = async () => ((await operator.call("agent.inventory", { limit: 1 })) as { revision: number }).revision
  const ok = await cliRun([
    "agents",
    "register",
    "--name",
    "cli agent",
    "--mode",
    "linked",
    "--declared",
    "review,plan",
    "--expected-revision",
    String(await revision()),
    "--json",
  ])
  assert.equal(ok.code, 0, ok.text)
  assert.deepEqual([ok.last!["code"], ok.last!["outcome"]], ["agents_register", "applied"])
  const agentId = (ok.last!["data"] as { agent_id: string }).agent_id
  const stale = await cliRun([
    "agents",
    "register",
    "--name",
    "late",
    "--mode",
    "linked",
    "--expected-revision",
    "1",
    "--json",
  ])
  assert.deepEqual(
    [stale.code, stale.last!["code"], stale.last!["reason"]],
    [25, "principal_refused", "stale_revision"],
  )
  for (const [how, label] of [
    ["lose", "lost"],
    ["malformed", "malformed"],
    ["other-operation", "mismatched"],
  ] as const) {
    const undo = lostReply(["agent.register"], () => how)
    try {
      const bad = await cliRun([
        "agents",
        "register",
        "--name",
        "n-" + label,
        "--mode",
        "linked",
        "--expected-revision",
        String(await revision()),
        "--json",
      ])
      assert.deepEqual([bad.code, bad.last!["code"], bad.last!["outcome"]], [19, "unavailable", "unknown"], label)
      assert.ok(!("ok" in bad.last! && bad.last!["ok"] === true), label)
    } finally {
      undo()
    }
  }
  // Attestation against a REAL endpoint: success is claimed only for the binding that was requested.
  const endpointGrant = await issue(operator, "endpoint-cli-0001", ["agent_report"])
  const endpointClient = await asClient(w, endpointGrant)
  t.after(() => endpointClient.close())
  const bound = (await operator.call("agent.bind", {
    operation_id: op(),
    expected_revision: await revision(),
    agent_id: agentId,
    grant_id: endpointGrant.grant_id,
    expected_generation: 1,
  })) as { data: { binding_generation: number } }
  const connectionNow = async () =>
    (
      (await operator.call("agent.inventory", { limit: 64 })) as {
        agents: Array<{ agent_id: string; endpoint: { connection: number } | null }>
      }
    ).agents.find((a) => a.agent_id === agentId)!.endpoint!.connection
  const attestArgs = (connection: number, ttl = 60_000) => [
    "agents",
    "attest",
    "--agent",
    agentId,
    "--capability",
    "review",
    "--scope",
    "global",
    "--connection",
    String(connection),
    "--binding-generation",
    String(bound.data.binding_generation),
    "--ttl-ms",
    String(ttl),
    "--json",
  ]
  const good = await cliRun(attestArgs(await connectionNow()))
  assert.equal(good.code, 0, good.text)
  assert.deepEqual(
    [good.last!["code"], good.last!["scope"], good.last!["expires_in_ms"]],
    ["agents_attest", "global", 60_000],
  )
  for (const how of ["lose", "malformed", "wrong-connection", "short-ttl"] as const) {
    const undo = lostReply(["agent.attest"], () => how)
    try {
      const bad = await cliRun(attestArgs(await connectionNow()))
      assert.deepEqual([bad.code, bad.last!["code"], bad.last!["outcome"]], [19, "unavailable", "unknown"], how)
    } finally {
      undo()
    }
  }
  // A reconnect makes the reviewed connection stale: refused by the owner, never a quiet success on the new connection.
  const reviewedConnection = await connectionNow()
  const reconnected = await asClient(w, endpointGrant)
  t.after(() => reconnected.close())
  const refused = await cliRun(attestArgs(reviewedConnection))
  assert.deepEqual(
    [refused.code, refused.last!["code"], refused.last!["reason"]],
    [25, "principal_refused", "stale_generation"],
  )
  // Attestation is a WRITE with a deliberate scope; bad shapes never reach the owner.
  const rev0 = await revision()
  for (const args of [
    [
      "attest",
      "--agent",
      agentId,
      "--capability",
      "review",
      "--connection",
      "0",
      "--binding-generation",
      "1",
      "--ttl-ms",
      "60000",
    ],
    [
      "attest",
      "--agent",
      agentId,
      "--capability",
      "review",
      "--scope",
      "global",
      "--binding-generation",
      "1",
      "--ttl-ms",
      "60000",
    ],
    [
      "attest",
      "--agent",
      agentId,
      "--capability",
      "review",
      "--scope",
      "global",
      "--connection",
      "0",
      "--membership-generation",
      "1",
      "--binding-generation",
      "1",
      "--ttl-ms",
      "60000",
    ],
    [
      "attest",
      "--agent",
      agentId,
      "--capability",
      "review",
      "--scope",
      "abcdefgh12",
      "--connection",
      "0",
      "--binding-generation",
      "1",
      "--ttl-ms",
      "60000",
    ],
    [
      "attest",
      "--agent",
      agentId,
      "--capability",
      "review",
      "--scope",
      "global",
      "--connection",
      "0",
      "--binding-generation",
      "1",
      "--ttl-ms",
      "5",
    ],
    ["list", "--limit", "5"],
    ["members", "--agent", "nope"],
    ["release", "extra"],
    ["wipe"],
    ["register", "--name", "x", "--mode", "provider", "--expected-revision", "1"],
    ["retire", "--agent", agentId, "--generation", "1"],
  ])
    assert.equal((await cliRun(["agents", ...args, "--json"])).code, 21, args.join(" "))
  assert.equal(await revision(), rev0, "nothing reached the owner")
  // Flags: --agents is accepted on status with the other two, and refused otherwise.
  const st = await cliRun(["status", "--secure", "--registry", "--agents", "--json"])
  assert.equal(st.code, 0, st.text)
  assert.deepEqual((st.last!["agents"] as { state: string }).state, "released")
  for (const args of [
    ["status", "--agents"],
    ["status", "--secure", "--agents"],
    ["status", "--secure", "--registry", "--agents=1"],
  ])
    assert.equal((await cliRun([...args, "--json"])).code === 0, false, args.join(" "))
  // Passive views page and print typed rows only.
  const list = await cliRun(["agents", "list", "--json"])
  assert.equal(list.code, 0)
  // One verified register and three whose replies were lost, malformed or mismatched: each WAS applied by the owner exactly once, the CLI
  // called them unknown, and nothing was repeated (a repeat would have made more than four).
  assert.equal((list.last!["agents"] as unknown[]).length, 4)
  void w
})

test("latency, replay and TTL on real connections", async (t) => {
  const r = await ready(t)
  const ws = await r.enroll("one")
  const agent = await r.register("Specialist")
  await r.member(agent, ws)
  const ep = await r.endpoint(agent, "endpoint-ttl-0001")
  const rd = await reader(r, t, "client-latency-001", [ws])
  const client = await rd.open()
  // Replay: the same operation and intent answers with its prior receipt; another intent under it is a conflict.
  const operation = op()
  const args = async () => ({
    operation_id: operation,
    expected_revision: await r.revision(),
    name: "replayed",
    mode: "linked",
  })
  const first = (await r.call("agent.register", await args())) as {
    receipt: { outcome: string; revision: number }
    data: { agent_id: string }
  }
  const again = (await r.call("agent.register", {
    operation_id: operation,
    expected_revision: 1,
    name: "replayed",
    mode: "linked",
  })) as {
    receipt: { outcome: string }
    data: { agent_id: string }
  }
  assert.equal(first.receipt.outcome, "applied")
  assert.equal(again.receipt.outcome, "replayed", "the same operation and intent answers with its prior receipt")
  assert.equal(again.data.agent_id, first.data.agent_id, "and creates nothing a second time")
  // The ORIGINAL valid request again (its own reviewed revision), after the catalog has moved on: same id, same original receipt, no new revision.
  const original = {
    operation_id: operation,
    expected_revision: first.receipt.revision - 1,
    name: "replayed",
    mode: "linked",
  }
  await r.register("moved on")
  const movedOn = await r.revision()
  const replayed = (await r.call("agent.register", original)) as {
    receipt: { outcome: string; revision: number }
    data: { agent_id: string }
  }
  assert.deepEqual(
    [replayed.receipt.outcome, replayed.receipt.revision, replayed.data.agent_id],
    ["replayed", first.receipt.revision, first.data.agent_id],
  )
  assert.equal(await r.revision(), movedOn, "a replay never changes the catalog")
  await assert.rejects(
    r.call("agent.register", { operation_id: operation, expected_revision: 1, name: "different", mode: "linked" }),
    refusedWith("conflict"),
  )
  // TTL: presence and observations expire with the service's clock, a decision expires, and an expired grant cannot connect.
  await ep.client.call("agent.report", { agent_id: agent.agent_id, binding_generation: ep.generation, seq: 1 })
  const row = async () => ((await client.call("agent.discover", { workspace_id: ws.id })) as Page).agents[0]!
  assert.equal((await row()).facts.reported, true)
  r.w.clock.value += 31_000
  assert.equal((await row()).facts.reported, false, "a report is recent for 30 seconds only")
  const brief = (await r.operator.call("principal.issue", {
    operation_id: op(),
    client_id: "client-brief-0001",
    scope: ["workspace", "agent_discover"],
    lifetime_ms: 1000,
  })) as Grant
  const briefClient = await asClient(r.w, brief)
  t.after(() => briefClient.close())
  r.w.clock.value += 2_000
  await assert.rejects(
    briefClient.call("agent.discover", { workspace_id: ws.id }),
    "an expired grant is refused at its next request",
  )
  await assert.rejects(asClient(r.w, brief))
  // Latency: one registration page over a real protected connection.
  const times: number[] = []
  for (let n = 0; n < 150; n++) {
    const started = performance.now()
    await client.call("agent.discover", { workspace_id: ws.id })
    times.push(performance.now() - started)
  }
  times.sort((a, b) => a - b)
  const p = (q: number) => times[Math.floor((times.length - 1) * q)]!
  console.log(
    `LATENCY agent.discover over a real protected connection, 150 calls: p50 ${p(0.5).toFixed(2)} ms, p95 ${p(0.95).toFixed(2)} ms, max ${times.at(-1)!.toFixed(2)} ms`,
  )
  assert.ok(p(0.5) < 100 && p(0.95) < 500, `p50 ${p(0.5)} p95 ${p(0.95)}`)
})

test("status is judged now: it never says released when the stored catalog, the registry or the epoch is no longer what this owner committed", async (t) => {
  const r = await ready(t)
  const ws = await r.enroll("one")
  const agent = await r.register("Specialist")
  await r.member(agent, ws)
  assert.deepEqual((await statusOf(r.operator)).agents, { supported: true, state: "released", hold: null })
  // The stored registry is changed behind the owner's back: the registry holds, and the catalog (which stands on its epoch) cannot read as released.
  const registryFile = join(r.w.dir, "workspaces.json")
  const original = readFileSync(registryFile)
  writeFileSync(registryFile, Buffer.concat([original, Buffer.from(" ")]))
  const behind = await statusOf(r.operator)
  assert.equal(
    behind.registry?.state === "released" && behind.agents?.state === "released",
    false,
    JSON.stringify(behind),
  )
  assert.equal(behind.agents?.state, "held")
  await assert.rejects(
    r.operator.call("agent.inventory", {}),
    (e) => (e as { code?: string }).code === "principal_refused",
  )
  writeFileSync(registryFile, original)
})

test("approvals: up to eight are kept at once and the oldest is dropped; each works once, expires after 60 seconds, and a changed set refuses a stale one", async (t) => {
  const w = await world(t)
  const operator = await SecureClient.operator({ timeoutMs: 5000 })
  t.after(() => operator.close())
  await releaseAll(operator, false) // the registry only
  const review = async () =>
    (await operator.call("agent.review", {})) as { decision: string; purposes: string[]; set: string }
  const release = (decision: string, purpose = "initialize") =>
    operator.call("agent.release", { decision, purpose, operation_id: op() })
  // Nine reviews: the first approval was dropped, the other eight stand (concurrent reviews do NOT replace each other).
  const approvals: string[] = []
  for (let n = 0; n < 9; n++) approvals.push((await review()).decision)
  assert.equal(new Set(approvals).size, 9)
  await assert.rejects(release(approvals[0]!), refusedWith("unauthorized"), "the oldest of nine was dropped")
  // A used approval cannot be used again; the others, made against the same stored set, are refused once that set has changed.
  await release(approvals[8]!)
  await assert.rejects(release(approvals[8]!), refusedWith("unauthorized"), "single use")
  await assert.rejects(
    release(approvals[7]!),
    (e) =>
      ["conflict", "invalid_request", "unauthorized"].includes(
        (e as { detail?: { reason?: string } }).detail?.reason ?? "",
      ),
    "a stale approval after the set changed",
  )
  assert.equal((await statusOf(operator)).agents?.state, "released")
  // Expiry: an approval made now is refused after 60 seconds of the service's clock, even though the set is unchanged.
  const fresh = await review()
  w.clock.value += 61_000
  await assert.rejects(release(fresh.decision, fresh.purposes[0]), refusedWith("unauthorized"), "expired")
})
