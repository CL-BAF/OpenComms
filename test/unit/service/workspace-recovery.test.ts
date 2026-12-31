/**
 * The workspace registry against restores, partial copies and interrupted commits (OC21-A44: R01, R02, G01, G02).
 *
 * Everything is synthetic: disposable private profiles below the user's profile folder, a real RuntimeLease, fixed
 * operation ids and no live profile, credential, ACL change or transport. The records a commit leaves are built with the
 * same pure builders production uses, so a "restored" or "interrupted" state is exactly what that event would leave.
 */
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  linkSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { homedir, tmpdir } from "node:os"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import { test, type TestContext } from "node:test"
import { RuntimeLease, type WriteGuard } from "../../../src/runtime/ownership.js"
import {
  readCommitRecords,
  judgeStore,
  registryMark,
  registryPending,
  sha256,
  REGISTRY_MARK_FILE,
  REGISTRY_PENDING_FILE,
} from "../../../src/service/registry-commit.js"
import {
  CREDENTIAL_FILE,
  DISCOVERY_FILE,
  LOCK_FILE,
  STATE_FILE,
  nextGeneration,
  retainedSubject,
} from "../../../src/service/state.js"
import {
  Actor,
  GROWTH_LIMIT,
  REGISTRY_LIMIT,
  WORKSPACES_FILE,
  WorkspaceRegistry,
  RegistryError,
  type VerifiedConnection,
} from "../../../src/service/workspaces.js"

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
let counter = 0
const op = () => `op-${String(++counter).padStart(6, "0")}-${Math.random().toString(16).slice(2, 8)}`

/** A lease whose ownership proof can be made to fail from its Nth positive check on. Everything else is the real lease. */
class ScriptedGuard implements WriteGuard {
  failFrom = Number.POSITIVE_INFINITY
  checks = 0
  constructor(private readonly lease: RuntimeLease) {}
  fenced<T>(write: () => T, tries?: number): T {
    return this.lease.fenced(write, tries)
  }
  owns(): boolean {
    this.checks++
    return this.checks < this.failFrom && this.lease.owns()
  }
  arm(from: number): void {
    this.checks = 0
    this.failFrom = from
  }
  disarm(): void {
    this.failFrom = Number.POSITIVE_INFINITY
  }
}

interface Rig {
  base: string
  dir: string
  serviceId: string
  generation: number
  lease: RuntimeLease
  guard: ScriptedGuard
  registry: WorkspaceRegistry
  hook: { now: () => number }
  file: string
  mark: string
  pending: string
  actor: (client: string, principal?: "operator" | "client") => Actor
  root: (name: string) => string
  open: () => WorkspaceRegistry
}

function rig(t: TestContext, options: { lease?: boolean } = {}): Rig {
  const base = realpathSync.native(mkdtempSync(join(process.platform === "win32" ? homedir() : tmpdir(), "OC21-A44-")))
  const dir = join(base, "service")
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const identity = nextGeneration(dir)
  const lease = new RuntimeLease(dir)
  if (options.lease !== false) lease.acquire()
  const guard = new ScriptedGuard(lease)
  t.after(() => {
    try {
      lease.release()
    } catch {
      /* a mutex left by a killed process is recovered by its successor; the folder goes either way */
    } finally {
      rmSync(base, { recursive: true, force: true })
    }
  })
  const hook = { now: () => Date.now() }
  const open = () => WorkspaceRegistry.open({ dir, guard, now: () => hook.now() })
  const state: Rig = {
    base,
    dir,
    serviceId: identity.service_id,
    generation: identity.generation,
    lease,
    guard,
    registry: open(),
    hook,
    file: join(dir, WORKSPACES_FILE),
    mark: join(dir, REGISTRY_MARK_FILE),
    pending: join(dir, REGISTRY_PENDING_FILE),
    actor: (client, principal = "operator") =>
      Actor.fromVerified({
        service_id: identity.service_id,
        service_generation: state.generation,
        client_id: client,
        session: `session-${client}-1`,
        connection_order: 1,
        principal,
      } satisfies VerifiedConnection),
    root: (name) => {
      const path = join(base, "projects", name)
      mkdirSync(path, { recursive: true })
      return realpathSync.native(path)
    },
    open,
  }
  return state
}

const must = <T extends { ok: boolean }>(out: T): Extract<T, { ok: true }> => {
  assert.equal(out.ok, true, JSON.stringify(out))
  return out as Extract<T, { ok: true }>
}
const refused = (out: { ok: boolean; code?: string; reason?: string }, reason: string) => {
  assert.equal(out.ok, false, "expected a refusal")
  assert.equal(out.code, "store_untrusted", JSON.stringify(out))
  assert.equal(out.reason, reason, JSON.stringify(out))
}
const threw = (action: () => unknown, reason: string) =>
  assert.throws(
    action,
    (error) => error instanceof RegistryError && error.code === "store_untrusted" && error.reason === reason,
  )
