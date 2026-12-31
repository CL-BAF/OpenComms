/**
 * A recovery interrupted by the end of the process, at every durable step (OC21-A44-R).
 *
 * A real child process owns a disposable service folder behind a real TLS listener; an authenticated operator drives one
 * request, and the child kills itself at the named step, with no cleanup. The next owner (here, the test) starts held, sees
 * exactly what was left, and finishes or abandons it only after a fresh review, a new authenticated decision and a full
 * proof of the recorded transition. Nothing is applied twice, no old receipt releases anyone, and every source is preserved.
 */
import assert from "node:assert/strict"
import { spawn, type ChildProcess } from "node:child_process"
import { readFileSync, readdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { test, type TestContext } from "node:test"
import { SecureClient } from "../../../src/service/secure-transport.js"
import {
  REGISTRY_JOURNAL_FILE,
  REGISTRY_PENDING_FILE,
  REGISTRY_RECEIPT_FILE,
  WORKSPACES_FILE,
} from "../../../src/service/state.js"
import {
  apply,
  evidenceNames,
  fullSlot,
  must,
  op,
  operatorActor,
  refused,
  reviewing,
  rich,
  rig,
  storedDoc,
  type Review,
  type Rig,
} from "./workspace-restore-fixture.js"

const CHILD = fileURLToPath(new URL("./workspace-restore-child.js", import.meta.url))

interface Crash {
  /** What the operator heard, or the error that ended the request when the process died. */
  outcome: unknown
}

/** One request against a child that ends itself at `step`: a review, then `purpose`. Resolves after the process is gone. */
async function crashAt(t: TestContext, r: Rig, step: string, purpose: string, setup?: () => void): Promise<Crash> {
  setup?.()
  const child: ChildProcess = spawn(process.execPath, [CHILD, r.dir, step], { stdio: ["ignore", "pipe", "pipe"] })
  const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()))
  t.after(async () => {
    child.kill("SIGKILL")
    await exited
  })
  const line = await new Promise<string>((resolve, reject) => {
    let text = ""
    child.stdout!.on("data", (chunk: Buffer) => {
      text += chunk.toString()
      if (text.includes("\n")) resolve(text.split("\n")[0]!)
    })
    child.once("exit", () => reject(new Error("the child ended before it was ready: " + text)))
  })
  const ready = JSON.parse(line) as { port: number; selector: string; key: string; incarnation: string }
  const client = await SecureClient.connect({
    port: ready.port,
    binding: { service_id: r.serviceId, generation: r.generation, incarnation: ready.incarnation },
    selector: ready.selector,
    key: ready.key,
    timeoutMs: 5000,
  })
  let outcome: unknown = null
  try {
    const review = (await client.call("registry.review", {})) as Review
    assert.ok(review.purposes.includes(purpose), `the child offers ${purpose}`)
    outcome = await apply(client, review, purpose)
  } catch (error) {
    outcome = error
  } finally {
    client.close()
  }
  await exited
  assert.notEqual(child.exitCode, 0, "the child did not finish normally")
  return { outcome }
}

/** The next owner, held, behind a fresh listener. */
async function nextOwner(r: Rig) {
  const registry = r.integrated()
  const served = await r.serve(r.recovery(registry))
  const operator = await served.operator()
  const review = async () => (await operator.call("registry.review", {})) as Review
  return { registry, operator, review }
}

const PRE_COMMIT = ["journal-created", "journal-archived", "journal-committing"]
const COMMIT = ["pending-removed", "registry-written", "journal-landed", "mark-written", "journal-marked"]
const ARCHIVE = ["archive-registry", "archive-mark", "archive-pending", "archive-done"]

const tryRead = (r: Rig, name: string) => {
  try {
    return readFileSync(join(r.dir, name), "utf8")
  } catch {
    return null
  }
}

const sourceBytes = (r: Rig) => ({
  registry: readFileSync(join(r.dir, WORKSPACES_FILE), "utf8"),
  mark: readFileSync(join(r.dir, "workspaces.mark"), "utf8"),
  pending: readFileSync(join(r.dir, REGISTRY_PENDING_FILE), "utf8"),
})

