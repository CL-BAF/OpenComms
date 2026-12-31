/**
 * Shared fixture for the registry recovery tests (OC21-A44-R): disposable service folders below the user profile, a real
 * RuntimeLease, and a real isolated secure listener with real TLS clients. Not a test file.
 */
import assert from "node:assert/strict"
import { createHash, randomBytes } from "node:crypto"
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { homedir, tmpdir } from "node:os"
import { join } from "node:path"
import { type TestContext } from "node:test"
import { RuntimeLease } from "../../../src/runtime/ownership.js"
import { ServiceError } from "../../../src/service/protocol.js"
import { RegistryRecovery, type RecoveryOptions, type RegistryPort } from "../../../src/service/registry-recovery.js"
import { SecureAuthority } from "../../../src/service/secure-authority.js"
import { SecureClient, SecureListener } from "../../../src/service/secure-transport.js"
import {
  REGISTRY_MARK_FILE,
  REGISTRY_PENDING_FILE,
  STATE_FILE,
  WORKSPACES_FILE,
  nextGeneration,
} from "../../../src/service/state.js"
import { Actor, RegistryError, WorkspaceRegistry } from "../../../src/service/workspaces.js"

let counter = 0
export const op = () => `operation-${String(++counter).padStart(8, "0")}-${randomBytes(4).toString("hex")}`

export interface Rig {
  base: string
  dir: string
  serviceId: string
  generation: number
  incarnation: string
  lease: RuntimeLease
  flags: { lease: boolean; access: boolean; stopping: boolean }
  clock: { value: number }
  isolated: () => WorkspaceRegistry
  integrated: () => WorkspaceRegistry
  recovery: (registry: WorkspaceRegistry, dir?: string, options?: RecoveryOptions) => RegistryRecovery
  serve: (
    recovery: RegistryPort | null,
    options?: { generation?: number },
  ) => Promise<{ operator: () => Promise<SecureClient>; client: (id: string) => Promise<SecureClient> }>
  files: () => Record<string, string | null>
  listing: () => string[]
}

export function rig(t: TestContext): Rig {
  const base = realpathSync.native(mkdtempSync(join(process.platform === "win32" ? homedir() : tmpdir(), "OC21-A44R-")))
  const dir = join(base, "service")
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const identity = nextGeneration(dir)
  const lease = new RuntimeLease(dir)
  lease.acquire()
  const flags = { lease: true, access: true, stopping: false }
  const clock = { value: 0 }
  const listeners: SecureListener[] = []
  const clients: SecureClient[] = []
  t.after(async () => {
    for (const client of clients) client.close()
    for (const listener of listeners) await listener.close()
    try {
      lease.release()
    } catch {
      /* a recovered mutex goes with the folder */
    }
    rmSync(base, { recursive: true, force: true })
  })
  const read = (name: string) => {
    try {
      return readFileSync(join(dir, name), "utf8")
    } catch {
      return null
    }
  }
  const incarnation = randomBytes(16).toString("hex")
  const operatorSelector = randomBytes(16).toString("hex")
  const operatorKey = randomBytes(32)
  const authority = new SecureAuthority({ selector: operatorSelector, psk: operatorKey })
  return {
    base,
    dir,
    serviceId: identity.service_id,
    generation: identity.generation,
    incarnation,
    lease,
    flags,
    clock,
    isolated: () => WorkspaceRegistry.open({ dir, guard: lease }),
    integrated: () => WorkspaceRegistry.open({ dir, guard: lease, integrated: true }),
    recovery: (registry, where = dir, options = {}) =>
      new RegistryRecovery(registry, where, identity.service_id, incarnation, { mono: () => clock.value, ...options }),
    serve: async (recovery, options = {}) => {
      const generation = options.generation ?? identity.generation
      const host = {
        identity: () => ({ serviceId: identity.service_id, generation }),
        incarnation,
        get stopping() {
          return flags.stopping
        },
        leaseHeld: () => flags.lease,
        accessFresh: () => flags.access,
        begin() {},
        end() {},
      }
      const listener = new SecureListener(host, authority, recovery ? { registry: recovery } : {})
      listeners.push(listener)
      const port = await listener.listen()
      const binding = { service_id: identity.service_id, generation, incarnation }
      const connect = async (selector: string, key: string) => {
        const client = await SecureClient.connect({ port, binding, selector, key, timeoutMs: 5000 })
        clients.push(client)
        return client
      }
      return {
        operator: () => connect(operatorSelector, operatorKey.toString("base64url")),
        client: async (id: string) => {
          const grant = authority.issue(`${incarnation}|${generation}|${operatorSelector}`, {
            operation_id: op(),
            client_id: id,
            lifetime_ms: 3_600_000,
            scope: ["status"],
          })
          return connect(grant.grant_id, grant.key)
        },
      }
    },
    files: () => ({
      registry: read(WORKSPACES_FILE),
      mark: read(REGISTRY_MARK_FILE),
      pending: read(REGISTRY_PENDING_FILE),
      state: read(STATE_FILE),
    }),
    listing: () => readdirSync(dir).sort(),
  }
}

