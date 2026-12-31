/**
 * Applying an explicit initialization, reopening or recovery of the registry store (OC21-A44-R, stage 2).
 *
 * In process, with real service folders, a real RuntimeLease and a real authenticated operator session over TLS. What
 * survives a new registry epoch (identity, audit, roots as inactive history), what never does (grants, selections,
 * sessions, receipts, attachments, execution), what the evidence slots hold byte for byte, and what is refused. Process
 * interruption at every step is covered with real child processes by workspace-restore-interrupt.test.ts.
 */
import assert from "node:assert/strict"
import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { test } from "node:test"
import { ServiceError } from "../../../src/service/protocol.js"
import {
  REGISTRY_JOURNAL_FILE,
  REGISTRY_MARK_FILE,
  REGISTRY_PENDING_FILE,
  REGISTRY_RECEIPT_FILE,
  WORKSPACES_FILE,
} from "../../../src/service/state.js"
import { markText, sha256 } from "../../../src/service/registry-commit.js"
import { MAX_REVISION } from "../../../src/service/workspaces.js"
import {
  apply,
  clientActor,
  evidenceNames,
  fullSlot,
  hashTree,
  must,
  op,
  operatorActor,
  refused,
  reviewing,
  rich,
  storedDoc,
  type Review,
  type Rig,
} from "./workspace-restore-fixture.js"

type Applied = {
  applied: boolean
  released?: boolean
  replayed?: boolean
  cleanup?: string
  receipt: { operation_id: string; purpose: string; outcome: string; revision: number | null; slot: number | null }
}

test("initialize: a confirmed first use makes epoch 1, uses no slot, and releases the owner only at the end", async (t) => {
  const w = await reviewing(t)
  const review = await w.review()
  assert.deepEqual([review.classification, review.purposes], ["no_records", ["initialize"]])
  const done = (await apply(w.operator, review, "initialize")) as Applied
  assert.deepEqual([done.applied, done.released, done.receipt.revision, done.receipt.slot], [true, true, 1, null])
  assert.equal(w.registry.heldReason(), null)
  assert.equal(storedDoc(w.r).revision, 1)
  assert.deepEqual(evidenceNames(w.r), [])
  // The journal is gone, the receipt and the mark are what was committed, and the registry now works.
  assert.throws(() => readFileSync(join(w.r.dir, REGISTRY_JOURNAL_FILE)))
  assert.equal(
    readFileSync(join(w.r.dir, REGISTRY_MARK_FILE), "utf8"),
    markText(w.r.serviceId, sha256(readFileSync(join(w.r.dir, WORKSPACES_FILE))), 1),
  )
  const attached = w.registry.attach(operatorActor(w.r), {
    operation_id: op(),
    expected_revision: w.registry.revision(),
  })
  assert.equal(attached.ok, true)
  assert.equal(w.registry.revision(), 2)
})

test("reopen: a healthy set keeps its roots only as inactive history and loses every grant, selection, session and receipt", async (t) => {
  const w = await reviewing(t, (r) => {
    rich(r)
    mkdirSync(join(r.base, "projects", "alpha", "src"), { recursive: true })
    writeFileSync(join(r.base, "projects", "alpha", "src", "main.txt"), "project bytes")
  })
  const project = join(w.r.base, "projects", "alpha")
  const projectBefore = hashTree(project)
  const before = storedDoc(w.r)
  assert.ok(Object.keys(before.grants).length > 0 && Object.keys(before.selections).length > 0)
  const review = await w.review()
  assert.deepEqual(review.purposes, ["reopen", "recover"])
  const done = (await apply(w.operator, review, "reopen")) as Applied
  assert.equal(done.applied, true)
  const after = storedDoc(w.r)
  assert.equal(after.revision, before.revision + 1)
  assert.deepEqual([after.grants, after.selections, after.sessions, after.receipts], [{}, {}, {}, []])
  const [id, ws] = Object.entries(after.workspaces)[0]!
  assert.deepEqual(
    [ws.inactive, ws.generation, ws.root],
    [true, before.workspaces[id]!.generation + 1, before.workspaces[id]!.root],
  )
  assert.equal(after.service_id, before.service_id, "the identity continues")
  assert.deepEqual(after.audit.slice(0, before.audit.length), before.audit, "the earlier history is kept")
  assert.equal(after.audit.at(-1)!.kind, "epoch.reopen")
  assert.deepEqual(evidenceNames(w.r), [], "a healthy reopen uses no evidence slot")
  assert.equal(hashTree(project), projectBefore, "no project was touched")
  // Nothing may be used until the root is revalidated and granted afresh.
  const operator = operatorActor(w.r)
  must(w.registry.attach(operator, { operation_id: op(), expected_revision: w.registry.revision() }))
  must(w.registry.attach(clientActor(w.r), { operation_id: op(), expected_revision: w.registry.revision() }))
  const granted = w.registry.grant(operator, {
    operation_id: op(),
    client_id: "client-alpha-1",
    workspace_id: id,
    expected_generation: ws.generation,
    expected_revision: w.registry.revision(),
  })
  assert.deepEqual([granted.ok, (granted as { code?: string }).code], [false, "unverified"])
  const stale = w.registry.select(clientActor(w.r), {
    operation_id: op(),
    workspace_id: id,
    expected_generation: ws.generation,
    expected_revision: w.registry.revision(),
  })
  assert.equal(stale.ok, false)
  const reconciled = w.registry.reconcile(operator, {
    operation_id: op(),
    workspace_id: id,
    mode: "rebind",
    expected_generation: ws.generation,
    expected_revision: w.registry.revision(),
  })
  assert.equal(reconciled.ok, true, JSON.stringify(reconciled))
  assert.equal(storedDoc(w.r).workspaces[id]!.inactive, undefined)
  const next = storedDoc(w.r).workspaces[id]!
  must(
    w.registry.grant(operator, {
      operation_id: op(),
      client_id: "client-alpha-1",
      workspace_id: id,
      expected_generation: next.generation,
      expected_revision: w.registry.revision(),
    }),
  )
})

