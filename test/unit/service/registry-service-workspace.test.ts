/**
 * Workspaces on the protected user service (OC21-A13-T2): operator views and edits, explicit client attach, client-specific selection.
 *
 * Real disposable profiles, a real owner started with the registry opt-in and released by the reviewed recovery, real protected clients
 * (operator, workspace-scoped, status-only) and the real CLI both in process and as separate processes. Nothing activates a project,
 * dispatches work or shares content; project folders are only ever read.
 */
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { randomBytes } from "node:crypto"
import { mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join, sep } from "node:path"
import { performance } from "node:perf_hooks"
import { PassThrough } from "node:stream"
import { fileURLToPath } from "node:url"
import { test, type TestContext } from "node:test"
import { runService } from "../../../src/cli/service.js"
import { SecureClient } from "../../../src/service/secure-transport.js"
import { ServiceServer } from "../../../src/service/server.js"
import { WORKSPACES_FILE, readDiscovery, type AclReport } from "../../../src/service/state.js"
import { hashTree } from "./workspace-restore-fixture.js"

const USER = "S-1-5-21-111-222-333-1001"
const report = (paths: string[]): AclReport => ({
  user: USER,
  entries: paths.map((path) => ({ path, reparse: false, owner: USER, rules: [{ sid: USER, type: "Allow" }] })),
})
let counter = 0
const op = () => `operation-${String(++counter).padStart(8, "0")}-${randomBytes(4).toString("hex")}`

interface World {
  base: string
  dir: string
  clock: { value: number }
  server: ServiceServer
  restart: () => Promise<void>
  project: (name: string) => string
}

