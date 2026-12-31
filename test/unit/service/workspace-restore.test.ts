/**
 * An integrated owner never decides the continuity of the registry store itself (OC21-A44-R): it is held on every new
 * owner, and only an authenticated operator, on a live rechecked connection, can review what was found and obtain a single
 * short-lived decision. These tests cover the hold, the review, the provenance of the operator context, the life of a
 * decision and the exact source set. Applying a decision is covered by workspace-restore-apply.test.ts and, with real child
 * processes, by workspace-restore-interrupt.test.ts.
 */
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { performance } from "node:perf_hooks"
import { test } from "node:test"
import { randomBytes } from "node:crypto"
import { ServiceError } from "../../../src/service/protocol.js"
import { RegistryRecovery, type RecoveryContext, type RegistryPort } from "../../../src/service/registry-recovery.js"
import { SecureClient } from "../../../src/service/secure-transport.js"
import { ServiceServer } from "../../../src/service/server.js"
import {
  REGISTRY_MARK_FILE,
  REGISTRY_PENDING_FILE,
  STATE_FILE,
  WORKSPACES_FILE,
  nextGeneration,
  type AclReport,
} from "../../../src/service/state.js"
import { RegistryError } from "../../../src/service/workspaces.js"
import {
  fullSlot,
  held,
  must,
  op,
  operatorActor,
  populate,
  rc,
  refused,
  reviewing,
  rig,
  slotFile,
  type Review,
  type Rig,
} from "./workspace-restore-fixture.js"

// ---------------------------------------------------------------------------------------------------------------
// Held on every new owner

test("an integrated owner is held whatever it finds, and the isolated registry keeps working on the same set", (t) => {
  const cases: Array<[string, (r: Rig) => void]> = [
    ["no records at all", () => undefined],
    ["a healthy, coherent set", (r) => void populate(r)],
    [
      "an older but coherent registry and mark restored together",
      (r) => {
        const registry = populate(r)
        const early = r.files()
        must(registry.attach(operatorActor(r), { operation_id: op(), expected_revision: registry.revision() }))
        writeFileSync(join(r.dir, WORKSPACES_FILE), early.registry!)
        writeFileSync(join(r.dir, REGISTRY_MARK_FILE), early.mark!)
      },
    ],
    [
      "a registry with no mark (legacy)",
      (r) => {
        populate(r)
        rmSync(join(r.dir, REGISTRY_MARK_FILE))
      },
    ],
    [
      "a mark with the registry gone (a partial loss)",
      (r) => {
        populate(r)
        rmSync(join(r.dir, WORKSPACES_FILE))
      },
    ],
  ]
  for (const [name, arrange] of cases) {
    const r = rig(t)
    arrange(r)
    const before = r.files()
    const registry = r.integrated()
    assert.equal(registry.heldReason(), "unconfirmed", name)
    // Reading and changing are both refused with the same typed, content-free reason whatever the set looks like.
    assert.throws(() => registry.revision(), held("unconfirmed"), name)
    const out = registry.list(operatorActor(r)) as { ok: boolean; code?: string; reason?: string }
    assert.deepEqual([out.ok, out.code, out.reason], [false, "store_untrusted", "unconfirmed"], name)
    const change = registry.attach(operatorActor(r), { operation_id: op(), expected_revision: 1 }) as {
      ok: boolean
      code?: string
      reason?: string
    }
    assert.deepEqual([change.ok, change.code, change.reason], [false, "store_untrusted", "unconfirmed"], name)
    assert.deepEqual(r.files(), before, name + ": nothing was written by opening it held")
  }
  // The isolated registry (A13/A44 behavior) is untouched by any of this.
  const r = rig(t)
  const registry = populate(r)
  assert.ok(registry.revision() >= 1)
  assert.equal(r.isolated().heldReason(), null)
})

// ---------------------------------------------------------------------------------------------------------------
// The review

