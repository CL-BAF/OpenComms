/**
 * The agent catalog (OC21-A35, stages S1-S4): identities, endpoint binding, capability evidence, memberships, discovery,
 * revocation, retirement and capacity. Everything runs against inert fixtures on disposable service folders: no provider, no launch,
 * no project mutation, no live service. The restart / crash / recovery cases are in agent-registry-recovery.test.ts.
 */
import assert from "node:assert/strict"
import { mkdirSync, rmSync } from "node:fs"
import { test } from "node:test"
import { MAX_AGENTS, MAX_TOMBSTONES, PRESENCE_TTL_MS } from "../../../src/service/agents.js"
import { failed, must, op, sel, world, type World } from "./agent-registry-fixture.js"

type Row = {
  agent_id: string
  name: string
  availability: string
  facts: { issued: boolean; connected: boolean; reported: boolean; delivered: string; accepted: string }
  capabilities: Array<{ name: string; state: string; scope?: string }>
}
const discover = (w: World, selector: string, ws: string, extra: Record<string, unknown> = {}) =>
  w.catalog.discover(w.client(selector), { workspace_id: ws, ...extra }) as unknown as {
    ok: true
    agents: Row[]
    revision: number
  }

test("a held catalog is unavailable, never empty; opening and reading write nothing; a release creates revision 1", async (t) => {
  const w = await world(t)
  const before = w.tree()
  assert.equal(w.catalog.heldReason(), "unconfirmed")
  failed(w.catalog.inventory(w.operator), "held", "unconfirmed")
  failed(w.catalog.members(w.operator), "held", "unconfirmed")
  const early = sel()
  w.live.add(early)
  failed(w.catalog.discover(w.client(early), { workspace_id: "a".repeat(16) }), "held", "unconfirmed")
  failed(
    w.catalog.register(w.operator, { operation_id: op(), expected_revision: 1, name: "x", mode: "linked" }),
    "held",
  )
  const review = w.review()
  assert.deepEqual([review.state, review.purposes], ["unused", ["initialize"]])
  assert.equal(w.tree(), before, "open, reads and a review wrote nothing, settled nothing and adopted nothing")
  const out = w.release()
  assert.ok(out.ok && out.receipt.revision === 1, JSON.stringify(out))
  assert.equal(w.catalog.heldReason(), null)
  assert.deepEqual((w.catalog.inventory(w.operator) as unknown as { agents: unknown[] }).agents, [])
})

test("identity: random ids, shared display names, no claim by name, retire leaves a tombstone and reuse of a name inherits nothing", async (t) => {
  const w = await world(t)
  w.release()
  const a = w.agent("Reviewer", ["review"])
  const b = w.agent("Reviewer", ["review", "plan"], "managed")
  assert.match(a.agent_id, /^ag-[0-9a-f]{32}$/)
  assert.notEqual(a.agent_id, b.agent_id)
  const ws = w.project("alpha")
  w.member(a.agent_id, ws)
  // Bad input is refused and nothing changes.
  const bytes = w.files().agents
  for (const input of [
    { name: "", mode: "linked" },
    { name: "x".repeat(81), mode: "linked" },
    { name: "ok", mode: "provider" },
    { name: "ok", mode: "linked", declared: ["Bad Name"] },
    { name: "ok", mode: "linked", declared: ["a", "a"] },
    { name: "ok", mode: "linked", id: "ag-" + "a".repeat(32) },
  ])
    failed(
      w.catalog.register(w.operator, { operation_id: op(), expected_revision: w.rev(), ...input } as never),
      "invalid_request",
    )
  assert.equal(w.files().agents, bytes)
  // Retiring needs the exact generation and takes the endpoint and memberships with it.
  failed(
    w.catalog.retire(w.operator, {
      operation_id: op(),
      expected_revision: w.rev(),
      agent_id: a.agent_id,
      expected_generation: 9,
    }),
    "stale_generation",
  )
  must(
    w.catalog.retire(w.operator, {
      operation_id: op(),
      expected_revision: w.rev(),
      agent_id: a.agent_id,
      expected_generation: a.generation,
    }),
  )
  const inv = w.catalog.inventory(w.operator) as unknown as {
    agents: Array<{ agent_id: string; name: string }>
    tombstones: number
  }
  assert.deepEqual(
    inv.agents.map((x) => x.agent_id),
    [b.agent_id],
  )
  assert.equal(inv.tombstones, 1)
  assert.deepEqual((w.catalog.members(w.operator) as unknown as { members: unknown[] }).members, [])
  // The id is never reused and cannot be bound, granted or reported against; the same name is a NEW agent.
  failed(
    w.catalog.grantMember(w.operator, {
      operation_id: op(),
      expected_revision: w.rev(),
      agent_id: a.agent_id,
      workspace_id: ws.id,
      expected_workspace_generation: ws.generation,
    }),
    "not_found",
  )
  const again = w.agent("Reviewer", ["review"])
  assert.notEqual(again.agent_id, a.agent_id)
  assert.deepEqual(
    (w.catalog.members(w.operator) as unknown as { members: unknown[] }).members,
    [],
    "the name inherits no membership",
  )
  const view = w.catalog.availabilityOf(w.operator, { agent_id: a.agent_id, workspace_id: ws.id }) as unknown as {
    availability: string
    retired: boolean
  }
  assert.deepEqual([view.availability, view.retired], ["denied", true])
})

test("capacity: 64 agents, retirement frees a slot and always works at the limit, tombstones are bounded and ids are never exhausted", async (t) => {
  const w = await world(t)
  w.release()
  const made = [] as Array<{ agent_id: string; generation: number }>
  for (let n = 0; n < MAX_AGENTS; n++) made.push(w.agent("agent-" + n, []))
  failed(
    w.catalog.register(w.operator, {
      operation_id: op(),
      expected_revision: w.rev(),
      name: "one more",
      mode: "linked",
    }),
    "limit",
  )
  // At capacity, withdrawal still works; then the slot is usable again, and repeated cycles never lock anything out.
  for (let cycle = 0; cycle < MAX_TOMBSTONES + 20; cycle++) {
    const victim = made.shift()!
    must(
      w.catalog.retire(w.operator, {
        operation_id: op(),
        expected_revision: w.rev(),
        agent_id: victim.agent_id,
        expected_generation: victim.generation,
      }),
    )
    made.push(w.agent("again-" + cycle, []))
  }
  const inv = w.catalog.inventory(w.operator, { limit: 64 }) as unknown as { total: number; tombstones: number }
  assert.equal(inv.total, MAX_AGENTS)
  assert.equal(inv.tombstones, MAX_TOMBSTONES, "bounded")
  // Views are paged at one revision and cut below the frame limit.
  const first = w.catalog.inventory(w.operator, { limit: 16 }) as unknown as {
    next?: number
    revision: number
    agents: unknown[]
  }
  assert.equal(first.agents.length, 16)
  assert.ok(Buffer.byteLength(JSON.stringify(first)) < 40 * 1024)
  failed(w.catalog.inventory(w.operator, { offset: 16 }), "stale_revision")
  failed(w.catalog.inventory(w.operator, { limit: 65 }), "invalid_request")
  failed(w.catalog.inventory(w.operator, { limit: 0 }), "invalid_request")
  assert.ok(
    first.next === 16 &&
      (w.catalog.inventory(w.operator, { limit: 16, offset: 16, revision: first.revision }) as { ok: boolean }).ok,
  )
})