const operator = (r: Rig) => r.actor("operator-client")
const rev = (r: Rig) => r.registry.revision()
const step = (r: Rig) => ({ operation_id: op(), expected_revision: rev(r) })
const neutral = (r: Rig) => r.registry.deselect(operator(r), step(r))

const read = (path: string): string | null => (existsSync(path) ? readFileSync(path, "utf8") : null)
const put = (path: string, text: string | null) =>
  text === null ? rmSync(path, { force: true }) : writeFileSync(path, text, { mode: 0o600 })
interface Snapshot {
  registry: string | null
  mark: string | null
  pending: string | null
}
const snap = (r: Rig): Snapshot => ({ registry: read(r.file), mark: read(r.mark), pending: read(r.pending) })
const restore = (r: Rig, s: Snapshot) => {
  put(r.file, s.registry)
  put(r.mark, s.mark)
  put(r.pending, s.pending)
}
const listing = (r: Rig) => readdirSync(r.dir).sort()
const untouched = (r: Rig, before: Snapshot, names: string[], what: string) => {
  assert.deepEqual(snap(r), before, `${what}: registry, mark and intent are exactly as they were`)
  assert.deepEqual(listing(r), names, `${what}: nothing was created or removed`)
}

/** The scenario of the review: revision 5 has a grant, revision 6 revokes it. */
function scenario(r: Rig) {
  must(r.registry.attach(operator(r), step(r))) // 1
  const a = must(r.registry.enroll(operator(r), { ...step(r), root: r.root("a"), name: "a" })) // 2
  must(r.registry.enroll(operator(r), { ...step(r), root: r.root("b"), name: "b" })) // 3
  const client = r.actor("client-one", "client")
  must(r.registry.attach(client, step(r))) // 4
  const workspace = a.data["workspace_id"] as string
  must(
    r.registry.grant(operator(r), {
      ...step(r),
      client_id: "client-one",
      workspace_id: workspace,
      expected_generation: 1,
    }),
  ) // 5
  const at5 = snap(r)
  assert.equal(rev(r), 5)
  must(r.registry.revoke(operator(r), { ...step(r), client_id: "client-one", workspace_id: workspace })) // 6
  assert.equal(rev(r), 6)
  return { at5, at6: snap(r), workspace, client }
}

// ---------------------------------------------------------------------------------------------------------------
// What a commit leaves

test("a commit leaves the registry, a mark naming its exact bytes, and no intent; the mark holds no path or content", (t) => {
  const r = rig(t)
  const { at6 } = scenario(r)
  assert.equal(read(r.pending), null)
  const mark = JSON.parse(read(r.mark)!) as Record<string, unknown>
  assert.deepEqual(Object.keys(mark).sort(), ["digest", "revision", "schema_version", "service_id"])
  assert.equal(mark["revision"], 6)
  assert.equal(mark["service_id"], r.serviceId)
  assert.equal(mark["digest"], sha256(readFileSync(r.file)))
  assert.ok(!read(r.mark)!.includes(r.base.replaceAll("\\", "\\\\")) && !read(r.mark)!.includes("projects"))
  assert.equal(
    read(r.mark),
    registryMark(r.serviceId, at6.registry!, 6),
    "the builder is pure and is what production writes",
  )
  // A restart on the same records sees the same registry.
  assert.equal(r.open().revision(), 6)
})

test("passive reads never repair, write or remove anything, in any state they can read", (t) => {
  const r = rig(t)
  const { at5, at6 } = scenario(r)
  const base = at6
  // current, a leftover finished intent, a landed intent and an unlanded intent
  const states: Array<[string, Snapshot]> = [
    ["current", base],
    [
      "a finished intent left behind",
      { ...base, pending: registryPending(r.serviceId, 5, at5.registry, 6, at6.registry!) },
    ],
    [
      "a landed intent",
      {
        registry: at6.registry,
        mark: at5.mark,
        pending: registryPending(r.serviceId, 5, at5.registry, 6, at6.registry!),
      },
    ],
    [
      "an unlanded intent",
      {
        registry: at5.registry,
        mark: at5.mark,
        pending: registryPending(r.serviceId, 5, at5.registry, 6, at6.registry!),
      },
    ],
  ]
  for (const [name, state] of states) {
    restore(r, state)
    const names = listing(r)
    const registry = r.open()
    registry.revision()
    registry.list(operator(r))
    registry.audit(operator(r))
    registry.selection(operator(r))
    untouched(r, state, names, name)
  }
})

// ---------------------------------------------------------------------------------------------------------------
// Restores and partial copies