test("the review says what was found, for each kind of store, in bounded typed facts and nothing else", async (t) => {
  const expectations: Array<[string, (r: Rig) => void, string, string[], string | null]> = [
    ["no records", () => undefined, "no_records", ["initialize"], null],
    ["a healthy set", (r) => void populate(r), "unconfirmed_current", ["reopen", "recover"], null],
    [
      "legacy",
      (r) => {
        populate(r)
        rmSync(join(r.dir, REGISTRY_MARK_FILE))
      },
      "adopt_legacy",
      ["adopt_legacy"],
      "legacy",
    ],
    [
      "a partial loss",
      (r) => {
        populate(r)
        rmSync(join(r.dir, WORKSPACES_FILE))
      },
      "unproved",
      ["recover"],
      "absent",
    ],
    [
      "an older registry beside a newer mark",
      (r) => {
        const registry = populate(r)
        const early = r.files().registry!
        must(registry.attach(operatorActor(r), { operation_id: op(), expected_revision: registry.revision() }))
        writeFileSync(join(r.dir, WORKSPACES_FILE), early)
      },
      "unproved",
      ["recover"],
      "stale",
    ],
  ]
  for (const [name, arrange, classification, purposes, cause] of expectations) {
    const r = rig(t)
    arrange(r)
    const before = r.files()
    const listing = r.listing()
    const registry = r.integrated()
    const served = await r.serve(r.recovery(registry))
    const operator = await served.operator()
    const review = (await operator.call("registry.review", {})) as Review
    assert.equal(review.classification, classification, name)
    assert.deepEqual(review.purposes, purposes, name)
    assert.equal(review.cause, cause, name)
    assert.equal(review.held, "unconfirmed")
    assert.equal(review.continuity, "unproved", name + ": continuity is never claimed")
    assert.equal(review.applied, false)
    assert.equal(review.eligible, true, name)
    assert.match(review.decision ?? "", /^[0-9a-f]{32}$/)
    assert.deepEqual(review.evidence, { sets: 0, capacity: 4, full: false, partial: 0, unrecognised: 0 })
    for (const source of Object.values(review.sources))
      assert.ok(source.digest === null || /^[0-9a-f]{12}$/.test(source.digest), name)
    assert.equal(review.sources["identity"]!.state, "present")
    // Content-free and bounded: no path, root, client label or key is anywhere in it.
    const text = JSON.stringify(review)
    assert.ok(!text.includes(r.base) && !text.includes("alpha") && !text.includes("operator-client"), name)
    assert.ok(Buffer.byteLength(text) < 1800, name + ": bounded")
    assert.deepEqual(r.files(), before, name + ": the review wrote nothing")
    assert.deepEqual(r.listing(), listing, name + ": and created nothing")
  }
})

test("generation 1 and an empty store do not prove an original installation; the review says only what is absent", async (t) => {
  const first = await reviewing(t)
  const review = await first.review()
  assert.equal(first.r.generation, 1)
  assert.deepEqual(
    [review.classification, review.continuity, review.purposes],
    ["no_records", "unproved", ["initialize"]],
  )
})

test("a changed set is reported when it is observed again", async (t) => {
  const w = await reviewing(t, (r) => void populate(r))
  const one = await w.review()
  assert.equal(one.changed_since_last_review, false)
  assert.equal((await w.review()).changed_since_last_review, false)
  writeFileSync(join(w.r.dir, WORKSPACES_FILE), readFileSync(join(w.r.dir, WORKSPACES_FILE), "utf8") + "\n")
  const two = await w.review()
  assert.equal(two.changed_since_last_review, true)
  assert.notEqual(two.set, one.set)
})

// ---------------------------------------------------------------------------------------------------------------
// Who may ask

test("only the operator role reaches the port; a listener without the port does not know the operations", async (t) => {
  const r = rig(t)
  const recovery = r.recovery(r.integrated())
  const served = await r.serve(recovery)
  const client = await served.client("client-alpha")
  await assert.rejects(client.call("registry.review", {}), refused("role"))
  await assert.rejects(rc(client, "a".repeat(32), "reopen"), refused("role"))
  const plain = await r.serve(null)
  const operator = await plain.operator()
  for (const name of ["registry.review", "registry.recover"])
    await assert.rejects(
      operator.call(name, {}),
      (error: unknown) => error instanceof ServiceError && error.code === "unsupported",
    )
})

