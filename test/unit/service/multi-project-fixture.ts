/**
 * Fixtures for the passive multi project view (OC21-A36 S1). Everything here is disposable and private.
 *
 * REAL: the elected service (ServiceServer), its protected TLS 1.3 channel on exact loopback, the real operator credential file, real
 * client grants, the real workspace registry and the real agent catalog, real SecureClient connections, and real project folders.
 * STUBBED, and said so here: the folder access inspection (the ACL report is a fixed answer, as in the service tests, because the
 * test never changes the operating system's permissions) and the clocks (a monotonic offset for grant lifetime and another for the
 * access evidence age, so expiry is driven by the test and never by waiting).
 *
 * The profile is a brand new folder created EXCLUSIVELY (mkdtemp, never a recursive create of a name that might already exist) directly
 * inside the profile folder, because the real private-path check refuses a folder that is open to another account, which a temporary
 * folder can be. Its teardown is registered the moment it exists, so a failure anywhere later still stops the service, restores the
 * environment and removes the folder. Caveat: on a machine whose profile folder is not private the check refuses to start, and that
 * is the real check working. When this runs under a private HOME, USERPROFILE, TEMP, LOCALAPPDATA and APPDATA the folder is made
 * inside that private profile instead. No personal host settings, no real credential and no network address other than the
 * service's own loopback are used. The options here are ServiceServer constructor options of an in process owner. They are not CLI
 * switches: the service CLI opt in is a later stage (S1B). No provider, model, agent or runtime is started
 * by the service in this stage, and the fixture never starts one for it.
 */
import { randomBytes } from "node:crypto"
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { performance } from "node:perf_hooks"
import type { TestContext } from "node:test"
import { inspectRuntime, type Inspection } from "../../../src/runtime/passive.js"
import { SecureClient } from "../../../src/service/secure-transport.js"
import { ServiceServer } from "../../../src/service/server.js"
import { readDiscovery, type AclReport } from "../../../src/service/state.js"

const USER = "S-1-5-21-111-222-333-1001"
const report = (paths: string[]): AclReport => ({
  user: USER,
  entries: paths.map((path) => ({ path, reparse: false, owner: USER, rules: [{ sid: USER, type: "Allow" }] })),
})

let counter = 0
export const op = () => `operation-${String(++counter).padStart(8, "0")}-${randomBytes(4).toString("hex")}`
export const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

export interface Options {
  registry?: boolean
  agents?: boolean
  projects?: boolean
  secure?: boolean
}

export interface World {
  base: string
  dir: string
  /** Offsets added to the monotonic clocks: the grant lifetime clock and the folder access evidence clock. */
  clock: { grants: number; access: number }
  server: ServiceServer
  /** Called with the root every time the service reads one project's saved state. A test uses it to change the world mid read. */
  onInspect: { current: ((root: string) => void) | null }
  inspected: string[]
  /** Run, newest first, before the service stops and the profile goes: runtimes a test left open belong here, not in t.after. */
  onClose: (fn: () => Promise<unknown> | unknown) => void
  restart: () => Promise<void>
  project: (name: string, parent?: string) => string
}

/** A brand new private profile. Its teardown is owned from this moment, and cleanups run newest first before the folder goes. */
export function profile(t: TestContext): { base: string; onClose: (fn: () => Promise<unknown> | unknown) => void } {
  const base = realpathSync.native(mkdtempSync(join(homedir(), "OC21-A36-")))
  const saved = ["OPENCOMMS_CONFIG_DIR"].map((key) => [key, process.env[key]] as const)
  const cleanups: Array<() => Promise<unknown> | unknown> = []
  t.after(async () => {
    // Every cleanup runs, newest first, whatever an earlier one did. A failure is NOT swallowed: it is kept, the environment and the
    // folder are still restored and removed, and the failures are reported after that, so a shutdown that failed fails the test.
    const failures: unknown[] = []
    for (const cleanup of cleanups.reverse()) {
      try {
        await cleanup()
      } catch (error) {
        failures.push(error)
      }
    }
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    rmSync(base, { recursive: true, force: true })
    if (failures.length) throw new AggregateError(failures, "A fixture cleanup failed.")
  })
  process.env["OPENCOMMS_CONFIG_DIR"] = base
  return { base, onClose: (fn) => void cleanups.push(fn) }
}

export async function world(t: TestContext, options: Options = {}): Promise<World> {
  const { base, onClose } = profile(t)
  const clock = { grants: 0, access: 0 }
  const onInspect: World["onInspect"] = { current: null }
  const inspected: string[] = []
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
        mono: () => performance.now() + clock.access,
        wall: () => Date.now(),
        inspect: (paths) => Promise.resolve(report(paths)),
      },
      ...(options.secure === false ? {} : { secure: { monotonic: () => performance.now() + clock.grants } }),
      ...(options.registry === false ? {} : { registry: true }),
      ...(options.agents === false ? {} : { agents: true }),
      ...(options.projects === false ? {} : { projects: true }),
      projectInspect: (root: string): Inspection => {
        inspected.push(root)
        onInspect.current?.(root)
        return inspectRuntime(root)
      },
    })
  const w: World = {
    base,
    dir: join(base, "service"),
    clock,
    server: make(),
    onInspect,
    inspected,
    onClose,
    restart: async () => {
      await w.server.stop().catch(() => undefined)
      w.server = make()
      await w.server.start()
    },
    project: (name, parent = "projects") => {
      const dir = join(base, parent, name)
      mkdirSync(dir, { recursive: true })
      return realpathSync.native(dir)
    },
  }
  // The service is stopped here at the end. A test that already stopped it (a restart, or an explicit stop) made that stop itself, and a
  // second stop of a stopped service returns its one recorded outcome, so a failure of the FIRST stop is the one that still shows.
  onClose(async () => void (await w.server.stop()))
  if (options.secure !== false || options.registry !== false || options.agents !== false || options.projects !== false)
    await w.server.start()
  return w
}