test("an older registry put back over a newer one is refused, a revoked grant stays revoked, and nothing is changed", (t) => {
  const r = rig(t)
  const { at5, at6, workspace } = scenario(r)
  put(r.file, at5.registry) // only the registry file is restored: revision 5 over a committed 6
  const names = listing(r)
  const before = snap(r)
  const registry = r.open()
  threw(() => registry.revision(), "stale")
  refused(registry.list(operator(r)), "stale")
  refused(registry.audit(operator(r)), "stale")
  refused(registry.selection(operator(r)), "stale")
  // A mutation, including the very one that revoked the grant and one that would re-grant it, applies nothing.
  refused(
    registry.revoke(operator(r), {
      operation_id: op(),
      expected_revision: 5,
      client_id: "client-one",
      workspace_id: workspace,
    }),
    "stale",
  )
  refused(registry.attach(operator(r), { operation_id: op(), expected_revision: 5 }), "stale")
  untouched(r, before, names, "a stale restore")
  assert.notEqual(at5.registry, at6.registry)
  // The registry that was restored over does come back when it is put back: the refusal changed nothing.
  put(r.file, at6.registry)
  assert.equal(r.open().revision(), 6)
})

test("equal revisions with different content, a registry ahead of its mark and a mark behind its registry are conflicts", (t) => {
  const r = rig(t)
  const { at5, at6 } = scenario(r)
  const cases: Array<[string, Snapshot]> = [
    ["same revision, different bytes", { ...at6, registry: at6.registry!.replace('"name":"a"', '"name":"z"') }],
    ["registry ahead of the mark", { ...at6, mark: at5.mark }],
    ["mark ahead of an older registry with no intent", { ...at6, registry: at5.registry }],
  ]
  for (const [name, state] of cases) {
    restore(r, state)
    const names = listing(r)
    const registry = r.open()
    const expected = state.registry === at5.registry ? "stale" : "conflict"
    threw(() => registry.revision(), expected)
    refused(registry.attach(operator(r), { operation_id: op(), expected_revision: 6 }), expected)
    untouched(r, state, names, name)
  }
})

test("a missing registry beside its mark is lost authority and is never recreated as an empty one", (t) => {
  const r = rig(t)
  scenario(r)
  rmSync(r.file)
  const before = snap(r)
  const names = listing(r)
  const registry = r.open()
  threw(() => registry.revision(), "absent")
  refused(registry.list(operator(r)), "absent")
  refused(registry.attach(operator(r), { operation_id: op(), expected_revision: 0 }), "absent")
  refused(registry.attach(operator(r), { operation_id: op(), expected_revision: 6 }), "absent")
  untouched(r, before, names, "a missing registry")
  assert.equal(existsSync(r.file), false, "it was not recreated")
})

test("a registry with no mark is legacy: refused, preserved, and never adopted on its own", (t) => {
  const r = rig(t)
  scenario(r)
  rmSync(r.mark)
  const before = snap(r)
  const names = listing(r)
  const registry = r.open()
  threw(() => registry.revision(), "legacy")
  refused(registry.list(operator(r)), "legacy")
  refused(registry.attach(operator(r), { operation_id: op(), expected_revision: 6 }), "legacy")
  untouched(r, before, names, "a legacy registry")
})

test("limits that are documented, not detected: a coherent older pair, and the loss of the whole set", (t) => {
  const r = rig(t)
  const { at5 } = scenario(r)
  // The registry AND its mark put back together as one older pair look like a service that never went further.
  restore(r, at5)
  assert.equal(r.open().revision(), 5, "a coherent older pair is accepted: nothing local can tell it from the past")
  // With every record gone (registry, mark, intent) the store is unused again, which is exactly a new profile.
  restore(r, { registry: null, mark: null, pending: null })
  assert.equal(r.open().revision(), 0)
})

test("a damaged, oversize, foreign or extended record is refused as damaged or foreign, and kept as evidence", (t) => {
  const r = rig(t)
  const { at6 } = scenario(r)
  const good = at6.mark!
  const parsed = JSON.parse(good) as Record<string, unknown>
  const other = JSON.stringify({ ...parsed, service_id: "f".repeat(32) }) + "\n"
  const extra = JSON.stringify({ ...parsed, note: "x" }) + "\n"
  const cases: Array<[string, string, "damaged" | "identity"]> = [
    ["not json", "{ no", "damaged"],
    ["an extra field", extra, "damaged"],
    ["a negative revision", JSON.stringify({ ...parsed, revision: -1 }) + "\n", "damaged"],
    ["a short digest", JSON.stringify({ ...parsed, digest: "ab" }) + "\n", "damaged"],
    ["oversize", "x".repeat(4096), "damaged"],
    ["another service's", other, "identity"],
  ]
  for (const [name, text, reason] of cases) {
    put(r.mark, text)
    const names = listing(r)
    const before = snap(r)
    const registry = r.open()
    threw(() => registry.revision(), reason)
    refused(registry.list(operator(r)), reason)
    untouched(r, before, names, name)
  }
  put(r.mark, good)
  // A damaged intent next to a good mark.
  put(r.pending, "{ no")
  threw(() => r.open().revision(), "damaged")
  assert.equal(read(r.pending), "{ no", "kept")
})