test("binding: one endpoint carries one identity, replacement needs the exact generation, and no late report can extend or replace a successor", async (t) => {
  const w = await world(t)
  w.release()
  const ws = w.project("alpha")
  const a = w.agent("a", ["review"])
  const b = w.agent("b", ["review"])
  w.member(a.agent_id, ws)
  const g1 = sel()
  const g2 = sel()
  const gen1 = w.bind(a, g1)
  // One endpoint, one identity: the same principal cannot also carry another agent, at bind or at rebind.
  w.live.add(g1)
  failed(
    w.catalog.bind(w.operator, {
      operation_id: op(),
      expected_revision: w.rev(),
      agent_id: b.agent_id,
      grant_id: g1,
      expected_generation: b.generation,
    }),
    "conflict",
    "endpoint",
  )
  // An endpoint that is not a current principal cannot be bound (checked at the final boundary, before any receipt).
  failed(
    w.catalog.bind(w.operator, {
      operation_id: op(),
      expected_revision: w.rev(),
      agent_id: b.agent_id,
      grant_id: sel(),
      expected_generation: b.generation,
    }),
    "unauthorized",
    "target",
  )
  // The endpoint reports; sequence must be strictly newer; stale generations and other principals are refused.
  const stranger = sel()
  w.live.add(stranger)
  const ep1 = w.client(g1, 5)
  assert.deepEqual(w.catalog.report(ep1, { agent_id: a.agent_id, binding_generation: gen1, seq: 1 }), {
    ok: true,
    outcome: "accepted",
  })
  assert.deepEqual(w.catalog.report(ep1, { agent_id: a.agent_id, binding_generation: gen1, seq: 1 }), {
    ok: true,
    outcome: "replayed",
  })
  assert.deepEqual(w.catalog.report(ep1, { agent_id: a.agent_id, binding_generation: gen1, seq: 3 }), {
    ok: true,
    outcome: "accepted",
  })
  failed(w.catalog.report(ep1, { agent_id: a.agent_id, binding_generation: gen1, seq: 2 }), "stale_report")
  failed(
    w.catalog.report(w.client(stranger), { agent_id: a.agent_id, binding_generation: gen1, seq: 9 }),
    "stale_generation",
    "binding",
  )
  // Knowing an agent id is not a credential: a live client that is not the bound endpoint is refused, and so is a dead one.
  w.live.add(g2)
  failed(
    w.catalog.report(w.client(g2), { agent_id: a.agent_id, binding_generation: gen1, seq: 9 }),
    "stale_generation",
    "binding",
  )
  failed(
    w.catalog.report(
      w.client(g1, 6, () => false),
      { agent_id: a.agent_id, binding_generation: gen1, seq: 9 },
    ),
    "unauthorized",
  )
  // Replacement: the exact generation is required; the old endpoint's reports are stale from then on.
  failed(
    w.catalog.rebind(w.operator, {
      operation_id: op(),
      expected_revision: w.rev(),
      agent_id: a.agent_id,
      grant_id: g2,
      expected_generation: gen1 - 1,
    }),
    "stale_generation",
  )
  const out = must(
    w.catalog.rebind(w.operator, {
      operation_id: op(),
      expected_revision: w.rev(),
      agent_id: a.agent_id,
      grant_id: g2,
      expected_generation: gen1,
    }),
  )
  assert.equal(out.data.binding_generation, gen1 + 1)
  failed(
    w.catalog.report(ep1, { agent_id: a.agent_id, binding_generation: gen1, seq: 50 }),
    "stale_generation",
    "binding",
  )
  assert.deepEqual(w.catalog.report(w.client(g2), { agent_id: a.agent_id, binding_generation: gen1 + 1, seq: 1 }), {
    ok: true,
    outcome: "accepted",
  })
  // A late report from the old generation cannot touch the successor's presence.
  failed(
    w.catalog.report(ep1, { agent_id: a.agent_id, binding_generation: gen1 + 1, seq: 99 }),
    "stale_generation",
    "binding",
  )
  // Rebinding to the same endpoint, binding twice, rebinding with no endpoint: refused.
  failed(
    w.catalog.rebind(w.operator, {
      operation_id: op(),
      expected_revision: w.rev(),
      agent_id: a.agent_id,
      grant_id: g2,
      expected_generation: gen1 + 1,
    }),
    "conflict",
  )
  failed(
    w.catalog.bind(w.operator, {
      operation_id: op(),
      expected_revision: w.rev(),
      agent_id: a.agent_id,
      grant_id: g1,
      expected_generation: gen1 + 1,
    }),
    "conflict",
  )
  failed(
    w.catalog.rebind(w.operator, {
      operation_id: op(),
      expected_revision: w.rev(),
      agent_id: b.agent_id,
      grant_id: g1,
      expected_generation: b.generation,
    }),
    "not_found",
  )
  // Unbinding bumps the generation and drops the presence.
  must(
    w.catalog.unbind(w.operator, {
      operation_id: op(),
      expected_revision: w.rev(),
      agent_id: a.agent_id,
      expected_generation: gen1 + 1,
    }),
  )
  failed(
    w.catalog.report(w.client(g2), { agent_id: a.agent_id, binding_generation: gen1 + 1, seq: 100 }),
    "stale_generation",
    "binding",
  )
})