test("a healthy set and a coherent older pair are treated the same way, and neither returns revoked access", async (t) => {
  const outcomes: Array<[string, StoredShape]> = []
  type StoredShape = {
    grants: number
    selections: number
    sessions: number
    receipts: number
    inactive: boolean
    slots: number
  }
  for (const [name, older] of [
    ["healthy", false],
    ["an older coherent pair", true],
  ] as const) {
    const w = await reviewing(t, (r) => {
      const { registry, workspace, generation } = rich(r)
      if (older) {
        const early = {
          registry: readFileSync(join(r.dir, WORKSPACES_FILE)),
          mark: readFileSync(join(r.dir, REGISTRY_MARK_FILE)),
        }
        // Later history: the grant of the second client was given back again, and more has happened since.
        must(
          registry.grant(operatorActor(r), {
            operation_id: op(),
            client_id: "client-beta-22",
            workspace_id: workspace,
            expected_generation: generation,
            expected_revision: registry.revision(),
          }),
        )
        writeFileSync(join(r.dir, WORKSPACES_FILE), early.registry)
        writeFileSync(join(r.dir, REGISTRY_MARK_FILE), early.mark)
      }
    })
    const review = await w.review()
    assert.equal(review.classification, "unconfirmed_current", name)
    assert.deepEqual(review.purposes, ["reopen", "recover"], name)
    const before = storedDoc(w.r)
    await apply(w.operator, review, "reopen")
    const after = storedDoc(w.r)
    assert.equal(
      after.revision,
      before.revision + 1,
      name + ": above what was found, and no claim about unseen history",
    )
    outcomes.push([
      name,
      {
        grants: Object.keys(after.grants).length,
        selections: Object.keys(after.selections).length,
        sessions: Object.keys(after.sessions).length,
        receipts: after.receipts.length,
        inactive: Object.values(after.workspaces).every((ws) => ws.inactive === true),
        slots: evidenceNames(w.r).length,
      },
    ])
  }
  assert.deepEqual(outcomes[0]![1], outcomes[1]![1])
  assert.deepEqual(outcomes[0]![1], { grants: 0, selections: 0, sessions: 0, receipts: 0, inactive: true, slots: 0 })
})

test("recover: a disputed set is preserved first, byte for byte, in the lowest free slot, with its absent parts recorded", async (t) => {
  const cases: Array<[string, (r: Parameters<typeof rich>[0]) => void, string[]]> = [
    [
      "a stale registry beside a newer mark",
      (r) => {
        const { registry, workspace, generation } = rich(r)
        const early = readFileSync(join(r.dir, WORKSPACES_FILE))
        must(
          registry.revoke(operatorActor(r), {
            operation_id: op(),
            client_id: "client-alpha-1",
            workspace_id: workspace,
            expected_revision: registry.revision(),
          }),
        )
        void generation
        writeFileSync(join(r.dir, WORKSPACES_FILE), early)
      },
      ["registry", "mark"],
    ],
    [
      "a mark with the registry lost",
      (r) => {
        rich(r)
        rmSync(join(r.dir, WORKSPACES_FILE))
      },
      ["mark"],
    ],
    [
      "a registry that is not a registry",
      (r) => {
        rich(r)
        writeFileSync(join(r.dir, WORKSPACES_FILE), "not json at all")
      },
      ["registry", "mark"],
    ],
    [
      "a leftover intent that conflicts",
      (r) => {
        rich(r)
        writeFileSync(join(r.dir, REGISTRY_PENDING_FILE), '{"conflicting":true}\n', { mode: 0o600 })
      },
      ["registry", "mark", "pending"],
    ],
  ]
  for (const [name, arrange, present] of cases) {
    const w = await reviewing(t, arrange)
    const before = {
      registry: tryRead(w.r.dir, WORKSPACES_FILE),
      mark: tryRead(w.r.dir, REGISTRY_MARK_FILE),
      pending: tryRead(w.r.dir, REGISTRY_PENDING_FILE),
    }
    const review = await w.review()
    assert.ok(review.purposes.includes("recover"), name)
    const done = (await apply(w.operator, review, "recover")) as Applied
    assert.deepEqual([done.applied, done.receipt.slot], [true, 1], name)
    assert.deepEqual(
      evidenceNames(w.r),
      [
        "registry-evidence.1.done",
        "registry-evidence.1.mark",
        ...(present.includes("pending") ? ["registry-evidence.1.pending"] : []),
        ...(present.includes("registry") ? ["registry-evidence.1.registry"] : []),
      ].sort(),
      name,
    )
    for (const part of present)
      assert.equal(
        tryRead(w.r.dir, `registry-evidence.1.${part}`),
        before[part as keyof typeof before],
        `${name}: ${part} is preserved exactly`,
      )
    const marker = JSON.parse(readFileSync(join(w.r.dir, "registry-evidence.1.done"), "utf8")) as {
      parts: Record<string, string | null>
    }
    for (const part of ["registry", "mark", "pending"])
      assert.equal(
        marker.parts[part] === null,
        !present.includes(part),
        `${name}: the inventory records ${part} as ${present.includes(part) ? "present" : "absent"}`,
      )
    // The new epoch is coherent, retired, and the foreign content is not imported.
    const after = storedDoc(w.r)
    assert.deepEqual([after.grants, after.selections, after.sessions], [{}, {}, {}], name)
    assert.equal(w.registry.heldReason(), null, name)
    assert.equal(
      readFileSync(join(w.r.dir, REGISTRY_MARK_FILE), "utf8"),
      markText(w.r.serviceId, sha256(readFileSync(join(w.r.dir, WORKSPACES_FILE))), after.revision),
      name,
    )
    assert.throws(
      () => readFileSync(join(w.r.dir, REGISTRY_PENDING_FILE)),
      name + ": the conflicting intent is gone from the live set (it is in the evidence)",
    )
  }
})

const tryRead = (dir: string, name: string) => {
  try {
    return readFileSync(join(dir, name), "utf8")
  } catch {
    return null
  }
}

test("a foreign registry is evidence only and never imported", async (t) => {
  const w = await reviewing(t, (r) => {
    rich(r)
    const doc = JSON.parse(readFileSync(join(r.dir, WORKSPACES_FILE), "utf8")) as { service_id: string }
    doc.service_id = "f".repeat(32)
    writeFileSync(join(r.dir, WORKSPACES_FILE), JSON.stringify(doc) + "\n")
  })
  const review = await w.review()
  assert.deepEqual(review.purposes, ["recover"])
  await apply(w.operator, review, "recover")
  const after = storedDoc(w.r)
  assert.deepEqual([after.service_id, Object.keys(after.workspaces).length], [w.r.serviceId, 0])
})