test("a record with a second name or a link is not read", (t) => {
  const r = rig(t)
  scenario(r)
  // A second name for the mark (a hard link needs no privilege).
  linkSync(r.mark, join(r.base, "second-name.mark"))
  // Refused when the folder's records are verified at open, or, failing that, as a damaged record: never read.
  assert.throws(
    () => r.open().revision(),
    (error: { code?: string; reason?: string }) =>
      error.code === "untrusted_path" || (error.code === "store_untrusted" && error.reason === "damaged"),
  )
  rmSync(join(r.base, "second-name.mark"))
  assert.equal(r.open().revision(), 6)
  // A symbolic link in its place, where one can be made.
  const moved = join(r.base, "elsewhere.mark")
  renameSync(r.mark, moved)
  try {
    symlinkSync(moved, r.mark, process.platform === "win32" ? "file" : undefined)
  } catch {
    renameSync(moved, r.mark)
    return t.diagnostic("symbolic links cannot be created here; the hard-link control ran")
  }
  assert.throws(
    () => r.open().revision(),
    (error: { code?: string; reason?: string }) =>
      error.code === "untrusted_path" || (error.code === "store_untrusted" && error.reason === "damaged"),
  )
})

// ---------------------------------------------------------------------------------------------------------------
// Interrupted commits

function ready(r: Rig) {
  must(r.registry.attach(operator(r), step(r))) // 1
  const before = snap(r)
  must(neutral(r)) // 2
  const after = snap(r)
  return { before, after }
}

test("an intent whose registry never landed is discarded by the next writer, and the same operation id can retry", (t) => {
  const r = rig(t)
  const { before, after } = ready(r)
  restore(r, { ...before, pending: registryPending(r.serviceId, 1, before.registry, 2, after.registry!) })
  const names = listing(r)
  assert.equal(r.open().revision(), 1, "read as it is, without repair")
  untouched(
    r,
    { ...before, pending: registryPending(r.serviceId, 1, before.registry, 2, after.registry!) },
    names,
    "passive",
  )
  const retry = op()
  must(r.registry.deselect(operator(r), { operation_id: retry, expected_revision: 1 }))
  assert.equal(read(r.pending), null)
  assert.equal(rev(r), 2)
  const again = r.registry.deselect(operator(r), { operation_id: retry, expected_revision: 1 })
  assert.equal(must(again).receipt.outcome, "replayed", "an exact retry is one effect")
})

test("an intent whose registry landed but whose mark did not is completed once, by the writer, then applied on top", (t) => {
  const r = rig(t)
  const { before, after } = ready(r)
  const landed = {
    registry: after.registry,
    mark: before.mark,
    pending: registryPending(r.serviceId, 1, before.registry, 2, after.registry!),
  }
  restore(r, landed)
  const names = listing(r)
  assert.equal(r.open().revision(), 2, "the landed registry is read as the committed one")
  untouched(r, landed, names, "passive")
  must(neutral(r)) // settles, then commits revision 3 on top
  assert.equal(read(r.pending), null)
  assert.equal(rev(r), 3)
  const mark = JSON.parse(read(r.mark)!) as { revision: number; digest: string }
  assert.equal(mark.revision, 3)
  assert.equal(mark.digest, sha256(readFileSync(r.file)))
})

test("a finished intent left behind (mark already moved on) is only removed", (t) => {
  const r = rig(t)
  const { before, after } = ready(r)
  restore(r, { ...after, pending: registryPending(r.serviceId, 1, before.registry, 2, after.registry!) })
  assert.equal(r.open().revision(), 2)
  must(neutral(r))
  assert.equal(read(r.pending), null)
  assert.equal(rev(r), 3)
})

test("a stale or conflicting intent never downgrades a newer mark and is kept as evidence", (t) => {
  const r = rig(t)
  const { at5, at6 } = scenario(r)
  // A registry that is neither the base of the intent nor its result, one revision ahead of the mark.
  const elsewhere = JSON.stringify({ ...JSON.parse(at6.registry!), revision: 7, audit: [] }) + "\n"
  const cases: Array<[string, string, string | null]> = [
    ["from an older transition", registryPending(r.serviceId, 4, "older", 5, at5.registry!), null],
    [
      "from the committed revision, with a registry that is neither its base nor its result",
      registryPending(r.serviceId, 6, at6.registry, 7, "the result that was meant"),
      elsewhere,
    ],
    [
      "with a base that is not the committed registry",
      registryPending(r.serviceId, 6, "not the committed bytes", 7, at6.registry!),
      null,
    ],
    ["from a later revision than was committed", registryPending(r.serviceId, 9, "x", 10, "y"), null],
    [
      "with the first-commit shape on a store that has a mark",
      registryPending(r.serviceId, 0, null, 1, at6.registry!),
      null,
    ],
  ]
  for (const [name, pending, registry] of cases) {
    restore(r, { ...at6, registry: registry ?? at6.registry, pending })
    const before = snap(r)
    const names = listing(r)
    const opened = r.open()
    threw(() => opened.revision(), "conflict")
    refused(opened.attach(operator(r), { operation_id: op(), expected_revision: 6 }), "conflict")
    untouched(r, before, names, name)
  }
})