/** A disposable profile with an owner started --secure --registry, and a clock that can age grants without waiting. */
async function world(t: TestContext, registry = true): Promise<World> {
  const base = realpathSync.native(
    (() => {
      const dir = join(homedir(), "OC21-A13T2-" + randomBytes(6).toString("hex"))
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
      writeFileSync(join(dir, "keep.txt"), "content of " + name)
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

/** The reviewed recovery, done the way the CLI does it: review, then one request with what that review issued. */
async function release(operator: SecureClient) {
  const review = (await operator.call("registry.review", {})) as {
    decision: string
    operation_id: string
    purposes: string[]
  }
  // The first purpose the review offers is the one that releases a first registry ("initialize") or a stored one ("reopen").
  await operator.call("registry.recover", {
    decision: review.decision,
    purpose: review.purposes[0],
    operation_id: review.operation_id,
  })
}

interface Grant {
  grant_id: string
  key: string
  client_id: string
}
const issue = async (operator: SecureClient, client_id: string, scope: string[] = ["workspace"]) =>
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
  (error as { code?: string; detail?: { reason?: string } }).code === "principal_refused" &&
  (error as { detail?: { reason?: string } }).detail?.reason === reason

interface Listed {
  revision: number
  total: number
  next?: number
  workspaces: Array<{ id: string; name: string; generation: number; status: string; root?: string }>
}

/** An owner with the registry released and an operator connection. */
async function ready(t: TestContext) {
  const w = await world(t)
  const operator = await SecureClient.operator({ timeoutMs: 5000 })
  t.after(() => operator.close())
  await release(operator)
  const call = (name: string, args: Record<string, unknown> = {}) => operator.call(name, args)
  const revision = async () => ((await call("workspace.revision")) as { revision: number }).revision
  const list = async () => (await call("workspace.list", { limit: 16 })) as Listed
  /** Enroll through the operator's reviewed path: resolve, then enroll the canonical root with its identity. */
  const enroll = async (root: string, name?: string) => {
    const seen = (await call("workspace.resolve", { root })) as { root: string; identity: string }
    const out = (await call("workspace.enroll", {
      operation_id: op(),
      root: seen.root,
      expected_identity: seen.identity,
      expected_revision: await revision(),
      ...(name ? { name } : {}),
    })) as { data: { workspace_id: string; generation: number } }
    return { id: out.data.workspace_id, generation: out.data.generation }
  }
  const grantTo = async (grant: Grant, ws: { id: string; generation: number }) =>
    call("workspace.grant", {
      operation_id: op(),
      grant_id: grant.grant_id,
      workspace_id: ws.id,
      expected_generation: ws.generation,
      expected_revision: await revision(),
    })
  /** A client: connect, attach against the revision it read passively, and nothing else. */
  const attach = async (grant: Grant) => {
    const client = await asClient(w, grant)
    t.after(() => client.close())
    const at = (await client.call("workspace.revision", {})) as { revision: number }
    await client.call("workspace.attach", { operation_id: op(), expected_revision: at.revision })
    return client
  }
  return { w, operator, call, revision, list, enroll, grantTo, attach }
}

const cliRun = async (args: string[]) => {
  const stream = new PassThrough()
  let text = ""
  stream.on("data", (chunk: Buffer) => (text += chunk.toString()))
  const code = await runService(args, stream)
  let last: Record<string, unknown> | null = null
  try {
    last = JSON.parse(text.split("\n").filter(Boolean).at(-1) ?? "null") as Record<string, unknown>
  } catch {
    last = null
  }
  return { code, text, last }
}

// ---------------------------------------------------------------------------------------------------------------

test("a held owner refuses every workspace operation, to every principal, and nothing is restored at start", async (t) => {
  const w = await world(t)
  const operator = await SecureClient.operator({ timeoutMs: 5000 })
  t.after(() => operator.close())
  const grant = await issue(operator, "client-held-001")
  const client = await asClient(w, grant)
  t.after(() => client.close())
  for (const who of [operator, client])
    for (const name of ["workspace.revision", "workspace.list", "workspace.attach"])
      await assert.rejects(who.call(name, {}), refusedWith("held"), name)
  const cli = await cliRun(["workspace", "list", "--json"])
  assert.equal(cli.code, 1)
  assert.equal(cli.last?.["code"], "held")
  await release(operator)
  assert.deepEqual(await operator.call("workspace.list", {}), { revision: 1, total: 0, offset: 0, workspaces: [] })
})

test("the operator's list is passive, an edit follows in another process at the reviewed revision, and a stale one is refused", async (t) => {
  const r = await ready(t)
  const root = r.w.project("alpha")
  const before = hashTree(root)
  const revision = await r.revision()
  // Passive views: no attach, no commit, no session record, the revision does not move.
  for (let i = 0; i < 3; i++) {
    const listed = await cliRun(["workspace", "list", "--json"])
    assert.equal(listed.code, 0, listed.text)
    assert.equal(listed.last!["revision"], revision)
  }
  assert.equal(await r.revision(), revision)
  assert.deepEqual(
    JSON.parse(readFileSync(join(r.w.dir, WORKSPACES_FILE), "utf8")).sessions,
    {},
    "the operator has no session record",
  )
  // Separate processes: the real CLI as a child, one connection each.
  const main = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "src", "cli", "main.js")
  // The owner lives in THIS process, so the child must be asynchronous: a blocking spawn would starve the owner it talks to.
  const child = (args: string[]) =>
    new Promise<{ code: number | null; last: Record<string, unknown> }>((resolve, reject) => {
      const proc = spawn(process.execPath, [main, "service", ...args, "--timeout", "30000"], {
        env: { ...process.env, OPENCOMMS_CONFIG_DIR: r.w.base },
        stdio: ["ignore", "pipe", "pipe"],
      })
      let out = ""
      proc.stdout.on("data", (chunk: Buffer) => (out += chunk.toString()))
      proc.stderr.resume()
      const timer = setTimeout(() => proc.kill(), 60_000)
      proc.on("error", reject)
      proc.on("close", (code) => {
        clearTimeout(timer)
        try {
          const lines = out.split(/\r?\n/).filter(Boolean)
          resolve({ code, last: JSON.parse(lines.at(-1) ?? "null") as Record<string, unknown> })
        } catch (error) {
          reject(error)
        }
      })
    })
  const resolved = await child(["workspace", "resolve", "--root", root, "--json"])
  assert.equal(resolved.code, 0)
  const found = resolved.last as { root: string; identity: string; revision: number }
  const enrolled = await child([
    "workspace",
    "enroll",
    "--root",
    found.root,
    "--identity",
    found.identity,
    "--expected-revision",
    String(found.revision),
    "--json",
  ])
  assert.equal(enrolled.code, 0, JSON.stringify(enrolled.last))
  assert.equal(enrolled.last!["code"], "workspace_enroll")
  const seen = (await child(["workspace", "list", "--json"])).last as {
    revision: number
    workspaces: Array<{ id: string; generation: number; root: string }>
  }
  assert.equal(seen.workspaces.length, 1)
  assert.equal(seen.workspaces[0]!.root, found.root)
  // The same stale revision in another process is refused, and the registry does not move.
  const again = await child([
    "workspace",
    "enroll",
    "--root",
    found.root,
    "--identity",
    found.identity,
    "--expected-revision",
    String(found.revision),
    "--json",
  ])
  assert.equal(again.code, 25)
  assert.deepEqual([again.last!["code"], again.last!["reason"]], ["principal_refused", "stale_revision"])
  const removed = await child([
    "workspace",
    "remove",
    "--workspace",
    seen.workspaces[0]!.id,
    "--generation",
    String(seen.workspaces[0]!.generation),
    "--expected-revision",
    String(seen.revision),
    "--json",
  ])
  assert.equal(removed.code, 0, JSON.stringify(removed.last))
  assert.equal(hashTree(root), before, "the project was only read")
})

test("two clients and a third after a restart: separate selections, same names, no inherited access, no paths", async (t) => {
  const r = await ready(t)
  const alpha = await r.enroll(r.w.project("alpha"), "shared-name")
  const beta = await r.enroll(r.w.project("beta"), "shared-name") // the same display name, a different registration
  const gamma = await r.enroll(r.w.project("gamma"))
  assert.notEqual(alpha.id, beta.id)
  const one = await issue(r.operator, "client-one-0001")
  const two = await issue(r.operator, "client-two-0002")
  const status = await issue(r.operator, "client-status-1", ["status"])
  await r.grantTo(one, alpha)
  await r.grantTo(one, beta)
  await r.grantTo(two, beta)
  const c1 = await r.attach(one)
  const c2 = await r.attach(two)
  const names = async (c: SecureClient) =>
    ((await c.call("workspace.list", {})) as Listed).workspaces.map((ws) => ws.id).sort()
  assert.deepEqual(await names(c1), [alpha.id, beta.id].sort())
  assert.deepEqual(await names(c2), [beta.id])
  // A client never receives a path; the operator does.
  const text = JSON.stringify(await c1.call("workspace.list", {}))
  // Windows escapes a backslash in JSON, so the encoded text is searched for the escaped form and the parsed field for the exact one.
  const escaped = JSON.stringify(r.w.base).slice(1, -1)
  assert.ok(
    !text.includes(escaped) && !text.includes(r.w.base) && !text.includes("root"),
    "no path and no root field for a client",
  )
  const seen = (await r.list()).workspaces
  assert.ok(seen.every((ws) => typeof ws.root === "string" && ws.root.startsWith(r.w.base)))
  // Each selects only for itself.
  const select = async (c: SecureClient, ws: { id: string; generation: number }) =>
    c.call("workspace.select", {
      operation_id: op(),
      workspace_id: ws.id,
      expected_generation: ws.generation,
      expected_revision: ((await c.call("workspace.revision", {})) as { revision: number }).revision,
    })
  await select(c1, alpha)
  await select(c2, beta)
  assert.equal(
    ((await c1.call("workspace.selection", {})) as { selected: { workspace_id: string } }).selected.workspace_id,
    alpha.id,
  )
  assert.equal(
    ((await c2.call("workspace.selection", {})) as { selected: { workspace_id: string } }).selected.workspace_id,
    beta.id,
  )
  await assert.rejects(
    select(c2, alpha),
    (e) => (e as { code?: string }).code === "principal_refused",
    "a registration it has no grant for",
  )
  await assert.rejects(select(c2, gamma))
  // No operator operation, and no status-only access, for a client.
  for (const name of [
    "workspace.enroll",
    "workspace.remove",
    "workspace.grant",
    "workspace.retire",
    "workspace.audit",
    "workspace.clients",
  ])
    await assert.rejects(c1.call(name, {}), refusedWith("role"), name)
  const statusClient = await asClient(r.w, status)
  t.after(() => statusClient.close())
  for (const name of ["workspace.revision", "workspace.list", "workspace.attach"])
    await assert.rejects(statusClient.call(name, {}), refusedWith("scope"), name)
  assert.equal(
    ((await statusClient.call("service.status", {})) as { registry: { state: string } }).registry.state,
    "released",
  )
  // The registry persists, but every connection and every secure grant ends with the owner: after a restart a client of the same
  // NAME is a new principal and inherits no registry access, selection or session.
  await r.w.restart()
  const operator2 = await SecureClient.operator({ timeoutMs: 5000 })
  t.after(() => operator2.close())
  await assert.rejects(operator2.call("workspace.list", {}), refusedWith("held"), "held again after the restart")
  await release(operator2)
  const third = await issue(operator2, "client-one-0001")
  const c3 = await asClient(r.w, third)
  t.after(() => c3.close())
  await assert.rejects(
    c3.call("workspace.list", {}),
    (e) => (e as { detail?: { reason?: string } }).detail?.reason === "stale_session",
    "must attach first",
  )
  const rev = ((await c3.call("workspace.revision", {})) as { revision: number }).revision
  await c3.call("workspace.attach", { operation_id: op(), expected_revision: rev })
  assert.deepEqual(((await c3.call("workspace.list", {})) as Listed).workspaces, [], "no inherited access")
  assert.equal(((await c3.call("workspace.selection", {})) as { selected: unknown }).selected, null)
})

test("a revoked, expired or reissued principal inherits nothing, and an old identity is withdrawn by its exact id only", async (t) => {
  const r = await ready(t)
  const ws = await r.enroll(r.w.project("alpha"))
  const first = await issue(r.operator, "client-reuse-001")
  await r.grantTo(first, ws)
  const c1 = await r.attach(first)
  assert.equal(((await c1.call("workspace.list", {})) as Listed).workspaces.length, 1)
  // Revoked by the secure layer: the connection ends at its next request, and a reissued grant (same name) is a new identity.
  await r.operator.call("principal.revoke", { operation_id: op(), grant_id: first.grant_id })
  await assert.rejects(c1.call("workspace.list", {}))
  const second = await issue(r.operator, "client-reuse-001")
  assert.notEqual(second.grant_id, first.grant_id)
  const c2 = await r.attach(second)
  assert.deepEqual(((await c2.call("workspace.list", {})) as Listed).workspaces, [])
  // The successor is granted too; the old identity is still in the registry and is shown as inactive.
  await r.grantTo(second, ws)
  const clients = (await r.call("workspace.clients")) as {
    clients: Array<{ client_id: string; principal_current: boolean; grants: number }>
  }
  const oldId = "c-" + first.grant_id
  const newId = "c-" + second.grant_id
  assert.deepEqual(
    clients.clients.map((c) => [c.client_id, c.principal_current]).sort(),
    [
      [oldId, false],
      [newId, true],
    ].sort(),
  )
  // Withdrawing the old one by its exact id leaves the successor exactly as it was.
  await r.call("workspace.retire", { operation_id: op(), client_ids: [oldId], expected_revision: await r.revision() })
  const after = (await r.call("workspace.clients")) as { clients: Array<{ client_id: string; grants: number }> }
  assert.deepEqual(
    after.clients.map((c) => [c.client_id, c.grants]),
    [[newId, 1]],
  )
  assert.equal(((await c2.call("workspace.list", {})) as Listed).workspaces.length, 1)
  // A target that expired is refused for a grant (also as a replay), and cannot be mistaken for a current one.
  const brief = (await r.operator.call("principal.issue", {
    operation_id: op(),
    client_id: "client-brief-001",
    scope: ["workspace"],
    lifetime_ms: 1000,
  })) as Grant
  await r.grantTo(brief, ws)
  const operation = op()
  const grantArgs = async () => ({
    operation_id: operation,
    grant_id: brief.grant_id,
    workspace_id: ws.id,
    expected_generation: ws.generation,
    expected_revision: await r.revision(),
  })
  await assert.rejects(
    r.call("workspace.grant", await grantArgs()),
    (e) => (e as { code?: string }).code === "principal_refused",
  ) // already granted: conflict
  r.w.clock.value += 5_000 // the grant life (one second) is over; only the secure layer clock moves, not the ACL proof
  await assert.rejects(
    r.call("workspace.grant", await grantArgs()),
    refusedWith("target"),
    "an expired target, even for a replayed operation",
  )
  await assert.rejects(asClient(r.w, brief), "the expired grant can no longer connect")
})

test("remove and re-enroll: old identifiers and generations are refused, access is new, offline roots are listed by status and removable", async (t) => {
  const r = await ready(t)
  const root = r.w.project("alpha")
  const first = await r.enroll(root)
  const grant = await issue(r.operator, "client-alpha-001")
  await r.grantTo(grant, first)
  const client = await r.attach(grant)
  const pick = async (ws: { id: string; generation: number }) =>
    client.call("workspace.select", {
      operation_id: op(),
      workspace_id: ws.id,
      expected_generation: ws.generation,
      expected_revision: ((await client.call("workspace.revision", {})) as { revision: number }).revision,
    })
  await pick(first)
  // The root goes offline: it is listed with its status, nothing breaks, and a selection of it is refused.
  rmSync(root, { recursive: true, force: true })
  const offline = (await r.list()).workspaces[0]!
  assert.equal(offline.status, "offline")
  assert.equal(
    ((await client.call("workspace.selection", {})) as { selected: unknown; reason?: string }).reason,
    "offline",
  )
  await r.call("workspace.remove", {
    operation_id: op(),
    workspace_id: first.id,
    expected_generation: first.generation,
    expected_revision: await r.revision(),
  })
  assert.deepEqual((await r.list()).workspaces, [])
  await assert.rejects(pick(first), (e) => (e as { code?: string }).code === "principal_refused", "the old id")
  // The same path again is a new registration; the client needs a new grant.
  const again = await r.enroll(r.w.project("alpha"))
  assert.notEqual(again.id, first.id)
  assert.deepEqual(((await client.call("workspace.list", {})) as Listed).workspaces, [])
  await assert.rejects(pick(again), (e) => (e as { code?: string }).code === "principal_refused")
  await r.grantTo(grant, again)
  await pick(again)
})

test("the operator edits only what was reviewed: physical identity, canonical root, profile exclusion, revisions and generations", async (t) => {
  const r = await ready(t)
  const root = r.w.project("alpha")
  const seen = (await r.call("workspace.resolve", { root })) as { root: string; identity: string }
  const attempt = (over: Record<string, unknown>) =>
    r.call("workspace.enroll", {
      operation_id: op(),
      root: seen.root,
      expected_identity: seen.identity,
      expected_revision: 1,
      ...over,
    })
  // Not the canonical form that was reviewed.
  await assert.rejects(attempt({ root: seen.root + sep }), refusedWith("not_canonical"))
  // A different directory at the same path between resolve and commit.
  rmSync(root, { recursive: true, force: true })
  mkdirSync(root)
  await assert.rejects(attempt({}), (e) => (e as { detail?: { reason?: string } }).detail?.reason === "replaced")
  assert.deepEqual((await r.list()).workspaces, [])
  // The profile's own control data is never a registration: the folder, its parent, or anything around it.
  for (const bad of [r.w.dir, r.w.base, join(r.w.base, "..")]) {
    const found = await r.call("workspace.resolve", { root: bad }).catch((e) => e)
    assert.ok(
      found instanceof Error || (found as { root?: string }).root === undefined,
      "profile paths are not resolvable",
    )
  }
  const fresh = (await r.call("workspace.resolve", { root })) as { root: string; identity: string }
  const ok = (await r.call("workspace.enroll", {
    operation_id: op(),
    root: fresh.root,
    expected_identity: fresh.identity,
    expected_revision: await r.revision(),
  })) as { data: { workspace_id: string; generation: number } }
  // Wrong generation and a revision that moved are refused; the registry does not change.
  const bytes = readFileSync(join(r.w.dir, WORKSPACES_FILE))
  await assert.rejects(
    r.call("workspace.remove", {
      operation_id: op(),
      workspace_id: ok.data.workspace_id,
      expected_generation: 9,
      expected_revision: await r.revision(),
    }),
    refusedWith("stale_generation"),
  )
  await assert.rejects(
    r.call("workspace.remove", {
      operation_id: op(),
      workspace_id: ok.data.workspace_id,
      expected_generation: 1,
      expected_revision: 1,
    }),
    refusedWith("stale_revision"),
  )
  assert.ok(readFileSync(join(r.w.dir, WORKSPACES_FILE)).equals(bytes))
  // An argument that does not exist is refused, not ignored.
  await assert.rejects(
    r.call("workspace.remove", {
      operation_id: op(),
      workspace_id: ok.data.workspace_id,
      expected_generation: 1,
      expected_revision: await r.revision(),
      force: true,
    }),
    refusedWith("invalid"),
  )
})

test("capacity: 64 registrations list in bounded pages of one revision, withdrawal works when full, and slots do not leak", async (t) => {
  const r = await ready(t)
  const all: Array<{ id: string; generation: number }> = []
  for (let n = 0; n < 64; n++) all.push(await r.enroll(r.w.project("p" + n)))
  const seen = (await r.call("workspace.resolve", { root: r.w.project("extra") })) as { root: string; identity: string }
  await assert.rejects(
    r.call("workspace.enroll", {
      operation_id: op(),
      root: seen.root,
      expected_identity: seen.identity,
      expected_revision: await r.revision(),
    }),
    refusedWith("limit"),
  )
  // Pages: each answer is well under the frame limit, every page names the same revision, and a moved registry refuses a continuation.
  const first = (await r.call("workspace.list", { limit: 16 })) as Listed
  assert.equal(first.workspaces.length, 16)
  assert.equal(first.next, 16)
  assert.ok(Buffer.byteLength(JSON.stringify(first)) < 32 * 1024)
  const ids = new Set(first.workspaces.map((ws) => ws.id))
  let page = first
  while (page.next !== undefined) {
    page = (await r.call("workspace.list", { limit: 16, offset: page.next, revision: first.revision })) as Listed
    assert.equal(page.revision, first.revision)
    for (const ws of page.workspaces) ids.add(ws.id)
  }
  assert.equal(ids.size, 64)
  await assert.rejects(
    r.call("workspace.list", { offset: 16 }),
    refusedWith("stale_revision"),
    "a continuation needs its revision",
  )
  await r.call("workspace.remove", {
    operation_id: op(),
    workspace_id: all[0]!.id,
    expected_generation: 1,
    expected_revision: await r.revision(),
  })
  await r.enroll(r.w.project("extra"))
  // Client slots: issue, attach and withdraw by exact id more often than there are ordinary slots; nothing is lost for good.
  for (let cycle = 0; cycle < 60; cycle++) {
    const grant = await issue(r.operator, "client-cycle-" + String(cycle).padStart(2, "0"))
    const client = await asClient(r.w, grant)
    const at = (await client.call("workspace.revision", {})) as { revision: number }
    await client.call("workspace.attach", { operation_id: op(), expected_revision: at.revision })
    client.close()
    await r.operator.call("principal.revoke", { operation_id: op(), grant_id: grant.grant_id })
    await r.call("workspace.retire", {
      operation_id: op(),
      client_ids: ["c-" + grant.grant_id],
      expected_revision: await r.revision(),
    })
  }
  assert.deepEqual(((await r.call("workspace.clients")) as { clients: unknown[] }).clients, [])
  // And 64-character display names change nothing about the registry identity.
  const longName = "n".repeat(64)
  const long = await issue(r.operator, longName)
  const longClient = await r.attach(long)
  assert.ok(((await longClient.call("workspace.list", {})) as Listed).workspaces.length === 0)
})

test("stale sessions, a superseded connection, overlapping edits and a restart", async (t) => {
  const r = await ready(t)
  const ws = await r.enroll(r.w.project("alpha"))
  const grant = await issue(r.operator, "client-twice-001")
  await r.grantTo(grant, ws)
  const older = await r.attach(grant)
  // A newer connection of the same client is the only current one (A27): the older one is ended at its next request.
  const newer = await asClient(r.w, grant)
  t.after(() => newer.close())
  await assert.rejects(older.call("workspace.list", {}))
  // The newer connection has not attached, so it has no registry session yet: a query does not attach it.
  await assert.rejects(
    newer.call("workspace.list", {}),
    (e) => (e as { detail?: { reason?: string } }).detail?.reason === "stale_session",
  )
  const at = (await newer.call("workspace.revision", {})) as { revision: number }
  await assert.rejects(
    newer.call("workspace.attach", { operation_id: op(), expected_revision: at.revision - 1 }),
    refusedWith("stale_revision"),
    "the revision is never quietly refreshed",
  )
  await newer.call("workspace.attach", { operation_id: op(), expected_revision: at.revision })
  assert.equal(((await newer.call("workspace.list", {})) as Listed).workspaces.length, 1)
  // Overlapping operator edits with the same reviewed revision: exactly one lands, the other is refused as stale.
  const revision = await r.revision()
  const root = (name: string) => r.w.project(name)
  const prepared: Array<{ root: string; identity: string }> = []
  for (const name of ["x", "y"])
    prepared.push((await r.call("workspace.resolve", { root: root(name) })) as { root: string; identity: string })
  // Two independent operator connections (one request at a time on each): the overlap is between owners' requests, not a queue.
  const second = await SecureClient.operator({ timeoutMs: 5000 })
  t.after(() => second.close())
  const lanes = [r.operator, second]
  const results = await Promise.allSettled(
    prepared.map((p, i) =>
      lanes[i]!.call("workspace.enroll", {
        operation_id: op(),
        root: p.root,
        expected_identity: p.identity,
        expected_revision: revision,
      }),
    ),
  )
  assert.deepEqual(results.map((x) => x.status).sort(), ["fulfilled", "rejected"])
  // The owner restarts: the session of the earlier generation is gone with the connection and the secure grant.
  await r.w.restart()
  const operator2 = await SecureClient.operator({ timeoutMs: 5000 })
  t.after(() => operator2.close())
  await release(operator2)
  assert.equal(
    ((await operator2.call("workspace.list", {})) as Listed).total,
    2 + 0,
    "the registry persisted with its registrations",
  )
})

test("one request is sent, never repeated: a reply lost after the edit is unknown and the edit happened once", async (t) => {
  const r = await ready(t)
  const root = r.w.project("alpha")
  const found = (await r.call("workspace.resolve", { root })) as { root: string; identity: string }
  const original = SecureClient.prototype.call
  let sent = 0
  SecureClient.prototype.call = async function (
    this: SecureClient,
    name: string,
    args?: Record<string, unknown>,
    ms?: number,
  ) {
    if (name !== "workspace.enroll") return original.call(this, name, args, ms)
    sent++
    await original.call(this, name, args, ms) // the owner applied it
    throw Object.assign(new Error("closed"), { code: "unavailable" }) // and the reply never came
  } as typeof original
  try {
    const out = await cliRun([
      "workspace",
      "enroll",
      "--root",
      found.root,
      "--identity",
      found.identity,
      "--expected-revision",
      String(await r.revision()),
      "--json",
    ])
    assert.deepEqual([out.code, out.last!["code"], out.last!["outcome"]], [19, "unavailable", "unknown"])
    assert.match(String(out.last!["message"]), /not known, and nothing was repeated/)
    assert.equal(sent, 1)
  } finally {
    SecureClient.prototype.call = original
  }
  assert.equal((await r.list()).workspaces.length, 1, "it was applied exactly once")
})

test("the workspace grammar is exact, bounded and never echoes an argument; nothing is started by a bad command", async (t) => {
  const r = await ready(t)
  const long = "z".repeat(5000)
  const bad: string[][] = [
    ["workspace"],
    ["workspace", "wipe"],
    ["workspace", "list", "extra"],
    ["workspace", "list", "--limit"],
    ["workspace", "list", "--limit", "abc"],
    ["workspace", "list", "--unknown", long],
    ["workspace", "enroll", "--root", "x"],
    ["workspace", "enroll", "--root", "x", "--root", "y", "--identity", "1:2", "--expected-revision", "1"],
    ["workspace", "remove", "--workspace", "nothex", "--generation", "1", "--expected-revision", "1"],
    [
      "workspace",
      "retire",
      "--client",
      "c-" + "a".repeat(32),
      "--client",
      "c-" + "a".repeat(32),
      "--expected-revision",
      "1",
    ],
    ["workspace", "retire", "--expected-revision", "1"],
    ["workspace", "revoke", "--client", "client-x", "--workspace", "a".repeat(32), "--expected-revision", "1"],
    ["--json", "--json", "workspace", "list"],
    ["workspace", "list", "--json", "--json"],
    ["workspace", "select", "--workspace", "a".repeat(32)],
    ["workspace", "list", "--limit", "1"],
    ["workspace", "clients", "--limit", "2"],
    ["workspace", "audit", "--limit", "0"],
    ["workspace", "audit", "--limit", "101"],
    ["workspace", "audit", "--limit", "-1"],
    ["workspace", "audit", "--limit", "5", "--limit", "6"],
    [
      "workspace",
      "revoke",
      "--client",
      "c-" + "a".repeat(32),
      "--workspace",
      "a".repeat(32),
      "--expected-revision",
      "1",
    ],
  ]
  for (const args of bad) {
    const out = await cliRun([...args, ...(args.includes("--json") ? [] : ["--json"])])
    assert.equal(out.code, 21, args.join(" ").slice(0, 80))
    assert.ok(out.text.length < 600 && !out.text.includes("z".repeat(40)), "bounded, not echoed")
  }
  assert.equal(await r.revision(), 1, "nothing was changed")
})

// ---------------------------------------------------------------------------------------------------------------
// C2 / C3 / C4 additions

test("the workspace scope exists only on an owner that enabled the workspace port; positive and negative controls", async (t) => {
  const plain = await world(t, false)
  const op1 = await SecureClient.operator({ timeoutMs: 5000 })
  t.after(() => op1.close())
  const operation = op()
  const issueWith = (client: SecureClient, scope: unknown, operation_id = op(), client_id = "client-scope-01") =>
    client.call("principal.issue", { operation_id, client_id, scope })
  // Negative: alone or mixed, in either order, before anything is issued or an operation id is spent.
  for (const scope of [["workspace"], ["status", "workspace"], ["workspace", "status"], ["workspace", "workspace"]])
    await assert.rejects(
      issueWith(op1, scope, operation),
      (e) => (e as { code?: string }).code === "bad_request",
      JSON.stringify(scope),
    )
  assert.equal(((await op1.call("principal.list", {})) as { grants: unknown[] }).grants.length, 0, "nothing was issued")
  // Positive: the same operation id was not consumed by the refusals, and a status-only grant works.
  const status = (await issueWith(op1, ["status"], operation)) as Grant
  const statusClient = await asClient(plain, status)
  t.after(() => statusClient.close())
  assert.equal(
    ((await statusClient.call("service.status", {})) as { registry?: unknown }).registry,
    undefined,
    "no registry here",
  )
  await assert.rejects(statusClient.call("workspace.list", {}), (e) => (e as { code?: string }).code === "unsupported")
  await assert.rejects(op1.call("workspace.list", {}), (e) => (e as { code?: string }).code === "unsupported")
  await plain.server.stop()
  // An owner that opted in offers it: alone and mixed.
  const r = await ready(t)
  for (const scope of [["workspace"], ["status", "workspace"]])
    await issueWith(r.operator, scope, op(), "client-scope-" + scope.length)
  for (const scope of [["admin"], [], "workspace"])
    await assert.rejects(issueWith(r.operator, scope), (e) => (e as { code?: string }).code === "bad_request")
})

test("operator targets and assignments: bounded, passive, by full public identity, with expired principals shown and revocation by exact generations", async (t) => {
  const r = await ready(t)
  const alpha = await r.enroll(r.w.project("alpha"))
  const beta = await r.enroll(r.w.project("beta"))
  const live = await issue(r.operator, "client-live-0001")
  const statusOnly = await issue(r.operator, "client-statusonly", ["status"])
  const brief = (await r.operator.call("principal.issue", {
    operation_id: op(),
    client_id: "client-brief-001",
    scope: ["workspace"],
    lifetime_ms: 1000,
  })) as Grant
  const revisionBefore = await r.revision()
  const targets = async () =>
    (
      (await r.call("workspace.targets", {})) as {
        targets: Array<{ grant_id: string; registry_id: string; name: string; saved_attachment: boolean }>
      }
    ).targets
  let seen = await targets()
  assert.deepEqual(
    seen.map((x) => x.grant_id).sort(),
    [live.grant_id, brief.grant_id].sort(),
    "workspace-scoped, current principals only",
  )
  assert.ok(seen.every((x) => x.registry_id === "c-" + x.grant_id && x.saved_attachment === false))
  assert.ok(!JSON.stringify(seen).includes(statusOnly.grant_id) && !JSON.stringify(seen).includes(live.key))
  assert.equal(await r.revision(), revisionBefore, "passive: nothing attached or committed")
  await r.attach(live)
  seen = await targets()
  assert.equal(
    seen.find((x) => x.grant_id === live.grant_id)!.saved_attachment,
    true,
    "a saved record, not a connection",
  )
  await r.grantTo(live, alpha)
  await r.grantTo(live, beta)
  await r.grantTo(brief, beta)
  interface Row {
    client_id: string
    workspace_id: string
    generation: number
    grant_generation: number
    current: boolean
    principal_current: boolean
  }
  const assignments = async () => ((await r.call("workspace.assignments", {})) as { assignments: Row[] }).assignments
  let rows = await assignments()
  assert.equal(rows.length, 3)
  assert.ok(
    rows.every(
      (x) =>
        /^c-[0-9a-f]{32}$/.test(x.client_id) && x.generation === 1 && x.grant_generation > 1 && x.principal_current,
    ),
  )
  // The short-lived principal expires: it is no longer a target, and its assignment is still listed, flagged, and removable.
  r.w.clock.value += 5_000
  assert.deepEqual(
    (await targets()).map((x) => x.grant_id),
    [live.grant_id],
  )
  rows = await assignments()
  assert.equal(rows.length, 3)
  assert.deepEqual(
    rows.filter((x) => !x.principal_current).map((x) => x.client_id),
    ["c-" + brief.grant_id],
  )
  const old = rows.find((x) => x.client_id === "c-" + brief.grant_id)!
  const revoke = async (over: Record<string, unknown>) =>
    r.call("workspace.revoke", {
      operation_id: op(),
      client_id: old.client_id,
      workspace_id: old.workspace_id,
      expected_generation: old.generation,
      expected_grant_generation: old.grant_generation,
      expected_revision: await r.revision(),
      ...over,
    })
  const bytes = readFileSync(join(r.w.dir, WORKSPACES_FILE))
  // Exact reviewed registration and grant generations are required; nothing changes on any refusal.
  await assert.rejects(revoke({ expected_generation: undefined }), refusedWith("invalid"))
  await assert.rejects(revoke({ expected_grant_generation: undefined }), refusedWith("invalid"))
  await assert.rejects(revoke({ expected_generation: 7 }), refusedWith("stale_generation"))
  await assert.rejects(revoke({ expected_grant_generation: old.grant_generation + 1 }), refusedWith("stale_generation"))
  await assert.rejects(revoke({ expected_revision: 1 }), refusedWith("stale_revision"))
  assert.ok(readFileSync(join(r.w.dir, WORKSPACES_FILE)).equals(bytes))
  // Offline withdrawal: a vanished root does not stop the exact revoke of an expired principal.
  rmSync(r.w.project("beta"), { recursive: true, force: true })
  await revoke({})
  rows = await assignments()
  assert.equal(rows.length, 2)
  // A revoke built against the revoked grant is refused against its successor (same id, same registration, new grant generation).
  const regrantAlpha = rows.find((x) => x.workspace_id === alpha.id)!
  await r.call("workspace.revoke", {
    operation_id: op(),
    client_id: regrantAlpha.client_id,
    workspace_id: alpha.id,
    expected_generation: regrantAlpha.generation,
    expected_grant_generation: regrantAlpha.grant_generation,
    expected_revision: await r.revision(),
  })
  await r.grantTo(live, alpha)
  const successor = (await assignments()).find((x) => x.workspace_id === alpha.id)!
  assert.equal(successor.client_id, regrantAlpha.client_id)
  assert.notEqual(successor.grant_generation, regrantAlpha.grant_generation)
  await assert.rejects(
    r.call("workspace.revoke", {
      operation_id: op(),
      client_id: regrantAlpha.client_id,
      workspace_id: alpha.id,
      expected_generation: regrantAlpha.generation,
      expected_grant_generation: regrantAlpha.grant_generation,
      expected_revision: await r.revision(),
    }),
    refusedWith("stale_generation"),
  )
  assert.ok(
    (await assignments()).some((x) => x.grant_generation === successor.grant_generation),
    "the successor is untouched",
  )
})

test("many identities that hold grants but never attached: every wire page is bounded, one revision, nothing attaches", async (t) => {
  const r = await ready(t)
  const ws = await r.enroll(r.w.project("alpha"), "n".repeat(80))
  const total = 48
  for (let n = 0; n < total; n++)
    await r.grantTo(await issue(r.operator, "client-bulk-" + String(n).padStart(3, "0")), ws)
  const revision = await r.revision()
  for (const [op_, key] of [
    ["workspace.clients", "clients"],
    ["workspace.assignments", "assignments"],
    ["workspace.targets", "targets"],
  ] as const) {
    let offset = 0
    let count = 0
    let pages = 0
    for (;;) {
      const page = (await r.call(op_, { limit: 16, ...(offset > 0 ? { offset, revision } : {}) })) as Record<
        string,
        unknown
      > & { next?: number; revision: number }
      assert.equal(page.revision, revision)
      assert.ok(Buffer.byteLength(JSON.stringify(page)) < 16 * 1024, "far below the 64 KB frame")
      count += (page[key] as unknown[]).length
      pages++
      if (page.next === undefined) break
      offset = page.next
    }
    assert.equal(count, total, `${op_} ${count} in ${pages} pages`)
    assert.equal(pages, 3, op_)
    await assert.rejects(r.call(op_, { limit: 65 }), refusedWith("invalid"))
    await assert.rejects(r.call(op_, { limit: 0 }), refusedWith("invalid"))
  }
  assert.equal(await r.revision(), revision, "no attach, no commit")
  // The same through the CLI (separate calls, complete listings).
  const viaCli = await cliRun(["workspace", "assignments", "--json"])
  assert.equal(viaCli.code, 0)
  assert.equal((viaCli.last!["assignments"] as unknown[]).length, total)
  // Withdrawal by exact id (64 at most per request) restores everything, and the views follow.
  const clients = (await r.call("workspace.clients", { limit: 64 })) as {
    total: number
    clients: Array<{ client_id: string }>
  }
  assert.equal(clients.total, total)
  await r.call("workspace.retire", {
    operation_id: op(),
    client_ids: clients.clients.map((c) => c.client_id).slice(0, 40),
    expected_revision: await r.revision(),
  })
  assert.equal(((await r.call("workspace.clients", { limit: 64 })) as { total: number }).total, total - 40)
})

test("a stored success never stands in for the present: grant and select replays after revoke or re-grant, final authorization, lost principal", async (t) => {
  const r = await ready(t)
  const ws = await r.enroll(r.w.project("alpha"))
  const grant = await issue(r.operator, "client-replay-001")
  const operation = op()
  const grantOnce = async () =>
    r.call("workspace.grant", {
      operation_id: operation,
      grant_id: grant.grant_id,
      workspace_id: ws.id,
      expected_generation: ws.generation,
      expected_revision: await r.revision(),
    })
  const first = (await grantOnce()) as { receipt: { outcome: string } }
  assert.equal(first.receipt.outcome, "applied")
  assert.equal(
    ((await grantOnce()) as { receipt: { outcome: string } }).receipt.outcome,
    "replayed",
    "a faithful replay while it stands",
  )
  const assignment = async () =>
    (
      (await r.call("workspace.assignments")) as {
        assignments: Array<{ client_id: string; workspace_id: string; generation: number; grant_generation: number }>
      }
    ).assignments
  const mine = (await assignment())[0]!
  const revokeIt = async () =>
    r.call("workspace.revoke", {
      operation_id: op(),
      client_id: mine.client_id,
      workspace_id: mine.workspace_id,
      expected_generation: mine.generation,
      expected_grant_generation: mine.grant_generation,
      expected_revision: await r.revision(),
    })
  // Select once as the client while the grant stands.
  const client = await r.attach(grant)
  const pickOp = op()
  const pick = async () =>
    client.call("workspace.select", {
      operation_id: pickOp,
      workspace_id: ws.id,
      expected_generation: ws.generation,
      expected_revision: ((await client.call("workspace.revision", {})) as { revision: number }).revision,
    }) as Promise<{ receipt: { outcome: string } }>
  assert.equal((await pick()).receipt.outcome, "applied")
  await revokeIt()
  await assert.rejects(grantOnce(), refusedWith("stale_generation"), "the old positive grant receipt after a revoke")
  await assert.rejects(
    pick(),
    (e) => (e as { code?: string }).code === "principal_refused",
    "the old select receipt after the revoke",
  )
  // Re-granted (a new operation): the old receipts still must not look like the current success.
  await r.grantTo(grant, ws)
  await assert.rejects(grantOnce(), refusedWith("stale_generation"), "old grant receipt against the successor grant")
  await assert.rejects(
    pick(),
    (e) => (e as { code?: string }).code === "principal_refused",
    "old select receipt against the successor grant",
  )
  assert.equal((await assignment()).length, 1)
  // A new select works, and the same operation id with another request is a conflict, not a replay.
  assert.equal(
    (
      (await client.call("workspace.select", {
        operation_id: op(),
        workspace_id: ws.id,
        expected_generation: ws.generation,
        expected_revision: ((await client.call("workspace.revision", {})) as { revision: number }).revision,
      })) as { receipt: { outcome: string } }
    ).receipt.outcome,
    "applied",
  )
})

test("the final authorization boundary is asked before a stored receipt and again right before the write", async (t) => {
  const r = await ready(t)
  const ws = await r.enroll(r.w.project("alpha"))
  const grant = await issue(r.operator, "client-final-0001")
  await r.grantTo(grant, ws)
  const registry = (
    r.w.server as unknown as { workspace: { registry: import("../../../src/service/workspaces.js").WorkspaceRegistry } }
  ).workspace.registry
  const { Actor } = await import("../../../src/service/workspaces.js")
  const discovery = readDiscovery(r.w.dir)!
  const actorWith = (authorize: () => boolean, order = 1000) =>
    Actor.fromVerified({
      service_id: discovery.service_id,
      service_generation: discovery.generation,
      client_id: "c-" + grant.grant_id,
      session: "session-" + String(order).padStart(8, "0"),
      connection_order: order,
      principal: "client",
      authorize,
    })
  const bytes = () => readFileSync(join(r.w.dir, WORKSPACES_FILE))
  const revision = await r.revision()
  // The principal is good at the first look and gone by the last one (a slow step in between): nothing is written, and no attach.
  let asked = 0
  const flaky = actorWith(() => ++asked === 1)
  const before = bytes()
  const refused = registry.attach(flaky, { operation_id: op(), expected_revision: revision })
  assert.equal(refused.ok, false)
  assert.equal(asked, 2, "asked once before any receipt and once at the final boundary")
  assert.ok(bytes().equals(before) && (await r.revision()) === revision)
  // Applied while good; a replay of that operation when the principal is no longer good is refused, not answered.
  const operation = op()
  const good = actorWith(() => true)
  const applied = registry.attach(good, { operation_id: operation, expected_revision: revision })
  assert.ok(applied.ok && applied.receipt.outcome === "applied")
  const replay = registry.attach(
    actorWith(() => false),
    { operation_id: operation, expected_revision: revision },
  )
  assert.deepEqual([replay.ok, (replay as { code?: string }).code], [false, "unauthorized"])
  assert.match((replay as { message: string }).message, /Nothing was changed/)
  // The same holds for select and deselect.
  const at = await r.revision()
  for (const make of [
    (who: ReturnType<typeof actorWith>) =>
      registry.select(who, {
        operation_id: op(),
        workspace_id: ws.id,
        expected_generation: ws.generation,
        expected_revision: at,
      }),
    (who: ReturnType<typeof actorWith>) => registry.deselect(who, { operation_id: op(), expected_revision: at }),
  ]) {
    let calls = 0
    const result = make(actorWith(() => ++calls === 1))
    assert.equal(result.ok, false)
    assert.equal(calls, 2)
    assert.equal(await r.revision(), at)
  }
  // Over the wire: the grant's lifetime ending is judged at the transport, and the registry never answers an expired principal.
  const second = await issue(r.operator, "client-final-0002")
  await r.grantTo(second, ws)
  const client = await r.attach(second)
  r.w.clock.value += 9 * 3_600_000
  await assert.rejects(client.call("workspace.list", {}))
  await assert.rejects(asClient(r.w, second))
})

test("an indeterminate write is never reported as 'nothing was changed'", async (t) => {
  const r = await ready(t)
  const root = r.w.project("alpha")
  const found = (await r.call("workspace.resolve", { root })) as { root: string; identity: string }
  const registry = (r.w.server as unknown as { workspace: { registry: { enroll: (...args: unknown[]) => unknown } } })
    .workspace.registry
  const reviewed = await r.revision() // the connection is finished after an indeterminate answer, so read this first
  const original = registry.enroll
  registry.enroll = () => ({ ok: false, code: "uncertain", message: "The write may or may not have taken effect." })
  try {
    const error = await r
      .call("workspace.enroll", {
        operation_id: op(),
        root: found.root,
        expected_identity: found.identity,
        expected_revision: reviewed,
      })
      .catch((e) => e as { code: string; message: string; detail: { reason?: string; outcome?: string } })
    assert.equal((error as { code: string }).code, "unavailable")
    assert.deepEqual(
      [
        (error as { detail: { reason?: string } }).detail.reason,
        (error as { detail: { outcome?: string } }).detail.outcome,
      ],
      ["uncertain", "unknown"],
    )
    assert.doesNotMatch((error as { message: string }).message, /Nothing was changed/i)
    const cli = await cliRun([
      "workspace",
      "enroll",
      "--root",
      found.root,
      "--identity",
      found.identity,
      "--expected-revision",
      String(reviewed),
      "--json",
    ])
    assert.deepEqual([cli.code, cli.last!["code"], cli.last!["outcome"]], [19, "unavailable", "unknown"])
    assert.doesNotMatch(String(cli.last!["message"]), /Nothing was changed/i)
    assert.match(String(cli.last!["message"]), /nothing was repeated/)
  } finally {
    registry.enroll = original
  }
})

test("limits are validated before any connection, and list and audit sizes are distinct", async (t) => {
  const r = await ready(t)
  const previous = process.env["OPENCOMMS_CONFIG_DIR"]
  process.env["OPENCOMMS_CONFIG_DIR"] = join(r.w.base, "no-such-folder") // a connection attempt here would be exit 10
  try {
    for (const args of [
      ["workspace", "list", "--limit", "1"],
      ["workspace", "list", "--limit", "2"],
      ["workspace", "audit", "--limit", "0"],
      ["workspace", "audit", "--limit", "101"],
    ])
      assert.equal((await cliRun([...args, "--json"])).code, 21, args.join(" "))
  } finally {
    process.env["OPENCOMMS_CONFIG_DIR"] = previous
  }
  await r.enroll(r.w.project("alpha"))
  await r.enroll(r.w.project("beta"))
  const audit = await cliRun(["workspace", "audit", "--limit", "1", "--json"])
  assert.equal(audit.code, 0)
  assert.equal((audit.last!["entries"] as unknown[]).length, 1)
  const wide = await cliRun(["workspace", "audit", "--json"])
  assert.ok((wide.last!["entries"] as unknown[]).length >= 2)
  const listed = await cliRun(["workspace", "list", "--json"])
  assert.equal(
    (listed.last!["workspaces"] as unknown[]).length,
    2,
    "the whole registry, however small the wire pages are",
  )
  const help = await cliRun(["help"])
  assert.match(help.text, /list\|clients\|targets\|assignments .*no size option/)
  assert.match(help.text, /audit \[--limit 1-100\]/)
  assert.match(help.text, /saved_attachment is a stored record, not a live connection/)
})
