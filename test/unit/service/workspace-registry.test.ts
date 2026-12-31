/**
 * OC21-A13: the durable user-level workspace registry. Disposable private profiles under the user's profile folder
 * (as A06), real directories as project roots, no transport, no live service, host or user configuration.
 */
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import {
  cpSync,
  existsSync,
  readdirSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { homedir, tmpdir } from "node:os"
import { basename, join, sep } from "node:path"
import { pathToFileURL } from "node:url"
import { createHash } from "node:crypto"
import { test, type TestContext } from "node:test"
import { projectBinding } from "../../../src/core/document.js"
import { emptyState } from "../../../src/core/store.js"
import { emptyOrchestratorState } from "../../../src/orchestrator/state.js"
import { RuntimeLease } from "../../../src/runtime/ownership.js"
import { registryMark, REGISTRY_MARK_FILE } from "../../../src/service/registry-commit.js"
import { nextGeneration } from "../../../src/service/state.js"
import {
  Actor,
  GROWTH_LIMIT,
  MAX_AUDIT,
  MAX_CLIENTS,
  RESERVED_OPERATOR_CLIENTS,
  REGISTRY_LIMIT,
  WORKSPACES_FILE,
  WorkspaceRegistry,
  type VerifiedConnection,
} from "../../../src/service/workspaces.js"

let counter = 0
const op = () => `op-${String(++counter).padStart(6, "0")}-${Math.random().toString(16).slice(2, 8)}`

interface Rig {
  base: string
  dir: string
  serviceId: string
  generation: number
  lease: RuntimeLease
  registry: WorkspaceRegistry
  actor: (client: string, principal?: "operator" | "client", session?: string) => Actor
  root: (name: string, parent?: string) => string
  file: string
}

/** A private profile directly under the user's profile (as A06's tests), with the service identity and a held lease. */
function rig(t: TestContext): Rig {
  const base = realpathSync.native(mkdtempSync(join(process.platform === "win32" ? homedir() : tmpdir(), "OC21-A13-")))
  const dir = join(base, "service")
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const identity = nextGeneration(dir)
  const lease = new RuntimeLease(dir)
  lease.acquire()
  t.after(() => {
    try {
      lease.release()
    } catch {
      /* a mutex left by a killed process is recovered by its successor; the folder goes either way */
    } finally {
      rmSync(base, { recursive: true, force: true })
    }
  })
  const make = (generation: number) => ({
    service_id: identity.service_id,
    generation,
  })
  void make
  const registry = WorkspaceRegistry.open({ dir, guard: lease })
  const state: Rig = {
    base,
    dir,
    serviceId: identity.service_id,
    generation: identity.generation,
    lease,
    registry,
    file: join(dir, WORKSPACES_FILE),
    actor: (client, principal = "operator", session = `session-${client}-1`) =>
      Actor.fromVerified({
        service_id: identity.service_id,
        service_generation: state.generation,
        client_id: client,
        session,
        // The service's own order, here taken from the number a session id ends with (session-x-7 is order 7).
        connection_order: Number(/(\d+)$/.exec(session)?.[1] ?? 1),
        principal,
      } satisfies VerifiedConnection),
    root: (name, parent = "projects") => {
      const path = join(base, parent, name)
      mkdirSync(path, { recursive: true })
      return realpathSync.native(path)
    },
  }
  return state
}

/** A valid project state document bound to `root` (and optionally naming another worktree on a channel). */
const boundState = (root: string, extra: Record<string, unknown> = {}) =>
  JSON.stringify({ ...emptyState(), project_binding: projectBinding(root), ...extra })
const project = (root: string, files: Record<string, string>) => {
  mkdirSync(join(root, ".opencomms"), { recursive: true })
  for (const [name, text] of Object.entries(files)) writeFileSync(join(root, ".opencomms", name), text)
}

const rev = (r: Rig) => r.registry.revision()
const attach = (r: Rig, a: Actor) => {
  const out = r.registry.attach(a, { operation_id: op(), expected_revision: rev(r) })
  assert.equal(out.ok, true, JSON.stringify(out))
  return out
}
const enroll = (r: Rig, root: string, name?: string) =>
  r.registry.enroll(r.actor("operator-client"), {
    operation_id: op(),
    root,
    ...(name ? { name } : {}),
    expected_revision: rev(r),
  })
const must = <T extends { ok: boolean }>(out: T): Extract<T, { ok: true }> => {
  assert.equal(out.ok, true, JSON.stringify(out))
  return out as Extract<T, { ok: true }>
}
const fail = (out: { ok: boolean; code?: string }, code: string) => {
  assert.equal(out.ok, false, "expected a refusal")
  assert.equal(out.code, code, JSON.stringify(out))
}
/**
 * Fixture only: leave the registry as a legitimate commit of this document would have (OC21-A44). The bytes are written
 * and the mark that a real commit writes beside them is built with the production builder; nothing is relaxed.
 */
function leaveAsCommitted(r: Rig, doc: { revision: number }): void {
  const bytes = JSON.stringify(doc) + "\n"
  writeFileSync(r.file, bytes)
  writeFileSync(join(r.dir, REGISTRY_MARK_FILE), registryMark(r.serviceId, bytes, doc.revision))
}

const digest = (r: Rig) => createHash("sha256").update(readFileSync(r.file)).digest("hex")
const operator = (r: Rig) => r.actor("operator-client")

test("four roots, two with the same name: distinct registrations, passive reads, and a restart", (t) => {
  const r = rig(t)
  attach(r, operator(r))
  const roots = [r.root("app", "one"), r.root("app", "two"), r.root("lib"), r.root("docs")]
  const ids = roots.map((root, i) => must(enroll(r, root, i < 2 ? "app" : undefined)).data["workspace_id"] as string)
  assert.equal(new Set(ids).size, 4)
  const listed = must(r.registry.list(operator(r))).workspaces
  assert.deepEqual(listed.map((w) => w.name).sort(), ["app", "app", "docs", "lib"])
  assert.ok(listed.every((w) => w.status === "ready"))
  assert.equal(listed.filter((w) => w.name === "app").length, 2, "same name, different roots")
  const before = digest(r)
  r.registry.list(operator(r))
  r.registry.audit(operator(r))
  assert.equal(digest(r), before, "passive reads write nothing")
  // A restart: a new instance over the same storage sees the same registry.
  const again = WorkspaceRegistry.open({ dir: r.dir, guard: r.lease })
  assert.equal(again.revision(), rev(r))
  assert.equal(must(again.list(operator(r))).workspaces.length, 4)
  for (const root of roots) assert.ok(!existsSync(join(root, ".opencomms")), "no project was written")
})

test("authority is never taken from arguments: no role, plain objects, clients and stale connections are refused", (t) => {
  const r = rig(t)
  const op1 = operator(r)
  attach(r, op1)
  const root = r.root("a")
  fail(
    r.registry.enroll({ service_id: r.serviceId, principal: "operator" } as never, {
      operation_id: op(),
      root,
      expected_revision: 1,
    }),
    "unauthorized",
  )
  fail(
    r.registry.enroll(op1, { operation_id: op(), root, role: "operator", expected_revision: rev(r) } as never),
    "invalid_request",
  )
  fail(r.registry.enroll(op1, { operation_id: op(), root } as never), "invalid_request") // no expected_revision
  const client = r.actor("client-one", "client")
  attach(r, client)
  fail(r.registry.enroll(client, { operation_id: op(), root, expected_revision: rev(r) }), "unauthorized")
  fail(r.registry.audit(client), "unauthorized")
  // A connection from an earlier service generation is not current any more.
  const old = r.actor("operator-client", "operator", "session-operator-client-1")
  r.generation = nextGeneration(r.dir).generation
  fail(r.registry.enroll(old, { operation_id: op(), root, expected_revision: rev(r) }), "unauthorized")
})

test("aliases, overlaps, copies, metadata that names another root and unverifiable roots are refused; uninitialized roots need no write", (t) => {
  const r = rig(t)
  attach(r, operator(r))
  const a = r.root("a")
  must(enroll(r, a))
  fail(enroll(r, a), "overlap")
  fail(enroll(r, join(a, "child")), "offline")
  const child = r.root("child", "projects/a")
  fail(enroll(r, child), "overlap")
  fail(enroll(r, a + sep + ".." + sep + basename(a)), "alias")
  if (process.platform === "win32") fail(enroll(r, a.toUpperCase()), "alias")
  const link = join(r.base, "link-to-a")
  try {
    symlinkSync(a, link, process.platform === "win32" ? "junction" : "dir")
    fail(enroll(r, link), "alias")
  } catch {
    /* links cannot be created here */
  }
  // A copy carries metadata that names the original root.
  const original = r.root("original")
  mkdirSync(join(original, ".opencomms"))
  writeFileSync(join(original, ".opencomms", "state.json"), boundState(original))
  const copy = join(r.base, "projects", "copy")
  cpSync(original, copy, { recursive: true })
  fail(enroll(r, realpathSync.native(copy)), "copied")
  // The original, with matching metadata, is accepted and its project files are not touched.
  const metaBefore = readFileSync(join(original, ".opencomms", "state.json"), "utf8")
  must(enroll(r, original))
  assert.equal(readFileSync(join(original, ".opencomms", "state.json"), "utf8"), metaBefore)
  // Damaged or linked metadata is unverified, even for an explicit enrollment.
  const damaged = r.root("damaged")
  mkdirSync(join(damaged, ".opencomms"))
  writeFileSync(join(damaged, ".opencomms", "state.json"), "{ not json")
  fail(enroll(r, damaged), "unverified")
  assert.equal(readFileSync(join(damaged, ".opencomms", "state.json"), "utf8"), "{ not json", "left exactly as found")
  // An uninitialized root is accepted without any write.
  const fresh = r.root("fresh")
  must(enroll(r, fresh))
  assert.ok(!existsSync(join(fresh, ".opencomms")))
  fail(enroll(r, join(r.base, "does-not-exist")), "offline")
  writeFileSync(join(r.base, "a-file"), "x")
  fail(enroll(r, join(r.base, "a-file")), "invalid_request")
})

test("moved, copied, replaced and offline roots need explicit reconciliation and never silently adopt anything", (t) => {
  const r = rig(t)
  attach(r, operator(r))
  const client = r.actor("client-one", "client")
  attach(r, client)
  const home = r.root("home")
  const id = must(enroll(r, home)).data["workspace_id"] as string
  must(
    r.registry.grant(operator(r), {
      operation_id: op(),
      client_id: "client-one",
      workspace_id: id,
      expected_generation: 1,
      expected_revision: rev(r),
    }),
  )
  must(
    r.registry.select(client, {
      operation_id: op(),
      workspace_id: id,
      expected_generation: 1,
      expected_revision: rev(r),
    }),
  )

  // Offline: the root vanishes, and the client's selection stops being valid without any write.
  const moved = join(r.base, "projects", "moved")
  renameSync(home, moved)
  assert.equal(must(r.registry.list(operator(r))).workspaces[0]!.status, "offline")
  assert.equal(must(r.registry.selection(client)).selected, null)
  fail(
    r.registry.select(client, {
      operation_id: op(),
      workspace_id: id,
      expected_generation: 1,
      expected_revision: rev(r),
    }),
    "offline",
  )

  // A copy is not the registered directory: `moved` refuses it, a plain `verify` does not exist.
  const copy = join(r.base, "projects", "copy")
  cpSync(moved, copy, { recursive: true })
  fail(
    r.registry.reconcile(operator(r), {
      operation_id: op(),
      workspace_id: id,
      mode: "moved",
      root: realpathSync.native(copy),
      expected_generation: 1,
      expected_revision: rev(r),
    }),
    "replaced",
  )
  // The genuine move, explicitly reconciled: generation moves on, every grant and selection on the old binding ends.
  const out = must(
    r.registry.reconcile(operator(r), {
      operation_id: op(),
      workspace_id: id,
      mode: "moved",
      root: realpathSync.native(moved),
      expected_generation: 1,
      expected_revision: rev(r),
    }),
  )
  assert.equal(out.data["generation"], 2)
  assert.equal(must(r.registry.list(client)).workspaces.length, 0, "the client's access ended with the generation")
  fail(
    r.registry.select(client, {
      operation_id: op(),
      workspace_id: id,
      expected_generation: 1,
      expected_revision: rev(r),
    }),
    "unauthorized",
  )
  assert.ok(must(r.registry.audit(operator(r))).entries.some((e) => e.kind === "reconcile.moved"))

  // Replaced: delete the folder and make a new one at the same path.
  rmSync(moved, { recursive: true, force: true })
  mkdirSync(moved)
  assert.equal(must(r.registry.list(operator(r))).workspaces[0]!.status, "replaced")
  fail(
    r.registry.grant(operator(r), {
      operation_id: op(),
      client_id: "client-one",
      workspace_id: id,
      expected_generation: 2,
      expected_revision: rev(r),
    }),
    "replaced",
  )
  // Rebind is the explicit decision to accept the new identity, and it bumps the generation again.
  const rebound = must(
    r.registry.reconcile(operator(r), {
      operation_id: op(),
      workspace_id: id,
      mode: "rebind",
      expected_generation: 2,
      expected_revision: rev(r),
    }),
  )
  assert.equal(rebound.data["generation"], 3)
  assert.equal(must(r.registry.list(operator(r))).workspaces[0]!.status, "ready")
  assert.ok(
    must(r.registry.audit(operator(r))).entries.some((e) => e.kind === "reconcile.rebind"),
    "distinct from a move",
  )
  // Even an explicit rebind never adopts copied metadata.
  mkdirSync(join(moved, ".opencomms"))
  writeFileSync(
    join(moved, ".opencomms", "state.json"),
    JSON.stringify({ ...emptyState(), project_binding: "0".repeat(64) }),
  )
  fail(
    r.registry.reconcile(operator(r), {
      operation_id: op(),
      workspace_id: id,
      mode: "rebind",
      expected_generation: 3,
      expected_revision: rev(r),
    }),
    "copied",
  )
})

test("two clients keep separate selections, reconnect keeps identity, and an old session is stale", (t) => {
  const r = rig(t)
  attach(r, operator(r))
  const [a, b] = [r.actor("client-aaaa", "client", "session-a-1"), r.actor("client-bbbb", "client", "session-b-1")]
  attach(r, a)
  attach(r, b)
  const w1 = must(enroll(r, r.root("one"))).data["workspace_id"] as string
  const w2 = must(enroll(r, r.root("two"))).data["workspace_id"] as string
  const grant = (client: string, ws: string) =>
    must(
      r.registry.grant(operator(r), {
        operation_id: op(),
        client_id: client,
        workspace_id: ws,
        expected_generation: 1,
        expected_revision: rev(r),
      }),
    )
  grant("client-aaaa", w1)
  grant("client-bbbb", w2)
  must(
    r.registry.select(a, { operation_id: op(), workspace_id: w1, expected_generation: 1, expected_revision: rev(r) }),
  )
  must(
    r.registry.select(b, { operation_id: op(), workspace_id: w2, expected_generation: 1, expected_revision: rev(r) }),
  )
  assert.equal(must(r.registry.selection(a)).selected!.workspace_id, w1)
  assert.equal(must(r.registry.selection(b)).selected!.workspace_id, w2)
  assert.deepEqual(
    must(r.registry.list(a)).workspaces.map((w) => w.id),
    [w1],
    "a client sees only what it was granted",
  )
  fail(
    r.registry.select(a, { operation_id: op(), workspace_id: w2, expected_generation: 1, expected_revision: rev(r) }),
    "unauthorized",
  )
  // Reconnect: same client id, new session. The selection persists; the old session is denied.
  const again = r.actor("client-aaaa", "client", "session-a-2")
  attach(r, again)
  assert.equal(must(r.registry.selection(again)).selected!.workspace_id, w1)
  fail(r.registry.deselect(a, { operation_id: op(), expected_revision: rev(r) }), "stale_session")
  must(r.registry.deselect(again, { operation_id: op(), expected_revision: rev(r) }))
  assert.equal(must(r.registry.selection(again)).selected, null)
  assert.equal(must(r.registry.selection(b)).selected!.workspace_id, w2, "the other client is unaffected")
})

test("revoke, reactivation and stale generations: a receipt never authorizes, and a new grant is a new generation", (t) => {
  const r = rig(t)
  attach(r, operator(r))
  const client = r.actor("client-cccc", "client")
  attach(r, client)
  const ws = must(enroll(r, r.root("w"))).data["workspace_id"] as string
  must(
    r.registry.grant(operator(r), {
      operation_id: op(),
      client_id: "client-cccc",
      workspace_id: ws,
      expected_generation: 1,
      expected_revision: rev(r),
    }),
  )
  const selectId = op()
  const selectInput = { operation_id: selectId, workspace_id: ws, expected_generation: 1 }
  must(r.registry.select(client, { ...selectInput, expected_revision: rev(r) }))
  const sel = must(
    r.registry.revoke(operator(r), {
      operation_id: op(),
      client_id: "client-cccc",
      workspace_id: ws,
      expected_revision: rev(r),
    }),
  )
  void sel
  assert.equal(must(r.registry.selection(client)).selected, null, "revocation ends the selection")
  // Replaying the earlier select, with its old revision, does not hand the access back.
  fail(r.registry.select(client, { ...selectInput, expected_revision: 1 }), "unauthorized")
  // Reactivation is a new grant generation; the old selection stays dead and the old expected generation is stale.
  const regrant = must(
    r.registry.grant(operator(r), {
      operation_id: op(),
      client_id: "client-cccc",
      workspace_id: ws,
      expected_generation: 1,
      expected_revision: rev(r),
    }),
  )
  assert.ok((regrant.data["grant_generation"] as number) > 1, "a re-grant is a new, later grant generation")
  assert.equal(must(r.registry.selection(client)).selected, null)
  fail(
    r.registry.select(client, {
      operation_id: op(),
      workspace_id: ws,
      expected_generation: 7,
      expected_revision: rev(r),
    }),
    "stale_generation",
  )
  must(
    r.registry.select(client, {
      operation_id: op(),
      workspace_id: ws,
      expected_generation: 1,
      expected_revision: rev(r),
    }),
  )
  assert.equal(must(r.registry.selection(client)).selected!.workspace_id, ws)
})

test("scoped idempotent receipts: 100 replays are one effect, a different intent conflicts, an evicted id cannot reapply stale intent", (t) => {
  const r = rig(t)
  attach(r, operator(r))
  const root = r.root("idem")
  const id = op()
  const first = must(r.registry.enroll(operator(r), { operation_id: id, root, expected_revision: rev(r) }))
  const revisionAfter = rev(r)
  for (let i = 0; i < 100; i++) {
    const again = must(r.registry.enroll(operator(r), { operation_id: id, root, expected_revision: 0 }))
    assert.equal(again.receipt.outcome, "replayed")
    assert.equal(again.data["workspace_id"], first.data["workspace_id"])
  }
  assert.equal(rev(r), revisionAfter, "no further effect")
  assert.equal(Object.keys(JSON.parse(readFileSync(r.file, "utf8")).workspaces).length, 1)
  fail(
    r.registry.enroll(operator(r), { operation_id: id, root: r.root("other"), expected_revision: rev(r) }),
    "conflict",
  )
  // Scoped to the client: the same id from another client is its own operation.
  const other = r.actor("operator-two", "operator")
  attach(r, other)
  must(r.registry.enroll(other, { operation_id: id, root: r.root("third"), expected_revision: rev(r) }))
  // An evicted receipt: removed from storage, the old id with its old revision is stale, never re-applied.
  const doc = JSON.parse(readFileSync(r.file, "utf8"))
  doc.receipts = doc.receipts.filter((x: { key: string }) => x.key !== `operator-client:${id}`)
  leaveAsCommitted(r, doc)
  fail(r.registry.enroll(operator(r), { operation_id: id, root, expected_revision: 2 }), "stale_revision")
  assert.equal(Object.keys(JSON.parse(readFileSync(r.file, "utf8")).workspaces).length, 2)
})

const fileUrl = (...parts: string[]) => pathToFileURL(join(import.meta.dirname, "..", "..", "..", ...parts)).href

test("eight simultaneous attempts at one immutable expected revision: one commit, seven stale_revision", async (t) => {
  const r = rig(t)
  attach(r, operator(r))
  const children: ReturnType<typeof spawn>[] = []
  t.after(() => {
    for (const child of children) if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL")
  })
  // Three phases, each started by the parent only when every child has finished the one before, so nothing opens the
  // registry while another child is already writing it: (1) every child opens it, (2) every child attaches its own
  // principal, (3) the race itself, on one expected revision read once after every principal exists.
  const script = `
    const stage = (name) => { process.stderr.write("[stage " + name + "]"); }
    const lines = []
    let wake
    process.stdin.setEncoding("utf8")
    let buffer = ""
    process.stdin.on("data", (d) => {
      buffer += d
      let at
      while ((at = buffer.indexOf("\\n")) >= 0) { lines.push(buffer.slice(0, at)); buffer = buffer.slice(at + 1); wake?.() }
    })
    const next = () => new Promise((resolve) => { const take = () => (lines.length ? resolve(lines.shift()) : (wake = take)); take() })
    const [dir, root, client] = process.argv.slice(1)
    stage("import")
    const { WorkspaceRegistry, Actor } = await import(${JSON.stringify(fileUrl("src", "service", "workspaces.js"))})
    const { readState } = await import(${JSON.stringify(fileUrl("src", "service", "state.js"))})
    const { withProjectLockSync } = await import(${JSON.stringify(fileUrl("src", "core", "project-lock.js"))})
    stage("open")
    const identity = readState(dir)
    const registry = WorkspaceRegistry.open({ dir, guard: { fenced: (fn) => withProjectLockSync(dir, fn), owns: () => true } })
    const actor = Actor.fromVerified({ service_id: identity.service_id, service_generation: identity.generation, client_id: client, session: "session-" + client + "-1", connection_order: 1, principal: "operator" })
    const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
    const revision = () => {
      for (let i = 0; i < 200; i++) {
        try { return registry.revision() } catch { pause(10) }
      }
      throw new Error("the registry could not be read")
    }
    process.stdout.write("opened\\n")
    stage("wait-attach")
    await next()
    stage("attach")
    let attached
    for (let i = 0; i < 400; i++) {
      attached = registry.attach(actor, { operation_id: "attach-" + client + "-aaaa", expected_revision: revision() })
      if (attached.ok || !["unavailable", "stale_revision", "uncertain"].includes(attached.code)) break
      pause(5 + Math.floor(Math.random() * 40))
    }
    if (!attached.ok) { process.stderr.write(" attach failed: " + attached.code); process.exit(3) }
    process.stdout.write("attached\\n")
    stage("wait-race")
    const expected = Number(await next())
    stage("race")
    let out
    for (let i = 0; i < 100; i++) {
      out = registry.enroll(actor, { operation_id: "enroll-" + client + "-bbbb", root, expected_revision: expected })
      if (out.ok || !["unavailable", "uncertain"].includes(out.code)) break // contention and an unknown outcome are retried with the same id; a stale revision is the answer
      pause(20)
    }
    process.stdout.write(JSON.stringify({ ok: out.ok, code: out.ok ? "" : out.code }) + "\\n")
    stage("done")
    process.exit(0)
  `
  const roots = Array.from({ length: 8 }, (_, i) => r.root(`barrier-${i}`))
  const lines = roots.map(() => "")
  const errors = roots.map(() => "")
  const waiters: Array<() => void> = []
  const exited: Promise<string>[] = []
  roots.forEach((root, i) => {
    const child = spawn(process.execPath, ["--input-type=module", "-e", script, r.dir, root, `race-client-${i}`], {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    })
    children.push(child)
    child.stdout!.on("data", (chunk: Buffer) => {
      lines[i] += chunk.toString()
      for (const wake of waiters) wake()
    })
    child.stderr!.on("data", (chunk: Buffer) => (errors[i] += chunk.toString().slice(0, 400)))
    child.stdin!.on("error", () => undefined) // a child that already exited is reported by its exit, not by a write error
    exited.push(
      new Promise((resolve) =>
        child.once("close", (code, signal) =>
          resolve(
            `client ${i} exited (code ${code}, signal ${signal}) at ${errors[i]!.match(/\[stage [^\]]+\]/g)?.at(-1) ?? "start"} ${errors[i]}`,
          ),
        ),
      ),
    )
  })
  const timers = new Set<ReturnType<typeof setTimeout>>()
  const stages = (): string =>
    roots.map((_, i) => `#${i} ${errors[i]!.match(/\[stage [^\]]+\]/g)?.at(-1) ?? "start"}`).join(", ")
  /** Wait until every child has printed `what`, failing at once if any child exits first, and at the deadline. */
  const everyone = (what: string, ms: number): Promise<void> =>
    new Promise<void>((resolve, reject) => {
      const timer = setTimeout(
        () => finish(new Error(`Timed out (${ms} ms) waiting for every child: ${what} | ${stages()}`)),
        ms,
      )
      timers.add(timer)
      const check = () => {
        if (lines.every((text) => text.includes(what))) finish()
      }
      const finish = (error?: Error) => {
        clearTimeout(timer)
        timers.delete(timer)
        waiters.splice(waiters.indexOf(check), 1)
        if (error) reject(error)
        else resolve()
      }
      waiters.push(check)
      exited.forEach(
        (promise, index) =>
          void promise.then((why) => {
            // A child that ends without having said what is awaited is a failure naming its stage; one that said it and
            // finished normally is not, whatever the others are still doing.
            if (!lines[index]!.includes(what) && timers.has(timer)) finish(new Error(`Waiting for ${what}: ${why}`))
          }),
      )
      check()
    })
  t.after(() => timers.forEach((timer) => clearTimeout(timer)))
  const tell = (text: string) => children.forEach((child) => child.stdin!.write(text))

  await everyone("opened", 30_000)
  tell("go\n")
  await everyone("attached", 60_000)
  const expected = rev(r) // read once, after every principal exists, and never changed
  tell(`${expected}\n`)
  await everyone('"ok"', 60_000)
  const closed = await Promise.race([
    Promise.all(exited),
    new Promise<never>((_, reject) => {
      const timer = setTimeout(
        () => reject(new Error(`Timed out waiting for every child to exit | ${stages()}`)),
        15_000,
      )
      timers.add(timer)
      void Promise.all(exited).finally(() => clearTimeout(timer))
    }),
  ])
  assert.ok(
    closed.every((why) => /code 0,/.test(why)),
    closed.join(" | "),
  )
  const outcomes = lines.map((text) => JSON.parse(text.trim().split("\n").at(-1)!) as { ok: boolean; code: string })
  assert.equal(outcomes.filter((x) => x.ok).length, 1, JSON.stringify(outcomes))
  assert.equal(outcomes.filter((x) => !x.ok && x.code === "stale_revision").length, 7, JSON.stringify(outcomes))
  assert.equal(rev(r), expected + 1, "exactly one commit")
  assert.equal(Object.keys(JSON.parse(readFileSync(r.file, "utf8")).workspaces).length, 1)
})

test("eight synchronous calls with one expected revision in one process are sequential: still exactly one applied", (t) => {
  const r = rig(t)
  attach(r, operator(r))
  const expected = rev(r)
  const results = Array.from({ length: 8 }, (_, i) =>
    r.registry.enroll(operator(r), { operation_id: op(), root: r.root(`seq-${i}`), expected_revision: expected }),
  )
  assert.equal(results.filter((x) => x.ok).length, 1)
  assert.equal(results.filter((x) => !x.ok && x.code === "stale_revision").length, 7)
})

test("restart and abrupt loss: a killed writer leaves a valid prior revision, and a lost lease refuses the write", async (t) => {
  const r = rig(t)
  attach(r, operator(r))
  must(enroll(r, r.root("stable")))
  const committed = rev(r)
  const module = pathToFileURL(join(import.meta.dirname, "..", "..", "..", "src", "service", "workspaces.js")).href
  const stateModule = pathToFileURL(join(import.meta.dirname, "..", "..", "..", "src", "service", "state.js")).href
  const lockModule = pathToFileURL(join(import.meta.dirname, "..", "..", "..", "src", "core", "project-lock.js")).href
  const script = `
    import { mkdirSync } from "node:fs"
    import { join } from "node:path"
    import { WorkspaceRegistry, Actor } from ${JSON.stringify(module)}
    import { readState } from ${JSON.stringify(stateModule)}
    import { withProjectLockSync } from ${JSON.stringify(lockModule)}
    const dir = process.argv[1], base = process.argv[2]
    // Bounded by itself: at most MAX_WRITES writes, ten project folders, and a hard stop after 20 seconds, so it
    // ends on its own even if its parent is gone.
    const MAX_WRITES = 600, MAX_FOLDERS = 10, DEADLINE = Date.now() + 20000
    const identity = readState(dir)
    const registry = WorkspaceRegistry.open({ dir, guard: { fenced: (fn) => withProjectLockSync(dir, fn), owns: () => true } })
    const actor = Actor.fromVerified({ service_id: identity.service_id, service_generation: identity.generation, client_id: "killed-client", session: "session-killed-1", connection_order: 1, principal: "operator" })
    registry.attach(actor, { operation_id: "attach-killed-aaaa", expected_revision: registry.revision() })
    process.stdout.write("ready\\n")
    for (let i = 0; i < MAX_WRITES && Date.now() < DEADLINE; i++) {
      if (i < MAX_FOLDERS) {
        const root = join(base, "loop-" + i)
        mkdirSync(root, { recursive: true })
        registry.enroll(actor, { operation_id: "loop-" + i + "-zzzzzz", root, expected_revision: registry.revision() })
      } else {
        // A real, neutral write each time, so the registry is changing until it is killed.
        registry.deselect(actor, { operation_id: "loop-" + i + "-zzzzzz", expected_revision: registry.revision() })
      }
    }
  `
  mkdirSync(join(r.base, "loop"), { recursive: true })
  const child = spawn(
    process.execPath,
    ["--input-type=module", "-e", script, r.dir, realpathSync.native(join(r.base, "loop"))],
    { stdio: ["ignore", "pipe", "ignore"], windowsHide: true },
  )
  // The close is captured right at the spawn, so a child that has already ended (by itself or early) is never waited for.
  const killedClosed = new Promise<void>((resolve) => child.once("close", () => resolve()))
  t.after(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL") // no surviving child, whatever fails
  })
  const deadline = <T>(promise: Promise<T>, ms: number, what: string) => {
    let timer: ReturnType<typeof setTimeout> | undefined
    return Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`Timed out waiting for ${what}`)), ms)
      }),
    ]).finally(() => clearTimeout(timer))
  }
  await deadline(
    new Promise<void>((resolve) => child.stdout.once("data", () => resolve())),
    20_000,
    "the writer to be ready",
  )
  // It must be making progress when it is killed. A read made while the writer replaces the file can report that the
  // registry changed under it; only that one transient answer is tried again (a few times, briefly). Corruption, a
  // size or identity refusal, or any other failure is still a failure, and so is running out of time.
  const observe = async (): Promise<number> => {
    for (let attempt = 0; ; attempt++) {
      try {
        return rev(r)
      } catch (error) {
        const transient = error instanceof Error && /changed while it was being read/.test(error.message)
        if (!transient || attempt >= 50) throw error
        await new Promise((resolve) => setTimeout(resolve, 10))
      }
    }
  }
  const started = await observe()
  const progressUntil = Date.now() + 15_000
  let seen = started
  while (seen <= started + 3 && Date.now() < progressUntil) {
    await new Promise((resolve) => setTimeout(resolve, 20))
    seen = await observe()
  }
  assert.ok(seen > started + 3, "the interrupted workload was writing")
  assert.equal(child.exitCode, null, "and it was still alive when it was killed")
  child.kill("SIGKILL")
  await deadline(killedClosed, 10_000, "the killed writer to exit")
  const reopened = WorkspaceRegistry.open({ dir: r.dir, guard: r.lease })
  assert.ok(reopened.revision() > committed, "the loop made progress before it was killed")
  const listed = must(reopened.list(operator(r))).workspaces
  assert.ok(
    listed.length >= 2 && listed.every((w) => w.status === "ready"),
    "every stored workspace reopens and verifies",
  )
  // Recovery to another write: once the killed writer's short mutex is recovered, the next write succeeds.
  const recoverUntil = Date.now() + 15_000
  let next
  for (;;) {
    next = reopened.deselect(operator(r), { operation_id: op(), expected_revision: reopened.revision() })
    if (next.ok || next.code !== "unavailable" || Date.now() > recoverUntil) break
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  assert.equal(next.ok, true, JSON.stringify(next))
  assert.ok(
    readdirSync(r.dir).filter((name) => name.endsWith(".tmp")).length <= 1,
    "at most the one interrupted temp file remains",
  )
  // A lost lease: the guard refuses, nothing is written.
  const before = digest(r)
  // A killed writer may have left the short mutex held; it is recovered once its owner is seen to be gone.
  const until = Date.now() + 15_000
  for (;;) {
    try {
      r.lease.release()
      break
    } catch (error) {
      if (Date.now() > until) throw error
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
  }
  const lost = r.registry.enroll(operator(r), { operation_id: op(), root: r.root("late"), expected_revision: rev(r) })
  assert.equal(lost.ok, false)
  assert.ok(["displaced", "unavailable"].includes((lost as { code: string }).code))
  assert.equal(digest(r), before, "a writer that no longer holds the service wrote nothing")
})

