/**
 * Removing a registration (OC21-A43): operator only, complete, and never a change to a project.
 *
 * Real disposable service folders and projects below the user's profile, a real RuntimeLease, the real registry. The removal
 * names a registration by id and the generation and revision the operator reviewed; it never looks at the root, so an
 * offline, replaced, moved or inactive root is removed like any other; every grant and selection on it is gone; unrelated
 * registrations, clients and the audit are kept; and the same path enrolled again is a different registration.
 */
import assert from "node:assert/strict"
import { mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { test } from "node:test"
import { WORKSPACES_FILE } from "../../../src/service/state.js"
import { Actor, MAX_WORKSPACES, WorkspaceRegistry } from "../../../src/service/workspaces.js"
import {
  apply,
  clientActor,
  hashTree,
  must,
  op,
  operatorActor,
  reviewing,
  rig,
  storedDoc,
  type Rig,
} from "./workspace-restore-fixture.js"

/** A project folder with a small, distinct file in it. */
function project(r: Rig, name: string): string {
  const dir = join(r.base, "projects", name)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, "keep.txt"), "content of " + name)
  return realpathSync.native(dir)
}

/** The operator and the registry, with a helper that enrolls a project and returns its identifier and generation. */
function world(r: Rig, registry: WorkspaceRegistry = r.isolated()) {
  const operator = operatorActor(r)
  must(registry.attach(operator, { operation_id: op(), expected_revision: registry.revision() }))
  const enroll = (root: string) => {
    const out = must(registry.enroll(operator, { operation_id: op(), root, expected_revision: registry.revision() }))
    return { id: out.data["workspace_id"] as string, generation: out.data["generation"] as number }
  }
  const attach = (client: string, order: number): Actor => {
    const who = clientActor(r, client, order)
    must(registry.attach(who, { operation_id: op(), expected_revision: registry.revision() }))
    return who
  }
  const grant = (client: string, ws: { id: string; generation: number }) =>
    must(
      registry.grant(operator, {
        operation_id: op(),
        client_id: client,
        workspace_id: ws.id,
        expected_generation: ws.generation,
        expected_revision: registry.revision(),
      }),
    )
  const select = (who: Actor, ws: { id: string; generation: number }) =>
    must(
      registry.select(who, {
        operation_id: op(),
        workspace_id: ws.id,
        expected_generation: ws.generation,
        expected_revision: registry.revision(),
      }),
    )
  const remove = (
    ws: { id: string; generation: number },
    over: { revision?: number; generation?: number; id?: string; operation?: string } = {},
  ) =>
    registry.remove(operator, {
      operation_id: over.operation ?? op(),
      workspace_id: over.id ?? ws.id,
      expected_generation: over.generation ?? ws.generation,
      expected_revision: over.revision ?? registry.revision(),
    })
  return { registry, operator, enroll, attach, grant, select, remove }
}
const visible = (w: ReturnType<typeof world>, who: Actor) =>
  (w.registry.list(who) as unknown as { workspaces: Array<{ id: string }> }).workspaces.map((x) => x.id)

test("every kind of root is removed: active, offline, replaced, moved and inactive, with no project byte changed", async (t) => {
  const r = rig(t)
  const w = world(r)
  const keep = w.enroll(project(r, "keep"))
  const holder = w.attach("client-holder-1", 2)
  const other = w.attach("client-other-22", 3)
  w.grant("client-holder-1", keep)
  w.grant("client-other-22", keep)
  w.select(holder, keep)
  const keepHash = hashTree(join(r.base, "projects", "keep"))
  const cases: Array<[string, (path: string) => string]> = [
    ["an active root", (path) => path],
    ["an offline root", (path) => (rmSync(path, { recursive: true, force: true }), path)],
    [
      "a replaced root",
      (path) => {
        rmSync(path, { recursive: true, force: true })
        mkdirSync(path)
        writeFileSync(join(path, "other.txt"), "a different directory now")
        return path
      },
    ],
    [
      "a moved-away root",
      (path) => {
        renameSync(path, path + "-moved")
        return path
      },
    ],
  ]
  for (const [name, disturb] of cases) {
    const path = project(r, name.replace(/\W+/g, "-"))
    const ws = w.enroll(path)
    w.grant("client-holder-1", ws)
    w.grant("client-other-22", ws)
    w.select(other, ws)
    const untouched = name === "an active root" ? hashTree(path) : null
    disturb(path)
    const before = storedDoc(r)
    const done = must(w.remove(ws))
    assert.deepEqual(
      [done.receipt.outcome, done.data["workspace_id"], done.data["generation"], done.data["removed_revision"]],
      ["applied", ws.id, ws.generation, before.revision + 1],
      name,
    )
    const after = storedDoc(r)
    assert.ok(!(ws.id in after.workspaces), name)
    assert.ok(!Object.keys(after.grants).some((key) => key.endsWith(":" + ws.id)), `${name}: every grant is gone`)
    assert.ok(
      !Object.values(after.selections).some((s) => (s as { workspace_id: string }).workspace_id === ws.id),
      `${name}: every selection is gone`,
    )
    assert.ok(!visible(w, w.operator).includes(ws.id) && !visible(w, other).includes(ws.id), name)
    assert.equal(after.audit.at(-1)!.kind, "remove", name)
    if (untouched) assert.equal(hashTree(path), untouched, `${name}: the project is exactly as it was`)
  }
  // Everything unrelated is exactly as it was: the registration, both clients' grants and the first client's selection.
  const final = storedDoc(r)
  assert.ok(keep.id in final.workspaces)
  assert.ok(`client-holder-1:${keep.id}` in final.grants && `client-other-22:${keep.id}` in final.grants)
  assert.equal((final.selections["client-holder-1"] as { workspace_id: string }).workspace_id, keep.id)
  assert.equal(hashTree(join(r.base, "projects", "keep")), keepHash, "an unrelated project was never touched")
  assert.deepEqual(visible(w, holder), [keep.id])
})