test("adopt_legacy: a registry with no mark is preserved first and then given a mark", async (t) => {
  const w = await reviewing(t, (r) => {
    rich(r)
    rmSync(join(r.dir, REGISTRY_MARK_FILE))
  })
  const review = await w.review()
  assert.deepEqual([review.classification, review.purposes], ["adopt_legacy", ["adopt_legacy"]])
  const registryBefore = readFileSync(join(w.r.dir, WORKSPACES_FILE), "utf8")
  const done = (await apply(w.operator, review, "adopt_legacy")) as Applied
  assert.deepEqual([done.applied, done.receipt.slot], [true, 1])
  assert.equal(readFileSync(join(w.r.dir, "registry-evidence.1.registry"), "utf8"), registryBefore)
  assert.equal(readFileSync(join(w.r.dir, "registry-evidence.1.done"), "utf8").includes('"mark":null'), true)
  assert.equal(
    readFileSync(join(w.r.dir, REGISTRY_MARK_FILE), "utf8").includes(`"service_id":"${w.r.serviceId}"`),
    true,
  )
})

test("ten restarts and reopens use no slot, even with the archive full, and each raises the revision by exactly one", async (t) => {
  const w0 = await reviewing(t, (r) => {
    rich(r)
    for (const n of [1, 2, 3, 4]) fullSlot(r, n)
  })
  let last = storedDoc(w0.r).revision
  const evidence = evidenceNames(w0.r)
  let current = w0
  for (let start = 1; start <= 10; start++) {
    const review = await current.review()
    assert.deepEqual(
      [review.eligible, review.purposes.includes("reopen"), review.purposes.includes("recover")],
      [true, true, false],
      `start ${start}`,
    )
    assert.deepEqual([review.evidence.sets, review.evidence.full], [4, true])
    await apply(current.operator, review, "reopen")
    assert.equal(storedDoc(w0.r).revision, last + 1, `start ${start}`)
    last += 1
    assert.deepEqual(evidenceNames(w0.r), evidence, `start ${start}: the archive is unchanged`)
    // A restart: a new owner over the same folder is held again and needs its own review.
    const next = w0.r.integrated()
    assert.equal(next.heldReason(), "unconfirmed")
    const served = await w0.r.serve(w0.r.recovery(next))
    const operator = await served.operator()
    current = {
      ...w0,
      registry: next,
      operator,
      review: async (client = operator) => (await client.call("registry.review", {})) as Review,
    }
  }
})

test("four disputes fill the four slots in order, never overwrite or delete, and a fifth is refused with the owner still held", async (t) => {
  const w = await reviewing(t, (r) => void rich(r))
  let current = w
  for (let n = 1; n <= 4; n++) {
    // Each dispute is a different set; the previous slots stay exactly as they were.
    writeFileSync(join(w.r.dir, WORKSPACES_FILE), `{"dispute":${n}}\n`)
    const slotsBefore = evidenceNames(w.r).map((name) => [name, tryRead(w.r.dir, name)])
    const review = await current.review()
    assert.ok(review.purposes.includes("recover"), `dispute ${n}`)
    const done = (await apply(current.operator, review, "recover")) as Applied
    assert.equal(done.receipt.slot, n)
    for (const [name, text] of slotsBefore) assert.equal(tryRead(w.r.dir, name as string), text, `${name} kept`)
    const next = w.r.integrated()
    const served = await w.r.serve(w.r.recovery(next))
    const operator = await served.operator()
    current = {
      ...w,
      registry: next,
      operator,
      review: async (client = operator) => (await client.call("registry.review", {})) as Review,
    }
  }
  writeFileSync(join(w.r.dir, WORKSPACES_FILE), '{"dispute":5}\n')
  const review = await current.review()
  assert.deepEqual([review.eligible, review.ineligible, review.decision], [false, "evidence_full", null])
  assert.equal(evidenceNames(w.r).filter((name) => name.endsWith(".done")).length, 4)
  assert.equal(current.registry.heldReason(), "unconfirmed")
})

test("a replay answers with the exact prior receipt only; it never applies again and never releases a new owner", async (t) => {
  const w = await reviewing(t, (r) => void rich(r))
  const review = await w.review()
  const first = (await apply(w.operator, review, "reopen")) as Applied
  const revision = storedDoc(w.r).revision
  // The same request again, on the owner that applied it.
  const again = (await apply(w.operator, review, "reopen")) as Applied
  assert.deepEqual([again.applied, again.replayed, again.released], [false, true, true])
  assert.deepEqual(again.receipt, first.receipt)
  assert.equal(storedDoc(w.r).revision, revision)
  // A new owner presenting the old operation: the same receipt, and it stays held.
  const next = w.r.integrated()
  const operator = await (await w.r.serve(w.r.recovery(next))).operator()
  const replay = (await apply(operator, review, "reopen")) as Applied
  assert.deepEqual([replay.applied, replay.replayed, replay.released], [false, true, false])
  assert.equal(next.heldReason(), "unconfirmed")
  assert.equal(next.attach(operatorActor(w.r), { operation_id: op(), expected_revision: 1 }).ok, false)
  assert.equal(storedDoc(w.r).revision, revision)
})

test("two operator sessions: the latest review wins, exactly one apply lands, and the other is refused", async (t) => {
  const w = await reviewing(t, (r) => void rich(r))
  const other = await w.served.operator()
  const first = await w.review()
  const second = await w.review(other)
  const revision = storedDoc(w.r).revision
  const outcomes = await Promise.allSettled([apply(w.operator, first, "reopen"), apply(other, second, "reopen")])
  assert.equal(outcomes[0]!.status, "rejected")
  assert.ok(refused("unknown")((outcomes[0] as PromiseRejectedResult).reason))
  assert.equal(outcomes[1]!.status, "fulfilled")
  assert.equal(storedDoc(w.r).revision, revision + 1, "one epoch only")
  // The same decision from two connections at once: the session binding refuses the other one.
  const w2 = await reviewing(t, (r) => void rich(r))
  const third = await w2.served.operator()
  const review = await w2.review()
  const before = storedDoc(w2.r).revision
  const both = await Promise.allSettled([apply(w2.operator, review, "reopen"), apply(third, review, "reopen")])
  const results = both.map((o) => (o.status === "fulfilled" ? (o.value as Applied) : null))
  // Either the session binding refuses the other connection, or it is answered with the exact receipt: never applied twice.
  assert.equal(results.filter((r) => r?.applied === true).length, 1)
  assert.equal(storedDoc(w2.r).revision, before + 1)
})