test("damaged, oversize, foreign, linked and malformed registry files are refused and left exactly as found", (t) => {
  for (const [label, content, code] of [
    ["garbage", "{ not json", "corrupt"],
    ["wrong shape", JSON.stringify({ schema_version: 1 }), "corrupt"],
    ["extra field", "EXTRA", "corrupt"],
    ["oversize", "x".repeat(REGISTRY_LIMIT + 10), "corrupt"],
    ["foreign identity", "FOREIGN", "corrupt"],
  ] as const) {
    const r = rig(t)
    attach(r, operator(r))
    must(enroll(r, r.root("keep")))
    let bytes = content as string
    const doc = JSON.parse(readFileSync(r.file, "utf8"))
    if (content === "EXTRA") bytes = JSON.stringify({ ...doc, plaintext: "secret" })
    if (content === "FOREIGN") bytes = JSON.stringify({ ...doc, service_id: "f".repeat(32) })
    writeFileSync(r.file, bytes)
    const before = digest(r)
    fail(
      r.registry.enroll(operator(r), {
        operation_id: op(),
        root: r.root(`other-${label.replace(/\W/g, "")}`),
        expected_revision: 2,
      }),
      code,
    )
    fail(r.registry.list(operator(r)) as never, code)
    assert.equal(digest(r), before, `${label}: preserved in place`)
    assert.ok(
      readdirSync(r.dir).every((name) => !name.startsWith("workspaces.rejected")),
      "no copy was made either",
    )
  }
})