test("replays: a stored success never stands in for the present (bind, rebind, membership), and the same id with another intent conflicts", async (t) => {
  const w = await world(t)
  w.release()
  const ws = w.project("alpha")
  const a = w.agent("a", ["review"])
  const g1 = sel()
  const g2 = sel()
  w.live.add(g1)
  w.live.add(g2)
  const bindOp = op()
  const bindArgs = () => ({
    operation_id: bindOp,
    expected_revision: w.rev(),
    agent_id: a.agent_id,
    grant_id: g1,
    expected_generation: a.generation,
  })
  const first = w.catalog.bind(w.operator, bindArgs())
  assert.ok(first.ok && first.receipt.outcome === "applied")
  const replay = w.catalog.bind(w.operator, bindArgs())
  assert.ok(replay.ok && replay.receipt.outcome === "replayed")
  failed(w.catalog.bind(w.operator, { ...bindArgs(), grant_id: g2 }), "conflict")
  // After the endpoint is replaced the old receipt is refused (not answered as if the old binding stood).
  must(
    w.catalog.rebind(w.operator, {
      operation_id: op(),
      expected_revision: w.rev(),
      agent_id: a.agent_id,
      grant_id: g2,
      expected_generation: a.generation + 1,
    }),
  )
  // (1) A displaced binding: the replayed target (g1) is still a current principal, but it no longer holds this agent.
  failed(w.catalog.bind(w.operator, bindArgs()), "stale_generation")
  // (2) An ended current target, separately: a binding that DOES stand, whose principal has ended, is refused before any receipt is read.
  const b = w.agent("b", ["review"])
  const h = sel()
  w.live.add(h)
  const bOp = op()
  const bArgs = () => ({
    operation_id: bOp,
    expected_revision: w.rev(),
    agent_id: b.agent_id,
    grant_id: h,
    expected_generation: b.generation,
  })
  assert.ok(must(w.catalog.bind(w.operator, bArgs())).receipt.outcome === "applied")
  assert.equal(
    must(w.catalog.bind(w.operator, bArgs())).receipt.outcome,
    "replayed",
    "a faithful replay while its endpoint is current",
  )
  w.live.delete(h)
  failed(w.catalog.bind(w.operator, bArgs()), "unauthorized", "target")
  // Membership: replay while it stands, refused after revoke or after a re-grant.
  const grantOp = op()
  const grantArgs = () => ({
    operation_id: grantOp,
    expected_revision: w.rev(),
    agent_id: a.agent_id,
    workspace_id: ws.id,
    expected_workspace_generation: ws.generation,
  })
  const m1 = must(w.catalog.grantMember(w.operator, grantArgs()))
  assert.equal(must(w.catalog.grantMember(w.operator, grantArgs())).receipt.outcome, "replayed")
  must(
    w.catalog.revokeMember(w.operator, {
      operation_id: op(),
      expected_revision: w.rev(),
      agent_id: a.agent_id,
      workspace_id: ws.id,
      expected_membership_generation: m1.data.membership_generation,
    }),
  )
  failed(w.catalog.grantMember(w.operator, grantArgs()), "stale_generation")
  w.member(a.agent_id, ws)
  failed(w.catalog.grantMember(w.operator, grantArgs()), "stale_generation", undefined)
  // Retired agents: the register receipt is refused after retirement.
  const regOp = op()
  const regArgs = () => ({ operation_id: regOp, expected_revision: w.rev(), name: "temp", mode: "linked" })
  const temp = must(w.catalog.register(w.operator, regArgs()))
  assert.equal(must(w.catalog.register(w.operator, regArgs())).receipt.outcome, "replayed")
  const t0 = w.catalog.inventory(w.operator, { limit: 64 }) as unknown as {
    agents: Array<{ agent_id: string; generation: number }>
  }
  const mine = t0.agents.find((x) => x.agent_id === temp.data.agent_id)!
  must(
    w.catalog.retire(w.operator, {
      operation_id: op(),
      expected_revision: w.rev(),
      agent_id: mine.agent_id,
      expected_generation: mine.generation,
    }),
  )
  failed(w.catalog.register(w.operator, regArgs()), "not_found")
})

test("capability: declared is not verified; reports and claims cannot promote; ready needs endpoint, membership, root, presence and fresh evidence", async (t) => {
  const w = await world(t)
  w.release()
  const ws = w.project("alpha")
  const a = w.agent("a", ["review", "plan"])
  const g = sel()
  const gen = w.bind(a, g)
  const ep = w.client(g)
  const state = () =>
    w.catalog.availabilityOf(w.operator, {
      agent_id: a.agent_id,
      workspace_id: ws.id,
      capability: "review",
    }) as unknown as Row
  // Every missing condition is a distinct, non-ready state.
  assert.equal(state().availability, "denied", "not a member")
  w.member(a.agent_id, ws)
  assert.equal(state().availability, "unknown", "bound and live but nothing was observed")
  // Invalid syntax is refused; a syntactically valid capability the agent never declared is "unsupported" (like "other" below);
  // an agent that was never registered is "unknown" (never ready, never denied-by-name).
  failed(
    w.catalog.availabilityOf(w.operator, {
      agent_id: a.agent_id,
      workspace_id: ws.id,
      capability: "Bad Name",
    }) as never,
    "invalid_request",
  )
  assert.equal(
    (
      w.catalog.availabilityOf(w.operator, {
        agent_id: a.agent_id,
        workspace_id: ws.id,
        capability: "bogus",
      }) as unknown as Row
    ).availability,
    "unsupported",
  )
  assert.equal(
    (w.catalog.availabilityOf(w.operator, { agent_id: "ag-" + "0".repeat(32), workspace_id: ws.id }) as unknown as Row)
      .availability,
    "unknown",
  )
  assert.equal(
    (
      w.catalog.availabilityOf(w.operator, {
        agent_id: a.agent_id,
        workspace_id: ws.id,
        capability: "other",
      }) as unknown as Row
    ).availability,
    "unsupported",
  )
  assert.deepEqual(
    w.catalog.report(ep, { agent_id: a.agent_id, binding_generation: gen, seq: 1, claims: ["review", "plan"] }),
    { ok: true, outcome: "accepted" },
  )
  assert.equal(state().availability, "unknown", "an attached endpoint and its own claims are not verified support")
  assert.deepEqual(
    [state().facts.issued, state().facts.connected, state().facts.reported],
    [true, true, true],
    "issued, connected and a recent report are three separate facts",
  )
  assert.deepEqual(
    [state().facts.delivered, state().facts.accepted],
    ["not_observed", "not_observed"],
    "three independent facts",
  )
  // Only trusted evidence verifies: not for an undeclared capability, not for another endpoint generation, not for a non-member scope.
  failed(
    w.catalog.attest(w.operator, { agent_id: a.agent_id, capability: "deploy", binding_generation: gen, ttl_ms: 5000 }),
    "conflict",
    "undeclared",
  )
  failed(
    w.catalog.attest(w.operator, {
      agent_id: a.agent_id,
      capability: "review",
      binding_generation: gen + 1,
      ttl_ms: 5000,
    }),
    "stale_generation",
    "binding",
  )
  failed(
    w.catalog.attest(w.operator, { agent_id: a.agent_id, capability: "review", binding_generation: gen, ttl_ms: 5 }),
    "invalid_request",
  )
  failed(
    w.catalog.attest(w.client(g) as never, {
      agent_id: a.agent_id,
      capability: "review",
      binding_generation: gen,
      ttl_ms: 5000,
    }),
    "unauthorized",
  )
  failed(
    w.catalog.attest(w.operator, {
      agent_id: a.agent_id,
      capability: "review",
      scope: "w".repeat(12),
      binding_generation: gen,
      ttl_ms: 5000,
    }),
    "conflict",
    "not_member",
  )
  must({
    ...w.catalog.attest(w.operator, {
      agent_id: a.agent_id,
      capability: "review",
      scope: ws.id,
      binding_generation: gen,
      ttl_ms: 5000,
    }),
  } as { ok: boolean })
  assert.equal(state().availability, "ready")
  // Observed delivery and acceptance are separate and never imply readiness or each other.
  const verifier = w.catalog.verifier(w.r.generation)
  assert.ok(
    verifier.observe({
      agent_id: a.agent_id,
      workspace_id: ws.id,
      binding_generation: gen,
      kind: "delivered",
      ttl_ms: 5000,
    }).ok,
  )
  assert.deepEqual([state().facts.delivered, state().facts.accepted], ["observed", "not_observed"])
  // Busy is per registration: it lowers availability here only if the endpoint said so for THIS registration.
  assert.deepEqual(
    w.catalog.report(ep, { agent_id: a.agent_id, binding_generation: gen, seq: 2, busy_workspaces: ["z".repeat(12)] }),
    { ok: true, outcome: "accepted" },
  )
  assert.equal(state().availability, "ready")
  assert.deepEqual(
    w.catalog.report(ep, { agent_id: a.agent_id, binding_generation: gen, seq: 3, busy_workspaces: [ws.id] }),
    { ok: true, outcome: "accepted" },
  )
  assert.equal(state().availability, "busy")
  w.catalog.report(ep, { agent_id: a.agent_id, binding_generation: gen, seq: 4 })
  assert.equal(state().availability, "ready")
  // Presence and evidence expire; an unobserved root, an offline root and a dead endpoint are never ready.
  w.clock.value += PRESENCE_TTL_MS + 1
  assert.equal(state().availability, "unknown", "stale presence")
  w.catalog.report(ep, { agent_id: a.agent_id, binding_generation: gen, seq: 5 })
  assert.equal(state().availability, "unknown", "fresh presence does not bring expired evidence back")
  w.catalog.attest(w.operator, {
    agent_id: a.agent_id,
    capability: "review",
    scope: ws.id,
    binding_generation: gen,
    ttl_ms: 5_000,
  })
  assert.equal(state().availability, "ready")
  w.clock.value += 5_001
  assert.equal(state().availability, "unknown", "expired evidence")
  w.catalog.attest(w.operator, {
    agent_id: a.agent_id,
    capability: "review",
    scope: ws.id,
    binding_generation: gen,
    ttl_ms: 60_000,
  })
  w.catalog.report(ep, { agent_id: a.agent_id, binding_generation: gen, seq: 6 })
  assert.equal(state().availability, "ready")
  w.live.delete(g)
  assert.equal(state().availability, "offline", "an expired or revoked endpoint")
  w.live.add(g)
  rmSync(ws.root, { recursive: true, force: true })
  assert.equal(state().availability, "offline", "an enrolled record is not an available root")
  mkdirSync(ws.root, { recursive: true })
})