export interface Grant {
  grant_id: string
  key: string
  client_id: string
}

export const issue = async (operator: SecureClient, client_id: string, scope: string[], lifetime_ms?: number) =>
  (await operator.call("principal.issue", {
    operation_id: op(),
    client_id,
    scope,
    ...(lifetime_ms === undefined ? {} : { lifetime_ms }),
  })) as Grant

export const asClient = (w: World, grant: Grant) => {
  const discovery = readDiscovery(w.dir)!
  return SecureClient.connect({
    port: discovery.secure_endpoint!.port,
    binding: { service_id: discovery.service_id, generation: discovery.generation, incarnation: discovery.incarnation },
    selector: grant.grant_id,
    key: grant.key,
    timeoutMs: 5000,
  })
}

export const refusedWith = (reason: string) => (error: unknown) =>
  (error as { code?: string }).code === "principal_refused" &&
  (error as { detail?: { reason?: string } }).detail?.reason === reason

export const codeIs = (code: string) => (error: unknown) => (error as { code?: string }).code === code

/** Releases the workspace registry and then the agent catalog, each by its real reviewed approval. */
export async function releaseAll(operator: SecureClient) {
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
  const review2 = (await operator.call("agent.review", {})) as { decision: string; purposes: string[] }
  await operator.call("agent.release", { decision: review2.decision, purpose: review2.purposes[0], operation_id: op() })
}

export interface Row {
  workspace_id: string
  name: string
  generation: number
  grant_generation: number | null
  history_only: boolean
  root_status: string
  selected: boolean
  owner: { slot: string; active: boolean }
  view: string
}
export interface Directory {
  source: string
  registry_revision: number
  page: string
  total: number
  offset: number
  next?: number
  projects: Row[]
}

/** A world with the registry and the catalog released, an operator connection and the helpers every test needs. */
export async function ready(t: TestContext, options: Options = {}) {
  const w = await world(t, options)
  const operator = await SecureClient.operator({ timeoutMs: 5000 })
  t.after(() => operator.close())
  await releaseAll(operator)
  const call = (name: string, args: Record<string, unknown> = {}) => operator.call(name, args)
  const revision = async () => ((await call("workspace.revision")) as { revision: number }).revision
  const enroll = async (name: string, parent?: string) => {
    const root = w.project(name, parent)
    const seen = (await call("workspace.resolve", { root })) as { root: string; identity: string }
    const out = (await call("workspace.enroll", {
      operation_id: op(),
      root: seen.root,
      expected_identity: seen.identity,
      expected_revision: await revision(),
      name,
    })) as { data: { workspace_id: string; generation: number } }
    return { id: out.data.workspace_id, generation: out.data.generation, root: seen.root }
  }
  const grantRegistry = async (grant: Grant, ws: { id: string; generation: number }) =>
    call("workspace.grant", {
      operation_id: op(),
      grant_id: grant.grant_id,
      workspace_id: ws.id,
      expected_generation: ws.generation,
      expected_revision: await revision(),
    }) as Promise<{ data: { grant_generation: number } }>
  const remove = async (ws: { id: string; generation: number }) =>
    call("workspace.remove", {
      operation_id: op(),
      workspace_id: ws.id,
      expected_generation: ws.generation,
      expected_revision: await revision(),
    })
  /** A client with its own grant, attached, and holding registry grants for the registrations given. */
  const observer = async (
    name: string,
    grants: Array<{ id: string; generation: number }>,
    scope: string[] = ["workspace", "project_observe"],
    lifetime?: number,
  ) => {
    const grant = await issue(operator, name, scope, lifetime)
    const client = await asClient(w, grant)
    t.after(() => client.close())
    await client.call("workspace.attach", { operation_id: op(), expected_revision: await revision() })
    // The grant generations come from the operator's own grant reply. They are the operator's facts, never something a client is sent.
    const grantGenerations: Record<string, number> = {}
    for (const ws of grants) grantGenerations[ws.id] = (await grantRegistry(grant, ws)).data.grant_generation
    const select = async (ws: { id: string; generation: number }) =>
      client.call("workspace.select", {
        operation_id: op(),
        expected_revision: await revision(),
        workspace_id: ws.id,
        expected_generation: ws.generation,
      })
    const list = (args: Record<string, unknown> = {}) => client.call("project.list", args) as Promise<Directory>
    const observe = (ws: { id: string; generation: number }, view: string) =>
      client.call("project.observe", { workspace_id: ws.id, expected_generation: ws.generation, view })
    return { grant, client, select, list, observe, grantGenerations }
  }
  const opList = (args: Record<string, unknown> = {}) => operator.call("project.list", args) as Promise<Directory>
  return { w, operator, call, revision, enroll, grantRegistry, remove, observer, opList }
}