test("a reopen killed at each step is resumed or cleaned up by the next owner, once, with nothing applied twice", async (t) => {
  for (const step of [...PRE_COMMIT, ...COMMIT, "receipt-written", "released", "journal-removed"]) {
    const r = rig(t)
    rich(r)
    const before = storedDoc(r).revision
    await crashAt(t, r, step, "reopen")
    const next = await nextOwner(r)
    assert.equal(next.registry.heldReason(), "unconfirmed", step)
    const found = await next.review()
    assert.ok(Buffer.byteLength(JSON.stringify(found)) < 2000, `${step}: bounded`)
    if (step === "journal-removed") {
      // Everything was finished and cleaned; only the owner died. An ordinary reopen goes on from the new epoch.
      assert.deepEqual([found.classification, found.last_receipt?.outcome], ["unconfirmed_current", "completed"], step)
      assert.equal(storedDoc(r).revision, before + 1)
      await apply(next.operator, found, "reopen")
      assert.equal(storedDoc(r).revision, before + 2, step)
      continue
    }
    assert.equal(found.classification, "interrupted", step)
    const receiptBefore = tryRead(r, REGISTRY_RECEIPT_FILE)
    if (step === "receipt-written" || step === "released") {
      assert.deepEqual(found.purposes, ["cleanup"], step)
      const done = (await apply(next.operator, found, "cleanup")) as {
        applied: boolean
        cleaned: boolean
        released: boolean
      }
      assert.deepEqual([done.applied, done.cleaned, done.released], [false, true, false], step)
      assert.equal(tryRead(r, REGISTRY_RECEIPT_FILE), receiptBefore, `${step}: the receipt is untouched`)
      assert.equal(next.registry.heldReason(), "unconfirmed", `${step}: an old receipt releases nothing`)
      assert.equal(storedDoc(r).revision, before + 1, `${step}: not applied again`)
      const fresh = await next.review()
      await apply(next.operator, fresh, "reopen")
      assert.equal(storedDoc(r).revision, before + 2, step)
    } else {
      assert.ok(found.purposes.includes("resume"), `${step}: resumable`)
      // Abandoning is offered only before any irreversible step.
      assert.equal(found.purposes.includes("abandon"), step === "journal-created", step)
      const done = (await apply(next.operator, found, "resume")) as { applied: boolean; released: boolean }
      assert.deepEqual([done.applied, done.released], [true, true], step)
      assert.equal(storedDoc(r).revision, before + 1, `${step}: exactly one new epoch`)
      assert.equal(next.registry.heldReason(), null, step)
      assert.throws(() => readFileSync(join(r.dir, REGISTRY_JOURNAL_FILE)), step)
      assert.deepEqual(evidenceNames(r), [], `${step}: a reopen uses no slot`)
      // Active use goes on.
      must(next.registry.attach(operatorActor(r), { operation_id: op(), expected_revision: next.registry.revision() }))
    }
  }
})

test("a recovery killed at each step keeps its sources byte for byte and is finished into the same slot", async (t) => {
  for (const step of [...ARCHIVE, ...PRE_COMMIT, ...COMMIT, "receipt-written", "released", "journal-removed"]) {
    const r = rig(t)
    // A disputed set with all three parts, and an earlier valid archive in slot 1 (an occupied slot that must not move).
    rich(r)
    writeFileSync(join(r.dir, REGISTRY_PENDING_FILE), '{"conflicting":true}\n', { mode: 0o600 })
    fullSlot(r, 1)
    const sources = sourceBytes(r)
    const slotOne = Object.fromEntries(evidenceNames(r).map((name) => [name, readFileSync(join(r.dir, name), "utf8")]))
    const before = storedDoc(r).revision
    await crashAt(t, r, step, "recover")
    const next = await nextOwner(r)
    const found = await next.review()
    if (step === "journal-removed") {
      assert.equal(found.last_receipt?.purpose, "recover", step)
      assert.equal(storedDoc(r).revision, before + 1)
    } else {
      assert.equal(found.classification, "interrupted", step)
      const cleanup = step === "receipt-written" || step === "released"
      assert.deepEqual(found.purposes.includes(cleanup ? "cleanup" : "resume"), true, step)
      assert.equal(found.purposes.includes("abandon"), step === "journal-created", step)
      const done = (await apply(next.operator, found, cleanup ? "cleanup" : "resume")) as { applied: boolean }
      assert.equal(done.applied, !cleanup, step)
      assert.equal(storedDoc(r).revision, before + 1, `${step}: one epoch`)
    }
    // The sources are in slot 2 exactly, every earlier slot is untouched, and nothing was overwritten.
    {
      const names = evidenceNames(r)
      for (const [name, text] of Object.entries(slotOne))
        assert.equal(readFileSync(join(r.dir, name), "utf8"), text, `${step}: ${name}`)
      if (found.classification === "interrupted" || step === "journal-removed") {
        assert.equal(readFileSync(join(r.dir, "registry-evidence.2.registry"), "utf8"), sources.registry, step)
        assert.equal(readFileSync(join(r.dir, "registry-evidence.2.mark"), "utf8"), sources.mark, step)
        assert.equal(readFileSync(join(r.dir, "registry-evidence.2.pending"), "utf8"), sources.pending, step)
        assert.ok(names.includes("registry-evidence.2.done"), step)
      }
    }
    // Continued use: repeated reopens with the earlier archives present.
    for (let again = 0; again < 2; again++) {
      const following = await nextOwner(r)
      const review = await following.review()
      assert.ok(review.purposes.includes("reopen"), `${step}: reopen ${again}`)
      await apply(following.operator, review, "reopen")
    }
  }
})