test("memberships: one specialist across three registrations, independent revocation, stale generations, moved and withdrawn registrations", async (t) => {
  const w = await world(t)
  w.release()
  const [w1, w2, w3] = [w.project("one"), w.project("two"), w.project("three")] as const
  const specialist = w.agent("Specialist", ["review"])
  const other = w.agent("Specialist", ["review"]) // same display name, independent identity
  const g = sel()
  const gen = w.bind(specialist, g)
  const m1 = w.member(specialist.agent_id, w1)
  const m2 = w.member(specialist.agent_id, w2)
  w.member(specialist.agent_id, w3)
  w.member(other.agent_id, w1)
  // Operator view: every membership by both generations.
  const all = w.catalog.members(w.operator, { limit: 64 }) as unknown as {
    members: Array<{ agent_id: string; workspace_id: string; current: boolean; membership_generation: number }>
    total: number
  }
  assert.equal(all.total, 4)
  assert.ok(all.members.every((m) => m.current))
  // Duplicate and stale grants are refused; a wrong registration generation is refused.
  failed(
    w.catalog.grantMember(w.operator, {
      operation_id: op(),
      expected_revision: w.rev(),
      agent_id: specialist.agent_id,
      workspace_id: w1.id,
      expected_workspace_generation: w1.generation,
    }),
    "conflict",
  )
  failed(
    w.catalog.grantMember(w.operator, {
      operation_id: op(),
      expected_revision: w.rev(),
      agent_id: other.agent_id,
      workspace_id: w2.id,
      expected_workspace_generation: 99,
    }),
    "stale_generation",
  )
  failed(
    w.catalog.grantMember(w.operator, {
      operation_id: op(),
      expected_revision: w.rev(),
      agent_id: other.agent_id,
      workspace_id: "n".repeat(16),
      expected_workspace_generation: 1,
    }),
    "not_found",
  )
  // Revoking one membership leaves the others intact, and needs the exact membership generation.
  failed(
    w.catalog.revokeMember(w.operator, {
      operation_id: op(),
      expected_revision: w.rev(),
      agent_id: specialist.agent_id,
      workspace_id: w2.id,
      expected_membership_generation: m2 + 1,
    }),
    "stale_generation",
  )
  must(
    w.catalog.revokeMember(w.operator, {
      operation_id: op(),
      expected_revision: w.rev(),
      agent_id: specialist.agent_id,
      workspace_id: w2.id,
      expected_membership_generation: m2,
    }),
  )
  const left = (
    w.catalog.members(w.operator, { agent_id: specialist.agent_id, limit: 64 }) as unknown as {
      members: Array<{ workspace_id: string }>
    }
  ).members
    .map((m) => m.workspace_id)
    .sort()
  assert.deepEqual(left, [w1.id, w3.id].sort())
  void m1
  // A withdrawn registration (removed) and a moved one (generation change) are no longer current memberships.
  must(
    w.registry.remove(w.operatorActor(), {
      operation_id: op(),
      workspace_id: w3.id,
      expected_generation: w3.generation,
      expected_revision: w.registry.revision(),
    }),
  )
  const after = (
    w.catalog.members(w.operator, { agent_id: specialist.agent_id, limit: 64 }) as unknown as {
      members: Array<{ workspace_id: string; current: boolean; root_status: string }>
    }
  ).members
  assert.deepEqual(
    after.find((m) => m.workspace_id === w3.id),
    { ...after.find((m) => m.workspace_id === w3.id)!, current: false, root_status: "withdrawn" },
  )
  assert.equal(after.find((m) => m.workspace_id === w1.id)!.current, true)
  const dead = w.catalog.availabilityOf(w.operator, {
    agent_id: specialist.agent_id,
    workspace_id: w3.id,
  }) as unknown as Row
  assert.equal(dead.availability, "denied")
  void gen
})