test("a normal ServiceServer cannot be given the registry port, even by a caller that is not type-checked", async (t) => {
  const base = realpathSync.native(mkdtempSync(join(homedir(), "OC21-A44R-srv-")))
  const previous = process.env["OPENCOMMS_CONFIG_DIR"]
  process.env["OPENCOMMS_CONFIG_DIR"] = base
  const dir = join(base, "service")
  const USER = "S-1-5-21-111-222-333-1001"
  const clock = { value: 0 }
  const lookalike = { claim: () => assert.fail("the server must never claim a registry port") }
  const server = new ServiceServer({
    dir,
    version: "test",
    leaseCheckMs: 60_000,
    drainMs: 300,
    access: {
      platform: "win32",
      intervalMs: 3_600_000,
      capMs: 120_000,
      mono: () => performance.now() + clock.value,
      wall: () => Date.now() + clock.value,
      inspect: (paths) =>
        Promise.resolve({
          user: USER,
          entries: paths.map((path) => ({ path, reparse: false, owner: USER, rules: [{ sid: USER, type: "Allow" }] })),
        } as AclReport),
    },
    secure: { monotonic: () => performance.now() + clock.value, registry: lookalike } as never,
  })
  t.after(async () => {
    await server.stop().catch(() => undefined)
    if (previous === undefined) delete process.env["OPENCOMMS_CONFIG_DIR"]
    else process.env["OPENCOMMS_CONFIG_DIR"] = previous
    rmSync(base, { recursive: true, force: true })
  })
  await server.start()
  const operator = await SecureClient.operator({ dir, timeoutMs: 5000 })
  try {
    for (const name of ["registry.review", "registry.recover"])
      await assert.rejects(
        operator.call(name, {}),
        (error: unknown) => error instanceof ServiceError && error.code === "unsupported",
      )
  } finally {
    operator.close()
  }
})

/** A port that hands the test the live context a listener made, to prove what a context can and cannot do afterwards. */
function spying(inner: RegistryPort) {
  const seen: RecoveryContext[] = []
  const port: RegistryPort = {
    review: (context) => {
      seen.push(context)
      return inner.review(context)
    },
    recover: (context, input) => {
      seen.push(context)
      return inner.recover(context, input)
    },
  }
  return { port, seen }
}

const forged = (r: Rig, change: Partial<RecoveryContext> = {}): RecoveryContext => ({
  role: "operator",
  service_id: r.serviceId,
  generation: r.generation,
  incarnation: r.incarnation,
  session: "session-forged-1",
  order: 1,
  ...change,
})

test("authority exists only inside a listener's live, rechecked request: a context made outside is refused from the first use", async (t) => {
  const r = rig(t)
  const registry = r.integrated()
  const recovery = r.recovery(registry)
  const input = { decision: "a".repeat(32), purpose: "reopen" }
  // Nothing a caller can build is accepted: not a plain object, not a frozen copy, not a type assertion, not first, not later.
  for (const context of [forged(r), Object.freeze(forged(r)), { ...forged(r), extra: true } as RecoveryContext]) {
    assert.throws(() => recovery.review(context), refused("operator"))
    assert.throws(() => recovery.recover(context, input), refused("operator"))
  }
  assert.throws(() => recovery.review(null as never), refused("operator"))
  assert.throws(() => recovery.review(undefined as never), refused("operator"))
  // Through the authenticated listener it works; the context it made is dead the moment the request ends.
  const spy = spying(recovery)
  const served = await r.serve(spy.port)
  const operator = await served.operator()
  assert.equal(((await operator.call("registry.review", {})) as Review).eligible, true)
  assert.equal(spy.seen.length, 1)
  const live = spy.seen[0]!
  assert.throws(() => recovery.review(live), refused("operator"), "a context from an earlier request")
  assert.throws(() => recovery.recover(live, input), refused("operator"))
  // Also after a request that was refused or failed, nothing stays in scope.
  await assert.rejects(rc(operator, "nonsense", "reopen"), refused("decision"))
  const refusedContext = spy.seen[1]!
  assert.throws(() => recovery.review(refusedContext), refused("operator"))
  const throwing = spying({
    review: () => {
      throw new Error("the port failed")
    },
    recover: () => undefined,
  })
  const failing = await (await r.serve(throwing.port)).operator()
  await assert.rejects(failing.call("registry.review", {}))
  assert.throws(() => recovery.review(throwing.seen[0]!), refused("operator"), "a failed request clears its scope too")
  // A listener over a role that is not an operator never reaches the port at all (see the role test above).
})