export const operatorActor = (r: Rig) =>
  Actor.fromVerified({
    service_id: r.serviceId,
    service_generation: r.generation,
    client_id: "operator-client",
    session: "session-operator-client-1",
    connection_order: 1,
    principal: "operator",
  })
export const must = <T extends { ok: boolean }>(out: T): Extract<T, { ok: true }> => {
  assert.equal(out.ok, true, JSON.stringify(out))
  return out as Extract<T, { ok: true }>
}
export const refused = (reason: string) => (error: unknown) =>
  error instanceof ServiceError && error.code === "principal_refused" && error.detail["reason"] === reason
export const held = (reason: string) => (error: unknown) =>
  error instanceof RegistryError && error.code === "store_untrusted" && error.reason === reason

/** A real, committed registry: one enrolled workspace. */
export function populate(r: Rig) {
  const registry = r.isolated()
  const operator = operatorActor(r)
  must(registry.attach(operator, { operation_id: op(), expected_revision: registry.revision() }))
  const first = join(r.base, "projects", "alpha")
  mkdirSync(first, { recursive: true })
  must(
    registry.enroll(operator, {
      operation_id: op(),
      root: realpathSync.native(first),
      expected_revision: registry.revision(),
    }),
  )
  return registry
}

export const slotFile = (r: Rig, slot: number | string, part: string, text = "evidence") =>
  writeFileSync(join(r.dir, `registry-evidence.${slot}.${part}`), text, { mode: 0o600 })
/** A completed evidence slot, exactly as a recovery leaves it: three parts and a marker that records their digests. */
export const fullSlot = (r: Rig, slot: number, operation = "a".repeat(32)) => {
  const texts: Record<string, string> = {
    registry: `evidence registry ${slot}`,
    mark: `evidence mark ${slot}`,
    pending: `evidence pending ${slot}`,
  }
  for (const [part, text] of Object.entries(texts))
    writeFileSync(join(r.dir, `registry-evidence.${slot}.${part}`), text, { mode: 0o600 })
  const digest = (text: string) => createHash("sha256").update(text).digest("hex")
  const marker = {
    schema_version: 1,
    operation,
    purpose: "recover",
    slot,
    set: "b".repeat(64),
    parts: { registry: digest(texts["registry"]!), mark: digest(texts["mark"]!), pending: digest(texts["pending"]!) },
  }
  writeFileSync(join(r.dir, `registry-evidence.${slot}.done`), JSON.stringify(marker) + "\n", { mode: 0o600 })
}

export type Review = {
  held: string | null
  continuity: string
  classification: string
  cause: string | null
  purposes: string[]
  revision: number | null
  counts: Record<string, number> | null
  sources: Record<string, { state: string; digest: string | null; size: number | null }>
  interruption: { phase: string; purpose: string } | null
  last_receipt: { outcome: string; purpose: string } | null
  operation_id: string | null
  evidence: { sets: number; capacity: number; full: boolean; partial: number; unrecognised: number }
  set: string
  changed_since_last_review: boolean
  eligible: boolean
  ineligible: string | null
  decision: string | null
  expires_in_ms: number | null
  applied: boolean
}