test("discovery shows a client only its own current permission: nothing about other registrations, busy state, evidence or counts", async (t) => {
  const w = await world(t)
  w.release()
  const [w1, w2] = [w.project("one"), w.project("two")] as const
  const specialist = w.agent("Specialist", ["review"])
  const only2 = w.agent("Elsewhere", ["review"])
  const g = sel()
  const gen = w.bind(specialist, g)
  w.member(specialist.agent_id, w1)
  w.member(specialist.agent_id, w2)
  w.member(only2.agent_id, w2)
  const c1 = sel()
  const c2 = sel()
  const c3 = sel()
  const grant1 = w.registryGrant(c1, w1)
  w.registryGrant(c2, w2)
  w.live.add(c1)
  w.live.add(c2)
  w.live.add(c3)
  const ep = w.client(g)
  w.catalog.report(ep, { agent_id: specialist.agent_id, binding_generation: gen, seq: 1, busy_workspaces: [w2.id] })
  w.catalog.attest(w.operator, {
    agent_id: specialist.agent_id,
    capability: "review",
    scope: w2.id,
    binding_generation: gen,
    ttl_ms: 60_000,
  })
  // Client 1 holds registration 1 only: it sees the specialist, and only what concerns registration 1.
  const v1 = discover(w, c1, w1.id)
  assert.deepEqual(
    v1.agents.map((x) => x.agent_id),
    [specialist.agent_id],
  )
  assert.equal(
    v1.agents[0]!.availability,
    "unknown",
    "evidence and busy state of registration 2 do not leak into registration 1",
  )
  assert.deepEqual(v1.agents[0]!.capabilities, [{ name: "review", state: "declared" }])
  assert.ok(
    !JSON.stringify(v1).includes(w2.id) &&
      !JSON.stringify(v1).includes(only2.agent_id) &&
      !JSON.stringify(v1).includes(g),
  )
  assert.equal((v1 as unknown as { total: number }).total, 1)
  // Client 2 sees both of registration 2's members, including the verified one and the busy state that is its own.
  const v2 = discover(w, c2, w2.id)
  assert.equal(v2.agents.length, 2)
  const spec2 = v2.agents.find((x) => x.agent_id === specialist.agent_id)!
  assert.equal(spec2.availability, "busy")
  assert.deepEqual(spec2.capabilities[0], { ...spec2.capabilities[0]!, state: "verified", scope: "this" })
  // No grant, an unknown registration and a registration of another client all read the same: an empty answer.
  const nothing = JSON.stringify({ revision: v1.revision, total: 0, offset: 0, rows: undefined })
  void nothing
  for (const [who, ws] of [
    [c3, w1.id],
    [c1, w2.id],
    [c2, w1.id],
    [c1, "q".repeat(16)],
  ] as const) {
    const out = discover(w, who, ws)
    assert.deepEqual(out.agents, [], `${who.slice(0, 4)} ${ws.slice(0, 4)}`)
  }
  // A dead principal gets nothing and a client cannot use the operator views.
  failed(
    w.catalog.discover(
      w.client(c1, 9, () => false),
      { workspace_id: w1.id },
    ),
    "unauthorized",
  )
  failed(w.catalog.inventory(w.client(c1) as never), "unauthorized")
  failed(w.catalog.members(w.client(c1) as never), "unauthorized")
  failed(
    w.catalog.register(w.client(c1) as never, {
      operation_id: op(),
      expected_revision: w.rev(),
      name: "x",
      mode: "linked",
    }),
    "unauthorized",
  )
  // A revoked A13 grant removes visibility at once (the registry is asked every time); the SAME principal re-granted is a new grant and
  // inherits nothing the earlier one had observed.
  w.catalog.attest(w.operator, {
    agent_id: specialist.agent_id,
    capability: "review",
    scope: w1.id,
    binding_generation: gen,
    ttl_ms: 600_000,
  })
  w.catalog.report(ep, { agent_id: specialist.agent_id, binding_generation: gen, seq: 2 })
  assert.equal(discover(w, c1, w1.id).agents[0]!.availability, "ready")
  w.registryRevoke(c1, w1, grant1)
  assert.deepEqual(discover(w, c1, w1.id).agents, [])
  const again = w.registryGrant(c1, w1)
  assert.notEqual(again.grant_generation, grant1.grant_generation)
  const regranted = discover(w, c1, w1.id).agents[0]!
  assert.equal(
    regranted.availability,
    "ready",
    "the agent's own membership and evidence for registration 1 were never revoked",
  )
  // Revoking the agent's MEMBERSHIP (not the client's grant) and re-granting it is what starts evidence from nothing.
  // Passive: discovery changed nothing.
  const before = w.tree()
  discover(w, c2, w2.id)
  w.catalog.inventory(w.operator)
  w.catalog.members(w.operator)
  assert.equal(w.tree(), before)
})

test("evidence is bound to the membership generation: revoke and re-grant on the same registration starts from nothing", async (t) => {
  const w = await world(t)
  w.release()
  const ws = w.project("alpha")
  const a = w.agent("a", ["review"])
  const g = sel()
  const gen = w.bind(a, g)
  const m1 = w.member(a.agent_id, ws)
  w.catalog.report(w.client(g), { agent_id: a.agent_id, binding_generation: gen, seq: 1 })
  w.catalog.attest(w.operator, {
    agent_id: a.agent_id,
    capability: "review",
    scope: ws.id,
    binding_generation: gen,
    ttl_ms: 600_000,
  })
  const state = () =>
    (
      w.catalog.availabilityOf(w.operator, {
        agent_id: a.agent_id,
        workspace_id: ws.id,
        capability: "review",
      }) as unknown as Row
    ).availability
  assert.equal(state(), "ready")
  must(
    w.catalog.revokeMember(w.operator, {
      operation_id: op(),
      expected_revision: w.rev(),
      agent_id: a.agent_id,
      workspace_id: ws.id,
      expected_membership_generation: m1,
    }),
  )
  assert.equal(state(), "denied")
  w.member(a.agent_id, ws)
  assert.equal(state(), "unknown", "the earlier observation belonged to the earlier membership")
})