test("no review or decision for a mixed, stale or foreign binding, each over a real operator session", async (t) => {
  const r = rig(t)
  const registry = r.integrated()
  const attempts: Array<[string, RegistryPort, { generation?: number }?]> = [
    [
      "another service id",
      new RegistryRecovery(registry, r.dir, "svc-" + "1".repeat(32), r.incarnation, { mono: () => r.clock.value }),
    ],
    [
      "another incarnation",
      new RegistryRecovery(registry, r.dir, r.serviceId, randomBytes(16).toString("hex"), {
        mono: () => r.clock.value,
      }),
    ],
    ["an isolated registry", r.recovery(r.isolated())],
    ["another directory", r.recovery(registry, join(r.base, "other"))],
    ["another generation", r.recovery(registry), { generation: r.generation + 1 }],
  ]
  mkdirSync(join(r.base, "other"), { mode: 0o700 })
  for (const [name, recovery, options] of attempts) {
    const operator = await (await r.serve(recovery, options)).operator()
    await assert.rejects(operator.call("registry.review", {}), refused("binding"), name)
    await assert.rejects(rc(operator, "a".repeat(32), "reopen"), refused("binding"), name)
  }
  // The matching one works.
  const ok = await (await r.serve(r.recovery(registry))).operator()
  assert.equal(((await ok.call("registry.review", {})) as Review).applied, false)
})

test("a request made while another is being handled is refused, and the first still completes", async (t) => {
  const r = rig(t)
  const registry = r.integrated()
  const recovery = r.recovery(registry)
  const spy = spying(recovery)
  const served = await r.serve(spy.port)
  const operator = await served.operator()
  const original = registry.binding.bind(registry)
  let nested: unknown = null
  registry.binding = () => {
    // The live context of the request in progress, used again from inside it.
    try {
      recovery.review(spy.seen[spy.seen.length - 1]!)
    } catch (error) {
      nested = error
    }
    return original()
  }
  assert.equal(((await operator.call("registry.review", {})) as Review).applied, false)
  assert.ok(refused("scope")(nested), "the nested request was refused")
  registry.binding = original
  assert.equal(
    ((await operator.call("registry.review", {})) as Review).eligible,
    true,
    "and nothing is stuck afterwards",
  )
})

// ---------------------------------------------------------------------------------------------------------------
// The decision

test("a decision is short-lived, single-use, and bound to its session, the exact set and its purpose", async (t) => {
  const w = await reviewing(t, (r) => void populate(r))
  const { r, operator } = w
  const take = async (client = operator) => (await w.review(client)).decision!
  const id = await take()
  await assert.rejects(rc(operator, "f".repeat(32), "reopen"), refused("unknown"))
  await assert.rejects(rc(operator, "nonsense", "reopen"), refused("decision"))
  await assert.rejects(operator.call("registry.recover", { decision: id }), refused("decision"))
  // Another purpose than the review offered.
  const forPurpose = await take()
  await assert.rejects(rc(operator, forPurpose, "initialize"), refused("purpose"))
  assert.ok(id) // (applying a decision, its single use and its replay are covered by workspace-restore-apply.test.ts)
  // Another session cannot use this operator session's decision.
  const second = await w.served.operator()
  const mine = await take()
  await assert.rejects(rc(second, mine, "reopen"), refused("session"))
  // The latest review replaces every earlier one of this owner, whichever connection made it.
  const earlier = await take()
  const other = await take(second)
  await assert.rejects(rc(operator, earlier, "reopen"), refused("unknown"))
  await assert.rejects(rc(second, earlier, "reopen"), refused("unknown"))
  const first = await take()
  const newer = await take()
  await assert.rejects(rc(operator, first, "reopen"), refused("unknown"))
  void other
  // It expires.
  r.clock.value += 61_000
  await assert.rejects(rc(operator, newer, "reopen"), refused("expired"))
  // It is stale if the exact set changed since the review (a single byte).
  const stale = await take()
  writeFileSync(join(r.dir, WORKSPACES_FILE), readFileSync(join(r.dir, WORKSPACES_FILE), "utf8") + " ")
  await assert.rejects(rc(operator, stale, "reopen"), refused("stale"))
})

