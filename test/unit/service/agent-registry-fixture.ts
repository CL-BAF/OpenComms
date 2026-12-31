/**
 * Inert fixtures for the agent catalog (OC21-A35): a real disposable service folder, a real integrated workspace registry released
 * by its real reviewed recovery, a controllable clock and a controllable set of "current" endpoints. No provider, no launch, no project
 * is ever written; projects are only enrolled and observed.
 */
import assert from "node:assert/strict"
import { createHash, randomBytes } from "node:crypto"
import { mkdirSync, readFileSync, readdirSync, realpathSync, statSync } from "node:fs"
import { join } from "node:path"
import type { TestContext } from "node:test"
import {
  AgentCatalog,
  AgentPrincipal,
  OPERATOR_ID,
  type CatalogReview,
  type Failure,
  type Outcome,
} from "../../../src/service/agents.js"
import type { WriteGuard } from "../../../src/runtime/ownership.js"
import type { WorkspaceRegistry } from "../../../src/service/workspaces.js"
import { apply, must, op, operatorActor, reviewing, type Review, type Rig } from "./workspace-restore-fixture.js"

export { must, op }

export const sel = () => randomBytes(16).toString("hex")

export interface World {
  r: Rig
  registry: WorkspaceRegistry
  catalog: AgentCatalog
  /** A new owner: the registry opens held again and is released by its real reviewed recovery (a NEW epoch); the catalog opens held. */
  restart: () => Promise<void>
  /** The operator, and a function making clients (public grant selector, live predicate). */
  operator: AgentPrincipal
  client: (selector: string, order?: number, live?: () => boolean) => AgentPrincipal
  /** The endpoints that count as current principals. */
  live: Set<string>
  clock: { value: number }
  /** A project folder enrolled in the registry. */
  project: (name: string) => { id: string; generation: number; root: string }
  /** Grants the registry's own (A13) access for a client selector to a registration. */
  registryGrant: (
    selector: string,
    ws: { id: string; generation: number },
  ) => { generation: number; grant_generation: number }
  /** Withdraws that A13 grant with the exact reviewed generations (what the integrated registry requires). */
  registryRevoke: (
    selector: string,
    ws: { id: string },
    reviewed: { generation: number; grant_generation: number },
  ) => void
  rev: () => number
  /** After a registry reopen a root is kept only as history: the operator revalidates it (same directory) and gets its new generation. */
  revalidate: (ws: { id: string; generation: number; root: string }) => { id: string; generation: number; root: string }
  operatorActor: () => ReturnType<typeof operatorActor>
  /** The operator principal with some verified field changed: another connection, session, owner life or liveness. */
  principalLike: (over: {
    order?: number
    session?: string
    incarnation?: string
    live?: () => boolean
    service_generation?: number
  }) => AgentPrincipal
  /** Registers an agent through the operator. */
  agent: (name?: string, declared?: string[], mode?: string) => { agent_id: string; generation: number }
  /** Binds and returns the binding generation. */
  bind: (agent: { agent_id: string; generation: number }, selector: string) => number
  member: (agentId: string, ws: { id: string; generation: number }) => number
  /** A fresh catalog on the same folder and the same (already released) registry: an owner that was not told anything. */
  reopenCatalog: () => AgentCatalog
  files: () => Record<string, string | null>
  tree: () => string
  review: (principal?: AgentPrincipal) => CatalogReview
  release: (purpose?: string, principal?: AgentPrincipal) => ReturnType<AgentCatalog["apply"]>
}

export const digestTree = (dir: string): string => {
  const parts: string[] = []
  for (const name of readdirSync(dir).sort()) {
    const path = join(dir, name)
    if (statSync(path).isFile()) parts.push(`${name}:${createHash("sha256").update(readFileSync(path)).digest("hex")}`)
  }
  return createHash("sha256").update(parts.join("\n")).digest("hex")
}

/** Releases a freshly opened integrated registry through its real reviewed recovery, the way an operator would. */
export async function releaseRegistry(t: TestContext, r: Rig) {
  const registry = r.integrated()
  const recovery = r.recovery(registry)
  const served = await r.serve(recovery)
  const operator = await served.operator()
  const review = (await operator.call("registry.review", {})) as Review
  await apply(operator, review, review.purposes[0]!)
  operator.close()
  void t
  return registry
}