test("grant rotation, expiry and revocation of the endpoint: the old principal inherits nothing and the new one must be bound explicitly", async (t) => {
  const w = await world(t)
  w.release()
  const ws = w.project("alpha")
  const a = w.agent("a", ["review"])
  w.member(a.agent_id, ws)
  const g1 = sel()
  const gen = w.bind(a, g1)
  w.catalog.report(w.client(g1), { agent_id: a.agent_id, binding_generation: gen, seq: 1 })
  w.catalog.attest(w.operator, { agent_id: a.agent_id, capability: "review", binding_generation: gen, ttl_ms: 600_000 })
  const state = () =>
    (w.catalog.availabilityOf(w.operator, { agent_id: a.agent_id, workspace_id: ws.id }) as unknown as Row).availability
  assert.equal(state(), "ready")
  // Rotation: the old grant is gone (revoked or expired). The agent is offline, not ready, and the new principal cannot report as it.
  w.live.delete(g1)
  assert.equal(state(), "offline")
  const g2 = sel()
  w.live.add(g2)
  failed(
    w.catalog.report(w.client(g2), { agent_id: a.agent_id, binding_generation: gen, seq: 2 }),
    "stale_generation",
    "binding",
  )
  failed(
    w.catalog.report(
      w.client(g1, 7, () => false),
      { agent_id: a.agent_id, binding_generation: gen, seq: 2 },
    ),
    "unauthorized",
  )
  // Only an explicit rebind moves the identity, and the old evidence does not carry over.
  must(
    w.catalog.rebind(w.operator, {
      operation_id: op(),
      expected_revision: w.rev(),
      agent_id: a.agent_id,
      grant_id: g2,
      expected_generation: gen,
    }),
  )
  assert.equal(state(), "unknown")
  const inv = (
    w.catalog.inventory(w.operator) as unknown as {
      agents: Array<{ endpoint: { grant_id: string; current: boolean } }>
    }
  ).agents[0]!
  assert.deepEqual(inv.endpoint, { grant_id: g2, binding_generation: gen + 1, current: true, connection: 0 })
})

test("concurrent reports and overlapping edits: one connection wins, nothing is applied twice", async (t) => {
  const w = await world(t)
  w.release()
  const a = w.agent("a", ["review"])
  const g = sel()
  const gen = w.bind(a, g)
  // Two connections of the same endpoint: the older one is no longer current at the service.
  let olderCurrent = true
  const older = w.client(g, 3, () => olderCurrent)
  const newer = w.client(g, 4)
  olderCurrent = false
  failed(w.catalog.report(older, { agent_id: a.agent_id, binding_generation: gen, seq: 1 }), "unauthorized")
  assert.deepEqual(w.catalog.report(newer, { agent_id: a.agent_id, binding_generation: gen, seq: 1 }), {
    ok: true,
    outcome: "accepted",
  })
  // Two edits reviewed at the same revision: exactly one lands.
  const revision = w.rev()
  const one = w.catalog.register(w.operator, {
    operation_id: op(),
    expected_revision: revision,
    name: "x",
    mode: "linked",
  })
  const two = w.catalog.register(w.operator, {
    operation_id: op(),
    expected_revision: revision,
    name: "y",
    mode: "linked",
  })
  assert.deepEqual([one.ok, two.ok], [true, false])
  failed(two, "stale_revision")
})

test("memory state is bounded: repeated retire, rebind and revoke forget what they invalidate, and expired entries are swept", async (t) => {
  const w = await world(t)
  w.release()
  const ws = w.project("alpha")
  const verifier = w.catalog.verifier(w.r.generation)
  for (let cycle = 0; cycle < 30; cycle++) {
    const a = w.agent("cycle-" + cycle, ["review"])
    const g = sel()
    const gen = w.bind(a, g)
    const m = w.member(a.agent_id, ws)
    w.catalog.report(w.client(g), { agent_id: a.agent_id, binding_generation: gen, seq: 1 })
    w.catalog.attest(w.operator, {
      agent_id: a.agent_id,
      capability: "review",
      scope: ws.id,
      binding_generation: gen,
      ttl_ms: 600_000,
    })
    assert.ok(
      verifier.observe({
        agent_id: a.agent_id,
        workspace_id: ws.id,
        binding_generation: gen,
        kind: "accepted",
        ttl_ms: 600_000,
      }).ok,
    )
    assert.deepEqual(w.catalog.memoryCounts(), { presence: 1, evidence: 1, observed: 1 })
    // Each of these ends what was observed: the memory goes with it, not at the next reopen.
    if (cycle % 3 === 0)
      must(
        w.catalog.retire(w.operator, {
          operation_id: op(),
          expected_revision: w.rev(),
          agent_id: a.agent_id,
          expected_generation: gen,
        }),
      )
    else if (cycle % 3 === 1) {
      const g2 = sel()
      w.live.add(g2)
      must(
        w.catalog.rebind(w.operator, {
          operation_id: op(),
          expected_revision: w.rev(),
          agent_id: a.agent_id,
          grant_id: g2,
          expected_generation: gen,
        }),
      )
      must(
        w.catalog.retire(w.operator, {
          operation_id: op(),
          expected_revision: w.rev(),
          agent_id: a.agent_id,
          expected_generation: gen + 1,
        }),
      )
    } else
      must(
        w.catalog.revokeMember(w.operator, {
          operation_id: op(),
          expected_revision: w.rev(),
          agent_id: a.agent_id,
          workspace_id: ws.id,
          expected_membership_generation: m,
        }),
      )
    const left = w.catalog.memoryCounts()
    assert.ok(left.presence <= 1 && left.evidence === 0 && left.observed === 0, JSON.stringify(left))
    // Clean up the agent that only lost its membership so the cycle count stays bounded by what is registered.
    if (cycle % 3 === 2) {
      const live = (
        w.catalog.inventory(w.operator, { limit: 64 }) as unknown as {
          agents: Array<{ agent_id: string; generation: number }>
        }
      ).agents.find((x) => x.agent_id === a.agent_id)!
      must(
        w.catalog.retire(w.operator, {
          operation_id: op(),
          expected_revision: w.rev(),
          agent_id: a.agent_id,
          expected_generation: live.generation,
        }),
      )
    }
  }
  assert.deepEqual(w.catalog.memoryCounts(), { presence: 0, evidence: 0, observed: 0 })
  // Time alone sweeps: expired evidence and presence disappear without any change of identity.
  const a = w.agent("timed", ["review"])
  const g = sel()
  const gen = w.bind(a, g)
  w.member(a.agent_id, ws)
  w.catalog.report(w.client(g), { agent_id: a.agent_id, binding_generation: gen, seq: 1 })
  w.catalog.attest(w.operator, { agent_id: a.agent_id, capability: "review", binding_generation: gen, ttl_ms: 1_000 })
  assert.deepEqual(w.catalog.memoryCounts(), { presence: 1, evidence: 1, observed: 0 })
  w.clock.value += PRESENCE_TTL_MS + 1
  // The last accepted sequence of a CURRENT endpoint is kept (bounded by the number of agents); only what could grant is dropped.
  assert.deepEqual(w.catalog.memoryCounts(), { presence: 1, evidence: 0, observed: 0 })
})