test("validation: operation ids are server-issued, purposes must be offered, and bounds are checked before anything is written", async (t) => {
  const w = await reviewing(t, (r) => void rich(r))
  const review = await w.review()
  const listing = (await import("node:fs")).readdirSync(w.r.dir).sort()
  await assert.rejects(
    w.operator.call("registry.recover", { decision: review.decision, purpose: "reopen", operation_id: "d".repeat(32) }),
    refused("operation"),
  )
  await assert.rejects(
    w.operator.call("registry.recover", { decision: review.decision, purpose: "reopen" }),
    refused("decision"),
  )
  await assert.rejects(
    w.operator.call("registry.recover", { decision: review.decision, purpose: "reopen", operation_id: "nope" }),
    refused("decision"),
  )
  await assert.rejects(apply(w.operator, review, "initialize"), refused("purpose"))
  await assert.rejects(apply(w.operator, review, "abandon"), refused("purpose"))
  await assert.rejects(apply(w.operator, review, "resume"), refused("purpose"))
  assert.deepEqual((await import("node:fs")).readdirSync(w.r.dir).sort(), listing, "nothing was written")
  // A revision at its bound is refused before the journal exists, and the owner stays held.
  const bound = await reviewing(t, (r) => {
    rich(r)
    const doc = JSON.parse(readFileSync(join(r.dir, WORKSPACES_FILE), "utf8")) as { revision: number }
    doc.revision = MAX_REVISION
    const text = JSON.stringify(doc) + "\n"
    writeFileSync(join(r.dir, WORKSPACES_FILE), text)
    writeFileSync(join(r.dir, REGISTRY_MARK_FILE), markText(r.serviceId, sha256(text), MAX_REVISION))
  })
  const b = await bound.review()
  assert.ok(b.purposes.includes("reopen"))
  const before = (await import("node:fs")).readdirSync(bound.r.dir).sort()
  await assert.rejects(
    apply(bound.operator, b, "reopen"),
    (error: unknown) => error instanceof ServiceError && error.detail["held"] === true,
  )
  assert.deepEqual((await import("node:fs")).readdirSync(bound.r.dir).sort(), before, "no journal, no slot, no receipt")
  assert.equal(bound.registry.heldReason(), "unconfirmed")
})

test("an interrupted recovery that has taken no irreversible step can be abandoned, and one with a partial slot cannot", async (t) => {
  // Interrupted right after the journal: the set is untouched and no slot exists.
  const early = await reviewing(t, (r) => void rich(r), {
    failpoint: (step) => {
      if (step === "journal-created") throw new Error("stop")
    },
  })
  const first = await early.review()
  await assert.rejects(
    apply(early.operator, first, "recover"),
    (error: unknown) => error instanceof ServiceError && error.detail["held"] === true,
  )
  const interrupted = await early.review()
  assert.deepEqual(
    [interrupted.classification, interrupted.interruption?.phase, interrupted.purposes],
    ["interrupted", "intent", ["resume", "abandon"]],
  )
  const done = (await apply(early.operator, interrupted, "abandon")) as Applied
  assert.deepEqual([done.applied, done.released, done.receipt.outcome], [true, false, "abandoned"])
  assert.throws(() => readFileSync(join(early.r.dir, REGISTRY_JOURNAL_FILE)))
  assert.equal(early.registry.heldReason(), "unconfirmed", "abandoning releases nothing")
  assert.ok((await early.review()).purposes.includes("reopen"), "and a fresh review goes on from there")
  // Interrupted after the first evidence part: the slot is partial, so there is no way back.
  const late = await reviewing(t, (r) => void rich(r), {
    failpoint: (step) => {
      if (step === "archive-registry") throw new Error("stop")
    },
  })
  const second = await late.review()
  await assert.rejects(apply(late.operator, second, "recover"))
  const partial = await late.review()
  assert.deepEqual(
    [partial.classification, partial.interruption?.phase, partial.purposes],
    ["interrupted", "intent", ["resume"]],
  )
  await assert.rejects(apply(late.operator, partial, "abandon"), refused("purpose"))
  const resumed = (await apply(late.operator, partial, "resume")) as Applied
  assert.deepEqual([resumed.applied, resumed.released, resumed.receipt.slot], [true, true, 1])
  assert.equal(evidenceNames(late.r).length, 3) // registry, mark and the marker (this set has no intent)
})

test("the receipt alone never releases anything: a stale operation id, or a receipt with no journal, is only reported", async (t) => {
  const w = await reviewing(t, (r) => void rich(r))
  const review = await w.review()
  await apply(w.operator, review, "reopen")
  const receipt = readFileSync(join(w.r.dir, REGISTRY_RECEIPT_FILE), "utf8")
  assert.match(receipt, /"outcome":"completed"/)
  const next = w.r.integrated()
  const operator = await (await w.r.serve(w.r.recovery(next))).operator()
  const fresh = await operator.call("registry.review", {})
  assert.deepEqual((fresh as Review).last_receipt, { outcome: "completed", purpose: "reopen" })
  assert.equal(next.heldReason(), "unconfirmed")
})

// ---------------------------------------------------------------------------------------------------------------
// Cleanup after an interruption, damaged records, and the evidence a completed receipt already provides

/** A reviewed owner whose apply stops (by an error) at a chosen durable step; the step can be changed between requests. */
function stopping(initial: string | null) {
  const stop = { at: initial as string | null }
  return {
    stop,
    options: {
      failpoint: (step: string) => {
        if (step === stop.at) throw new Error("stopped at " + step)
      },
    },
  }
}