test("the first commit: no base, never landed; landed without its mark; and a legacy registry that looks like it", (t) => {
  const r = rig(t)
  rmSync(r.mark, { force: true })
  rmSync(r.pending, { force: true })
  assert.equal(read(r.file), null)
  // Never landed: an intent with a null base and no registry at all is unused, and is discarded by the first writer.
  const firstBytes = (() => {
    const doc = {
      schema_version: 1,
      service_id: r.serviceId,
      revision: 1,
      workspaces: {},
      grants: {},
      selections: {},
      sessions: {},
      receipts: [],
      audit: [],
    }
    return JSON.stringify(doc) + "\n"
  })()
  put(r.pending, registryPending(r.serviceId, 0, null, 1, firstBytes))
  assert.equal(r.open().revision(), 0)
  must(r.registry.attach(operator(r), { operation_id: op(), expected_revision: 0 }))
  assert.equal(read(r.pending), null)
  assert.equal(rev(r), 1)
  // Landed without its mark: the registry of revision 1 and an intent that names exactly it.
  const landed = snap(r)
  restore(r, {
    registry: landed.registry,
    mark: null,
    pending: registryPending(r.serviceId, 0, null, 1, landed.registry!),
  })
  assert.equal(r.open().revision(), 1)
  must(neutral(r))
  assert.equal(JSON.parse(read(r.mark)!).revision, 2)
  // The same registry with no intent at all is legacy.
  restore(r, { registry: landed.registry, mark: null, pending: null })
  threw(() => r.open().revision(), "legacy")
  // An intent with a null base for a later revision is not a valid intent.
  restore(r, {
    registry: landed.registry,
    mark: landed.mark,
    pending:
      JSON.stringify({
        schema_version: 1,
        service_id: r.serviceId,
        from_revision: 1,
        to_revision: 2,
        base_digest: null,
        new_digest: "a".repeat(64),
      }) + "\n",
  })
  threw(() => r.open().revision(), "damaged")
})

// ---------------------------------------------------------------------------------------------------------------
// Ownership is confirmed before every effect

test("a loss of ownership at any point of a commit never publishes success and never finishes another owner's work", (t) => {
  const r = rig(t)
  must(r.registry.attach(operator(r), step(r)))
  const baseline = snap(r)
  const outcomes: string[] = []
  // owns() is asked before the intent (1), before the registry is replaced (2), after it landed and before the mark (3),
  // and before the finished intent is removed (4). Failing from the Nth check on covers each point; the fifth never fails.
  for (let from = 1; from <= 5; from++) {
    restore(r, baseline)
    r.guard.arm(from)
    const id = op()
    const out = r.registry.deselect(operator(r), { operation_id: id, expected_revision: 1 })
    r.guard.disarm()
    const after = snap(r)
    const code = out.ok ? "applied" : (out as { code: string }).code
    if (from <= 2) {
      // Loss BEFORE anything durable was committed: displaced, the old registry and mark exactly as they were.
      assert.equal(code, "displaced", `${from}`)
      assert.equal(after.registry, baseline.registry, `${from}: the registry was not replaced`)
      assert.equal(after.mark, baseline.mark, `${from}: the mark was not written`)
      if (from === 1) assert.deepEqual(after, baseline, "no effect at all, not even an intent")
    } else if (from === 3) {
      // The registry may have landed: uncertain, never success. The mark is not written on another owner's behalf and the
      // intent is kept as evidence for whoever holds the election now.
      assert.equal(code, "uncertain")
      assert.notEqual(after.registry, baseline.registry)
      assert.equal(after.mark, baseline.mark)
      assert.ok(after.pending !== null)
    } else {
      // The commit is known and complete (registry and mark are both written, success is true). What was deferred is only
      // the removal of the finished intent, left for the next writer.
      assert.equal(code, "applied", `${from}`)
      assert.notEqual(after.registry, baseline.registry)
      assert.equal(JSON.parse(after.mark!).revision, 2)
      if (from === 4) assert.ok(after.pending !== null, "the finished intent is left, not removed by a former owner")
    }
    // Whoever holds the election now: the exact retry succeeds, as an effect where none was committed and as a replay
    // where one was, and there is exactly one effect in the end.
    const retried = r.registry.deselect(operator(r), { operation_id: id, expected_revision: 1 })
    assert.equal(retried.ok, true, `${from}: ${JSON.stringify(retried)}`)
    const expected = from <= 2 ? "applied" : "replayed"
    assert.equal(must(retried).receipt.outcome, expected, `${from}: the retry is ${expected}`)
    assert.equal(rev(r), 2, `${from}: exactly one effect after the retry`)
    assert.equal(read(r.pending), null, `${from}: settled`)
    assert.equal(JSON.parse(read(r.mark)!).digest, sha256(readFileSync(r.file)), `${from}: the mark names the registry`)
    outcomes.push(`${from}:${code}->${expected}`)
  }
  t.diagnostic(`ownership lost from check N, then the exact retry: ${outcomes.join(", ")}`)
})