test("the same report sequence with other content conflicts and never refreshes; delivered and accepted never cross registrations", async (t) => {
  const w = await world(t)
  w.release()
  const [w1, w2] = [w.project("one"), w.project("two")] as const
  const a = w.agent("a", ["review"])
  const g = sel()
  const gen = w.bind(a, g)
  w.member(a.agent_id, w1)
  w.member(a.agent_id, w2)
  const ep = w.client(g)
  assert.deepEqual(
    w.catalog.report(ep, { agent_id: a.agent_id, binding_generation: gen, seq: 1, claims: ["review"] }),
    { ok: true, outcome: "accepted" },
  )
  w.clock.value += PRESENCE_TTL_MS - 1_000
  assert.deepEqual(
    w.catalog.report(ep, { agent_id: a.agent_id, binding_generation: gen, seq: 1, claims: ["review"] }),
    { ok: true, outcome: "replayed" },
  )
  failed(
    w.catalog.report(ep, {
      agent_id: a.agent_id,
      binding_generation: gen,
      seq: 1,
      claims: ["review"],
      busy_workspaces: [w1.id],
    }),
    "conflict",
    "sequence",
  )
  w.clock.value += 2_000 // the unchanged replay did NOT refresh presence: it is now stale
  const view = () =>
    w.catalog.availabilityOf(w.operator, { agent_id: a.agent_id, workspace_id: w1.id }) as unknown as Row
  assert.equal(view().facts.reported, false)
  // Observations belong to one registration and one membership generation.
  w.catalog.report(ep, { agent_id: a.agent_id, binding_generation: gen, seq: 2 })
  const verifier = w.catalog.verifier(w.r.generation)
  assert.ok(
    verifier.observe({
      agent_id: a.agent_id,
      workspace_id: w2.id,
      binding_generation: gen,
      kind: "delivered",
      ttl_ms: 60_000,
    }).ok,
  )
  failed(
    verifier.observe({
      agent_id: a.agent_id,
      workspace_id: "z".repeat(12),
      binding_generation: gen,
      kind: "accepted",
      ttl_ms: 60_000,
    }),
    "conflict",
    "not_member",
  )
  failed(
    verifier.observe({
      agent_id: a.agent_id,
      workspace_id: w2.id,
      binding_generation: gen + 1,
      kind: "accepted",
      ttl_ms: 60_000,
    }),
    "stale_generation",
    "binding",
  )
  const c1 = sel()
  const c2 = sel()
  w.registryGrant(c1, w1)
  w.registryGrant(c2, w2)
  w.live.add(c1)
  w.live.add(c2)
  assert.deepEqual(discover(w, c1, w1.id).agents[0]!.facts, {
    issued: true,
    connected: true,
    reported: true,
    delivered: "not_observed",
    accepted: "not_observed",
  })
  assert.equal(discover(w, c2, w2.id).agents[0]!.facts.delivered, "observed")
  // The verifier is for service code at the current generation only.
  failed(
    w.catalog
      .verifier(w.r.generation + 5)
      .verify({ agent_id: a.agent_id, capability: "review", binding_generation: gen, ttl_ms: 5000 }),
    "unauthorized",
  )
})

test("a membership replay is judged against fresh registry facts, and the registry is never probed for a client without a grant", async (t) => {
  const w = await world(t)
  w.release()
  const ws = w.project("alpha")
  const a = w.agent("a", ["review"])
  const grantOp = op()
  const args = () => ({
    operation_id: grantOp,
    expected_revision: w.rev(),
    agent_id: a.agent_id,
    workspace_id: ws.id,
    expected_workspace_generation: ws.generation,
  })
  assert.equal(must(w.catalog.grantMember(w.operator, args())).receipt.outcome, "applied")
  assert.equal(must(w.catalog.grantMember(w.operator, args())).receipt.outcome, "replayed")
  // A client with no grant learns nothing and its question never probes the root (status null); a granted client and the operator do.
  const c = sel()
  const none = w.registry.facts(ws.id, "c-" + c)
  assert.ok(none.ok && none.fact !== null && none.fact.granted === false && none.fact.status === null)
  w.registryGrant(c, ws)
  const some = w.registry.facts(ws.id, "c-" + c)
  assert.ok(some.ok && some.fact !== null && some.fact.granted === true && some.fact.status === "ready")
  const operatorFact = w.registry.facts(ws.id)
  assert.ok(operatorFact.ok && operatorFact.fact !== null && operatorFact.fact.status === "ready")
  // The registration is withdrawn: the old receipt no longer answers as a standing membership.
  must(
    w.registry.remove(w.operatorActor(), {
      operation_id: op(),
      workspace_id: ws.id,
      expected_generation: ws.generation,
      expected_revision: w.registry.revision(),
    }),
  )
  failed(w.catalog.grantMember(w.operator, args()), "stale_generation")
})

test("at capacity: 256 memberships over 64 registrations, a page costs one validated registry read, and every page fits the frame", async (t) => {
  const w = await world(t)
  w.release()
  const spaces = Array.from({ length: 64 }, (_, n) => w.project("p" + n))
  const agents = Array.from({ length: 4 }, (_, n) =>
    w.agent(
      String(n).repeat(80).slice(0, 80),
      Array.from({ length: 16 }, (_, k) => "capability-" + String(k).padStart(20, "x").slice(0, 20)),
    ),
  )
  for (const a of agents) for (const ws of spaces) w.member(a.agent_id, ws)
  failed(
    w.catalog.grantMember(w.operator, {
      operation_id: op(),
      expected_revision: w.rev(),
      agent_id: agents[0]!.agent_id,
      workspace_id: "n".repeat(12),
      expected_workspace_generation: 1,
    }),
    "not_found",
  )
  // Count the registry's reads for ONE page of the operator's membership view.
  let many = 0
  let single = 0
  const originalMany = w.registry.factsMany.bind(w.registry)
  const originalOne = w.registry.facts.bind(w.registry)
  w.registry.factsMany = (ids, client) => (many++, originalMany(ids, client))
  w.registry.facts = (id, client) => (single++, originalOne(id, client))
  const first = w.catalog.members(w.operator, { limit: 64 }) as unknown as {
    total: number
    next?: number
    members: unknown[]
    revision: number
  }
  assert.equal(first.total, 256)
  assert.equal(first.members.length, 64)
  assert.deepEqual([many, single], [1, 0], "one batch read for the page, no per-row helper calls")
  assert.ok(Buffer.byteLength(JSON.stringify(first)) < 64 * 1024, "within the real frame limit")
  let seen = first.members.length
  let page = first
  while (page.next !== undefined) {
    page = w.catalog.members(w.operator, {
      limit: 64,
      offset: page.next,
      revision: first.revision,
    }) as unknown as typeof first
    seen += page.members.length
    assert.ok(Buffer.byteLength(JSON.stringify(page)) < 64 * 1024)
  }
  assert.equal(seen, 256)
  assert.equal(many, 4)
  const inv = w.catalog.inventory(w.operator, { limit: 64 })
  assert.ok(Buffer.byteLength(JSON.stringify(inv)) < 64 * 1024)
  // Discovery of one registration is a single registry read as well.
  const c = sel()
  w.registryGrant(c, spaces[0]!)
  w.live.add(c)
  single = 0
  many = 0
  const d = discover(w, c, spaces[0]!.id)
  assert.equal(d.agents.length, 4)
  // facts() is itself ONE batch read of the registry, so a discovery is exactly one validated read.
  assert.deepEqual([many, single], [1, 1])
})