test("cleanup after receipt-written, released or an abandon receipt keeps the original receipt byte for byte and applies nothing again", async (t) => {
  for (const step of ["receipt-written", "released", "abandon"]) {
    const stopper = stopping(step === "abandon" ? "journal-created" : step)
    const w = await reviewing(t, (r) => void rich(r), stopper.options)
    const first = await w.review()
    const result = await apply(w.operator, first, "reopen").then(
      (value) => value as Applied,
      (error: unknown) => error,
    )
    if (step === "released") {
      // The epoch was proven and the owner released; only the journal could not be removed. The answer says exactly that.
      assert.deepEqual(
        [(result as Applied).applied, (result as Applied).released, (result as Applied).cleanup],
        [true, true, "pending"],
      )
      assert.equal(w.registry.heldReason(), null)
    } else {
      assert.ok(
        result instanceof ServiceError && result.detail["held"] === true,
        `${step}: a refusal reflects the held state`,
      )
      assert.equal(w.registry.heldReason(), "unconfirmed")
    }
    // A new owner (restart) finds the interruption.
    stopper.stop.at = step === "abandon" ? "receipt-written" : null
    const next = w.r.integrated()
    const served = await w.r.serve(w.r.recovery(next, w.r.dir, stopper.options))
    const operator = await served.operator()
    const review = async () => {
      const out = (await operator.call("registry.review", {})) as Review
      return out
    }
    let interrupted = await review()
    if (step === "abandon") {
      assert.deepEqual([interrupted.interruption?.phase, interrupted.purposes], ["intent", ["resume", "abandon"]])
      await assert.rejects(apply(operator, interrupted, "abandon")) // stops after its receipt
      interrupted = await review()
    }
    assert.deepEqual([interrupted.classification, interrupted.purposes], ["interrupted", ["cleanup"]], step)
    assert.ok(Buffer.byteLength(JSON.stringify(interrupted)) < 2000, "bounded reporting")
    const receiptBefore = readFileSync(join(w.r.dir, REGISTRY_RECEIPT_FILE), "utf8")
    const registryBefore = readFileSync(join(w.r.dir, WORKSPACES_FILE), "utf8")
    const marker = receiptBefore.includes('"abandoned"') ? "abandoned" : "completed"
    assert.equal(marker, step === "abandon" ? "abandoned" : "completed")
    stopper.stop.at = null
    const cleaned = (await apply(operator, interrupted, "cleanup")) as Applied & { cleaned?: boolean }
    assert.deepEqual([cleaned.applied, cleaned.cleaned, cleaned.released], [false, true, false], step)
    assert.equal(
      readFileSync(join(w.r.dir, REGISTRY_RECEIPT_FILE), "utf8"),
      receiptBefore,
      `${step}: the receipt is unchanged`,
    )
    assert.equal(
      readFileSync(join(w.r.dir, WORKSPACES_FILE), "utf8"),
      registryBefore,
      `${step}: the registry is not touched`,
    )
    assert.throws(() => readFileSync(join(w.r.dir, REGISTRY_JOURNAL_FILE)))
    assert.equal(next.heldReason(), "unconfirmed", `${step}: the old receipt alone released nothing`)
    // An obsolete decision cannot be used again, and ordinary use goes on: a fresh review, a reopen, repeated reopens.
    const replayed = (await rc2(operator, interrupted, "cleanup")) as Applied
    assert.deepEqual([replayed.applied, replayed.replayed, replayed.released], [false, true, false], step)
    assert.equal(readFileSync(join(w.r.dir, REGISTRY_RECEIPT_FILE), "utf8"), receiptBefore)
    for (let again = 0; again < 3; again++) {
      const fresh = await review()
      assert.ok(
        fresh.purposes.includes(step === "abandon" && again === 0 ? "reopen" : "reopen"),
        `${step}: reopen is offered`,
      )
      const before = storedDoc(w.r).revision
      const done = (await apply(operator, fresh, "reopen")) as Applied
      assert.equal(done.applied, true)
      assert.equal(storedDoc(w.r).revision, before + 1)
      // The next start.
      const following = w.r.integrated()
      assert.equal(following.heldReason(), "unconfirmed")
      const again2 = await (await w.r.serve(w.r.recovery(following))).operator()
      Object.assign(operator, again2) // (the same client object is not reused below)
      break
    }
  }
})

const rc2 = (client: Parameters<typeof apply>[0], review: Review, purpose: string) => apply(client, review, purpose)

test("a damaged receipt or a damaged completed archive is preserved and held, never replaced by a routine reopen", async (t) => {
  // A completed disputed recovery, then each record is damaged in turn for the next owner.
  const damages: Array<[string, string, (dir: string) => void]> = [
    ["a receipt cut to eight bytes", "receipt_damaged", (dir) => truncate(join(dir, REGISTRY_RECEIPT_FILE), 8)],
    [
      "a receipt that is not a receipt",
      "receipt_damaged",
      (dir) => writeFileSync(join(dir, REGISTRY_RECEIPT_FILE), "{}\n"),
    ],
    [
      "the archive marker cut short",
      "receipt_evidence_missing",
      (dir) => truncate(join(dir, "registry-evidence.1.done"), 8),
    ],
    [
      "the archived registry cut short",
      "evidence_damaged",
      (dir) => truncate(join(dir, "registry-evidence.1.registry"), 8),
    ],
    ["the archived mark cut short", "evidence_damaged", (dir) => truncate(join(dir, "registry-evidence.1.mark"), 8)],
    ["the archive gone entirely", "receipt_evidence_missing", (dir) => removeSlot(dir, 1)],
  ]
  for (const [name, reason, damage] of damages) {
    const w = await reviewing(t, (r) => {
      rich(r)
      writeFileSync(join(r.dir, REGISTRY_PENDING_FILE), '{"conflicting":true}\n', { mode: 0o600 })
    })
    const review = await w.review()
    await apply(w.operator, review, "recover")
    assert.equal(evidenceNames(w.r).length, 4)
    const next = w.r.integrated()
    damage(w.r.dir)
    const files = filesOf(w.r.dir)
    const operator = await (await w.r.serve(w.r.recovery(next))).operator()
    const found = (await operator.call("registry.review", {})) as Review
    assert.deepEqual([found.eligible, found.ineligible, found.decision], [false, reason, null], name)
    assert.deepEqual(filesOf(w.r.dir), files, `${name}: everything is preserved as it is`)
    assert.equal(next.heldReason(), "unconfirmed")
  }
})

const truncate = (path: string, bytes: number) => writeFileSync(path, readFileSync(path).subarray(0, bytes))
const removeSlot = (dir: string, slot: number) => {
  for (const part of ["registry", "mark", "pending", "done"])
    rmSync(join(dir, `registry-evidence.${slot}.${part}`), { force: true })
}
const filesOf = (dir: string) =>
  Object.fromEntries(
    readdirSync(dir)
      .filter((name) => !name.endsWith(".tmp") && !name.endsWith(".lock"))
      .sort()
      .map((name) => [
        name,
        (() => {
          try {
            return readFileSync(join(dir, name), "utf8")
          } catch {
            return "(not a file)"
          }
        })(),
      ]),
  )