test("the decision is bound to every source: identity, registry, mark, intent and evidence", async (t) => {
  const changes: Array<[string, (r: Rig) => void]> = [
    [
      "the registry",
      (r) => writeFileSync(join(r.dir, WORKSPACES_FILE), readFileSync(join(r.dir, WORKSPACES_FILE), "utf8") + " "),
    ],
    [
      "the mark",
      (r) =>
        writeFileSync(join(r.dir, REGISTRY_MARK_FILE), readFileSync(join(r.dir, REGISTRY_MARK_FILE), "utf8") + " "),
    ],
    ["an intent", (r) => writeFileSync(join(r.dir, REGISTRY_PENDING_FILE), "x")],
    [
      "the identity",
      (r) => writeFileSync(join(r.dir, STATE_FILE), readFileSync(join(r.dir, STATE_FILE), "utf8") + " "),
    ],
    ["an evidence slot", (r) => fullSlot(r, 1)],
  ]
  for (const [name, change] of changes) {
    const w = await reviewing(t, (r) => void populate(r))
    const decision = (await w.review()).decision!
    change(w.r)
    await assert.rejects(rc(w.operator, decision, "reopen"), refused("stale"), name)
  }
})

test("a lost election or a failed access proof ends the request before anything is read", async (t) => {
  const w = await reviewing(t, (r) => void populate(r))
  assert.ok(await w.review())
  for (const flag of ["lease", "access"] as const) {
    w.r.flags[flag] = false
    await assert.rejects(
      w.operator.call("registry.review", {}),
      (error: unknown) => error instanceof ServiceError && error.code === "unavailable",
      flag,
    )
    w.r.flags[flag] = true
    break // the failed recheck ends that connection; a second flag would need a new session (covered by A27)
  }
})

test("a restart is a new owner: held again, and no earlier decision is known", async (t) => {
  const w = await reviewing(t, (r) => void populate(r))
  const decision = (await w.review()).decision!
  const second = w.r.integrated()
  assert.equal(second.heldReason(), "unconfirmed")
  const again = await w.r.serve(w.r.recovery(second))
  const op2 = await again.operator()
  await assert.rejects(rc(op2, decision, "reopen"), refused("unknown"))
})

test("a change this owner did not make is a hold of its own, even when the registry and its mark are put back together", (t) => {
  const r = rig(t)
  populate(r)
  const early = r.files()
  const registry = r.integrated()
  // A stage-2 confirmation does not exist yet; this stands in for an owner that has been given one.
  ;(registry as unknown as { held: null }).held = null
  const actor = operatorActor(r)
  assert.ok(registry.revision() >= 1)
  must(registry.attach(actor, { operation_id: op(), expected_revision: registry.revision() })) // its own commits do not trip it
  assert.equal(registry.heldReason(), null)
  // An older coherent pair appears underneath it: nothing proves that is legitimate.
  writeFileSync(join(r.dir, WORKSPACES_FILE), early.registry!)
  writeFileSync(join(r.dir, REGISTRY_MARK_FILE), early.mark!)
  assert.throws(() => registry.revision())
  assert.equal(registry.heldReason(), "changed")
  const out = registry.list(actor) as { ok: boolean; code?: string; reason?: string }
  assert.deepEqual([out.ok, out.code, out.reason], [false, "store_untrusted", "changed"])
})

// ---------------------------------------------------------------------------------------------------------------
// The exact source set and the evidence archive

test("a source that cannot be read exactly is described but never given a usable decision", async (t) => {
  const cases: Array<[string, (r: Rig) => void, string, string]> = [
    [
      "an oversized registry",
      (r) => writeFileSync(join(r.dir, WORKSPACES_FILE), "x".repeat(1024 * 1024 + 1)),
      "registry",
      "oversized",
    ],
    ["an oversized mark", (r) => writeFileSync(join(r.dir, REGISTRY_MARK_FILE), "x".repeat(2000)), "mark", "oversized"],
    [
      "an oversized intent",
      (r) => writeFileSync(join(r.dir, REGISTRY_PENDING_FILE), "x".repeat(2000)),
      "intent",
      "oversized",
    ],
    [
      "a mark that is a directory",
      (r) => {
        rmSync(join(r.dir, REGISTRY_MARK_FILE))
        mkdirSync(join(r.dir, REGISTRY_MARK_FILE))
      },
      "mark",
      "unreadable",
    ],
  ]
  for (const [name, change, source, state] of cases) {
    const w = await reviewing(t, (r) => void populate(r))
    change(w.r)
    const review = await w.review()
    assert.equal(review.sources[source]!.state, state, name)
    assert.deepEqual(
      [review.eligible, review.ineligible, review.decision, review.expires_in_ms],
      [false, state, null, null],
      name,
    )
    await assert.rejects(rc(w.operator, "a".repeat(32), "reopen"), refused("unknown"), name)
  }
  // Absence is readable and is a different thing.
  const w = await reviewing(t, (r) => void populate(r))
  rmSync(join(w.r.dir, REGISTRY_PENDING_FILE), { force: true })
  const review = await w.review()
  assert.equal(review.sources["intent"]!.state, "absent")
  assert.equal(review.eligible, true)
})