export async function world(
  t: TestContext,
  options: { mono?: () => number; guard?: (inner: WriteGuard) => WriteGuard } = {},
): Promise<World> {
  const h = await reviewing(t)
  const r = h.r
  const review = await h.review()
  await apply(h.operator, review, review.purposes[0]!)
  const live = new Set<string>()
  const clock = { value: 1_000 }
  const mono = options.mono ?? (() => clock.value)
  const probe = { current: (grantId: string) => live.has(grantId) }
  const guard = options.guard ? options.guard(r.lease) : r.lease
  const open = () =>
    AgentCatalog.open({
      dir: r.dir,
      guard,
      registry: w.registry,
      probe,
      mono,
      now: () => 1_700_000_000_000 + clock.value,
    })
  const operator = AgentPrincipal.fromVerified({
    service_id: r.serviceId,
    service_generation: r.generation,
    role: "operator",
    selector: "operator",
    client_id: OPERATOR_ID,
    session: "session-operator-1",
    order: 1,
    incarnation: r.incarnation,
    live: () => true,
  })
  const w: World = {
    r,
    registry: h.registry,
    catalog: undefined as unknown as AgentCatalog,
    restart: async () => {
      w.registry = await releaseRegistry(t, r)
      w.live.clear()
      w.catalog = open()
    },
    operator,
    client: (selector, order = 2, alive = () => live.has(selector)) =>
      AgentPrincipal.fromVerified({
        service_id: r.serviceId,
        service_generation: r.generation,
        role: "client",
        selector,
        client_id: "c-" + selector,
        session: "session-" + selector.slice(0, 12),
        order,
        incarnation: r.incarnation,
        live: alive,
      }),
    live,
    clock,
    project: (name) => {
      const dir = join(r.base, "projects", name)
      mkdirSync(dir, { recursive: true })
      const root = realpathSync.native(dir)
      const out = must(
        w.registry.enroll(operatorActor(r), { operation_id: op(), root, expected_revision: w.registry.revision() }),
      )
      const data = out.data as unknown as { workspace_id: string; generation: number }
      return { id: data.workspace_id, generation: data.generation, root }
    },
    registryGrant: (selector, ws) => {
      const out = must(
        w.registry.grant(operatorActor(r), {
          operation_id: op(),
          client_id: "c-" + selector,
          workspace_id: ws.id,
          expected_generation: ws.generation,
          expected_revision: w.registry.revision(),
        }),
      )
      const data = out.data as unknown as { grant_generation: number }
      return { generation: ws.generation, grant_generation: data.grant_generation }
    },
    registryRevoke: (selector, ws, reviewed) => {
      must(
        w.registry.revoke(operatorActor(r), {
          operation_id: op(),
          client_id: "c-" + selector,
          workspace_id: ws.id,
          expected_generation: reviewed.generation,
          expected_grant_generation: reviewed.grant_generation,
          expected_revision: w.registry.revision(),
        }),
      )
    },
    operatorActor: () => operatorActor(r),
    principalLike: (over) =>
      AgentPrincipal.fromVerified({
        service_id: r.serviceId,
        service_generation: over.service_generation ?? r.generation,
        role: "operator",
        selector: "operator",
        client_id: OPERATOR_ID,
        session: over.session ?? "session-operator-1",
        order: over.order ?? 1,
        incarnation: over.incarnation ?? r.incarnation,
        live: over.live ?? (() => true),
      }),
    rev: () => w.catalog.revision(),
    revalidate: (ws) => {
      const before = w.registry.facts(ws.id)
      assert.ok(before.ok && before.fact !== null)
      must(
        w.registry.reconcile(operatorActor(r), {
          operation_id: op(),
          workspace_id: ws.id,
          mode: "rebind",
          expected_generation: before.fact.generation,
          expected_revision: w.registry.revision(),
        }),
      )
      const after = w.registry.facts(ws.id)
      assert.ok(after.ok && after.fact !== null && !after.fact.inactive, JSON.stringify(after))
      return { id: ws.id, generation: after.fact.generation, root: ws.root }
    },
    agent: (name = "specialist", declared = ["review"], mode = "linked") => {
      const out = must(
        w.catalog.register(operator, {
          operation_id: op(),
          expected_revision: w.rev(),
          name,
          mode,
          declared,
        }),
      )
      return out.data
    },
    bind: (agent, selector) => {
      live.add(selector)
      const out = must(
        w.catalog.bind(operator, {
          operation_id: op(),
          expected_revision: w.rev(),
          agent_id: agent.agent_id,
          grant_id: selector,
          expected_generation: agent.generation,
        }),
      )
      return out.data.binding_generation
    },
    member: (agentId, ws) => {
      const out = must(
        w.catalog.grantMember(operator, {
          operation_id: op(),
          expected_revision: w.rev(),
          agent_id: agentId,
          workspace_id: ws.id,
          expected_workspace_generation: ws.generation,
        }),
      )
      return out.data.membership_generation
    },
    reopenCatalog: () => open(),
    files: () => {
      const read = (name: string) => {
        try {
          return readFileSync(join(r.dir, name), "utf8")
        } catch {
          return null
        }
      }
      return { agents: read("agents.json"), mark: read("agents.mark"), pending: read("agents.pending") }
    },
    tree: () => digestTree(r.dir),
    review: (principal = operator) => {
      const out = w.catalog.review(principal)
      assert.equal("ok" in out && out.ok === false, false, JSON.stringify(out))
      return out as CatalogReview
    },
    release: (purpose, principal = operator) => {
      const seen = w.catalog.review(principal) as CatalogReview
      return w.catalog.apply(principal, {
        decision: seen.decision!,
        purpose: purpose ?? seen.purposes[0]!,
        operation_id: op(),
      })
    },
  }
  w.catalog = open()
  return w
}

export const failed = (out: unknown, code: string, reason?: string) => {
  const f = out as Failure
  assert.equal(f.ok, false, JSON.stringify(out))
  assert.equal(f.code, code, JSON.stringify(out))
  if (reason !== undefined) assert.equal(f.reason, reason, JSON.stringify(out))
}
export type { Outcome }