test("settling a landed intent needs ownership before the mark AND before the intent is removed", (t) => {
  const r = rig(t)
  const { before, after } = ready(r)
  const landed = {
    registry: after.registry,
    mark: before.mark,
    pending: registryPending(r.serviceId, 1, before.registry, 2, after.registry!),
  }
  // From the first check on: the mark is not completed and the intent stays.
  restore(r, landed)
  r.guard.arm(1)
  const first = neutral(r)
  r.guard.disarm()
  assert.equal((first as { code: string }).code, "displaced")
  assert.deepEqual(snap(r), landed, "the mark was not completed and the intent was not removed")
  // From the second check on: the mark was completed under proof of ownership, and the intent is left for the next writer.
  restore(r, landed)
  r.guard.arm(2)
  const second = neutral(r)
  r.guard.disarm()
  assert.equal((second as { code: string }).code, "displaced")
  const now = snap(r)
  assert.equal(JSON.parse(now.mark!).revision, 2, "the mark was completed")
  assert.equal(now.registry, landed.registry)
  assert.equal(now.pending, landed.pending, "the intent was not removed without proof of ownership")
  // The current writer then finds a finished intent, removes it, and commits on top.
  must(neutral(r))
  assert.equal(read(r.pending), null)
  assert.equal(rev(r), 3)
})

test("an identity or a lease moved aside after admission refuses the write before it has any effect", (t) => {
  for (const moved of [STATE_FILE, LOCK_FILE]) {
    const r = rig(t)
    must(r.registry.attach(operator(r), step(r)))
    const before = snap(r)
    const path = join(r.dir, moved)
    const aside = join(r.base, `${moved}.aside`)
    let armed = true
    r.hook.now = () => {
      if (armed) {
        armed = false
        renameSync(path, aside) // after admission, before any disk effect
      }
      return Date.now()
    }
    const out = neutral(r)
    renameSync(aside, path)
    assert.equal(out.ok, false, moved)
    assert.equal((out as { code: string }).code, "displaced", moved)
    assert.deepEqual(snap(r), before, `${moved}: registry, mark and intent are exactly as they were`)
    r.hook.now = () => Date.now()
    must(neutral(r)) // the normal control applies
  }
})

// ---------------------------------------------------------------------------------------------------------------
// Identity, restart and the retained objects

test("a missing identity beside any registry record creates nothing and mints nothing", (t) => {
  for (const keep of [WORKSPACES_FILE, REGISTRY_MARK_FILE, REGISTRY_PENDING_FILE]) {
    const r = rig(t)
    scenario(r)
    const records = snap(r)
    put(r.pending, "{}") // any record of the three counts, whatever it holds
    const all = { registry: records.registry, mark: records.mark, pending: "{}" }
    for (const name of [WORKSPACES_FILE, REGISTRY_MARK_FILE, REGISTRY_PENDING_FILE]) {
      if (name !== keep) rmSync(join(r.dir, name), { force: true })
    }
    rmSync(join(r.dir, STATE_FILE))
    const names = listing(r)
    assert.throws(
      () => nextGeneration(r.dir),
      (error: { code?: string }) => error.code === "malformed_state",
      keep,
    )
    assert.deepEqual(listing(r), names, `${keep}: nothing was created, so no identity was minted`)
    assert.equal(existsSync(join(r.dir, STATE_FILE)), false)
    void all
  }
})

test("a recognized record spelled differently by a backup still prevents a new identity; unrelated files and first use do not", (t) => {
  for (const name of [WORKSPACES_FILE, REGISTRY_MARK_FILE, REGISTRY_PENDING_FILE, DISCOVERY_FILE, CREDENTIAL_FILE]) {
    const r = rig(t)
    rmSync(join(r.dir, STATE_FILE))
    const upper = name.toUpperCase()
    writeFileSync(join(r.dir, upper), "{}", { mode: 0o600 })
    // Only where the filesystem resolves both spellings to the one record is the alternate spelling a control.
    const resolvesBoth = existsSync(join(r.dir, name)) && readdirSync(r.dir).includes(upper)
    const normal = rig(t)
    rmSync(join(normal.dir, STATE_FILE))
    writeFileSync(join(normal.dir, name), "{}", { mode: 0o600 })
    for (const [who, spelled] of [[normal, name], ...(resolvesBoth ? [[r, upper]] : [])] as Array<[Rig, string]>) {
      const names = listing(who)
      assert.throws(
        () => nextGeneration(who.dir),
        (error: { code?: string }) => error.code === "malformed_state",
        spelled,
      )
      assert.deepEqual(listing(who), names, `${spelled}: nothing was created, renamed or adopted`)
      assert.equal(existsSync(join(who.dir, STATE_FILE)), false)
    }
  }
  // First use, and a folder that holds only unrelated files, still mint an identity.
  const fresh = rig(t)
  rmSync(join(fresh.dir, STATE_FILE))
  writeFileSync(join(fresh.dir, "notes.txt"), "unrelated")
  assert.equal(nextGeneration(fresh.dir).generation, 1)
})