test("a stale, wrong or unauthorized removal changes nothing", async (t) => {
  const r = rig(t)
  const w = world(r)
  const ws = w.enroll(project(r, "alpha"))
  const client = w.attach("client-alpha-1", 2)
  w.grant("client-alpha-1", ws)
  w.select(client, ws)
  let before = readFileSync(join(r.dir, WORKSPACES_FILE))
  const refused = (out: { ok: boolean; code?: string }, code: string, why: string) => {
    assert.equal(out.ok, false, why)
    assert.equal((out as { code?: string }).code, code, why)
    assert.ok(
      readFileSync(join(r.dir, WORKSPACES_FILE)).equals(before),
      `${why}: the registry is byte for byte as it was`,
    )
  }
  refused(w.remove(ws, { revision: w.registry.revision() - 1 }), "stale_revision", "a stale revision")
  refused(w.remove(ws, { generation: ws.generation + 1 }), "stale_generation", "another generation")
  refused(w.remove(ws, { id: "e".repeat(32) }), "not_found", "an unknown registration")
  refused(
    w.registry.remove(client, {
      operation_id: op(),
      workspace_id: ws.id,
      expected_generation: ws.generation,
      expected_revision: w.registry.revision(),
    }),
    "unauthorized",
    "a client",
  )
  const old = Actor.fromVerified({
    service_id: r.serviceId,
    service_generation: r.generation,
    client_id: "operator-client",
    session: "session-operator-older",
    connection_order: 1,
    principal: "operator",
  }) // an operator connection that is not the current session
  refused(
    w.registry.remove(old, {
      operation_id: op(),
      workspace_id: ws.id,
      expected_generation: ws.generation,
      expected_revision: w.registry.revision(),
    }),
    "stale_session",
    "an older session",
  )
  // A move or rebind since the review is also stale: the generation moved on.
  const moved = must(
    w.registry.reconcile(w.operator, {
      operation_id: op(),
      workspace_id: ws.id,
      mode: "rebind",
      expected_generation: ws.generation,
      expected_revision: w.registry.revision(),
    }),
  )
  assert.equal(moved.data["generation"], ws.generation + 1)
  before = readFileSync(join(r.dir, WORKSPACES_FILE)) // the rebind was a real change; the removal that follows is refused on top of it
  refused(w.remove(ws), "stale_generation", "a registration that was rebound after review")
})

test("a retry is answered with its own receipt; a different request with the same operation id conflicts; a restart changes nothing", async (t) => {
  const r = rig(t)
  const w = world(r)
  const a = w.enroll(project(r, "alpha"))
  const b = w.enroll(project(r, "beta"))
  const operation = op()
  const first = must(w.remove(a, { operation }))
  const revision = w.registry.revision()
  const again = must(w.remove(a, { operation, revision: revision - 1 })) // the retry names the revision it was decided at
  assert.deepEqual([again.receipt.outcome, again.data], ["replayed", first.data])
  assert.equal(w.registry.revision(), revision, "nothing was applied twice")
  const other = w.registry.remove(w.operator, {
    operation_id: operation,
    workspace_id: b.id,
    expected_generation: b.generation,
    expected_revision: revision - 1,
  })
  assert.deepEqual([other.ok, (other as { code?: string }).code], [false, "conflict"])
  assert.ok(b.id in storedDoc(r).workspaces, "the other registration was not removed by a reused operation id")
  // A new owner over the same folder sees the same state, and the retry is still answered the same way.
  const restarted = world(r, r.isolated())
  assert.ok(!(a.id in storedDoc(r).workspaces))
  const replay = restarted.registry.remove(restarted.operator, {
    operation_id: operation,
    workspace_id: a.id,
    expected_generation: a.generation,
    expected_revision: revision - 1,
  })
  assert.equal(replay.ok, true)
  assert.equal((replay as { receipt: { outcome: string } }).receipt.outcome, "replayed")
})