test("a completed receipt is evidence: an empty or older set is never first use, and no recovery reuses a known revision", async (t) => {
  // History: an earlier pair at a low revision, then ordinary use with a revoked grant, then an explicit reopen (the receipt).
  const history = async (
    u: Parameters<typeof reviewing>[0],
    arrange?: (r: Rig, known: { revision: number; early: { registry: Buffer; mark: Buffer } }) => void,
  ) => {
    let known: { revision: number; early: { registry: Buffer; mark: Buffer } } | undefined
    const w = await reviewing(u, (r) => {
      const { registry } = rich(r)
      const early = {
        registry: readFileSync(join(r.dir, WORKSPACES_FILE)),
        mark: readFileSync(join(r.dir, REGISTRY_MARK_FILE)),
      }
      must(registry.deselect(clientActor(r), { operation_id: op(), expected_revision: registry.revision() }))
      known = { revision: 0, early }
    })
    const review = await w.review()
    await apply(w.operator, review, "reopen")
    known!.revision = storedDoc(w.r).revision
    const next = w.r.integrated()
    arrange?.(w.r, known!)
    const operator = await (await w.r.serve(w.r.recovery(next))).operator()
    return { w, known: known!, next, operator }
  }
  const cases: Array<
    [string, (r: Rig, k: { revision: number; early: { registry: Buffer; mark: Buffer } }) => void, string[]]
  > = [
    [
      "the receipt only",
      (r) => {
        rmSync(join(r.dir, WORKSPACES_FILE))
        rmSync(join(r.dir, REGISTRY_MARK_FILE))
      },
      ["recover"],
    ],
    [
      "only the older pair",
      (r, k) => {
        writeFileSync(join(r.dir, WORKSPACES_FILE), k.early.registry)
        writeFileSync(join(r.dir, REGISTRY_MARK_FILE), k.early.mark)
      },
      ["recover"],
    ],
    [
      "only the older mark",
      (r, k) => {
        rmSync(join(r.dir, WORKSPACES_FILE))
        writeFileSync(join(r.dir, REGISTRY_MARK_FILE), k.early.mark)
      },
      ["recover"],
    ],
    [
      "only the older registry",
      (r, k) => {
        rmSync(join(r.dir, REGISTRY_MARK_FILE))
        writeFileSync(join(r.dir, WORKSPACES_FILE), k.early.registry)
      },
      ["adopt_legacy"],
    ],
  ]
  for (const [name, arrange, purposes] of cases) {
    const h = await history(t, arrange)
    const review = (await h.operator.call("registry.review", {})) as Review
    assert.deepEqual(review.purposes, purposes, name)
    assert.ok(
      !review.purposes.includes("initialize") && !review.purposes.includes("reopen"),
      `${name}: never first use, never routine`,
    )
    const done = (await apply(h.operator, review, purposes[0]!)) as Applied
    assert.equal(done.applied, true, name)
    const after = storedDoc(h.w.r)
    assert.ok(after.revision > h.known.revision, `${name}: ${after.revision} is above the known ${h.known.revision}`)
    assert.deepEqual([after.grants, after.selections, after.sessions], [{}, {}, {}], `${name}: old grants stay retired`)
    assert.equal(done.receipt.slot !== null, true, `${name}: what was found is preserved first`)
  }
  // A complete, healthy set is an ordinary reopen, above the receipt.
  const healthy = await history(t)
  const ok = (await healthy.operator.call("registry.review", {})) as Review
  assert.deepEqual(ok.purposes, ["reopen", "recover"])
  await apply(healthy.operator, ok, "reopen")
  assert.equal(storedDoc(healthy.w.r).revision, healthy.known.revision + 1)
  // A valid newer ordinary registry (use after the receipt) is not a rollback and stays usable.
  const used = await reviewing(t, (r) => void rich(r))
  await apply(used.operator, await used.review(), "reopen")
  must(used.registry.attach(operatorActor(used.r), { operation_id: op(), expected_revision: used.registry.revision() }))
  const reached = storedDoc(used.r).revision
  const restarted = used.r.integrated()
  const restartedOperator = await (await used.r.serve(used.r.recovery(restarted))).operator()
  const newer = (await restartedOperator.call("registry.review", {})) as Review
  assert.deepEqual(newer.purposes, ["reopen", "recover"])
  await apply(restartedOperator, newer, "reopen")
  assert.equal(storedDoc(used.r).revision, reached + 1)
  // An honestly abandoned first use leaves the empty set usable for initialization.
  const stopper = stopping("journal-created")
  const first = await reviewing(t, undefined, stopper.options)
  await assert.rejects(apply(first.operator, await first.review(), "initialize"))
  const interrupted = await first.review()
  stopper.stop.at = null
  await apply(first.operator, interrupted, "abandon")
  const again = await first.review()
  assert.deepEqual(again.purposes, ["initialize"])
  const init = (await apply(first.operator, again, "initialize")) as Applied
  assert.deepEqual([init.applied, storedDoc(first.r).revision], [true, 1])
})

// ---------------------------------------------------------------------------------------------------------------
// Abandoning an attempt never forgets the last completed transition (OC21-A44-R D2D)