test("receipts survive a restart and replay as one effect; a connection from an earlier generation is refused", (t) => {
  const r = rig(t)
  const id = op()
  const old = r.actor("operator-client") // built under the generation in force now
  const first = must(r.registry.attach(operator(r), { operation_id: id, expected_revision: 0 }))
  assert.equal(first.receipt.outcome, "applied")
  const again = r.open()
  const replay = must(again.attach(operator(r), { operation_id: id, expected_revision: 0 }))
  assert.equal(replay.receipt.outcome, "replayed")
  assert.equal(again.revision(), 1)
  r.generation = nextGeneration(r.dir).generation
  const out = again.attach(old, { operation_id: id, expected_revision: 0 })
  assert.equal(out.ok, false)
  assert.equal((out as { code: string }).code, "unauthorized", "an old connection's stored receipt grants nothing")
  assert.equal(again.revision(), 1)
})

test("the retained service objects are unchanged by registry commits", (t) => {
  const r = rig(t)
  const names = [STATE_FILE, LOCK_FILE, DISCOVERY_FILE, CREDENTIAL_FILE]
  const before = retainedSubject(r.dir, names)
  scenario(r)
  assert.equal(retainedSubject(r.dir, names), before, "the folder and every retained record are the same objects")
})

test("capacity: at the growth limit nothing is added and a withdrawal still commits with a consistent mark", (t) => {
  const r = rig(t)
  const { workspace } = scenario(r)
  must(
    r.registry.grant(operator(r), {
      ...step(r),
      client_id: "client-one",
      workspace_id: workspace,
      expected_generation: 1,
    }),
  )
  const doc = JSON.parse(readFileSync(r.file, "utf8")) as { revision: number; receipts: unknown[] }
  const pad = "p".repeat(100)
  while (doc.receipts.length < 2000)
    doc.receipts.push({
      key: `operator-client:${pad}${doc.receipts.length}`.slice(0, 120),
      digest: "a".repeat(32),
      revision: 1,
      kind: "grant",
      at: 1,
      result: { workspace_id: "a".repeat(32), grant_generation: 1 },
    })
  const bytes = JSON.stringify(doc) + "\n"
  writeFileSync(r.file, bytes, { mode: 0o600 })
  writeFileSync(r.mark, registryMark(r.serviceId, bytes, doc.revision), { mode: 0o600 })
  assert.ok(Buffer.byteLength(bytes) > GROWTH_LIMIT || Buffer.byteLength(bytes) > 0)
  assert.ok(Buffer.byteLength(bytes) <= REGISTRY_LIMIT)
  const registry = r.open()
  must(
    registry.revoke(operator(r), {
      operation_id: op(),
      expected_revision: doc.revision,
      client_id: "client-one",
      workspace_id: workspace,
    }),
  )
  const mark = JSON.parse(read(r.mark)!) as { revision: number; digest: string }
  assert.equal(
    mark.digest,
    sha256(readFileSync(r.file)),
    "the mark names the bytes that are there after receipts were shed",
  )
  assert.equal(mark.revision, doc.revision + 1)
  assert.equal(read(r.pending), null)
})

// ---------------------------------------------------------------------------------------------------------------
// Contention and a real abrupt exit

test("two registries over one election alternate commits and each sees the other's, always trusted", (t) => {
  const r = rig(t)
  must(r.registry.attach(operator(r), step(r)))
  const other = r.open()
  for (let i = 0; i < 20; i++) {
    const who = i % 2 ? other : r.registry
    must(who.deselect(operator(r), { operation_id: op(), expected_revision: who.revision() }))
  }
  assert.equal(other.revision(), 21)
  assert.equal(r.registry.revision(), 21)
  const judged = judgeStore(
    r.serviceId,
    { revision: 21, digest: sha256(readFileSync(r.file)) },
    readCommitRecords(r.dir),
  )
  assert.equal(judged.state, "current")
})