test("an abandon killed after its receipt is cleaned up, not abandoned again, and the original receipt stays", async (t) => {
  const r = rig(t)
  rich(r)
  await crashAt(t, r, "journal-created", "reopen")
  // The next owner abandons, and dies after writing the receipt.
  const stage = await nextOwnerChild(t, r, "receipt-written")
  assert.ok(stage.outcome instanceof Error || stage.outcome !== null)
  const receipt = tryRead(r, REGISTRY_RECEIPT_FILE)!
  assert.match(receipt, /"outcome":"abandoned"/)
  const next = await nextOwner(r)
  const found = await next.review()
  assert.deepEqual([found.classification, found.purposes], ["interrupted", ["cleanup"]])
  const done = (await apply(next.operator, found, "cleanup")) as { applied: boolean; cleaned: boolean }
  assert.deepEqual([done.applied, done.cleaned], [false, true])
  assert.equal(tryRead(r, REGISTRY_RECEIPT_FILE), receipt, "the original abandon receipt is unchanged")
  assert.equal(next.registry.heldReason(), "unconfirmed")
  const fresh = await next.review()
  assert.ok(fresh.purposes.includes("reopen"))
})

/** The abandon of an interrupted recovery, driven against a child that dies at `step`. */
async function nextOwnerChild(t: TestContext, r: Rig, step: string): Promise<Crash> {
  const child: ChildProcess = spawn(process.execPath, [CHILD, r.dir, step], { stdio: ["ignore", "pipe", "pipe"] })
  const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()))
  t.after(async () => {
    child.kill("SIGKILL")
    await exited
  })
  const line = await new Promise<string>((resolve) => {
    let text = ""
    child.stdout!.on("data", (chunk: Buffer) => {
      text += chunk.toString()
      if (text.includes("\n")) resolve(text.split("\n")[0]!)
    })
  })
  const ready = JSON.parse(line) as { port: number; selector: string; key: string; incarnation: string }
  const client = await SecureClient.connect({
    port: ready.port,
    binding: { service_id: r.serviceId, generation: r.generation, incarnation: ready.incarnation },
    selector: ready.selector,
    key: ready.key,
    timeoutMs: 5000,
  })
  let outcome: unknown = null
  try {
    const review = (await client.call("registry.review", {})) as Review
    assert.deepEqual(review.purposes, ["resume", "abandon"])
    outcome = await apply(client, review, "abandon")
  } catch (error) {
    outcome = error
  } finally {
    client.close()
  }
  await exited
  return { outcome }
}

test("evidence that conflicts with the journal's own slot is held and never overwritten; unrelated valid archives do not block", async (t) => {
  const r = rig(t)
  rich(r)
  fullSlot(r, 1) // an earlier, unrelated, valid archive
  await crashAt(t, r, "archive-registry", "recover")
  const slot = join(r.dir, "registry-evidence.2.registry")
  assert.equal(readFileSync(slot, "utf8"), readFileSync(join(r.dir, WORKSPACES_FILE), "utf8"))
  // The first part of the slot is tampered with: the transition can no longer be proven, and everything stays as it is.
  writeFileSync(slot, "tampered")
  const files = readdirSync(r.dir).sort()
  const next = await nextOwner(r)
  const found = await next.review()
  assert.deepEqual(
    [found.classification, found.eligible, found.ineligible, found.decision],
    ["interrupted", false, "journal_unproven", null],
  )
  assert.equal(readFileSync(slot, "utf8"), "tampered", "nothing was overwritten")
  assert.deepEqual(readdirSync(r.dir).sort(), files)
  assert.equal(next.registry.heldReason(), "unconfirmed")
  // With the original bytes back the same transition is provable again and finishes into the same slot.
  writeFileSync(slot, readFileSync(join(r.dir, WORKSPACES_FILE), "utf8"))
  const again = await next.review()
  assert.ok(again.purposes.includes("resume"))
  await apply(next.operator, again, "resume")
  assert.equal(next.registry.heldReason(), null)
})

test("a decision from before the interruption, and a replay of its operation, release no new owner", async (t) => {
  const r = rig(t)
  rich(r)
  const w = await reviewing(t, (rr) => void rich(rr))
  const old = await w.review()
  await crashAt(t, r, "journal-marked", "reopen")
  const next = await nextOwner(r)
  const found = await next.review()
  // A decision that belongs to another owner and another folder is simply unknown here.
  await assert.rejects(apply(next.operator, old, "reopen"), refused("unknown"))
  assert.equal(next.registry.heldReason(), "unconfirmed")
  // Only the new, fresh decision for the interrupted transition finishes it.
  await apply(next.operator, found, "resume")
  assert.equal(next.registry.heldReason(), null)
})