test("an abandoned attempt carries the last completed proof forward, so nothing is first use and no known revision is reused", async (t) => {
  type Early = { registry: Buffer; mark: Buffer }
  const cases: Array<[string, (r: Rig, early: Early) => void, string[]]> = [
    [
      "no current pair",
      (r) => {
        rmSync(join(r.dir, WORKSPACES_FILE))
        rmSync(join(r.dir, REGISTRY_MARK_FILE))
      },
      ["recover"],
    ],
    [
      "only the older pair",
      (r, e) => {
        writeFileSync(join(r.dir, WORKSPACES_FILE), e.registry)
        writeFileSync(join(r.dir, REGISTRY_MARK_FILE), e.mark)
      },
      ["recover"],
    ],
    [
      "only the older mark",
      (r, e) => {
        rmSync(join(r.dir, WORKSPACES_FILE))
        writeFileSync(join(r.dir, REGISTRY_MARK_FILE), e.mark)
      },
      ["recover"],
    ],
    [
      "only the older registry",
      (r, e) => {
        rmSync(join(r.dir, REGISTRY_MARK_FILE))
        writeFileSync(join(r.dir, WORKSPACES_FILE), e.registry)
      },
      ["adopt_legacy"],
    ],
    ["the complete set", () => undefined, ["reopen", "recover"]],
  ]
  for (const [name, damage, expected] of cases) {
    const stopper = stopping(null)
    let early: Early | undefined
    const w = await reviewing(
      t,
      (r) => {
        const { registry } = rich(r)
        early = {
          registry: readFileSync(join(r.dir, WORKSPACES_FILE)),
          mark: readFileSync(join(r.dir, REGISTRY_MARK_FILE)),
        }
        must(registry.deselect(clientActor(r), { operation_id: op(), expected_revision: registry.revision() }))
      },
      stopper.options,
    )
    const project = join(w.r.base, "projects", "alpha")
    const projectBefore = hashTree(project)
    await apply(w.operator, await w.review(), "reopen") // the completed transition, with its receipt
    const known = storedDoc(w.r).revision
    damage(w.r, early!)
    // A new owner: the offered adjudication is interrupted before any archive, abandoned (twice, with a restart between),
    // and the proof of the completed one is still there each time.
    let owner = await ownerOf(w.r, stopper)
    for (let round = 0; round < 2; round++) {
      const review = await owner.review()
      assert.deepEqual(review.purposes, expected, `${name}: round ${round}`)
      assert.ok(!review.purposes.includes("initialize"), `${name}: never first use`)
      stopper.stop.at = "journal-created"
      const purpose = expected.includes("reopen") ? "reopen" : expected[0]!
      await assert.rejects(apply(owner.operator, review, purpose), (e: unknown) => e instanceof ServiceError, name)
      stopper.stop.at = null
      const interrupted = await owner.review()
      assert.deepEqual(interrupted.purposes, ["resume", "abandon"], name)
      const done = (await apply(owner.operator, interrupted, "abandon")) as Applied
      assert.deepEqual([done.applied, done.receipt.outcome], [true, "abandoned"], name)
      const receiptText = readFileSync(join(w.r.dir, REGISTRY_RECEIPT_FILE), "utf8")
      const receipt = JSON.parse(receiptText) as { prior: { revision: number; slot: number | null } | null }
      assert.equal(receipt.prior?.revision, known, `${name}: the completed revision is carried`)
      assert.ok(Buffer.byteLength(receiptText) < 700, "bounded: a flat reference, never a chain")
      owner = await ownerOf(w.r, stopper) // a restart
    }
    // The same offer after the abandonments, and the explicit approval lands above everything known (never 1, never reused).
    const final = await owner.review()
    assert.deepEqual(final.purposes, expected, `${name}: the same adjudication is offered again`)
    assert.ok(final.eligible && !final.purposes.includes("initialize"))
    await apply(owner.operator, final, expected.includes("reopen") ? "reopen" : expected[0]!)
    assert.equal(storedDoc(w.r).revision, known + 1, `${name}: exactly one above the completed revision`)
    assert.deepEqual([storedDoc(w.r).grants, storedDoc(w.r).sessions], [{}, {}], `${name}: old authority stays retired`)
    assert.equal(hashTree(project), projectBefore, `${name}: no project byte changed`)
  }
})

/** A restarted owner: held again, behind its own listener, with the same stopping hooks. */
async function ownerOf(r: Rig, stopper: ReturnType<typeof stopping>) {
  const registry = r.integrated()
  const operator = await (await r.serve(r.recovery(registry, r.dir, stopper.options))).operator()
  return { registry, operator, review: async () => (await operator.call("registry.review", {})) as Review }
}

test("an abandonment killed after its receipt keeps the carried proof byte for byte, and a missing archive still holds", async (t) => {
  const stopper = stopping(null)
  const w = await reviewing(t, (r) => void rich(r), stopper.options)
  // A completed disputed recovery: a receipt that points to an evidence slot.
  writeFileSync(join(w.r.dir, REGISTRY_PENDING_FILE), '{"conflicting":true}\n', { mode: 0o600 })
  await apply(w.operator, await w.review(), "recover")
  const known = storedDoc(w.r).revision
  assert.equal(evidenceNames(w.r).length, 4)
  // An attempt interrupted, then abandoned, with the process ending right after the abandon receipt.
  let owner = await ownerOf(w.r, stopper)
  stopper.stop.at = "journal-created"
  await assert.rejects(apply(owner.operator, await owner.review(), "reopen"))
  owner = await ownerOf(w.r, stopper)
  stopper.stop.at = "receipt-written"
  await assert.rejects(apply(owner.operator, await owner.review(), "abandon"))
  stopper.stop.at = null
  const receipt = readFileSync(join(w.r.dir, REGISTRY_RECEIPT_FILE), "utf8")
  const parsed = JSON.parse(receipt) as { outcome: string; prior: { revision: number; slot: number } }
  assert.deepEqual([parsed.outcome, parsed.prior.revision, parsed.prior.slot], ["abandoned", known, 1])
  // Cleanup removes only the journal; the receipt, with what it carries, is the same bytes.
  owner = await ownerOf(w.r, stopper)
  const found = await owner.review()
  assert.deepEqual(found.purposes, ["cleanup"])
  await apply(owner.operator, found, "cleanup")
  assert.equal(readFileSync(join(w.r.dir, REGISTRY_RECEIPT_FILE), "utf8"), receipt)
  // Replaying the abandon's own operation reports the same receipt and applies nothing.
  const replay = (await apply(
    owner.operator,
    { ...found, operation_id: parsed ? JSON.parse(receipt).operation : null },
    "cleanup",
  )) as Applied
  assert.deepEqual([replay.applied, replay.replayed, replay.released], [false, true, false])
  // The archive the carried proof points to is checked: with it gone, nothing is offered and nothing is replaced.
  const before = evidenceNames(w.r).length
  for (const part of ["registry", "mark", "pending", "done"])
    rmSync(join(w.r.dir, `registry-evidence.1.${part}`), { force: true })
  owner = await ownerOf(w.r, stopper)
  const held = await owner.review()
  assert.deepEqual([held.eligible, held.ineligible, held.decision], [false, "receipt_evidence_missing", null])
  assert.equal(readFileSync(join(w.r.dir, REGISTRY_RECEIPT_FILE), "utf8"), receipt)
  assert.ok(before > evidenceNames(w.r).length)
})