test("audit is operator-only and bounded, and carries no path, secret or session credential", (t) => {
  const r = rig(t)
  attach(r, operator(r))
  const client = r.actor("client-dddd", "client")
  attach(r, client)
  for (let i = 0; i < 5; i++) must(enroll(r, r.root(`audit-${i}`)))
  const entries = must(r.registry.audit(operator(r), 1000)).entries
  assert.ok(entries.length <= MAX_AUDIT)
  const text = JSON.stringify(entries)
  assert.ok(!text.includes(r.base), "no path in the audit")
  assert.ok(
    entries.every((e) =>
      Object.keys(e).every((k) => ["at", "client_id", "operation_id", "kind", "workspace_id", "revision"].includes(k)),
    ),
  )
  fail(r.registry.audit(client), "unauthorized")
  assert.deepEqual(must(r.registry.list(client)).workspaces, [], "a client with no grants sees nothing, and no error")
})

test("project metadata is judged as two documents: invalid, unbound, copied and orphaned data are refused, empty folders work", (t) => {
  const r = rig(t)
  attach(r, operator(r))
  const own = (name: string) => r.root(name)
  // An empty .opencomms folder and a missing one both work, and nothing is written.
  const empty = own("empty")
  mkdirSync(join(empty, ".opencomms"))
  must(enroll(r, empty))
  assert.deepEqual(readdirSync(join(empty, ".opencomms")), [])
  // Valid and bound: accepted, and both documents are left byte for byte.
  const good = own("good")
  project(good, {
    "state.json": boundState(good),
    "orchestrator.json": JSON.stringify({ ...emptyOrchestratorState(good), project_binding: projectBinding(good) }),
  })
  const before = readFileSync(join(good, ".opencomms", "state.json"), "utf8")
  must(enroll(r, good))
  assert.equal(readFileSync(join(good, ".opencomms", "state.json"), "utf8"), before)
  // Refused: a matching binding with an invalid schema; unbound existing data; a channel naming another worktree;
  // orchestration without state; invalid orchestration; orchestration that belongs to another root.
  const cases: Array<[string, Record<string, string>, string]> = [
    ["invalid-state", { "state.json": JSON.stringify({ project_binding: "x" }) }, "unverified"],
    ["matching-binding-no-schema", {}, "unverified"],
    ["unbound", { "state.json": JSON.stringify(emptyState()) }, "unverified"],
    ["orphan-orchestration", { "orchestrator.json": "{}" }, "unverified"],
  ]
  for (const [name, files, code] of cases) {
    const root = own(name)
    project(
      root,
      name === "matching-binding-no-schema"
        ? { "state.json": JSON.stringify({ project_binding: projectBinding(root) }) }
        : files,
    )
    fail(enroll(r, root), code)
  }
  const worktree = own("wrong-worktree")
  project(worktree, {
    "state.json": boundState(worktree, {
      channels: {
        team: { ...({} as object), id: "c".repeat(8), name: "team", worktree: join(r.base, "somewhere-else") },
      },
    }),
  })
  fail(enroll(r, worktree), "unverified") // a channel that does not validate, or names another worktree, is never adopted
  const copiedOrchestration = own("copied-orchestration")
  project(copiedOrchestration, {
    "state.json": boundState(copiedOrchestration),
    "orchestrator.json": JSON.stringify({ ...emptyOrchestratorState(good), project_binding: projectBinding(good) }),
  })
  fail(enroll(r, copiedOrchestration), "copied")
  const badOrchestration = own("bad-orchestration")
  project(badOrchestration, { "state.json": boundState(badOrchestration), "orchestrator.json": "{ nope" })
  fail(enroll(r, badOrchestration), "unverified")
  // Linked metadata.
  const linked = own("linked-meta")
  mkdirSync(join(r.base, "elsewhere"), { recursive: true })
  try {
    symlinkSync(
      join(r.base, "elsewhere"),
      join(linked, ".opencomms"),
      process.platform === "win32" ? "junction" : "dir",
    )
    fail(enroll(r, linked), "unverified")
  } catch {
    /* links cannot be created here */
  }
})