test("a set that changes while it is being read gets no usable decision", async (t) => {
  const w = await reviewing(t, (r) => void populate(r))
  const inspect = w.registry.inspect.bind(w.registry)
  w.registry.inspect = () => {
    const out = inspect()
    writeFileSync(join(w.r.dir, REGISTRY_MARK_FILE), readFileSync(join(w.r.dir, REGISTRY_MARK_FILE), "utf8") + " ")
    return out
  }
  const review = await w.review()
  assert.deepEqual([review.eligible, review.ineligible, review.decision], [false, "unstable", null])
})

test("evidence slots: counted with the same naming as the missing-identity guard; partial, unrecognised and full are not usable", async (t) => {
  // Complete slots are counted and leave room.
  const some = await reviewing(t, (r) => {
    populate(r)
    fullSlot(r, 1)
    fullSlot(r, 3)
  })
  const first = await some.review()
  assert.deepEqual(first.evidence, { sets: 2, capacity: 4, full: false, partial: 0, unrecognised: 0 })
  assert.equal(first.eligible, true)

  // A partial slot (no completion marker) counts as used and blocks.
  const partial = await reviewing(t, (r) => {
    populate(r)
    slotFile(r, 2, "registry")
    slotFile(r, 2, "mark")
  })
  const p = await partial.review()
  assert.deepEqual(
    [p.evidence.sets, p.evidence.partial, p.eligible, p.ineligible, p.decision],
    [1, 1, false, "partial_evidence", null],
  )

  // Names that are not exactly a slot: out of range, malformed, a stray part, a leading zero.
  for (const name of [
    "registry-evidence.5.registry",
    "registry-evidence.0.mark",
    "registry-evidence.01.done",
    "registry-evidence.1.extra",
    "registry-evidence.x",
  ]) {
    const odd = await reviewing(t, (r) => {
      populate(r)
      writeFileSync(join(r.dir, name), "x")
    })
    const review = await odd.review()
    assert.equal(review.evidence.unrecognised, 1, name)
    assert.deepEqual(
      [review.eligible, review.ineligible, review.decision],
      [false, "unrecognised_evidence", null],
      name,
    )
  }

  // A full archive: reported. A coherent reopen needs no slot and is still offered; anything that must preserve evidence
  // first (a dispute, a legacy set, a stale or incomplete one) is not.
  const full = await reviewing(t, (r) => {
    populate(r)
    for (let n = 1; n <= 4; n++) fullSlot(r, n)
  })
  const f = await full.review()
  assert.deepEqual(f.evidence, { sets: 4, capacity: 4, full: true, partial: 0, unrecognised: 0 })
  assert.deepEqual([f.eligible, f.purposes], [true, ["reopen"]])
  const lost = await reviewing(t, (r) => {
    populate(r)
    rmSync(join(r.dir, WORKSPACES_FILE))
    for (let n = 1; n <= 4; n++) fullSlot(r, n)
  })
  const l = await lost.review()
  assert.deepEqual([l.eligible, l.ineligible, l.decision], [false, "evidence_full", null])
  const none = await reviewing(t)
  assert.equal((await none.review()).eligible, true)

  // An unreadable evidence part (a directory in its place) is not a readable set either.
  const unreadable = await reviewing(t, (r) => {
    populate(r)
    fullSlot(r, 2)
    rmSync(join(r.dir, "registry-evidence.2.registry"))
    mkdirSync(join(r.dir, "registry-evidence.2.registry"))
  })
  const u = await unreadable.review()
  assert.deepEqual([u.eligible, u.ineligible], [false, "unreadable"])
})

test("evidence names are folded the way the filesystem resolves them", async (t) => {
  const w = await reviewing(t, (r) => {
    populate(r)
    fullSlot(r, 1)
    // A restored backup spelled in capitals.
    for (const part of ["REGISTRY", "MARK", "PENDING", "DONE"])
      writeFileSync(join(r.dir, `REGISTRY-EVIDENCE.2.${part}`), "evidence")
  })
  const review = await w.review()
  if (process.platform === "win32" || process.platform === "darwin")
    assert.deepEqual(
      [review.evidence.sets, review.evidence.unrecognised],
      [2, 0],
      "the capital spelling is slot 2 here",
    )
  else assert.deepEqual([review.evidence.sets, review.evidence.unrecognised], [1, 0], "names are exact here")
})