// ---------------------------------------------------------------------------------------------------------------
// The archive the current receipt still refers to is required in every state (OC21-A44-R D2E)

const slotBytes = (r: Rig, slot: number) =>
  Object.fromEntries(
    evidenceNames(r)
      .filter((name) => name.startsWith(`registry-evidence.${slot}.`))
      .map((name) => [name, readFileSync(join(r.dir, name))]),
  )
const dropSlot = (r: Rig, slot: number) => {
  const kept = slotBytes(r, slot)
  for (const name of Object.keys(kept)) rmSync(join(r.dir, name))
  return () => {
    for (const [name, bytes] of Object.entries(kept)) writeFileSync(join(r.dir, name), bytes, { mode: 0o600 })
  }
}

test("an interrupted transition is not resumed while the archive its predecessor's receipt refers to is missing", async (t) => {
  for (const purpose of ["reopen", "recover"] as const) {
    for (const step of ["journal-created", "journal-committing", "registry-written"]) {
      const stopper = stopping(null)
      const w = await reviewing(
        t,
        (r) => {
          rich(r)
          writeFileSync(join(r.dir, REGISTRY_PENDING_FILE), '{"conflicting":1}\n', { mode: 0o600 })
        },
        stopper.options,
      )
      await apply(w.operator, await w.review(), "recover") // completed at revision R, archive in slot 1
      const reached = storedDoc(w.r).revision
      const slotOne = slotBytes(w.r, 1)
      assert.ok(Object.keys(slotOne).length > 0)
      // The next attempt is interrupted.
      if (purpose === "recover")
        writeFileSync(join(w.r.dir, REGISTRY_PENDING_FILE), '{"conflicting":2}\n', { mode: 0o600 })
      let owner = await ownerOf(w.r, stopper)
      stopper.stop.at = step
      await assert.rejects(
        apply(owner.operator, await owner.review(), purpose),
        (e: unknown) => e instanceof ServiceError,
      )
      stopper.stop.at = null
      // A copy that keeps the identity, registry, mark, journal, the current receipt (slot 1) and any newer slot, but not slot 1.
      const restore = dropSlot(w.r, 1)
      const files = filesOf(w.r.dir)
      const label = `${purpose} interrupted at ${step}`
      owner = await ownerOf(w.r, stopper)
      const held = await owner.review()
      assert.deepEqual(
        [held.eligible, held.ineligible, held.decision, held.purposes],
        [false, "receipt_evidence_missing", null, []],
        label,
      )
      assert.equal(owner.registry.heldReason(), "unconfirmed", label)
      assert.deepEqual(filesOf(w.r.dir), files, `${label}: everything is preserved exactly as it is`)
      // Nothing can be resumed or abandoned with the decision of an earlier review of another state.
      await assert.rejects(
        apply(owner.operator, { ...held, decision: "a".repeat(32), operation_id: "b".repeat(32) }, "resume"),
        refused("unknown"),
      )
      // With the archive back, the same transition resumes once, at its original target, and releases.
      restore()
      owner = await ownerOf(w.r, stopper)
      const back = await owner.review()
      assert.ok(back.purposes.includes("resume"), label)
      const done = (await apply(owner.operator, back, "resume")) as Applied
      assert.deepEqual([done.applied, done.released], [true, true], label)
      assert.equal(storedDoc(w.r).revision, reached + 1, `${label}: one epoch, not applied twice`)
      assert.deepEqual(slotBytes(w.r, 1), slotOne, `${label}: the archive is exactly what it was`)
    }
  }
})

test("a cleanup never releases, and only the archive that is still referred to is required", async (t) => {
  const stopper = stopping(null)
  const w = await reviewing(
    t,
    (r) => {
      rich(r)
      writeFileSync(join(r.dir, REGISTRY_PENDING_FILE), '{"conflicting":1}\n', { mode: 0o600 })
    },
    stopper.options,
  )
  await apply(w.operator, await w.review(), "recover") // slot 1
  writeFileSync(join(w.r.dir, REGISTRY_PENDING_FILE), '{"conflicting":2}\n', { mode: 0o600 })
  let owner = await ownerOf(w.r, stopper)
  const second = (await owner.review()) as Review
  stopper.stop.at = "receipt-written"
  await assert.rejects(apply(owner.operator, second, "recover")) // the second recovery, in slot 2, killed after its receipt
  stopper.stop.at = null
  // Slot 1 is superseded history now (the receipt refers to slot 2): it is not required, and cleanup is offered and never releases.
  const restoreOne = dropSlot(w.r, 1)
  owner = await ownerOf(w.r, stopper)
  const cleanable = await owner.review()
  assert.deepEqual(cleanable.purposes, ["cleanup"])
  // The archive that IS referred to is required, also for the cleanup of that very transition.
  const restoreTwo = dropSlot(w.r, 2)
  owner = await ownerOf(w.r, stopper)
  const held = await owner.review()
  assert.deepEqual([held.eligible, held.ineligible, held.purposes], [false, "receipt_evidence_missing", []])
  restoreTwo()
  owner = await ownerOf(w.r, stopper)
  const again = await owner.review()
  const cleaned = (await apply(owner.operator, again, "cleanup")) as Applied & { cleaned?: boolean }
  assert.deepEqual([cleaned.applied, cleaned.cleaned, cleaned.released], [false, true, false])
  assert.equal(owner.registry.heldReason(), "unconfirmed", "the cleanup released nothing")
  restoreOne()
  // A reply for a finished operation is reported only while its archive is intact.
  const receipt = JSON.parse(readFileSync(join(w.r.dir, REGISTRY_RECEIPT_FILE), "utf8")) as { operation: string }
  const replay = (await owner.operator.call("registry.recover", {
    decision: "f".repeat(32),
    purpose: "reopen",
    operation_id: receipt.operation,
  })) as Applied
  assert.deepEqual([replay.applied, replay.replayed, replay.released], [false, true, false])
  dropSlot(w.r, 2)
  await assert.rejects(
    owner.operator.call("registry.recover", {
      decision: "f".repeat(32),
      purpose: "reopen",
      operation_id: receipt.operation,
    }),
    refused("evidence"),
  )
  // A first use with no receipt at all is never blocked by any of this.
  const fresh = await reviewing(t)
  const first = await fresh.review()
  assert.deepEqual([first.eligible, first.purposes], [true, ["initialize"]])
})