test("displaced connections are denied for reads as well as writes: a newer session, a restart, and replays", (t) => {
  const r = rig(t)
  const op1 = operator(r)
  attach(r, op1)
  const old = r.actor("client-eeee", "client", "session-e-1")
  attach(r, old)
  const ws = must(enroll(r, r.root("seen"))).data["workspace_id"] as string
  must(
    r.registry.grant(op1, {
      operation_id: op(),
      client_id: "client-eeee",
      workspace_id: ws,
      expected_generation: 1,
      expected_revision: rev(r),
    }),
  )
  must(
    r.registry.select(old, { operation_id: op(), workspace_id: ws, expected_generation: 1, expected_revision: rev(r) }),
  )
  assert.equal(must(r.registry.list(old)).workspaces.length, 1)
  // A new session of the same client replaces it. The old one can neither read nor write.
  const attachId = op()
  const fresh = r.actor("client-eeee", "client", "session-e-2")
  must(r.registry.attach(fresh, { operation_id: attachId, expected_revision: rev(r) }))
  fail(r.registry.list(old) as never, "stale_session")
  fail(r.registry.selection(old) as never, "stale_session")
  fail(r.registry.deselect(old, { operation_id: op(), expected_revision: rev(r) }), "stale_session")
  assert.equal(must(r.registry.list(fresh)).workspaces.length, 1)
  // Replaying the old session's attach cannot bring it back, and the new session's replay is a historical fact only.
  const oldAttach = op()
  fail(r.registry.attach(old, { operation_id: oldAttach, expected_revision: rev(r) }), "stale_session") // not a replay: it was never recorded
  assert.equal(r.registry.attach(fresh, { operation_id: attachId, expected_revision: 0 }).ok, true)
  fail(r.registry.list(old) as never, "stale_session")
  // After a restart (a new service generation) every earlier connection is displaced, reads and audit included.
  r.generation = nextGeneration(r.dir).generation
  fail(r.registry.list(fresh) as never, "unauthorized")
  fail(r.registry.selection(fresh) as never, "unauthorized")
  fail(r.registry.audit(op1) as never, "unauthorized")
})