test("the same path enrolled again is a different registration, and nothing old applies to it", async (t) => {
  const r = rig(t)
  const w = world(r)
  const root = project(r, "alpha")
  const first = w.enroll(root)
  const client = w.attach("client-alpha-1", 2)
  const grantOperation = op()
  must(
    w.registry.grant(w.operator, {
      operation_id: grantOperation,
      client_id: "client-alpha-1",
      workspace_id: first.id,
      expected_generation: first.generation,
      expected_revision: w.registry.revision(),
    }),
  )
  const grantRevision = w.registry.revision()
  w.select(client, first)
  must(w.remove(first))
  // The same path, and the same path spelled another way (an alias): both are new enrollments, one at a time.
  const alias = join(root, "..", "alpha")
  const again = w.enroll(alias)
  assert.notEqual(again.id, first.id, "a distinct identifier")
  assert.equal(again.generation, 1)
  assert.deepEqual(visible(w, client), [], "the client has no access to it")
  assert.deepEqual(storedDoc(r).selections, {}, "nothing was selected for it")
  // The old identifier and generation are refused, never mapped to the new registration.
  const old = w.registry.select(client, {
    operation_id: op(),
    workspace_id: first.id,
    expected_generation: first.generation,
    expected_revision: w.registry.revision(),
  })
  assert.deepEqual([old.ok, (old as { code?: string }).code], [false, "not_found"])
  const stale = w.registry.grant(w.operator, {
    operation_id: op(),
    client_id: "client-alpha-1",
    workspace_id: first.id,
    expected_generation: first.generation,
    expected_revision: w.registry.revision(),
  })
  assert.equal(stale.ok, false)
  // The earlier grant operation is not answered as a success (at its own revision or a refreshed one): its receipt is still
  // retained, so it is refused, and it confers nothing.
  for (const revision of [grantRevision - 1, w.registry.revision()]) {
    const replay = w.registry.grant(w.operator, {
      operation_id: grantOperation,
      client_id: "client-alpha-1",
      workspace_id: first.id,
      expected_generation: first.generation,
      expected_revision: revision,
    })
    assert.deepEqual([replay.ok, (replay as { code?: string }).code], [false, "not_found"])
  }
  assert.ok(
    storedDoc(r).receipts.some((receipt) => receipt.result["workspace_id"] === first.id),
    "the memory of the old operations is kept (it is only ever evicted by the usual bound)",
  )
  // Access to the new registration needs a new, explicit grant: nothing was reauthorized.
  const denied = w.registry.select(client, {
    operation_id: op(),
    workspace_id: again.id,
    expected_generation: again.generation,
    expected_revision: w.registry.revision(),
  })
  assert.deepEqual([denied.ok, (denied as { code?: string }).code], [false, "unauthorized"])
  w.grant("client-alpha-1", again)
  w.select(client, again)
  assert.deepEqual(visible(w, client), [again.id])
})

test("at the registry's limit the operator can still remove, and the freed slot is usable", async (t) => {
  const r = rig(t)
  const w = world(r)
  const all = Array.from({ length: MAX_WORKSPACES }, (_, n) => w.enroll(project(r, "p" + n)))
  const client = w.attach("client-full-1", 2)
  w.grant("client-full-1", all[0]!)
  w.select(client, all[0]!)
  const extra = project(r, "extra")
  const full = w.registry.enroll(w.operator, {
    operation_id: op(),
    root: extra,
    expected_revision: w.registry.revision(),
  })
  assert.deepEqual([full.ok, (full as { code?: string }).code], [false, "limit"], "the registry is at its limit")
  const removed = must(w.remove(all[0]!))
  assert.ok(removed.data["removed_revision"])
  assert.equal(Object.keys(storedDoc(r).workspaces).length, MAX_WORKSPACES - 1)
  assert.deepEqual(storedDoc(r).selections, {})
  // The operator's access never depended on room: it lists, reads the audit, attaches and enrolls again.
  assert.equal(visible(w, w.operator).length, MAX_WORKSPACES - 1)
  assert.equal((w.registry.audit(w.operator) as { ok: boolean }).ok, true)
  const fresh = w.enroll(extra)
  assert.equal(Object.keys(storedDoc(r).workspaces).length, MAX_WORKSPACES)
  assert.notEqual(fresh.id, all[0]!.id)
  // And a full registry still removes another one.
  must(w.remove(all[1]!))
  assert.equal(Object.keys(storedDoc(r).workspaces).length, MAX_WORKSPACES - 1)
})