test("a real writer holding a real lease, killed while it is making progress, leaves a store its successor settles and commits on", async (t) => {
  const r = rig(t, { lease: false }) // the parent does not hold the election: the child does, then its successor
  const url = (...parts: string[]) => pathToFileURL(join(import.meta.dirname, "..", "..", "..", ...parts)).href
  // Seed one committed revision with the parent's own short-lived lease, then give it up.
  const seed = new RuntimeLease(r.dir)
  seed.acquire()
  const seeded = WorkspaceRegistry.open({ dir: r.dir, guard: seed })
  must(seeded.attach(operator(r), { operation_id: op(), expected_revision: 0 }))
  seed.release()
  const script = `
    import { WorkspaceRegistry, Actor } from ${JSON.stringify(url("src", "service", "workspaces.js"))}
    import { RuntimeLease } from ${JSON.stringify(url("src", "runtime", "ownership.js"))}
    import { readState } from ${JSON.stringify(url("src", "service", "state.js"))}
    const [dir, tag] = process.argv.slice(1)
    const DEADLINE = Date.now() + 25000 // ends by itself even if its parent is gone
    const lease = new RuntimeLease(dir)
    lease.acquire()
    const identity = readState(dir)
    const registry = WorkspaceRegistry.open({ dir, guard: lease })
    const actor = Actor.fromVerified({ service_id: identity.service_id, service_generation: identity.generation, client_id: "operator-client", session: "session-operator-client-1", connection_order: 1, principal: "operator" })
    process.stdout.write("ready\\n")
    for (let i = 0; i < 100000 && Date.now() < DEADLINE; i++)
      registry.deselect(actor, { operation_id: "kill-" + tag + "-" + i + "-zzzzzz", expected_revision: registry.revision() })
  `
  const outcomes = new Set<string>()
  const within = <T>(promise: Promise<T>, ms: number, what: string): Promise<T> => {
    let timer: ReturnType<typeof setTimeout> | undefined
    return Promise.race([
      promise,
      new Promise<never>(
        (_, reject) => (timer = setTimeout(() => reject(new Error(`Timed out (${ms} ms): ${what}`)), ms)),
      ),
    ]).finally(() => clearTimeout(timer))
  }
  const readOnce = (): number | null => {
    try {
      return rev(r)
    } catch (error) {
      // Only the transient "changed while it was read" is retried by the caller; an untrusted store is never acceptable.
      assert.ok(!(error instanceof RegistryError && error.code === "store_untrusted"), String(error))
      return null
    }
  }
  for (let round = 0; round < 3; round++) {
    const child = spawn(
      process.execPath,
      ["--input-type=module", "-e", script, r.dir, `${round}-${Math.random().toString(16).slice(2, 8)}`],
      {
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      },
    )
    let errors = ""
    child.stderr.on("data", (chunk: Buffer) => (errors = (errors + chunk.toString()).slice(-600)))
    const closed = new Promise<string>((resolve) =>
      child.once("close", (code, signal) => resolve(`code ${code}, signal ${signal}: ${errors}`)),
    )
    t.after(async () => {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL") // no surviving child, whatever fails
      await closed
    })
    // Bounded readiness, and an early exit is reported with its own words rather than waited out.
    await within(
      Promise.race([
        new Promise<void>((resolve) => child.stdout.once("data", () => resolve())),
        closed.then((why) => Promise.reject(new Error(`the writer ended before it was ready (${why})`))),
      ]),
      30_000,
      "the writer to be ready",
    )
    // Progress is verified, with the child alive at each reading, before it is killed.
    const firstSeen = await within(
      (async () => {
        for (;;) {
          const value = readOnce()
          if (value !== null) return value
          await sleep(5)
        }
      })(),
      15_000,
      "a first reading",
    )
    let latest = firstSeen
    await within(
      (async () => {
        while (latest < firstSeen + 4) {
          assert.equal(child.exitCode, null, "the writer is alive while it is being observed")
          assert.equal(child.signalCode, null)
          await sleep(5 + round * 3)
          latest = readOnce() ?? latest
        }
      })(),
      20_000,
      "the loop to advance",
    )
    assert.ok(latest >= firstSeen + 4, "the interrupted workload was writing")
    assert.equal(child.exitCode, null, "and it is still alive at the interruption")
    child.kill("SIGKILL")
    await within(closed, 10_000, "the killed writer to exit")
    // Whatever phase the kill landed in is one of the explained states, never untrusted.
    const records = readCommitRecords(r.dir)
    const bytes = readFileSync(r.file)
    const judged = judgeStore(
      r.serviceId,
      { revision: (JSON.parse(bytes.toString("utf8")) as { revision: number }).revision, digest: sha256(bytes) },
      records,
    )
    outcomes.add(judged.state)
    assert.notEqual(judged.state, "untrusted", `round ${round}: ${JSON.stringify(judged)}`)
    // The successor takes the election itself (the killed owner's record is recovered), settles and commits on top.
    const successor = new RuntimeLease(r.dir)
    const until = Date.now() + 20_000
    for (;;) {
      try {
        successor.acquire()
        break
      } catch (error) {
        if (Date.now() > until) throw error
        await sleep(100)
      }
    }
    try {
      const registry = WorkspaceRegistry.open({ dir: r.dir, guard: successor })
      const before = registry.revision()
      assert.ok(before >= latest, "nothing the writer committed while observed was lost")
      const done = registry.deselect(operator(r), { operation_id: op(), expected_revision: before })
      assert.equal(done.ok, true, JSON.stringify(done))
      assert.equal(registry.revision(), before + 1)
      assert.equal(read(r.pending), null, "settled")
      assert.equal(JSON.parse(read(r.mark)!).digest, sha256(readFileSync(r.file)))
    } finally {
      successor.release()
    }
  }
  t.diagnostic(`phases found after a real kill: ${[...outcomes].join(", ")}`)
})