test("R2 session order comes only from the service: 100 reconnects, displaced first and middle sessions, restart and generation", (t) => {
  const r = rig(t)
  attach(r, operator(r))
  const a = (n: number) => r.actor("client-aaaa", "client", `session-a-${n}`)
  const attachIds: string[] = []
  for (let n = 1; n <= 100; n++) {
    attachIds[n] = op()
    must(r.registry.attach(a(n), { operation_id: attachIds[n]!, expected_revision: rev(r) }))
  }
  // An independent client has its own order and is not touched by A's reconnects.
  const b1 = r.actor("client-bbbb", "client", "session-b-1")
  attach(r, b1)
  for (const n of [1, 2, 50, 99]) {
    fail(r.registry.attach(a(n), { operation_id: op(), expected_revision: rev(r) }), "stale_session") // a fresh request
    fail(r.registry.attach(a(n), { operation_id: attachIds[n]!, expected_revision: rev(r) }), "stale_session") // the same request
    fail(r.registry.list(a(n)) as never, "stale_session")
    fail(r.registry.selection(a(n)) as never, "stale_session")
    fail(r.registry.deselect(a(n), { operation_id: op(), expected_revision: rev(r) }), "stale_session")
  }
  assert.equal(must(r.registry.list(a(100))).workspaces.length, 0, "the newest connection is the current one")
  assert.equal(must(r.registry.list(b1)).workspaces.length, 0, "the other client is unaffected")
  // Replaying the current connection's own attach is a historical fact and changes nothing.
  assert.equal(r.registry.attach(a(100), { operation_id: attachIds[100]!, expected_revision: 0 }).ok, true)
  // The stored record is bounded however many reconnects there were.
  const doc = JSON.parse(readFileSync(r.file, "utf8"))
  assert.deepEqual(Object.keys(doc.sessions["client-aaaa"]).sort(), [
    "at",
    "generation",
    "order",
    "principal",
    "session",
  ])
  // A restart is a new service generation: the order starts again, and the newer generation wins over any old order.
  const beforeRestart = a(100)
  r.generation = nextGeneration(r.dir).generation
  fail(r.registry.list(beforeRestart) as never, "unauthorized")
  const fresh = r.actor("client-aaaa", "client", "session-a-3")
  must(r.registry.attach(fresh, { operation_id: op(), expected_revision: rev(r) }))
  fail(r.registry.attach(a(2), { operation_id: op(), expected_revision: rev(r) }), "stale_session") // lower order in the same generation
  const reopened = WorkspaceRegistry.open({ dir: r.dir, guard: r.lease })
  assert.equal(must(reopened.list(fresh)).workspaces.length, 0)
  fail(reopened.list(beforeRestart) as never, "unauthorized")
})