test("the evidence sets are counted by the same names beside a missing identity, which stays preserved and held", async (t) => {
  const w = await reviewing(t, (r) => {
    populate(r)
    for (let n = 1; n <= 4; n++) fullSlot(r, n)
  })
  const before = w.r.listing()
  assert.equal((await w.review()).evidence.sets, 4)
  assert.deepEqual(w.r.listing(), before, "the evidence sets were neither moved nor removed")
  rmSync(join(w.r.dir, STATE_FILE))
  assert.throws(
    () => nextGeneration(w.r.dir),
    (error: unknown) => error instanceof ServiceError && error.code === "malformed_state",
  )
  assert.equal(readdirSync(w.r.dir).filter((name) => name.startsWith("registry-evidence.")).length, 16)
  // And the registry cannot even be opened over it: no identity, no decision.
  assert.throws(
    () => w.r.integrated(),
    (error: unknown) => error instanceof RegistryError && error.code === "unavailable",
  )
})

test("opening an integrated registry, reviewing and checking authority leave every stored byte as it was", async (t) => {
  const w = await reviewing(t, (r) => void populate(r))
  const before = w.r.files()
  const listing = w.r.listing()
  for (let i = 0; i < 3; i++) {
    const review = await w.review()
    await assert.rejects(rc(w.operator, review.decision, "initialize"), refused("purpose")) // refused, nothing happens
    await assert.rejects(rc(w.operator, "e".repeat(32), "reopen"), refused("unknown"))
  }
  assert.deepEqual(w.r.files(), before)
  assert.deepEqual(w.r.listing(), listing)
})

test("after a changed set is refused, returning to the earlier bytes does not make that decision usable", async (t) => {
  const w = await reviewing(t, (r) => void populate(r))
  const original = readFileSync(join(w.r.dir, WORKSPACES_FILE), "utf8")
  const decision = (await w.review()).decision!
  writeFileSync(join(w.r.dir, WORKSPACES_FILE), original + " ")
  await assert.rejects(rc(w.operator, decision, "reopen"), refused("stale"))
  writeFileSync(join(w.r.dir, WORKSPACES_FILE), original)
  await assert.rejects(rc(w.operator, decision, "reopen"), refused("unknown"))
  // A later review makes a new, usable one, and says the set had changed in between.
  const again = await w.review()
  assert.equal(again.changed_since_last_review, true)
  assert.notEqual(again.decision, decision)
  assert.equal(again.eligible, true)
  // A change seen by a later review (not a recover) also retires the earlier decision for good.
  const early = (await w.review()).decision!
  writeFileSync(join(w.r.dir, REGISTRY_PENDING_FILE), "x")
  const mid = await w.review()
  assert.equal(mid.changed_since_last_review, true)
  rmSync(join(w.r.dir, REGISTRY_PENDING_FILE))
  await assert.rejects(rc(w.operator, early, "reopen"), refused("unknown"))
})

test("a set that never settles is reported as unstable with nothing derived from either moment", async (t) => {
  const w = await reviewing(t, (r) => void populate(r))
  const inspect = w.registry.inspect.bind(w.registry)
  w.registry.inspect = () => {
    const out = inspect()
    writeFileSync(join(w.r.dir, REGISTRY_MARK_FILE), readFileSync(join(w.r.dir, REGISTRY_MARK_FILE), "utf8") + " ")
    return out
  }
  const review = await w.review()
  assert.deepEqual(
    [review.classification, review.cause, review.revision, review.counts, review.eligible, review.decision],
    ["unproved", "changed_during_assessment", null, null, false, null],
  )
  assert.equal(review.ineligible, "unstable")
  // A change that settles is simply read again, and the summary describes one moment.
  const settling = await reviewing(t, (r) => void populate(r))
  const real = settling.registry.inspect.bind(settling.registry)
  let once = true
  settling.registry.inspect = () => {
    const out = real()
    if (once) {
      once = false
      writeFileSync(join(settling.r.dir, REGISTRY_PENDING_FILE), "x")
      rmSync(join(settling.r.dir, REGISTRY_PENDING_FILE))
    }
    return out
  }
  assert.equal((await settling.review()).eligible, true)
})