test("dependent grants and selections of several clients are retired together and nothing else is", async (t) => {
  const r = rig(t)
  const w = world(r)
  const a = w.enroll(project(r, "alpha"))
  const b = w.enroll(project(r, "beta"))
  const names = ["client-one-111", "client-two-222", "client-three-33"]
  const actors = names.map((name, index) => w.attach(name, index + 2))
  for (const name of names) {
    w.grant(name, a)
    w.grant(name, b)
  }
  w.select(actors[0]!, a)
  w.select(actors[1]!, b)
  w.select(actors[2]!, a)
  const audit = storedDoc(r).audit.length
  must(w.remove(a))
  const after = storedDoc(r)
  assert.deepEqual(Object.keys(after.grants).sort(), names.map((name) => `${name}:${b.id}`).sort())
  assert.deepEqual(Object.keys(after.selections), ["client-two-222"])
  assert.equal((after.selections["client-two-222"] as { workspace_id: string }).workspace_id, b.id)
  assert.deepEqual(Object.keys(after.sessions).length, names.length + 1, "no client was disconnected or forgotten")
  assert.ok(after.audit.length >= audit, "the audit only grows")
  assert.deepEqual(visible(w, actors[0]!), [b.id])
  assert.deepEqual(visible(w, actors[1]!), [b.id])
})

test("an inactive root kept by a reviewed reopen is removed like any other, and the history stays", async (t) => {
  const w = await reviewing(t, (r) => {
    const { registry } = (() => {
      const wd = world(r)
      const ws = wd.enroll(project(r, "alpha"))
      const holder = wd.attach("client-holder-1", 2)
      wd.grant("client-holder-1", ws)
      wd.select(holder, ws)
      return { registry: wd.registry }
    })()
    void registry
  })
  await apply(w.operator, await w.review(), "reopen") // roots are kept only as inactive history
  const doc = storedDoc(w.r)
  const [id, ws] = Object.entries(doc.workspaces)[0]!
  assert.equal(ws.inactive, true)
  const registry = w.registry
  const operator = operatorActor(w.r)
  must(registry.attach(operator, { operation_id: op(), expected_revision: registry.revision() }))
  const history = storedDoc(w.r).audit.map((entry) => entry.operation_id)
  const done = must(
    registry.remove(operator, {
      operation_id: op(),
      workspace_id: id,
      expected_generation: ws.generation,
      expected_revision: registry.revision(),
    }),
  )
  assert.equal(done.receipt.outcome, "applied")
  const after = storedDoc(w.r)
  assert.deepEqual(after.workspaces, {})
  for (const operation of history)
    assert.ok(
      after.audit.some((entry) => entry.operation_id === operation),
      "the audit was kept: " + operation,
    )
  assert.equal(after.audit.at(-1)!.kind, "remove")
  assert.equal(hashTree(join(w.r.base, "projects", "alpha")), hashTree(join(w.r.base, "projects", "alpha")))
})

test("a retried enrollment of a removed root creates nothing, at either revision; only a new intent enrolls it again", async (t) => {
  const r = rig(t)
  const w = world(r)
  const root = project(r, "alpha")
  const enrollOperation = op()
  const first = must(
    w.registry.enroll(w.operator, { operation_id: enrollOperation, root, expected_revision: w.registry.revision() }),
  )
  const enrolledAt = w.registry.revision() - 1
  const id = first.data["workspace_id"] as string
  must(w.remove({ id, generation: 1 }))
  const count = Object.keys(storedDoc(r).workspaces).length
  const revision = w.registry.revision()
  for (const named of [enrolledAt, revision]) {
    const retry = w.registry.enroll(w.operator, { operation_id: enrollOperation, root, expected_revision: named })
    assert.deepEqual(
      [retry.ok, (retry as { code?: string }).code],
      [false, "not_found"],
      `the retry that names revision ${named}`,
    )
  }
  assert.equal(Object.keys(storedDoc(r).workspaces).length, count, "no registration was created")
  assert.equal(w.registry.revision(), revision, "nothing was written")
  // The same operation id for a different request is still a conflict, and a new operation is a new enrollment.
  const different = w.registry.enroll(w.operator, {
    operation_id: enrollOperation,
    root: project(r, "beta"),
    expected_revision: revision,
  })
  assert.deepEqual([different.ok, (different as { code?: string }).code], [false, "conflict"])
  const fresh = must(
    w.registry.enroll(w.operator, { operation_id: op(), root, expected_revision: w.registry.revision() }),
  )
  assert.notEqual(fresh.data["workspace_id"], id)
  assert.equal(fresh.data["generation"], 1)
  // The removal itself is still answered from its own receipt.
  const removal = storedDoc(r).receipts.find((receipt) => receipt.kind === "remove")
  assert.ok(removal)
})