test("client identities: operators keep reserved slots in either order, and the identity lifetime is the registry's", (t) => {
  for (const operatorFirst of [false, true]) {
    const r = rig(t)
    const ordinary = Array.from({ length: MAX_CLIENTS - RESERVED_OPERATOR_CLIENTS }, (_, i) =>
      r.actor(`ordinary-${String(i).padStart(3, "0")}`, "client", "session-x-1"),
    )
    if (operatorFirst) attach(r, r.actor("operator-first", "operator", "session-op-1"))
    for (const who of ordinary) attach(r, who)
    // The 57th ordinary identity is refused, whichever order the operator came in.
    fail(
      r.registry.attach(r.actor("ordinary-extra", "client", "session-x-1"), {
        operation_id: op(),
        expected_revision: rev(r),
      }),
      "limit",
    )
    // Operators can still attach (first or new), and the operator that came first can reconnect.
    for (let i = 0; i < RESERVED_OPERATOR_CLIENTS - (operatorFirst ? 1 : 0); i++)
      attach(r, r.actor(`operator-${i}`, "operator", "session-op-1"))
    if (operatorFirst) {
      attach(r, r.actor("operator-first", "operator", "session-op-2"))
      assert.equal(must(r.registry.list(r.actor("operator-first", "operator", "session-op-2"))).workspaces.length, 0)
    }
    // Every slot is now used: nothing more attaches, and an existing identity still reconnects.
    fail(
      r.registry.attach(r.actor("operator-late", "operator", "session-op-1"), {
        operation_id: op(),
        expected_revision: rev(r),
      }),
      "limit",
    )
    attach(r, r.actor("ordinary-000", "client", "session-x-2"))
  }
})