test("an expired or older report can never renew: the last sequence survives expiry, sweeps, failed edits, rebind and retirement", async (t) => {
  // Fault injection: the Nth election check from now fails, so an edit is refused at the point of commit.
  let failIn = 0
  const w = await world(t, {
    guard: (inner) => ({
      fenced: (write, tries) => inner.fenced(write, tries),
      owns: () => (failIn > 0 && --failIn === 0 ? false : inner.owns()),
    }),
  })
  w.release()
  const ws = w.project("alpha")
  for (const variant of ["no view between", "with a view and a sweep between"]) {
    const a = w.agent("a " + variant, ["review"])
    const g = sel()
    const gen = w.bind(a, g)
    w.member(a.agent_id, ws)
    w.catalog.attest(w.operator, {
      agent_id: a.agent_id,
      capability: "review",
      scope: ws.id,
      binding_generation: gen,
      ttl_ms: 150_000,
    })
    const ep = w.client(g)
    const report = (seq: number, extra: Record<string, unknown> = {}) =>
      w.catalog.report(ep, { agent_id: a.agent_id, binding_generation: gen, seq, ...extra })
    const state = () =>
      (
        w.catalog.availabilityOf(w.operator, {
          agent_id: a.agent_id,
          workspace_id: ws.id,
          capability: "review",
        }) as unknown as Row
      ).availability
    const between = () => {
      if (variant.startsWith("with")) {
        state()
        w.catalog.memoryCounts()
        discover(w, g, ws.id) // any view, even one that is refused, touches the same maps
      }
    }
    assert.deepEqual(report(6), { ok: true, outcome: "accepted" })
    assert.equal(state(), "ready")
    w.clock.value += PRESENCE_TTL_MS + 1
    between()
    assert.equal(state(), "unknown", "presence expired")
    // Older, equal and expired sequences cannot renew; only a strictly newer one can.
    failed(report(5), "stale_report")
    assert.deepEqual(report(6), { ok: true, outcome: "replayed" })
    assert.equal(state(), "unknown", "the same report again did not refresh presence")
    assert.deepEqual(report(7), { ok: true, outcome: "accepted" })
    assert.equal(state(), "ready")
    w.clock.value += PRESENCE_TTL_MS + 1
    between()
    assert.equal(state(), "unknown")
    assert.deepEqual(report(7), { ok: true, outcome: "replayed" })
    failed(report(5), "stale_report")
    failed(report(6), "stale_report")
    assert.equal(state(), "unknown", "repeating an expired sequence did not make the agent ready")
    // A fresh, strictly newer one does.
    assert.deepEqual(report(8), { ok: true, outcome: "accepted" })
    assert.equal(state(), "ready")
    // A busy detail belongs to the membership it was said under: revoke and re-grant starts it over.
    assert.deepEqual(report(9, { busy_workspaces: [ws.id] }), { ok: true, outcome: "accepted" })
    assert.equal(state(), "busy")
    const m = (
      w.catalog.members(w.operator, { agent_id: a.agent_id }) as unknown as {
        members: Array<{ membership_generation: number }>
      }
    ).members[0]!
    must(
      w.catalog.revokeMember(w.operator, {
        operation_id: op(),
        expected_revision: w.rev(),
        agent_id: a.agent_id,
        workspace_id: ws.id,
        expected_membership_generation: m.membership_generation,
      }),
    )
    w.member(a.agent_id, ws)
    w.catalog.attest(w.operator, {
      agent_id: a.agent_id,
      capability: "review",
      scope: ws.id,
      binding_generation: gen,
      ttl_ms: 150_000,
    })
    assert.equal(state(), "ready", "the old busy detail did not cross the membership change")
    assert.deepEqual(report(9, { busy_workspaces: [ws.id] }), { ok: true, outcome: "replayed" })
    assert.equal(state(), "ready", "an equal sequence neither renews nor revives the old busy detail")
  }
  // A failed edit forgets nothing: the sequence of the CURRENT endpoint survives it.
  const b = w.agent("b", ["review"])
  const g1 = sel()
  const gen = w.bind(b, g1)
  w.member(b.agent_id, ws)
  const ep = w.client(g1)
  assert.deepEqual(w.catalog.report(ep, { agent_id: b.agent_id, binding_generation: gen, seq: 8 }), {
    ok: true,
    outcome: "accepted",
  })
  w.clock.value += PRESENCE_TTL_MS + 1
  failIn = 2 // principal check passes, the commit's first election check fails: refused, nothing written
  failed(
    w.catalog.unbind(w.operator, {
      operation_id: op(),
      expected_revision: w.rev(),
      agent_id: b.agent_id,
      expected_generation: gen,
    }),
    "displaced",
  )
  failIn = 0
  failed(w.catalog.report(ep, { agent_id: b.agent_id, binding_generation: gen, seq: 7 }), "stale_report")
  assert.deepEqual(w.catalog.report(ep, { agent_id: b.agent_id, binding_generation: gen, seq: 8 }), {
    ok: true,
    outcome: "replayed",
  })
  // Rebind: the old endpoint's sequence space is gone with it, and the successor starts its own.
  const g2 = sel()
  w.live.add(g2)
  must(
    w.catalog.rebind(w.operator, {
      operation_id: op(),
      expected_revision: w.rev(),
      agent_id: b.agent_id,
      grant_id: g2,
      expected_generation: gen,
    }),
  )
  failed(
    w.catalog.report(ep, { agent_id: b.agent_id, binding_generation: gen, seq: 99 }),
    "stale_generation",
    "binding",
  )
  assert.deepEqual(w.catalog.report(w.client(g2), { agent_id: b.agent_id, binding_generation: gen + 1, seq: 1 }), {
    ok: true,
    outcome: "accepted",
  })
  // Retirement: nothing is left to renew.
  must(
    w.catalog.retire(w.operator, {
      operation_id: op(),
      expected_revision: w.rev(),
      agent_id: b.agent_id,
      expected_generation: gen + 1,
    }),
  )
  failed(
    w.catalog.report(w.client(g2), { agent_id: b.agent_id, binding_generation: gen + 1, seq: 2 }),
    "stale_generation",
    "binding",
  )
  assert.equal(w.catalog.memoryCounts().presence <= 2, true)
})
