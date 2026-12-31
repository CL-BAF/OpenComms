/**
 * The agent catalog's hold, review and recovery (OC21-A35, stages S1-S4): a new owner, an old coherent set, damaged, oversized and
 * unreadable records, a full or unaccounted archive, loss at every commit step and at every recovery step, replays and restarts.
 * Disposable service folders and inert fixtures only.
 */
import assert from "node:assert/strict"
import fs, { mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { syncBuiltinESMExports } from "node:module"
import { join } from "node:path"
import { test } from "node:test"
import { AGENTS_FILE, AGENTS_MARK_FILE, AGENTS_PENDING_FILE, nextGeneration } from "../../../src/service/state.js"
import { registryPending } from "../../../src/service/registry-commit.js"
import { DECISION_TTL_MS } from "../../../src/service/agents.js"
import { digestTree, failed, must, op, sel, world, type World } from "./agent-registry-fixture.js"

const file = (w: World, name: string) => join(w.r.dir, name)
const read = (w: World, name: string) => {
  try {
    return readFileSync(file(w, name))
  } catch {
    return null
  }
}
const archives = (w: World) =>
  readdirSync(w.r.dir)
    .filter((n) => n.startsWith("agents-evidence."))
    .sort()
const inventory = (w: World) =>
  (
    w.catalog.inventory(w.operator, { limit: 64 }) as unknown as {
      agents: Array<{
        agent_id: string
        name: string
        generation: number
        endpoint: { grant_id: string } | null
        memberships: number
      }>
    }
  ).agents

/** A new owner: released registry (a new epoch), a catalog that opens held, then the operator's reviewed release. */
const reopened = async (w: World, purpose?: string) => {
  await w.restart()
  assert.equal(w.catalog.heldReason(), "unconfirmed", "a new owner always starts held")
  return w.release(purpose)
}

test("a new owner holds the catalog; a reviewed reopen keeps proven identities and nothing live: no endpoint, readiness or membership grant", async (t) => {
  const w = await world(t)
  w.release()
  const [w1, w2, w3] = [w.project("one"), w.project("two"), w.project("three")] as const
  const specialist = w.agent("Specialist", ["review"])
  const other = w.agent("Specialist", ["review"])
  const third = w.agent("Third", ["plan"])
  const g = sel()
  const gen = w.bind(specialist, g)
  for (const ws of [w1, w2, w3]) w.member(specialist.agent_id, ws)
  w.member(other.agent_id, w1)
  w.member(third.agent_id, w3)
  const c1 = sel()
  const c2 = sel()
  w.registryGrant(c1, w1)
  w.registryGrant(c2, w2)
  w.live.add(c1)
  w.live.add(c2)
  w.catalog.report(w.client(g), { agent_id: specialist.agent_id, binding_generation: gen, seq: 1 })
  w.catalog.attest(w.operator, {
    agent_id: specialist.agent_id,
    capability: "review",
    binding_generation: gen,
    ttl_ms: 600_000,
  })
  const ids = inventory(w)
    .map((a) => a.agent_id)
    .sort()
  const oldRevision = w.rev()
  const staleOp = op()
  must(
    w.catalog.register(w.operator, { operation_id: staleOp, expected_revision: w.rev(), name: "late", mode: "linked" }),
  )
  const staleRevision = w.rev()
  // The service restarts: a new registry epoch, a new catalog owner.
  await w.restart()
  assert.equal(w.catalog.heldReason(), "unconfirmed")
  failed(w.catalog.inventory(w.operator), "held", "unconfirmed")
  failed(
    w.catalog.register(w.operator, {
      operation_id: staleOp,
      expected_revision: staleRevision,
      name: "late",
      mode: "linked",
    }),
    "held",
  )
  const review = w.review()
  assert.deepEqual([review.state, review.purposes, review.stored_epoch_matches], ["coherent", ["reopen"], false])
  assert.ok(review.catalog.revision !== null && review.catalog.revision >= oldRevision)
  assert.ok(review.consequences["reopen"]!.some((line) => /Clears every endpoint/.test(line)))
  const out = w.release("reopen")
  assert.ok(out.ok, JSON.stringify(out))
  // Identities and tombstones survive; every endpoint, readiness and grant does not.
  const now = inventory(w)
  assert.deepEqual(now.map((a) => a.agent_id).sort(), [...ids, now.find((a) => a.name === "late")!.agent_id].sort())
  assert.ok(
    now.every((a) => a.endpoint === null),
    "no previous endpoint",
  )
  const members = w.catalog.members(w.operator, { limit: 64 }) as unknown as {
    members: Array<{ inactive: boolean; current: boolean }>
  }
  assert.ok(
    members.members.length === 5 && members.members.every((m) => m.inactive && !m.current),
    "memberships are inactive history",
  )
  // Two clients and a successor after the restart: the earlier clients' secure grants ended with the previous owner (not live), and
  // the successor of the same name is a new principal with no registry grant: nobody sees anything.
  const successor = sel()
  w.live.add(successor)
  for (const [who, ws] of [
    [c1, w1],
    [c2, w2],
  ] as const)
    failed(w.catalog.discover(w.client(who), { workspace_id: ws.id }), "unauthorized") // stale sessions refuse
  const nobody = w.catalog.discover(w.client(successor), { workspace_id: w1.id }) as unknown as { agents: unknown[] }
  assert.deepEqual(nobody.agents, [], "a live principal with no registry grant sees nothing")
  // Positive control: the registry is revalidated and the successor is GRANTED there by the operator. It is current and allowed to
  // look, and still sees nothing, because no membership was inherited; only an explicit new grant brings the agent back.
  const fresh = w.revalidate(w1)
  assert.ok(fresh.generation > w1.generation, "the registry's generation moved with the restart")
  w.registryGrant(successor, fresh)
  const reader = () =>
    (
      w.catalog.discover(w.client(successor), { workspace_id: w1.id }) as unknown as {
        agents: Array<{ agent_id: string }>
      }
    ).agents
  assert.deepEqual(reader(), [], "granted reader, no inherited membership")
  failed(
    w.catalog.grantMember(w.operator, {
      operation_id: op(),
      expected_revision: w.rev(),
      agent_id: other.agent_id,
      workspace_id: w1.id,
      expected_workspace_generation: w1.generation,
    }),
    "stale_generation",
  )
  const regranted = must(
    w.catalog.grantMember(w.operator, {
      operation_id: op(),
      expected_revision: w.rev(),
      agent_id: other.agent_id,
      workspace_id: w1.id,
      expected_workspace_generation: fresh.generation,
    }),
  )
  assert.ok(regranted.data.membership_generation > 1)
  assert.deepEqual(
    reader().map((x) => x.agent_id),
    [other.agent_id],
    "explicit new authorization works, and only for that agent",
  )
  // Operations reviewed before the restart are refused; so are reports against the old endpoint.
  failed(
    w.catalog.register(w.operator, {
      operation_id: staleOp,
      expected_revision: staleRevision,
      name: "late",
      mode: "linked",
    }),
    "stale_revision",
  )
  // The earlier endpoint's secure grant ended with the previous owner (a stale session refuses) ...
  failed(
    w.catalog.report(w.client(g), { agent_id: specialist.agent_id, binding_generation: gen, seq: 99 }),
    "unauthorized",
  )
  // ... and even a principal that were current under that very selector finds no binding to report against.
  w.live.add(g)
  failed(
    w.catalog.report(w.client(g), { agent_id: specialist.agent_id, binding_generation: gen, seq: 99 }),
    "stale_generation",
    "binding",
  )
  w.live.delete(g)
  assert.equal(
    (
      w.catalog.availabilityOf(w.operator, { agent_id: specialist.agent_id, workspace_id: w1.id }) as unknown as {
        availability: string
      }
    ).availability,
    "denied",
  )
  assert.deepEqual(w.catalog.memoryCounts(), { presence: 0, evidence: 0, observed: 0 })
})

test("after a reopen nothing is restored by itself: a membership needs a revalidated registration and a new grant", async (t) => {
  const w = await world(t)
  w.release()
  const ws = w.project("alpha")
  const a = w.agent("a", ["review"])
  w.member(a.agent_id, ws)
  await reopened(w)
  const fact = w.registry.facts(ws.id)
  assert.ok(fact.ok && fact.fact !== null)
  const inventoryNow = inventory(w)
  const fresh = inventoryNow.find((x) => x.agent_id === a.agent_id)!
  assert.ok(fresh.generation > a.generation, "reports and edits made for the earlier epoch are stale")
  if (fact.fact.inactive) {
    // The registry kept the root only as history: the agent cannot be granted into it until it is revalidated there.
    failed(
      w.catalog.grantMember(w.operator, {
        operation_id: op(),
        expected_revision: w.rev(),
        agent_id: a.agent_id,
        workspace_id: ws.id,
        expected_workspace_generation: fact.fact.generation,
      }),
      "conflict",
      "inactive",
    )
  } else {
    const granted = must(
      w.catalog.grantMember(w.operator, {
        operation_id: op(),
        expected_revision: w.rev(),
        agent_id: a.agent_id,
        workspace_id: ws.id,
        expected_workspace_generation: fact.fact.generation,
      }),
    )
    assert.ok(granted.data.membership_generation > 1)
    const rows = (
      w.catalog.members(w.operator) as unknown as { members: Array<{ current: boolean; inactive: boolean }> }
    ).members
    assert.deepEqual([rows.length, rows[0]!.inactive], [1, false])
  }
})

test("an old coherent catalog and mark put back as a whole is shown to the operator by exact revision and digest, never adopted on its own", async (t) => {
  const w = await world(t)
  w.release()
  const keep = w.agent("kept", [])
  const gone = w.agent("retired later", [])
  const oldSet = { agents: read(w, AGENTS_FILE)!, mark: read(w, AGENTS_MARK_FILE)! }
  const oldRevision = w.rev()
  must(
    w.catalog.retire(w.operator, {
      operation_id: op(),
      expected_revision: w.rev(),
      agent_id: gone.agent_id,
      expected_generation: gone.generation,
    }),
  )
  must(
    w.catalog.register(w.operator, { operation_id: op(), expected_revision: w.rev(), name: "newer", mode: "linked" }),
  )
  const latest = w.rev()
  assert.ok(latest > oldRevision)
  const newerDigest = w.review().catalog.digest
  await w.restart()
  // The whole older pair is put back: it is coherent, so only the operator's review can tell what it is.
  writeFileSync(file(w, AGENTS_FILE), oldSet.agents)
  writeFileSync(file(w, AGENTS_MARK_FILE), oldSet.mark)
  failed(w.catalog.inventory(w.operator), "held", "unconfirmed")
  const review = w.review()
  assert.equal(review.state, "coherent")
  assert.equal(review.catalog.revision, oldRevision, "the review shows the OLDER revision")
  assert.notEqual(review.catalog.digest, newerDigest)
  assert.ok(review.history.length > 0)
  // The decision is bound to those exact bytes: swapping the set after the review refuses it, and nothing is changed.
  const decision = review.decision!
  writeFileSync(file(w, AGENTS_FILE), Buffer.concat([oldSet.agents, Buffer.from(" ")]))
  const before = digestTree(w.r.dir)
  failed(w.catalog.apply(w.operator, { decision, purpose: "reopen", operation_id: op() }), "conflict", "set")
  assert.equal(digestTree(w.r.dir), before)
  assert.equal(w.catalog.heldReason(), "unconfirmed")
  void keep
})

test("a decision is single-use, expires, and is bound to the live connection, owner and generation; replay answers, never re-applies", async (t) => {
  const w = await world(t)
  const seen = w.review()
  const apply = (decision: string | null, purpose = "initialize", operation = op(), who = w.operator) =>
    w.catalog.apply(who, { decision: decision as string, purpose, operation_id: operation })
  failed(apply("0".repeat(32)), "unauthorized", "decision")
  failed(apply(null as never), "unauthorized", "decision")
  failed(apply(seen.decision, "reopen"), "invalid_request")
  const other = (over: Parameters<World["principalLike"]>[0]) => w.principalLike(over)
  failed(apply(seen.decision, "initialize", op(), other({ order: 9 })), "unauthorized", "decision")
  failed(
    apply(seen.decision, "initialize", op(), other({ session: "session-someone-else" })),
    "unauthorized",
    "decision",
  )
  failed(apply(seen.decision, "initialize", op(), other({ incarnation: "f".repeat(32) })), "unauthorized", "decision")
  // A principal that is not live is refused BEFORE the decision is consumed.
  failed(apply(seen.decision, "initialize", op(), other({ live: () => false })), "unauthorized")
  // A different generation is a different owner life.
  failed(apply(seen.decision, "initialize", op(), other({ service_generation: w.r.generation + 1 })), "unauthorized")
  const operation = op()
  const first = apply(seen.decision, "initialize", operation)
  assert.ok(first.ok && first.receipt.outcome === "applied", JSON.stringify(first))
  // Replay of the same operation answers with the same outcome and changes nothing; another purpose with it is a conflict.
  const tree = digestTree(w.r.dir)
  const again = apply(seen.decision, "initialize", operation)
  assert.ok(again.ok && again.receipt.outcome === "replayed")
  failed(apply(seen.decision, "reopen", operation), "conflict")
  failed(apply(seen.decision, "initialize"), "unauthorized", "decision") // single use
  assert.equal(digestTree(w.r.dir), tree)
  // Expiry: judged inside the fence, on the monotonic clock.
  w.catalog.heldReason()
  const second = w.review()
  w.clock.value += DECISION_TTL_MS + 1
  failed(apply(second.decision, "reopen"), "unauthorized", "decision")
})

test("a failed or lost release keeps the catalog held, leaves the set reviewable, and a retry works", async (t) => {
  let failIn = 0
  const w = await world(t, {
    guard: (inner) => ({
      fenced: (write, tries) => inner.fenced(write, tries),
      owns: () => (failIn > 0 && --failIn === 0 ? false : inner.owns()),
    }),
  })
  w.release()
  w.agent("a", [])
  await w.restart()
  // Count the election checks a reopen makes, then fail each in turn: the catalog is never left released by a failed release.
  for (let k = 1; k <= 12; k++) {
    const review = w.review()
    failIn = k
    const out = w.catalog.apply(w.operator, {
      decision: review.decision!,
      purpose: review.purposes[0]!,
      operation_id: op(),
    })
    failIn = 0
    if (out.ok) {
      // The release survived this many checks: it is simply complete, and a complete release IS the end of the sweep.
      assert.equal(w.catalog.heldReason(), null)
      break
    }
    assert.notEqual(w.catalog.heldReason(), null, `held after a failure at check ${k}: ${JSON.stringify(out)}`)
    failed(w.catalog.inventory(w.operator), "held")
    const again = w.review()
    assert.ok(["coherent", "untrusted"].includes(again.state), `reviewable after check ${k}: ${again.state}`)
    assert.ok(again.purposes.length > 0, "a way forward always exists")
    if (again.state === "untrusted") {
      // A loss in the middle of the commit left a set that is no longer one coherent store: recover keeps it first.
      const done = w.release("recover")
      assert.ok(done.ok, JSON.stringify(done))
      break
    }
  }
  assert.equal(w.catalog.heldReason(), null, "a retry released it")
  assert.ok(inventory(w).length === 1)
  // An already-released catalog that is reviewed again and fails stays held too.
  const review = w.review()
  failIn = 3
  const out = w.catalog.apply(w.operator, {
    decision: review.decision!,
    purpose: review.purposes[0]!,
    operation_id: op(),
  })
  failIn = 0
  if (!out.ok) assert.notEqual(w.catalog.heldReason(), null)
})

test("loss at every step of a commit: nothing is applied twice, nothing is lost, and the next owner can always review and release", async (t) => {
  let failIn = 0
  const w = await world(t, {
    guard: (inner) => ({
      fenced: (write, tries) => inner.fenced(write, tries),
      owns: () => (failIn > 0 && --failIn === 0 ? false : inner.owns()),
    }),
  })
  w.release()
  w.agent("before", [])
  const outcomes: string[] = []
  for (let k = 1; k <= 6; k++) {
    const count = inventory(w).length
    const operation = op()
    const args = () => ({ operation_id: operation, expected_revision: w.rev(), name: "step-" + k, mode: "linked" })
    failIn = k
    const first = w.catalog.register(w.operator, args())
    failIn = 0
    outcomes.push(first.ok ? "ok" : (first as { code: string }).code)
    if (first.ok) {
      assert.equal(inventory(w).length, count + 1)
      continue
    }
    // The same owner retries with the same operation id: it either lands exactly once or does not land at all.
    let landed: boolean
    const held = w.catalog.heldReason() !== null
    if (!held) {
      const retry = w.catalog.register(w.operator, { ...args(), expected_revision: w.rev() })
      landed = retry.ok && retry.receipt.outcome === "replayed"
      if (!landed) assert.ok(retry.ok || (retry as { code: string }).code === "stale_revision", JSON.stringify(retry))
    } else landed = false
    // A new owner reviews the set that the loss left and releases it; the effect is there exactly once or not at all.
    await w.restart()
    const review = w.review()
    assert.ok(
      review.purposes.length > 0 && ["coherent", "untrusted", "unused"].includes(review.state),
      `${k}: ${review.state}`,
    )
    const done = w.release()
    assert.ok(done.ok, `${k}: ${JSON.stringify(done)}`)
    const names = inventory(w).filter((a) => a.name === "step-" + k).length
    assert.ok(names <= 1, `step ${k} applied ${names} times`)
    void landed
  }
  assert.ok(
    outcomes.includes("uncertain"),
    "a loss after the catalog landed is reported as uncertain, never as 'nothing changed': " + outcomes.join(),
  )
  assert.ok(outcomes.includes("displaced"))
})

test("recover: damaged, foreign and stale sets are archived exactly, ids are kept only when proven this service's, and the operator is told what happens", async (t) => {
  const w = await world(t)
  w.release()
  const keep = w.agent("kept", ["review"])
  const good = read(w, AGENTS_FILE)!
  await w.restart()
  // Readable damage: not valid JSON.
  writeFileSync(file(w, AGENTS_FILE), "{ this is not a catalog")
  const damaged = w.review()
  assert.deepEqual([damaged.state, damaged.purposes, damaged.ids], ["untrusted", ["recover"], "none"])
  assert.deepEqual(damaged.archive, {
    used: 0,
    total: 4,
    full: false,
    unaccounted: 0,
    already_kept: false,
    kept_as: null,
    needs_slot: true,
  })
  assert.deepEqual(
    damaged.preserves.map((p) => p.record),
    ["catalog", "mark"],
  )
  assert.ok(damaged.consequences["recover"]!.some((line) => /exact old bytes as evidence first/.test(line)))
  const before = digestTree(w.r.dir)
  assert.equal(digestTree(w.r.dir), before, "a review changed nothing")
  assert.ok(w.release("recover").ok)
  assert.equal(archives(w).length, 1)
  const archived = JSON.parse(readFileSync(file(w, archives(w)[0]!), "utf8")) as {
    catalog: string
    mark: string
    intent: string | null
  }
  assert.equal(Buffer.from(archived.catalog, "base64").toString(), "{ this is not a catalog", "the exact old bytes")
  assert.ok(archived.mark !== null, "the old mark was kept too")
  assert.deepEqual(inventory(w), [], "damaged data keeps no ids")
  // The next owner is not blocked by the archive of this service.
  await w.restart()
  const next = w.review()
  assert.ok(next.state === "coherent" && next.archive.unaccounted === 0, JSON.stringify(next.state))
  assert.ok(w.release("reopen").ok)
  // A set that is valid but belongs to ANOTHER service: evidence only, never retained.
  const foreign = JSON.parse(good.toString()) as { service_id: string }
  foreign.service_id = "f".repeat(32)
  await w.restart()
  writeFileSync(file(w, AGENTS_FILE), JSON.stringify(foreign) + "\n")
  const strange = w.review()
  assert.deepEqual([strange.state, strange.ids], ["untrusted", "foreign_evidence_only"])
  assert.ok(w.release("recover").ok)
  assert.equal(inventory(w).length, 0)
  assert.equal(archives(w).length, 2)
  // A stale set (this service's own, with a mark that is ahead of it): ids ARE proven local and are retained.
  await w.restart()
  writeFileSync(file(w, AGENTS_FILE), good)
  const stale = w.review()
  assert.equal(stale.state, "untrusted")
  assert.equal(stale.ids, "retained")
  assert.ok(w.release("recover").ok)
  assert.deepEqual(
    inventory(w).map((a) => a.agent_id),
    [keep.agent_id],
  )
})

test("the two cases that archived too little: three malformed records, and a mark and intent with no catalog, are kept whole", async (t) => {
  for (const records of [
    { [AGENTS_FILE]: "not json at all", [AGENTS_MARK_FILE]: "{bad", [AGENTS_PENDING_FILE]: "{bad too" },
    { [AGENTS_MARK_FILE]: "{bad mark", [AGENTS_PENDING_FILE]: "{bad intent" },
  ] as Array<Record<string, string>>) {
    const w = await world(t)
    for (const [name, text] of Object.entries(records)) writeFileSync(file(w, name), text)
    const review = w.review()
    assert.deepEqual(
      [review.state, review.purposes, review.archive.needs_slot],
      ["untrusted", ["recover"], true],
      JSON.stringify(Object.keys(records)),
    )
    assert.deepEqual(
      review.preserves.map((p) => p.record).sort(),
      Object.keys(records)
        .map((n) => ({ [AGENTS_FILE]: "catalog", [AGENTS_MARK_FILE]: "mark", [AGENTS_PENDING_FILE]: "intent" })[n])
        .sort(),
    )
    assert.ok(w.release("recover").ok)
    const slot = JSON.parse(readFileSync(file(w, archives(w)[0]!), "utf8")) as {
      catalog: string | null
      mark: string | null
      intent: string | null
    }
    const text = (b64: string | null) => (b64 === null ? null : Buffer.from(b64, "base64").toString())
    assert.deepEqual(
      [text(slot.catalog), text(slot.mark), text(slot.intent)],
      [records[AGENTS_FILE] ?? null, records[AGENTS_MARK_FILE] ?? null, records[AGENTS_PENDING_FILE] ?? null],
      "every original byte was kept",
    )
    // The next owner's review is usable: nothing in the archive is unaccounted.
    await w.restart()
    const next = w.review()
    assert.ok(next.state === "coherent" && next.archive.unaccounted === 0, next.state)
  }
})

test("interrupted recovery: every step leaves the original bytes preserved, one archive slot, and a way forward (no permanent hold)", async (t) => {
  let failIn = 0
  const w = await world(t, {
    guard: (inner) => ({
      fenced: (write, tries) => inner.fenced(write, tries),
      owns: () => (failIn > 0 && --failIn === 0 ? false : inner.owns()),
    }),
  })
  w.release()
  w.agent("kept", [])
  const good = read(w, AGENTS_FILE)!
  await w.restart()
  const originals = {
    [AGENTS_FILE]: Buffer.concat([good, Buffer.from("\ncorrupted tail")]),
    [AGENTS_MARK_FILE]: Buffer.from("{bad mark"),
    [AGENTS_PENDING_FILE]: Buffer.from("{bad intent"),
  }
  const put = () => {
    for (const [name, bytes] of Object.entries(originals)) writeFileSync(file(w, name), bytes)
  }
  put()
  let finished = false
  for (let k = 1; k <= 14 && !finished; k++) {
    const review = w.review()
    assert.ok(review.purposes.includes("recover"), `step ${k}: ${review.state} ${review.reason}`)
    failIn = k
    const out = w.catalog.apply(w.operator, { decision: review.decision!, purpose: "recover", operation_id: op() })
    failIn = 0
    // After ANY outcome: the original bytes exist in the archive, exactly once.
    assert.ok(archives(w).length <= 1, `one slot, step ${k}`)
    if (archives(w).length === 1) {
      const slot = JSON.parse(readFileSync(file(w, archives(w)[0]!), "utf8")) as { catalog: string }
      assert.equal(
        Buffer.from(slot.catalog, "base64").toString(),
        originals[AGENTS_FILE].toString(),
        `original catalog preserved at step ${k}`,
      )
    }
    if (out.ok) {
      finished = true
      assert.equal(w.catalog.heldReason(), null)
    } else {
      assert.notEqual(w.catalog.heldReason(), null, `held until a release completes (step ${k})`)
      // If the loss left a damaged or ahead set, the operator can review it again; the bytes are still all somewhere.
      const again = w.review()
      assert.ok(again.purposes.length > 0, `a way forward at step ${k}: ${again.state} ${again.reason}`)
    }
  }
  assert.ok(finished, "recovery eventually completes without a permanent hold")
  assert.deepEqual(
    inventory(w).map((x) => x.agent_id),
    [],
    "a damaged catalog keeps no ids: its exact bytes are in the archive",
  )
})

test("records that are over the limit or unreadable are never read past it, replaced as empty or discarded: the release is refused with guidance", async (t) => {
  const cases: Array<[string, (w: World) => void]> = [
    ["catalog", (w) => writeFileSync(file(w, AGENTS_FILE), Buffer.alloc(196_609, 0x61))], // AGENTS_LIMIT + 1
    ["mark", (w) => writeFileSync(file(w, AGENTS_MARK_FILE), Buffer.alloc(1025, 0x61))],
    ["intent", (w) => writeFileSync(file(w, AGENTS_PENDING_FILE), Buffer.alloc(1025, 0x61))],
    ["catalog", (w) => mkdirSync(file(w, AGENTS_FILE))], // not an ordinary file: inaccessible as a record
  ]
  for (const [what, make] of cases) {
    const w = await world(t)
    make(w)
    const before = digestListing(w)
    const review = w.review()
    assert.deepEqual(
      [review.state, review.reason, review.purposes, review.decision],
      ["blocked", "unreadable_source", [], null],
      what,
    )
    assert.ok(
      review.guidance.some((line) => new RegExp(what).test(line)),
      what,
    )
    assert.ok(review.guidance.some((line) => /copy the file aside by hand/.test(line)))
    // Nothing can be released: made-up decisions are refused, nothing is archived, replaced, cleaned up or released.
    for (const purpose of ["recover", "initialize", "reopen"])
      failed(
        w.catalog.apply(w.operator, { decision: "d".repeat(32), purpose, operation_id: op() }),
        "unauthorized",
        "decision",
      )
    assert.equal(digestListing(w), before, "every record is exactly as it was")
    assert.equal(archives(w).length, 0, "no archive was written")
    assert.equal(w.catalog.heldReason(), "unconfirmed")
    failed(w.catalog.inventory(w.operator), "held")
  }
})
/** Names and sizes of the service folder's catalog records (a directory counts as one entry), without reading oversized bytes. */
const digestListing = (w: World) =>
  readdirSync(w.r.dir)
    .filter((n) => n.startsWith("agents"))
    .sort()
    .map((n) => {
      try {
        return `${n}:${readFileSync(join(w.r.dir, n)).length}`
      } catch {
        return `${n}:dir`
      }
    })
    .join(",")

test("an unaccounted or full archive blocks a release with actionable guidance, and unknown slots never count as kept copies", async (t) => {
  const w = await world(t)
  w.release()
  w.agent("a", [])
  await w.restart()
  // An archive file that is not one of ours.
  writeFileSync(file(w, "agents-evidence.9.json"), "x")
  let review = w.review()
  assert.deepEqual([review.state, review.reason, review.purposes], ["blocked", "unaccounted_evidence", []])
  assert.ok(review.guidance.some((line) => /never deletes evidence/.test(line)))
  rmSync(file(w, "agents-evidence.9.json"))
  // A slot that parses but is not an envelope of this service is not a kept copy either.
  writeFileSync(file(w, "agents-evidence.1.json"), JSON.stringify({ hello: "world" }))
  review = w.review()
  assert.equal(review.reason, "unaccounted_evidence")
  rmSync(file(w, "agents-evidence.1.json"))
  // Four distinct archives that are ours, and a damaged set that needs a fifth: blocked with a way out, nothing promised.
  for (let n = 1; n <= 4; n++) {
    writeFileSync(file(w, AGENTS_FILE), "damaged " + n)
    assert.ok(w.review().purposes.includes("recover"))
    assert.ok(w.release("recover").ok)
    await w.restart()
  }
  assert.equal(archives(w).length, 4)
  writeFileSync(file(w, AGENTS_FILE), "damaged again")
  const full = w.review()
  assert.deepEqual([full.state, full.reason, full.purposes, full.decision], ["blocked", "archive_full", [], null])
  assert.ok(full.guidance.some((line) => /copy agents-evidence\.1\.json to \.4\.json elsewhere/i.test(line)))
  assert.equal(full.archive.full, true)
  const tree = digestTree(w.r.dir)
  failed(
    w.catalog.apply(w.operator, { decision: "e".repeat(32), purpose: "recover", operation_id: op() }),
    "unauthorized",
    "decision",
  )
  assert.equal(digestTree(w.r.dir), tree, "nothing was replaced or archived")
  // The operator makes room by hand; the very same review then works.
  rmSync(file(w, archives(w)[0]!))
  assert.ok(w.review().purposes.includes("recover"))
  assert.ok(w.release("recover").ok)
})

test("ordinary service behavior: a profile without catalog files is untouched, oversized records stop a start, and a missing identity beside them is refused", async (t) => {
  const w = await world(t)
  // The default service never creates any catalog file: opening, reviewing and starting a generation only read.
  assert.deepEqual(
    readdirSync(w.r.dir).filter((n) => n.startsWith("agents")),
    [],
  )
  w.review()
  assert.deepEqual(
    readdirSync(w.r.dir).filter((n) => n.startsWith("agents")),
    [],
  )
  // Over the limit: the next start (the identity step) refuses, and the bytes are exactly as they were.
  writeFileSync(file(w, AGENTS_FILE), Buffer.alloc(196_609, 0x61))
  assert.throws(
    () => nextGeneration(w.r.dir),
    (e) => (e as { code?: string }).code === "malformed_state",
  )
  assert.equal(read(w, AGENTS_FILE)!.length, 196_609)
  rmSync(file(w, AGENTS_FILE))
  // A missing identity beside catalog records is refused: an identity is never invented over a catalog of unknown origin.
  writeFileSync(file(w, AGENTS_MARK_FILE), "{}")
  const identity = read(w, "state.json")!
  rmSync(file(w, "state.json"))
  assert.throws(
    () => nextGeneration(w.r.dir),
    (e) => (e as { code?: string }).code === "malformed_state",
  )
  assert.equal(readdirSync(w.r.dir).includes("state.json"), false, "no identity was created")
  writeFileSync(file(w, "state.json"), identity, { mode: 0o600 })
  rmSync(file(w, AGENTS_MARK_FILE))
  assert.ok(nextGeneration(w.r.dir).generation > 0)
  void sel
})

test("a restored older file that shares the catalog bytes but carries other records is new original data: it is never covered by an earlier archive", async (t) => {
  const w = await world(t)
  w.release()
  w.agent("a", [])
  await w.restart()
  const catalog = Buffer.from("damaged catalog bytes")
  const set = (mark: string, intent: string | null) => {
    writeFileSync(file(w, AGENTS_FILE), catalog)
    writeFileSync(file(w, AGENTS_MARK_FILE), mark)
    rmSync(file(w, AGENTS_PENDING_FILE), { force: true })
    if (intent !== null) writeFileSync(file(w, AGENTS_PENDING_FILE), intent)
  }
  set("{first mark", "{first intent")
  const one = w.review()
  assert.deepEqual([one.archive.already_kept, one.archive.kept_as, one.archive.needs_slot], [false, null, true])
  assert.ok(w.release("recover").ok)
  assert.equal(archives(w).length, 1)
  // The EXACT same set again: reused. The same catalog with a different mark, or a different intent, or a mark alone: new data.
  await w.restart()
  set("{first mark", "{first intent")
  const exact = w.review()
  assert.deepEqual(
    [exact.archive.already_kept, exact.archive.kept_as, exact.archive.needs_slot],
    [true, "exact", false],
  )
  for (const [mark, intent] of [
    ["{other mark", "{first intent"],
    ["{first mark", "{other intent"],
  ] as const) {
    set(mark, intent)
    const other = w.review()
    assert.deepEqual([other.archive.already_kept, other.archive.needs_slot], [false, true], `${mark} ${String(intent)}`)
    assert.deepEqual(other.preserves.map((p) => p.record).sort(), ["catalog", "intent", "mark"])
  }
  // The same catalog and mark with the intent MISSING carries no new original data (a subset of what is kept): it is covered.
  set("{first mark", null)
  const subset = w.review()
  assert.deepEqual([subset.archive.already_kept, subset.archive.kept_as], [true, "continuation"])
  // Releasing such a set archives ITS originals in a slot of its own, and both stay.
  set("{other mark", "{first intent")
  assert.ok(w.release("recover").ok)
  assert.equal(archives(w).length, 2)
  const kept = archives(w).map((n) => JSON.parse(readFileSync(file(w, n), "utf8")) as { mark: string })
  assert.deepEqual(kept.map((k) => Buffer.from(k.mark, "base64").toString()).sort(), ["{first mark", "{other mark"])
})

test("a repeated interruption of ONE recovery never uses another slot, and a genuinely new set at capacity stays held", async (t) => {
  let failIn = 0
  const w = await world(t, {
    guard: (inner) => ({
      fenced: (write, tries) => inner.fenced(write, tries),
      owns: () => (failIn > 0 && --failIn === 0 ? false : inner.owns()),
    }),
  })
  w.release()
  w.agent("a", [])
  await w.restart()
  // Mark and intent only, no catalog: the case that used to archive nothing.
  rmSync(file(w, AGENTS_FILE)) // no catalog at all
  writeFileSync(file(w, AGENTS_MARK_FILE), "{mark only")
  writeFileSync(file(w, AGENTS_PENDING_FILE), "{intent only")
  const originals = { mark: "{mark only", intent: "{intent only" }
  // Interrupt the SAME recovery at every possible check, many times over.
  for (let round = 0; round < 3; round++)
    for (let k = 1; k <= 12; k++) {
      const review = w.review()
      if (!review.purposes.includes("recover")) break
      failIn = k
      const out = w.catalog.apply(w.operator, { decision: review.decision!, purpose: "recover", operation_id: op() })
      failIn = 0
      assert.ok(archives(w).length <= 1, `round ${round} step ${k}: never more than one slot`)
      if (out.ok) break
      assert.notEqual(w.catalog.heldReason(), null)
    }
  const slot = JSON.parse(readFileSync(file(w, archives(w)[0]!), "utf8")) as {
    catalog: null
    mark: string
    intent: string
  }
  assert.equal(slot.catalog, null)
  assert.deepEqual(
    [Buffer.from(slot.mark, "base64").toString(), Buffer.from(slot.intent, "base64").toString()],
    [originals.mark, originals.intent],
  )
  if (w.catalog.heldReason() !== null) {
    const done = w.release("recover")
    assert.ok(done.ok, JSON.stringify(done))
  }
  assert.equal(archives(w).length, 1)
  // At capacity, a set that is NEW (not exact, not a continuation) stays held with a way forward, never a usable recovery promise.
  for (let n = 2; n <= 4; n++) {
    await w.restart()
    writeFileSync(file(w, AGENTS_FILE), "different original " + n)
    assert.ok(w.release("recover").ok)
  }
  assert.equal(archives(w).length, 4)
  await w.restart()
  writeFileSync(file(w, AGENTS_FILE), "a fifth, new original")
  const full = w.review()
  assert.deepEqual([full.state, full.reason, full.purposes], ["blocked", "archive_full", []])
  // At capacity the EXACT set that is already kept (the first one: a mark and an intent, no catalog) still reviews and releases,
  // using no new slot; a distinct set stays held.
  rmSync(file(w, AGENTS_FILE))
  writeFileSync(file(w, AGENTS_MARK_FILE), originals.mark)
  writeFileSync(file(w, AGENTS_PENDING_FILE), originals.intent)
  const exact = w.review()
  assert.deepEqual(
    [exact.state, exact.purposes, exact.archive.kept_as, exact.archive.needs_slot],
    ["untrusted", ["recover"], "exact", false],
  )
  assert.ok(w.release("recover").ok)
  assert.equal(archives(w).length, 4, "the exact replay used no slot")
  await w.restart()
  rmSync(file(w, AGENTS_FILE))
  writeFileSync(file(w, AGENTS_MARK_FILE), originals.mark)
  writeFileSync(file(w, AGENTS_PENDING_FILE), originals.intent + " but different")
  const distinct = w.review()
  assert.deepEqual(
    [distinct.state, distinct.reason, distinct.purposes, distinct.decision],
    ["blocked", "archive_full", [], null],
  )
  assert.deepEqual(
    read(w, AGENTS_PENDING_FILE)!.toString(),
    originals.intent + " but different",
    "held: nothing was replaced",
  )
})

test("a recovery interrupted at every step and RESTARTED before each retry never exhausts slots, loses an original, or revives old authority", async (t) => {
  // Fault injection simulates the loss of the election at a chosen check; it is NOT a process termination. The files left behind
  // are exactly those a real termination at the same point would leave, because every effect is a whole-file replacement.
  let failIn = 0
  const w = await world(t, {
    guard: (inner) => ({
      fenced: (write, tries) => inner.fenced(write, tries),
      owns: () => (failIn > 0 && --failIn === 0 ? false : inner.owns()),
    }),
  })
  w.release()
  const keep = w.agent("kept", ["review"])
  const ws = w.project("alpha")
  w.member(keep.agent_id, ws)
  const good = read(w, AGENTS_FILE)!
  await w.restart()
  const original = Buffer.concat([good, Buffer.from(" corrupted tail")])
  const records = {
    [AGENTS_FILE]: original,
    [AGENTS_MARK_FILE]: Buffer.from("{bad mark"),
    [AGENTS_PENDING_FILE]: Buffer.from("{bad intent"),
  }
  for (const [name, bytes] of Object.entries(records)) writeFileSync(file(w, name), bytes, { mode: 0o600 })
  let finished = false
  const trail: string[] = []
  for (let attempt = 0; attempt < 24 && !finished; attempt++) {
    const review = w.review()
    assert.ok(review.purposes.includes("recover"), `attempt ${attempt}: ${review.state}/${review.reason}`)
    assert.equal(
      review.archive.needs_slot,
      archives(w).length === 0,
      `attempt ${attempt}: a slot is needed only while the originals are not yet kept`,
    )
    failIn = 1 + (attempt % 9)
    const out = w.catalog.apply(w.operator, { decision: review.decision!, purpose: "recover", operation_id: op() })
    failIn = 0
    trail.push(out.ok ? "ok" : (out as { code: string }).code)
    assert.ok(archives(w).length <= 1, `attempt ${attempt}: never more than one slot (${trail.join()})`)
    if (archives(w).length === 1) {
      const slot = JSON.parse(readFileSync(file(w, archives(w)[0]!), "utf8")) as {
        catalog: string
        mark: string
        intent: string
      }
      assert.equal(
        Buffer.from(slot.catalog, "base64").toString(),
        original.toString(),
        "the original catalog is intact",
      )
      assert.equal(Buffer.from(slot.mark, "base64").toString(), "{bad mark")
      assert.equal(Buffer.from(slot.intent, "base64").toString(), "{bad intent")
    }
    if (out.ok) finished = true
    else {
      assert.notEqual(w.catalog.heldReason(), null)
      // A genuinely renewed epoch before every retry: a new registry owner, a new catalog owner.
      await w.restart()
    }
  }
  assert.ok(finished, `recovery completed: ${trail.join()}`)
  assert.ok(trail.length > 3 && trail.some((x) => x === "uncertain" || x === "displaced"), trail.join())
  assert.equal(archives(w).length, 1)
  // No old authority: the recovered catalog has no endpoint and no readiness, and the old membership is not active.
  assert.deepEqual(inventory(w), [], "a damaged catalog keeps no ids")
  assert.deepEqual(w.catalog.memoryCounts(), { presence: 0, evidence: 0, observed: 0 })
  assert.deepEqual((w.catalog.members(w.operator) as unknown as { members: unknown[] }).members, [])
})

// ---------------------------------------------------------------------------------------------------------------
// OC21-A48: what a reader may conclude while a real writer is making progress (the catalog reads its three files the same way).

/** A read hook for ONE test: exact fixture paths only, this process only, restored in every outcome. */
function withHook<T>(
  hooks: { afterRead?: (path: string) => void; beforeOpen?: (path: string) => void; paths: string[] },
  run: () => T,
): T {
  const real = { openSync: fs.openSync, closeSync: fs.closeSync }
  const open = new Map<number, string>()
  const watched = new Set(hooks.paths)
  fs.openSync = ((path: fs.PathLike, ...rest: unknown[]) => {
    const text = String(path)
    if (watched.has(text)) hooks.beforeOpen?.(text)
    const fd = (real.openSync as (...args: unknown[]) => number)(path, ...rest)
    if (watched.has(text)) open.set(fd, text)
    return fd
  }) as typeof fs.openSync
  fs.closeSync = ((fd: number) => {
    const text = open.get(fd)
    ;(real.closeSync as (fd: number) => void)(fd)
    if (text !== undefined) {
      open.delete(fd)
      hooks.afterRead?.(text)
    }
  }) as typeof fs.closeSync
  syncBuiltinESMExports()
  try {
    return run()
  } finally {
    fs.openSync = real.openSync
    fs.closeSync = real.closeSync
    syncBuiltinESMExports()
  }
}
const atomically = (path: string, bytes: Buffer) => {
  const temp = `${path}.tmp-${process.pid}`
  writeFileSync(temp, bytes)
  renameSync(temp, path)
}
const verdict = (read: () => unknown): string => {
  try {
    read()
    return "trusted"
  } catch (error) {
    const e = error as { code?: string; reason?: string }
    return `${e.code}${e.reason ? "/" + e.reason : ""}`
  }
}
const readOf = (w: World) => verdict(() => w.rev())

test("catalog: a writer that finishes its commit right after the reader looked at the mark is progress, not damage", async (t) => {
  const w = await world(t)
  w.release()
  w.agent("one", [])
  const B1 = read(w, AGENTS_FILE)!
  const M1 = read(w, AGENTS_MARK_FILE)!
  w.agent("two", [])
  const B2 = read(w, AGENTS_FILE)!
  const M2 = read(w, AGENTS_MARK_FILE)!
  const top = w.rev()
  const pending = file(w, AGENTS_PENDING_FILE)
  const mark = file(w, AGENTS_MARK_FILE)
  // The legitimate mid-commit state: the catalog already at the new revision, the mark still at the old one, the intent present.
  writeFileSync(mark, M1)
  writeFileSync(pending, registryPending(w.r.serviceId, top - 1, B1, top, B2))
  let fired = 0
  const result = withHook(
    {
      paths: [mark],
      afterRead: (path) => {
        if (path !== mark || fired++ > 0) return
        atomically(mark, M2) // a real atomic replacement after the reader's mark read completed
        rmSync(pending, { force: true })
      },
    },
    () => readOf(w),
  )
  assert.equal(fired > 0, true, "the interleaving happened")
  assert.equal(result, "trusted")
  assert.deepEqual(read(w, AGENTS_MARK_FILE), M2)
})

test("catalog: an intent that disappears between stat and open is a finished commit; a store that keeps changing is transient; stable damage holds", async (t) => {
  const w = await world(t)
  w.release()
  w.agent("one", [])
  const B1 = read(w, AGENTS_FILE)!
  w.agent("two", [])
  const B2 = read(w, AGENTS_FILE)!
  const M2 = read(w, AGENTS_MARK_FILE)!
  const top = w.rev()
  const pending = file(w, AGENTS_PENDING_FILE)
  const mark = file(w, AGENTS_MARK_FILE)
  // A complete commit whose intent has not been removed yet; the writer removes it between stat and open.
  writeFileSync(pending, registryPending(w.r.serviceId, top - 1, B1, top, B2))
  let removed = 0
  assert.equal(
    withHook(
      {
        paths: [pending],
        beforeOpen: (path) => {
          if (path === pending && removed++ === 0) rmSync(pending, { force: true })
        },
      },
      () => readOf(w),
    ),
    "trusted",
  )
  assert.ok(removed > 0)
  // Never two agreeing observations: an explicit transient answer, no verdict.
  const M1 = Buffer.from(M2.toString().replace(/"revision":\d+/, `"revision":${top - 1}`))
  let flip = 0
  assert.equal(
    withHook(
      { paths: [mark], afterRead: (path) => path === mark && atomically(mark, flip++ % 2 === 0 ? M1 : M2) },
      () => readOf(w),
    ),
    "unavailable",
  )
  atomically(mark, M2)
  // Stable damage is the same in every observation: it keeps its verdict and its reason, and nothing is changed by reading it.
  writeFileSync(mark, "{not a mark")
  const before = digestTree(w.r.dir)
  for (let n = 0; n < 3; n++) assert.equal(readOf(w), "store_untrusted/damaged")
  assert.equal(digestTree(w.r.dir), before)
})

test("catalog: a file replaced between the reader's stat and open (same valid bytes, new identity) is movement, not damage; repeated movement is transient; the cost of a healthy read is stated", async (t) => {
  const w = await world(t)
  w.release()
  w.agent("one", [])
  const catalog = file(w, AGENTS_FILE)
  const mark = file(w, AGENTS_MARK_FILE)
  const same = read(w, AGENTS_FILE)!
  // (1) The catalog itself is replaced (by the writer's atomic replacement of identical bytes) after the reader's stat, before its open.
  let replaced = 0
  assert.equal(
    withHook(
      {
        paths: [catalog],
        beforeOpen: (path) => {
          if (path === catalog && replaced++ === 0) atomically(catalog, same)
        },
      },
      () => readOf(w),
    ),
    "trusted",
    "a coherent new read, never damage solely from movement",
  )
  assert.ok(replaced > 0)
  // (2) Every look at the mark finds it replaced again: no two passes agree, and no pass is a verdict.
  let moved = 0
  const markBytes = read(w, AGENTS_MARK_FILE)!
  assert.equal(
    withHook(
      {
        paths: [mark],
        beforeOpen: (path) => {
          if (path === mark) {
            moved++
            atomically(mark, markBytes)
          }
        },
      },
      () => readOf(w),
    ),
    "unavailable",
  )
  assert.ok(moved >= 2 && moved <= 12, `bounded: ${moved} detected movements`)
  // (3) A catalog that is really gone stays a stable, explained hold (never "movement").
  rmSync(catalog)
  assert.equal(readOf(w), "store_untrusted/absent")
  writeFileSync(catalog, same)
  // Healthy read cost, in whole-file reads per call: stated, bounded and passive.
  const counts = new Map<string, number>()
  const real = fs.closeSync
  const watched = new Map<number, string>()
  const realOpen = fs.openSync
  fs.openSync = ((path: fs.PathLike, ...rest: unknown[]) => {
    const fd = (realOpen as (...args: unknown[]) => number)(path, ...rest)
    if ([catalog, mark, file(w, AGENTS_PENDING_FILE)].includes(String(path))) watched.set(fd, String(path))
    return fd
  }) as typeof fs.openSync
  fs.closeSync = ((fd: number) => {
    const name = watched.get(fd)
    if (name !== undefined) {
      counts.set(name, (counts.get(name) ?? 0) + 1)
      watched.delete(fd) // the number may be reused by another file
    }
    ;(real as (fd: number) => void)(fd)
  }) as typeof fs.closeSync
  syncBuiltinESMExports()
  try {
    for (let n = 0; n < 20; n++) w.rev()
  } finally {
    fs.openSync = realOpen
    fs.closeSync = real
    syncBuiltinESMExports()
  }
  console.log(
    `CATALOG READ COST per call: catalog ${(counts.get(catalog) ?? 0) / 20} file reads, mark ${(counts.get(mark) ?? 0) / 20}`,
  )
  assert.ok((counts.get(catalog) ?? 0) / 20 <= 3 && (counts.get(mark) ?? 0) / 20 <= 3)
})