test("at capacity: growth is refused, withdrawal and reconnect still work, after a restart too, with the bound never exceeded", (t) => {
  const r = rig(t)
  const gen = r.generation
  attach(r, operator(r))
  // A saturated registry written directly, as a long-lived service would have grown to: 48 workspaces, 60 clients,
  // a grant for every pair, receipts to the cap with long UUID ids.
  const doc = JSON.parse(readFileSync(r.file, "utf8"))
  const hex = (n: number) => n.toString(16).padStart(32, "0")
  for (let w = 1; w <= 48; w++)
    doc.workspaces[hex(w)] = {
      id: hex(w),
      name: `w${w}`,
      root: join(r.base, `ghost-${w}`),
      root_key: join(r.base, `ghost-${w}`).toLowerCase(),
      identity: `${w}`,
      enrolled_at: 1,
      generation: 1,
    }
  const clients = Array.from({ length: 60 }, (_, c) => `client-${String(c).padStart(4, "0")}`)
  clients.forEach((client, c) => {
    doc.sessions[client] = { session: `session-${client}-1`, order: 1, generation: gen, principal: "client", at: 1 }
    for (let w = 1; w <= 48; w++)
      doc.grants[`${client}:${hex(w)}`] = {
        client_id: client,
        workspace_id: hex(w),
        generation: 1,
        grant_generation: 1 + c,
        at: 1,
      }
  })
  const uuid = () => crypto.randomUUID()
  while (doc.receipts.length < 2000)
    doc.receipts.push({
      key: `operator-client:${uuid()}${uuid()}`.slice(0, 120),
      digest: hex(doc.receipts.length),
      revision: 1,
      kind: "grant",
      at: 1,
      result: { workspace_id: hex(1), grant_generation: 1 },
    })
  doc.revision = 5000
  leaveAsCommitted(r, doc)
  const size = () => readFileSync(r.file).length
  assert.ok(size() > GROWTH_LIMIT, `the fixture is full-size (${size()} bytes)`)
  assert.ok(size() <= REGISTRY_LIMIT, "and valid")

  const reg = () => WorkspaceRegistry.open({ dir: r.dir, guard: r.lease })
  let registry = reg()
  // Refused growth: a new workspace, a new grant, a new client identity. Nothing changes.
  const before = digest(r)
  fail(
    registry.enroll(operator(r), {
      operation_id: op(),
      root: r.root("overflow"),
      expected_revision: registry.revision(),
    }),
    "limit",
  )
  fail(
    registry.grant(operator(r), {
      operation_id: op(),
      client_id: "client-9999",
      workspace_id: hex(1),
      expected_generation: 1,
      expected_revision: registry.revision(),
    }),
    "limit",
  )
  fail(
    registry.attach(r.actor("newcomer-001", "client", "session-n-1"), {
      operation_id: op(),
      expected_revision: registry.revision(),
    }),
    "limit",
  )
  assert.equal(digest(r), before, "refused growth wrote nothing")
  // Withdrawal works at capacity, repeatedly, with UUID operation ids, and is visible to the client at once.
  const clientNo = (i: number) => clients[i % clients.length]!
  for (let i = 0; i < 40; i++) {
    const out = registry.revoke(operator(r), {
      operation_id: uuid(),
      client_id: clientNo(i),
      workspace_id: hex(1 + (i % 48)),
      expected_revision: registry.revision(),
    })
    must(out)
    assert.ok(size() <= REGISTRY_LIMIT, "the bound holds after every write")
    assert.equal(doc.grants[`${clientNo(i)}:${hex(1 + (i % 48))}`] !== undefined, true)
    assert.ok(
      !JSON.parse(readFileSync(r.file, "utf8")).grants[`${clientNo(i)}:${hex(1 + (i % 48))}`],
      "the right is gone",
    )
  }
  // A restart: the reopened registry keeps withdrawing, and the operator reconnects (a neutral change).
  registry = reg()
  for (let i = 40; i < 60; i++)
    must(
      registry.revoke(operator(r), {
        operation_id: uuid(),
        client_id: clientNo(i),
        workspace_id: hex(1 + (i % 48)),
        expected_revision: registry.revision(),
      }),
    )
  const reconnected = r.actor("operator-client", "operator", "session-operator-client-2")
  must(registry.attach(reconnected, { operation_id: uuid(), expected_revision: registry.revision() }))
  assert.equal(must(registry.list(reconnected)).workspaces.length, 48)
  assert.ok(size() <= REGISTRY_LIMIT)
  // The client really lost it.
  const lost = r.actor(clientNo(0), "client", `session-${clientNo(0)}-1`)
  assert.ok(!must(registry.list(lost)).workspaces.some((w) => w.id === hex(1)))
  assert.ok(
    must(registry.audit(reconnected, 200)).entries.some((e) => e.kind === "revoke" && e.workspace_id === hex(1)),
    "the audit stays meaningful",
  )
  // Receipts were shed to make room, never grants: older replays are simply not recognised, and stale intent still cannot apply.
  fail(
    registry.revoke(reconnected, {
      operation_id: op(),
      client_id: clientNo(0),
      workspace_id: hex(1),
      expected_revision: 1,
    }),
    "stale_revision",
  )
})