/** A reviewed integrated owner behind a real secure listener. */
export async function reviewing(
  t: TestContext,
  arrange: (r: Rig) => void = () => undefined,
  options?: RecoveryOptions,
) {
  const r = rig(t)
  arrange(r)
  const registry = r.integrated()
  const recovery = r.recovery(registry, r.dir, options)
  const served = await r.serve(recovery)
  const operator = await served.operator()
  const review = async (client = operator) => {
    const out = (await client.call("registry.review", {})) as Review
    if (out.decision && out.operation_id) issued.set(out.decision, out.operation_id)
    return out
  }
  return { r, registry, recovery, served, operator, review }
}

/** Apply a review's decision, exactly as an operator would: the decision, its purpose and the operation id the review issued. */
export const apply = (client: SecureClient, review: Review, purpose: string) =>
  client.call("registry.recover", { decision: review.decision, purpose, operation_id: review.operation_id })

/** The operation id each decision was issued with, so a test can present a decision the way an operator would. */
const issued = new Map<string, string>()
export const rc = (client: SecureClient, decision: unknown, purpose = "reopen") =>
  client.call("registry.recover", {
    decision,
    purpose,
    operation_id: typeof decision === "string" ? (issued.get(decision) ?? "c".repeat(32)) : "c".repeat(32),
  })

export const clientActor = (r: Rig, id = "client-alpha-1", order = 2) =>
  Actor.fromVerified({
    service_id: r.serviceId,
    service_generation: r.generation,
    client_id: id,
    session: `session-${id}`,
    connection_order: order,
    principal: "client",
  })

/** A registry with real history: a workspace, two clients, a live grant and selection, and a grant that was revoked. */
export function rich(r: Rig) {
  const registry = populate(r)
  const operator = operatorActor(r)
  const listed = registry.list(operator) as unknown as {
    ok: true
    workspaces: Array<{ id: string; generation: number }>
  }
  const workspace = listed.workspaces[0]!
  const holder = clientActor(r, "client-alpha-1", 2)
  const other = clientActor(r, "client-beta-22", 3)
  for (const actor of [holder, other])
    must(registry.attach(actor, { operation_id: op(), expected_revision: registry.revision() }))
  for (const client_id of ["client-alpha-1", "client-beta-22"])
    must(
      registry.grant(operator, {
        operation_id: op(),
        client_id,
        workspace_id: workspace.id,
        expected_generation: workspace.generation,
        expected_revision: registry.revision(),
      }),
    )
  must(
    registry.select(holder, {
      operation_id: op(),
      workspace_id: workspace.id,
      expected_generation: workspace.generation,
      expected_revision: registry.revision(),
    }),
  )
  must(
    registry.revoke(operator, {
      operation_id: op(),
      client_id: "client-beta-22",
      workspace_id: workspace.id,
      expected_revision: registry.revision(),
    }),
  )
  return { registry, workspace: workspace.id, generation: workspace.generation }
}

export interface StoredDoc {
  revision: number
  service_id: string
  workspaces: Record<string, { id: string; generation: number; inactive?: true; root: string }>
  grants: Record<string, unknown>
  selections: Record<string, unknown>
  sessions: Record<string, unknown>
  receipts: Array<{ key: string; kind: string; revision: number; result: Record<string, string | number> }>
  audit: Array<{ kind: string; operation_id: string; revision: number }>
}
export const storedDoc = (r: Rig): StoredDoc =>
  JSON.parse(readFileSync(join(r.dir, WORKSPACES_FILE), "utf8")) as StoredDoc

/** A digest of a whole directory tree (names and bytes), to show a project was never touched. */
export function hashTree(root: string): string {
  const parts: string[] = []
  const walk = (dir: string) => {
    for (const name of readdirSync(dir).sort()) {
      const path = join(dir, name)
      if (statSync(path).isDirectory()) {
        parts.push(`d:${path.slice(root.length)}`)
        walk(path)
      } else parts.push(`f:${path.slice(root.length)}:${createHash("sha256").update(readFileSync(path)).digest("hex")}`)
    }
  }
  walk(root)
  return createHash("sha256").update(parts.join("\n")).digest("hex")
}
export const evidenceNames = (r: Rig) =>
  readdirSync(r.dir)
    .filter((name) => name.startsWith("registry-evidence."))
    .sort()