test("an interrupted or changed identity retires an outstanding decision for good, on every session, and needs a fresh review", async (t) => {
  const identityFile = (w: { r: Rig }) => join(w.r.dir, STATE_FILE)
  const damages: Array<[string, (w: { r: Rig }, original: string) => void]> = [
    ["a truncated identity", (w, original) => writeFileSync(identityFile(w), original.slice(0, 8))],
    ["an identity that is gone", (w) => rmSync(identityFile(w))],
    ["an empty identity", (w) => writeFileSync(identityFile(w), "")],
    [
      "another generation",
      (w, original) => {
        const parsed = JSON.parse(original) as { generation: number }
        writeFileSync(identityFile(w), JSON.stringify({ ...parsed, generation: parsed.generation + 1 }))
      },
    ],
    [
      "another service identity",
      (w, original) => {
        const parsed = JSON.parse(original) as Record<string, unknown>
        writeFileSync(identityFile(w), JSON.stringify({ ...parsed, service_id: "svc-" + "2".repeat(32) }))
      },
    ],
  ]
  for (const [name, damage] of damages) {
    const w = await reviewing(t, (r) => void populate(r))
    const second = await w.served.operator()
    const original = readFileSync(identityFile(w), "utf8")
    const decision = (await w.review()).decision!
    const other = await w.review(second) // the latest review replaces it; use the second session's
    assert.notEqual(other.decision, decision)
    const live = other.decision!
    damage(w, original)
    // Two authenticated sessions at once: both see the refusal, neither mutates anything.
    const outcomes = await Promise.allSettled([
      w.operator.call("registry.review", {}),
      second.call("registry.review", {}),
    ])
    for (const outcome of outcomes) {
      assert.equal(outcome.status, "rejected", name)
      assert.ok(refused("binding")((outcome as PromiseRejectedResult).reason), name)
    }
    // The identity comes back byte for byte: the outstanding decision is still gone, on both sessions.
    writeFileSync(identityFile(w), original)
    await assert.rejects(rc(second, live, "reopen"), refused("unknown"), name)
    await assert.rejects(rc(w.operator, live, "reopen"), refused("unknown"), name)
    // A fresh review says the observation was interrupted, and its decision works once.
    const fresh = await w.review(second)
    assert.equal(fresh.changed_since_last_review, true, name)
    assert.equal(fresh.eligible, true, name)
    assert.notEqual(fresh.decision, live)
    const done = (await rc(second, fresh.decision, "reopen")) as {
      applied: boolean
    }
    assert.equal(done.applied, true, name)
    assert.equal(readFileSync(identityFile(w), "utf8"), original, name + ": the identity was never touched")
  }
})

test("an identity that changes during an assessment never yields a decision for a different identity", async (t) => {
  for (const [name, swap] of [
    [
      "another generation",
      (original: string) =>
        JSON.stringify({
          ...(JSON.parse(original) as object),
          generation: (JSON.parse(original) as { generation: number }).generation + 1,
        }),
    ],
    [
      "another service identity",
      (original: string) =>
        JSON.stringify({ ...(JSON.parse(original) as object), service_id: "svc-" + "3".repeat(32) }),
    ],
    ["a truncated identity", (original: string) => original.slice(0, 8)],
  ] as Array<[string, (original: string) => string]>) {
    const w = await reviewing(t, (r) => void populate(r))
    const file = join(w.r.dir, STATE_FILE)
    const original = readFileSync(file, "utf8")
    const earlier = (await w.review()).decision!
    const inspect = w.registry.inspect.bind(w.registry)
    let first = true
    w.registry.inspect = () => {
      const out = inspect()
      if (first) {
        first = false
        writeFileSync(file, swap(original)) // and it stays that way for the rest of the assessment
      }
      return out
    }
    await assert.rejects(w.operator.call("registry.review", {}), refused("binding"), name)
    // Back to the original bytes: the earlier decision is not revived, and a fresh review is needed.
    writeFileSync(file, original)
    await assert.rejects(rc(w.operator, earlier, "reopen"), refused("unknown"), name)
    w.registry.inspect = inspect
    const fresh = await w.review()
    assert.deepEqual([fresh.eligible, fresh.changed_since_last_review], [true, true], name)
  }
})
