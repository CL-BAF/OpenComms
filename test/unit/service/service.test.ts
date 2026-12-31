/**
 * The per-user service foundation (OC21-A06: R01, G01, G03).
 *
 * Fixtures are disposable profiles. Positive cases use a fresh folder directly below the user's profile
 * (on Windows the default temp and app-data folders here inherit access for other accounts, which is itself
 * a negative case). Children are short-lived Node processes; no model, host or global service is started.
 */
import assert from "node:assert/strict"
import childProcess, { spawn, type ChildProcess } from "node:child_process"
import { createHash, randomBytes } from "node:crypto"
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { syncBuiltinESMExports } from "node:module"
import { createServer, connect, type Server, type Socket } from "node:net"
import { homedir, tmpdir } from "node:os"
import { basename, join } from "node:path"
import { fileURLToPath } from "node:url"
import { test, type TestContext } from "node:test"
import { describeFailure, goneProof } from "../../../src/cli/service.js"
import { OwnershipError } from "../../../src/runtime/ownership.js"
import { ServiceClient } from "../../../src/service/client.js"
import {
  EXIT_CODES,
  FrameReader,
  OPERATIONS,
  PROTOCOL,
  ServiceError,
  deriveKeys,
  encodeFrame,
  frameMac,
  hmac,
  transcript,
  type Binding,
} from "../../../src/service/protocol.js"
import { READINESS_DEFAULT_MS, ServiceServer, readinessWindow } from "../../../src/service/server.js"
import {
  CREDENTIAL_FILE,
  DISCOVERY_FILE,
  STATE_FILE,
  evaluateWindowsAcl,
  inspectWindows,
  reconcileInspection,
  nextGeneration,
  CONTROL_LIMITS,
  LOCK_FILE,
  readControl,
  readCredential,
  readDiscovery,
  retainedSubject,
  survivorsUnchanged,
  verifiedCacheSize,
  verifyPrivate,
  type AclReport,
} from "../../../src/service/state.js"

const MAIN = fileURLToPath(new URL("../../../src/cli/main.js", import.meta.url))

/** A trusted folder or file, explicitly private whatever the umask: 0700 and 0600 where modes mean something. */
const privateDir = (path: string) => {
  mkdirSync(path, { recursive: true, mode: 0o700 })
  if (process.platform !== "win32") chmodSync(path, 0o700)
}
const privateFile = (path: string, content: string) => {
  writeFileSync(path, content, { mode: 0o600 })
  if (process.platform !== "win32") chmodSync(path, 0o600)
}

/** A new private profile: below the user's profile folder on Windows, a 0700 temp folder elsewhere. */
function profile(t: TestContext): string {
  const base = process.platform === "win32" ? homedir() : tmpdir()
  const dir = join(base, "OC21-A06-" + randomBytes(6).toString("hex"))
  mkdirSync(dir, { mode: 0o700 })
  if (process.platform !== "win32") chmodSync(dir, 0o700)
  const registry = fixtures.get(t) ?? { cleanups: [], dirs: [] }
  if (!fixtures.has(t)) {
    fixtures.set(t, registry)
    // One hook per test, so the order is certain: every service and child this test made is shut down first,
    // newest first, and only then are the scratch folders removed.
    t.after(async () => {
      // Everything is cleaned up whatever fails; what was not expected to fail is then reported as a failure.
      const unexpected: unknown[] = []
      for (const { run, expected } of registry.cleanups.reverse()) {
        try {
          await run()
        } catch (error) {
          if (!(expected && expected.test(error instanceof Error ? error.message : String(error))))
            unexpected.push(error)
        }
      }
      for (const folder of registry.dirs) rmSync(folder, { recursive: true, force: true })
      if (unexpected.length) throw new AggregateError(unexpected, "A fixture did not shut down cleanly.")
    })
  }
  registry.dirs.push(dir)
  return dir
}

const fixtures = new WeakMap<
  TestContext,
  { cleanups: Array<{ run: () => unknown; expected?: RegExp }>; dirs: string[] }
>()
/**
 * Run this when the test ends, before any scratch folder is removed. Needs profile(t) to have been called.
 * A failure is a test failure unless its message matches `expected` (a refusal the test itself provokes).
 */
const cleanup = (t: TestContext, run: () => unknown, expected?: RegExp) =>
  fixtures.get(t)!.cleanups.push({ run, expected })
/** A signalled service can still write shutdown records. Wait for exit before removing its profile. */
const endChild = (child: ChildProcess) => async () => {
  const exited = () => child.exitCode !== null || child.signalCode !== null
  if (exited()) return
  child.kill()
  await waitFor(exited, "the fixture child to exit")
}

const service = (root: string) => join(root, "service")
const options = (root: string) => ({ dir: service(root), version: "test" })

async function started(
  t: TestContext,
  root: string,
  extra: Partial<ConstructorParameters<typeof ServiceServer>[0]> = {},
) {
  const server = new ServiceServer({ ...options(root), ...extra })
  const discovery = await server.start()
  cleanup(t, () => server.stop())
  return { server, discovery }
}

/** Run the CLI as a real child with this profile and collect its output. */
function cli(
  root: string,
  args: string[],
  wait = true,
): Promise<{ code: number | null; out: string; err: string; child: ChildProcess }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [MAIN, ...args], {
      env: { ...process.env, OPENCOMMS_CONFIG_DIR: root },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    })
    let out = ""
    let err = ""
    child.stdout!.on("data", (c: Buffer) => (out += c.toString()))
    child.stderr!.on("data", (c: Buffer) => (err += c.toString()))
    // Without waiting, the output is read live, so a diagnostic taken later still sees what the child printed.
    if (!wait)
      return resolve({
        code: null,
        get out() {
          return out
        },
        get err() {
          return err
        },
        child,
      })
    child.on("exit", (code) => resolve({ code, out, err, child }))
  })
}

const json = (text: string) => JSON.parse(text.trim().split("\n").at(-1)!) as Record<string, unknown>
const alive = (pid: number) => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}
async function waitFor(check: () => boolean | Promise<boolean>, what: string, ms = 15_000): Promise<void> {
  const until = Date.now() + ms
  while (!(await check())) {
    if (Date.now() > until) throw new Error(`Timed out waiting for ${what}`)
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
}
const hashes = (dir: string) =>
  Object.fromEntries(
    readdirSync(dir)
      .filter((name) => !name.startsWith(".state.lock"))
      .map((name) => [
        name,
        createHash("sha256")
          .update(readFileSync(join(dir, name)))
          .digest("hex"),
      ]),
  )
const failure = (code: string) => (error: unknown) => error instanceof ServiceError && error.code === code

// ---- a raw protocol peer, to craft frames a normal client never sends ----------------------------------------------

class Raw {
  readonly reader = new FrameReader()
  readonly frames: unknown[] = []
  closed = false
  constructor(readonly socket: Socket) {
    socket.on("data", (chunk) => this.frames.push(...this.reader.push(chunk)))
    socket.on("close", () => (this.closed = true))
    socket.on("error", () => (this.closed = true))
  }
  static async open(port: number): Promise<Raw> {
    return new Promise((resolve, reject) => {
      const socket = connect({ host: "127.0.0.1", port })
      socket.once("connect", () => resolve(new Raw(socket)))
      socket.once("error", reject)
    })
  }
  send(frame: unknown) {
    this.socket.write(encodeFrame(frame))
  }
  async next(): Promise<Record<string, unknown>> {
    await waitFor(() => this.frames.length > 0 || this.closed, "a frame", 5000)
    return this.frames.shift() as Record<string, unknown>
  }
  /** A correct handshake, so a test can then break exactly one thing. */
  async handshake(dir: string) {
    const credential = readCredential(dir)
    const discovery = readDiscovery(dir)!
    const clientNonce = randomBytes(16).toString("hex")
    this.send({ t: "hello", protocol: { min: PROTOCOL.min, max: PROTOCOL.max }, nonce: clientNonce })
    const hello = await this.next()
    const binding: Binding = {
      protocol: hello.protocol as number,
      serviceId: discovery.service_id,
      generation: discovery.generation,
      incarnation: discovery.incarnation,
      clientNonce,
      serverNonce: String(hello.nonce),
    }
    this.send({ t: "auth", proof: hmac(credential.secret, "client|" + transcript(binding)) })
    const auth = await this.next()
    const keys = deriveKeys(credential.secret, binding)
    return { binding, keys, session: String(auth.session) }
  }
}

const request = (
  h: { binding: Binding; keys: { c2s: Buffer }; session: string },
  seq: number,
  op: string,
  args: unknown,
  mac?: string,
) => {
  const id = randomBytes(4).toString("hex")
  return {
    t: "req",
    id,
    seq,
    op,
    args,
    mac: mac ?? frameMac(h.keys.c2s, "c2s", h.binding, h.session, seq, id, op, args),
  }
}

// ---- tests ---------------------------------------------------------------------------------------------------------

test("permission evaluation uses typed identifiers and refuses anything ambiguous", () => {
  const user = "S-1-5-21-1111111111-2222222222-3333333333-1001"
  const ok: AclReport = {
    user,
    entries: [
      {
        path: "C:\\p\\service",
        reparse: false,
        owner: user,
        rules: [
          { sid: user, type: "Allow" },
          { sid: "S-1-5-18", type: "Allow" },
          { sid: "S-1-5-32-544", type: "Allow" },
        ],
      },
    ],
  }
  assert.doesNotThrow(() => evaluateWindowsAcl(ok, ["C:\\p\\service"]))
  const refused = (mutate: (report: AclReport) => void, expected: string[] = ["C:\\p\\service"]) => {
    const copy = structuredClone(ok)
    mutate(copy)
    assert.throws(() => evaluateWindowsAcl(copy, expected), failure("untrusted_path"))
  }
  refused((r) => r.entries[0]!.rules.push({ sid: "S-1-5-32-545", type: "Allow" })) // Users, inherited Modify
  refused((r) => r.entries[0]!.rules.push({ sid: "S-1-5-11", type: "Allow" })) // Authenticated Users
  refused((r) => r.entries[0]!.rules.push({ sid: "S-1-1-0", type: "Allow" })) // Everyone
  refused((r) => r.entries[0]!.rules.push({ sid: "S-1-5-21-9-9-9-1002", type: "Allow" })) // another account
  refused((r) => (r.entries[0]!.owner = "S-1-5-21-9-9-9-1002"))
  refused((r) => (r.entries[0]!.reparse = true))
  refused((r) => r.entries[0]!.rules.push({ sid: user, type: "Audit" }))
  refused((r) => r.entries[0]!.rules.push({ sid: "not-a-sid", type: "Allow" }))
  refused((r) => (r.entries[0]!.rules = []))
  refused((r) => (r.user = "DOMAIN\\someone"))
  refused(() => undefined, ["C:\\p\\other"]) // answered about a different path
  refused(() => undefined, ["C:\\p\\service", "C:\\p\\service\\x"]) // a path was left out
  // A deny entry for another group does not widen access.
  const deny = structuredClone(ok)
  deny.entries[0]!.rules.push({ sid: "S-1-5-32-545", type: "Deny" })
  assert.doesNotThrow(() => evaluateWindowsAcl(deny, ["C:\\p\\service"]))
  // The refusal says what to do.
  try {
    refused((r) => r.entries[0]!.rules.push({ sid: "S-1-5-32-545", type: "Allow" }))
  } catch {
    /* asserted above */
  }
  const copy = structuredClone(ok)
  copy.entries[0]!.rules.push({ sid: "S-1-5-32-545", type: "Allow" })
  assert.throws(() => evaluateWindowsAcl(copy, ["C:\\p\\service"]), /OPENCOMMS_CONFIG_DIR/)
  assert.throws(
    () => evaluateWindowsAcl(copy, ["C:\\p\\service"]),
    (error: unknown) => error instanceof Error && !/S-1-/.test(error.message),
    "no security identifier appears in the message",
  )
})

test("a real private profile passes the guard, and the guard creates nothing when asked only to look", (t) => {
  const root = profile(t)
  assert.throws(() => verifyPrivate(service(root)), failure("not_running"))
  assert.equal(existsSync(service(root)), false, "a read created no folder")
  assert.deepEqual(verifyPrivate(service(root), [], true), [])
  assert.equal(existsSync(service(root)), true)
  assert.doesNotThrow(() => verifyPrivate(service(root)))
})

test("the default Windows locations on this machine are judged by their real permissions", (t) => {
  if (process.platform !== "win32") return t.skip("Windows only")
  const dir = join(tmpdir(), "OC21-A06-neg-" + randomBytes(4).toString("hex"))
  privateDir(dir)
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  // Whatever the inherited permissions are, the answer must be a decision, never a crash.
  try {
    verifyPrivate(dir)
  } catch (error) {
    assert.ok(error instanceof ServiceError)
    assert.ok(["untrusted_path", "unsupported_platform"].includes(error.code))
    if (error.code === "untrusted_path") assert.match(error.message, /OPENCOMMS_CONFIG_DIR|owned|link|profile/)
  }
})

test("the operation surface is declared, closed, and holds no placeholder for a later stage", async (t) => {
  const names = OPERATIONS.map((operation) => operation.name)
  assert.deepEqual(names.sort(), ["service.status", "service.stop", "session.attach", "session.detach"])
  for (const operation of OPERATIONS) {
    for (const field of ["scope", "identity", "authority", "effect", "revision", "retry"] as const)
      assert.ok(operation[field], `${operation.name} declares ${field}`)
    assert.ok(!("reserved" in operation))
  }
  const root = profile(t)
  await started(t, root)
  const client = await ServiceClient.connect({ dir: service(root) })
  for (const op of ["workspace.enroll", "workspace.list", "eval", "service.status; drop", "", "x".repeat(100)])
    await assert.rejects(
      client.call(op),
      (error: unknown) =>
        error instanceof ServiceError &&
        ["unsupported", "bad_request", "unauthorized", "unavailable"].includes(error.code),
      op,
    )
  client.close()
})

test("two clients get distinct sessions; detach and reconnect leave the service available", async (t) => {
  const root = profile(t)
  const { discovery } = await started(t, root)
  const a = await ServiceClient.connect({ dir: service(root), name: "alpha" })
  const b = await ServiceClient.connect({ dir: service(root), name: "beta" })
  assert.notEqual(a.info.session, b.info.session)
  assert.equal(a.info.incarnation, discovery.incarnation)
  assert.deepEqual(await a.call("session.attach", { label: "client alpha" }), {
    session: a.info.session,
    label: "client alpha",
  })
  assert.deepEqual(await b.call("session.attach", { label: "client beta" }), {
    session: b.info.session,
    label: "client beta",
  })
  const status = (await a.call("service.status")) as { sessions: number; service_id: string; generation: number }
  assert.equal(status.sessions, 2)
  assert.equal(status.service_id, discovery.service_id)
  await a.call("session.detach")
  a.close()
  await waitFor(
    async () => ((await b.call("service.status")) as { sessions: number }).sessions === 1,
    "the session to close",
  )
  b.close()
  const c = await ServiceClient.connect({ dir: service(root), name: "again" }) // a later client reconnects
  assert.equal(((await c.call("service.status")) as { generation: number }).generation, discovery.generation)
  c.close()
})

/**
 * A record put back as identical bytes in a NEW object is not the one that was published at readiness (OC21-A06-E7), so
 * no session is opened on it. The answer is one of two service-specific ones: the handshake is refused (the service closed
 * the connection before opening a session), or the owner has verifiably stopped and no endpoint is published any more.
 */
const replacedRecordRefusal = (error: unknown): boolean =>
  error instanceof ServiceError &&
  ((error.code === "unavailable" && /closed the connection during the handshake/.test(error.message)) ||
    error.code === "not_running")

test("a wrong or missing credential, or a rogue listener, is never trusted", async (t) => {
  const root = profile(t)
  const { discovery } = await started(t, root)
  const dir = service(root)
  const credentialPath = join(dir, CREDENTIAL_FILE)
  const original = readFileSync(credentialPath, "utf8")
  // A healthy authenticated connection first, so the refusals below are about the mutation and nothing else.
  const healthy = await ServiceClient.connect({ dir })
  assert.equal(((await healthy.call("service.status")) as { sessions: number }).sessions, 1)
  healthy.close()

  // A different secret for the same incarnation: the service cannot prove itself to this client.
  privateFile(credentialPath, `oc1.${discovery.incarnation}.${randomBytes(32).toString("base64url")}\n`)
  await assert.rejects(ServiceClient.connect({ dir }), failure("unauthorized"))
  // The key of another instance beside this discovery record.
  privateFile(credentialPath, `oc1.${randomBytes(16).toString("hex")}.${randomBytes(32).toString("base64url")}\n`)
  await assert.rejects(ServiceClient.connect({ dir }), failure("stale_discovery"))
  // An unusable key.
  privateFile(credentialPath, "garbage\n")
  await assert.rejects(ServiceClient.connect({ dir }), failure("unavailable"))
  rmSync(credentialPath)
  await assert.rejects(ServiceClient.connect({ dir }), failure("not_running"))
  privateFile(credentialPath, original)
  // The same bytes in a different object than the one published at readiness: no session is opened on it (OC21-A06-E7).
  await assert.rejects(ServiceClient.connect({ dir }), replacedRecordRefusal)

  // A rogue process on the announced port that answers with a proof it cannot compute.
  const rogueRoot = profile(t)
  const rogueDir = service(rogueRoot)
  privateDir(rogueDir)
  const incarnation = randomBytes(16).toString("hex")
  const secret = randomBytes(32).toString("base64url")
  const rogue: Server = createServer((socket) => {
    const reader = new FrameReader()
    socket.on("data", (chunk) => {
      for (const frame of reader.push(chunk) as Array<Record<string, unknown>>)
        if (frame.t === "hello")
          socket.write(
            encodeFrame({
              t: "hello",
              ok: true,
              protocol: 1,
              service_id: "a".repeat(32),
              generation: 1,
              incarnation,
              nonce: randomBytes(16).toString("hex"),
              proof: hmac("a-secret-the-rogue-guessed", "server|nothing"),
            }),
          )
    })
  })
  await new Promise<void>((resolve) => rogue.listen(0, "127.0.0.1", resolve))
  t.after(() => void rogue.close())
  const port = (rogue.address() as { port: number }).port
  privateFile(
    join(rogueDir, DISCOVERY_FILE),
    JSON.stringify({
      schema_version: 1,
      service_id: "a".repeat(32),
      generation: 1,
      incarnation,
      protocol: { min: 1, max: 1 },
      version: "rogue",
      endpoint: { host: "127.0.0.1", port },
      pid: 1,
      started_at: Date.now(),
    }),
  )
  privateFile(join(rogueDir, CREDENTIAL_FILE), `oc1.${incarnation}.${secret}\n`)
  // A running instance has a durable identity, so the rogue's folder has one too: only its proof is wrong.
  privateFile(
    join(rogueDir, STATE_FILE),
    JSON.stringify({ schema_version: 1, service_id: "a".repeat(32), generation: 1 }),
  )
  await assert.rejects(ServiceClient.connect({ dir: rogueDir }), failure("unauthorized"))
})

test("a client that cannot prove itself, a replay, a tampered or skipped frame, and an oversize frame are all dropped", async (t) => {
  const root = profile(t)
  const { discovery } = await started(t, root)
  const dir = service(root)
  const port = discovery.endpoint.port

  // Wrong client proof: closed with nothing to learn.
  const badProof = await Raw.open(port)
  badProof.send({ t: "hello", protocol: { min: 1, max: 1 }, nonce: randomBytes(16).toString("hex") })
  await badProof.next()
  badProof.send({ t: "auth", proof: "0".repeat(64) })
  await waitFor(() => badProof.closed, "the connection to close")

  // A request before authentication.
  const early = await Raw.open(port)
  early.send({ t: "req", id: "x", seq: 1, op: "service.status", args: {}, mac: "0".repeat(64) })
  await waitFor(() => early.closed, "the connection to close")

  // Replay: the same frame twice.
  const replay = await Raw.open(port)
  const h = await replay.handshake(dir)
  const frame = request(h, 1, "service.status", {})
  replay.send(frame)
  assert.equal((await replay.next()).ok, true)
  replay.send(frame)
  await waitFor(() => replay.closed, "a replayed frame to be refused")

  // Tampered payload: the tag no longer matches.
  const tampered = await Raw.open(port)
  const th = await tampered.handshake(dir)
  const good = request(th, 1, "session.attach", { label: "one" }) as Record<string, unknown>
  tampered.send({ ...good, args: { label: "two" } })
  await waitFor(() => tampered.closed, "a tampered frame to be refused")

  // A skipped sequence number.
  const skipped = await Raw.open(port)
  const sh = await skipped.handshake(dir)
  skipped.send(request(sh, 2, "service.status", {}))
  await waitFor(() => skipped.closed, "an out-of-order frame to be refused")

  // A frame MAC'd for another operation.
  const swapped = await Raw.open(port)
  const wh = await swapped.handshake(dir)
  const original = request(wh, 1, "service.status", {}) as Record<string, unknown>
  swapped.send({ ...original, op: "service.stop" })
  await waitFor(() => swapped.closed, "a frame for a different operation to be refused")

  // An oversize frame.
  const big = await Raw.open(port)
  big.socket.write("x".repeat(100_000) + "\n")
  await waitFor(() => big.closed, "an oversize frame to be refused")

  // The service itself is unharmed.
  const client = await ServiceClient.connect({ dir })
  assert.equal(((await client.call("service.status")) as { sessions: number }).sessions, 1)
  client.close()
})

test("protocol versions are negotiated, and an incompatible client is told so", async (t) => {
  const root = profile(t)
  const { discovery } = await started(t, root)
  const raw = await Raw.open(discovery.endpoint.port)
  raw.send({ t: "hello", protocol: { min: 2, max: 5 }, nonce: randomBytes(16).toString("hex") })
  const reply = await raw.next()
  assert.equal(reply.ok, false)
  assert.equal((reply.error as { code: string }).code, "incompatible_protocol")
  assert.deepEqual((reply.error as { detail: unknown }).detail, { min: PROTOCOL.min, max: PROTOCOL.max })
  await waitFor(() => raw.closed, "the connection to close")
  const ok = await Raw.open(discovery.endpoint.port)
  ok.send({ t: "hello", protocol: { min: 0, max: 9 }, nonce: randomBytes(16).toString("hex") })
  assert.equal((await ok.next()).protocol, PROTOCOL.max)
})

test("stop goes only to the exact instance: a stale stop is refused, a matching one drains and removes only its own records", async (t) => {
  const root = profile(t)
  const { server, discovery } = await started(t, root)
  const client = await ServiceClient.connect({ dir: service(root) })
  const identity = {
    service_id: discovery.service_id,
    generation: discovery.generation,
    incarnation: discovery.incarnation,
  }
  for (const wrong of [
    { ...identity, incarnation: randomBytes(16).toString("hex") },
    { ...identity, generation: identity.generation + 1 },
    { ...identity, service_id: "b".repeat(32) },
    undefined,
  ])
    await assert.rejects(client.call("service.stop", wrong ? { expected: wrong } : {}), failure("stale_stop"))
  assert.equal(
    ((await client.call("service.status")) as { incarnation: string }).incarnation,
    discovery.incarnation,
    "still running",
  )
  assert.deepEqual(await client.call("service.stop", { expected: identity }), { stopping: true, unsettled: 0 })
  await server.whenStopped()
  assert.equal(readDiscovery(service(root)), null, "the discovery record was removed")
  assert.equal(existsSync(join(service(root), CREDENTIAL_FILE)), false, "and so was the credential")
  assert.ok(existsSync(join(service(root), STATE_FILE)), "the identity stays")
  await assert.rejects(
    ServiceClient.connect({ dir: service(root) }),
    (e: unknown) => e instanceof ServiceError && ["not_running"].includes(e.code),
  )
  client.close()
})

test("a successor's records survive a late cleanup by a predecessor", async (t) => {
  const root = profile(t)
  const first = new ServiceServer(options(root))
  await first.start()
  const dir = service(root)
  const old = readDiscovery(dir)!
  // The first instance dies without cleaning up; a second takes over (the lease is released as after a crash).
  ;(first as unknown as { lease: { release(): void } }).lease.release()
  const second = new ServiceServer(options(root))
  const next = await second.start()
  cleanup(t, () => second.stop())
  assert.equal(next.service_id, old.service_id)
  assert.equal(next.generation, old.generation + 1)
  await assert.rejects(first.stop(), /no longer owns/) // late cleanup by the predecessor is refused
  assert.equal(readDiscovery(dir)?.incarnation, next.incarnation, "the successor's discovery record stands")
  assert.equal(readCredential(dir).incarnation, next.incarnation, "and so does its credential")
  const client = await ServiceClient.connect({ dir })
  assert.equal(client.info.incarnation, next.incarnation)
  client.close()
})

test("identity and generation: stable id, rising generation, and nothing minted or advanced unsafely", (t) => {
  const root = profile(t)
  const dir = service(root)
  const one = nextGeneration(dir)
  const two = nextGeneration(dir)
  assert.equal(two.service_id, one.service_id)
  assert.equal(two.generation, one.generation + 1)

  // A malformed identity is copied aside once and refused; the original is untouched.
  const bad = profile(t)
  const badDir = service(bad)
  privateDir(badDir)
  const garbage = "{ not json"
  privateFile(join(badDir, STATE_FILE), garbage)
  assert.throws(() => nextGeneration(badDir), failure("malformed_state"))
  assert.equal(readFileSync(join(badDir, STATE_FILE), "utf8"), garbage)
  assert.equal(readdirSync(badDir).filter((n) => n.startsWith("state.malformed.")).length, 1)
  assert.throws(() => nextGeneration(badDir), failure("malformed_state"))
  assert.equal(
    readdirSync(badDir).filter((n) => n.startsWith("state.malformed.")).length,
    1,
    "one copy, not one per attempt",
  )

  // The identity is missing but other records exist: nothing is minted.
  const lost = profile(t)
  const lostDir = service(lost)
  privateDir(lostDir)
  privateFile(join(lostDir, DISCOVERY_FILE), "{}")
  assert.throws(() => nextGeneration(lostDir), failure("malformed_state"))
  assert.equal(existsSync(join(lostDir, STATE_FILE)), false)

  // A generation that cannot advance is refused and left as it is.
  const full = profile(t)
  const fullDir = service(full)
  privateDir(fullDir)
  const maxed = JSON.stringify({ schema_version: 1, service_id: "c".repeat(32), generation: Number.MAX_SAFE_INTEGER })
  privateFile(join(fullDir, STATE_FILE), maxed)
  assert.throws(() => nextGeneration(fullDir), failure("malformed_state"))
  assert.equal(readFileSync(join(fullDir, STATE_FILE), "utf8"), maxed)
})

test("reading status creates, repairs and backs up nothing, even over corrupt or absent state", async (t) => {
  const empty = profile(t)
  await assert.rejects(ServiceClient.connect({ dir: service(empty) }), failure("not_running"))
  assert.equal(existsSync(service(empty)), false, "no folder was created")

  const damaged = profile(t)
  const dir = service(damaged)
  privateDir(dir)
  privateFile(join(dir, STATE_FILE), "{ broken")
  privateFile(join(dir, DISCOVERY_FILE), "also broken")
  const before = hashes(dir)
  await assert.rejects(
    ServiceClient.connect({ dir }),
    (e: unknown) => e instanceof ServiceError && e.code === "not_running",
  )
  assert.deepEqual(hashes(dir), before, "nothing changed")
  assert.deepEqual(readdirSync(dir).sort(), [DISCOVERY_FILE, STATE_FILE].sort(), "and nothing was added")
})

test("a refused start leaves the folder as it found it", async (t) => {
  const root = profile(t)
  const dir = service(root)
  privateDir(dir)
  privateFile(join(dir, STATE_FILE), "{ broken")
  const server = new ServiceServer(options(root))
  await assert.rejects(server.start(), failure("malformed_state"))
  assert.equal(readFileSync(join(dir, STATE_FILE), "utf8"), "{ broken")
  assert.equal(existsSync(join(dir, CREDENTIAL_FILE)), false)
  assert.equal(existsSync(join(dir, DISCOVERY_FILE)), false)
  assert.equal(existsSync(join(dir, "runtime.lock")), false, "the election was given back")
})

test("concurrent real starts elect exactly one owner; the rest report already_running", async (t) => {
  const root = profile(t)
  const runs = await Promise.all([1, 2, 3, 4].map(() => cli(root, ["service", "run", "--json"], false)))
  // Registered first, so a failed assertion below can never strand the winner.
  for (const run of runs) cleanup(t, endChild(run.child))
  cleanup(t, () => cli(root, ["service", "stop", "--json", "--timeout", "3000"]))
  await waitFor(() => existsSync(join(service(root), DISCOVERY_FILE)), "the winner to publish")
  // The three that lost leave on their own with the structured exit code.
  await waitFor(() => runs.filter(({ child }) => child.exitCode !== null).length === 3, "the losers to exit", 20_000)
  const losers = runs.filter(({ child }) => child.exitCode !== null)
  // Sanitized: only exit codes and the structured code field, never a path or other text.
  const summary = runs
    .map(({ child, out }) => `${child.exitCode}:${/"code":"([a-z_]+)"/.exec(out)?.[1] ?? "-"}`)
    .join(" ")
  for (const loser of losers) {
    assert.equal(loser.child.exitCode, EXIT_CODES.already_running, `exit:code per run: ${summary}`)
  }
  const winner = runs.find(({ child }) => child.exitCode === null)!
  const client = await ServiceClient.connect({ dir: service(root) })
  const status = (await client.call("service.status")) as { pid: number; generation: number }
  assert.equal(status.pid, winner.child.pid)
  assert.equal(status.generation, 1)
  const identity = {
    service_id: client.info.service_id,
    generation: client.info.generation,
    incarnation: client.info.incarnation,
  }
  assert.deepEqual(await client.call("service.stop", { expected: identity }), { stopping: true, unsettled: 0 })
  client.close()
  await waitFor(() => winner.child.exitCode !== null, "the winner to exit after an authenticated stop")
  assert.equal(winner.child.exitCode, 0)
})

test("an abrupt death is recovered: same identity, higher generation", async (t) => {
  const root = profile(t)
  const first = await cli(root, ["service", "run", "--json"], false)
  cleanup(t, endChild(first.child))
  await waitFor(() => readDiscovery(service(root)) !== null, "the first service")
  const before = readDiscovery(service(root))!
  first.child.kill("SIGKILL")
  await waitFor(() => first.child.exitCode !== null || first.child.signalCode !== null, "the first service to die")
  // The stale record points at nothing; a read says so without changing it.
  const stale = hashes(service(root))
  await assert.rejects(ServiceClient.connect({ dir: service(root) }), failure("not_running"))
  assert.deepEqual(hashes(service(root)), stale)
  const second = await cli(root, ["service", "run", "--json"], false)
  cleanup(t, endChild(second.child))
  await waitFor(() => readDiscovery(service(root))?.incarnation !== before.incarnation, "the successor to publish")
  const after = readDiscovery(service(root))!
  assert.equal(after.service_id, before.service_id)
  assert.equal(after.generation, before.generation + 1)
  assert.notEqual(after.incarnation, before.incarnation)
  const client = await ServiceClient.connect({ dir: service(root) })
  assert.equal(client.info.incarnation, after.incarnation)
  client.close()
})

test("the CLI: status never starts anything, start waits for readiness, concurrent starts report one winner, stop is authenticated", async (t) => {
  const root = profile(t)
  const missing = await cli(root, ["service", "status", "--json"])
  assert.equal(missing.code, EXIT_CODES.not_running)
  assert.equal(json(missing.out).code, "not_running")
  assert.equal(existsSync(service(root)), false, "status created nothing")

  const both = await Promise.all([cli(root, ["service", "start", "--json"]), cli(root, ["service", "start", "--json"])])
  for (const run of both) assert.equal(run.code, 0, run.out + run.err)
  const results = both.map(
    (run) => json(run.out) as { started: boolean; service: { incarnation: string; pid: number } },
  )
  assert.equal(results.filter((r) => r.started).length, 1, "exactly one start reports a win")
  assert.equal(results[0]!.service.incarnation, results[1]!.service.incarnation, "both report the same instance")
  const pid = results[0]!.service.pid
  // Cleanup asks the service to stop, authenticated; no process is ended from a recorded pid.
  cleanup(t, () => cli(root, ["service", "stop", "--json"]))
  assert.ok(alive(pid), "the detached service outlives the commands that started it")

  const again = await cli(root, ["service", "start", "--json"])
  assert.equal(json(again.out).code, "already_running")
  assert.equal(json(again.out).started, false)

  const status = await cli(root, ["service", "status", "--json"])
  assert.equal(status.code, 0)
  const credential = readCredential(service(root)).secret
  for (const output of [...both, again, status, missing]) {
    assert.ok(
      !output.out.includes(credential) && !output.err.includes(credential),
      "the credential never appears in output",
    )
  }
  assert.ok(!readFileSync(join(service(root), DISCOVERY_FILE), "utf8").includes(credential))

  const stopped = await cli(root, ["service", "stop", "--json"])
  assert.equal(stopped.code, 0, stopped.out + stopped.err)
  assert.equal(json(stopped.out).code, "stopped")
  await waitFor(() => !alive(pid), "the service process to exit by itself")
  assert.equal(existsSync(join(service(root), DISCOVERY_FILE)), false)
  assert.equal(existsSync(join(service(root), CREDENTIAL_FILE)), false)
  const late = await cli(root, ["service", "stop", "--json"])
  assert.equal(late.code, EXIT_CODES.not_running, "a second stop finds nothing and ends nothing")
})

test("100 passive reads change nothing and cost little", async (t) => {
  const root = profile(t)
  await started(t, root)
  const dir = service(root)
  const before = hashes(dir)
  const samples: number[] = []
  for (let i = 0; i < 100; i++) {
    const begun = performance.now()
    const client = await ServiceClient.connect({ dir, name: "reader" })
    await client.call("service.status")
    client.close()
    samples.push(performance.now() - begun)
  }
  assert.deepEqual(hashes(dir), before, "no file changed")
  samples.sort((a, b) => a - b)
  console.log(
    `status (connect, mutual proof, one read) over 100 reads: median ${samples[50]!.toFixed(1)} ms, p95 ${samples[94]!.toFixed(1)} ms, max ${samples[99]!.toFixed(1)} ms`,
  )
  assert.ok(samples[94]! < 2000)
  const client = await ServiceClient.connect({ dir })
  assert.equal(((await client.call("service.status")) as { sessions: number }).sessions, 1, "every reader had left")
  client.close()
})

test("status cost as a command: wall time of the real CLI, including the permission check", async (t) => {
  const root = profile(t)
  await started(t, root)
  const samples: number[] = []
  for (let i = 0; i < 5; i++) {
    const begun = performance.now()
    const run = await cli(root, ["service", "status", "--json"])
    samples.push(performance.now() - begun)
    assert.equal(run.code, 0, run.out + run.err)
  }
  samples.sort((a, b) => a - b)
  console.log(
    `opencomms service status, 5 real runs: min ${samples[0]!.toFixed(0)} ms, median ${samples[2]!.toFixed(0)} ms, max ${samples[4]!.toFixed(0)} ms`,
  )
  assert.ok(samples[4]! < 30_000)
})

test("controlling files are verified before anything is read or replaced, and an unreadable key or link is refused", async (t) => {
  const root = profile(t)
  const dir = service(root)
  nextGeneration(dir)
  // A second hard link to the identity: refused before it is read, and left exactly as it was.
  const before = readFileSync(join(dir, STATE_FILE), "utf8")
  linkSync(join(dir, STATE_FILE), join(dir, "state-copy.json"))
  assert.throws(() => nextGeneration(dir), failure("untrusted_path"))
  assert.equal(readFileSync(join(dir, STATE_FILE), "utf8"), before)
  rmSync(join(dir, "state-copy.json"))
  assert.doesNotThrow(() => nextGeneration(dir))

  // The same for the file a client trusts first.
  const { discovery } = await started(t, profile(t))
  void discovery
  const other = profile(t)
  const otherDir = service(other)
  const second = new ServiceServer(options(other))
  await second.start()
  cleanup(t, () => second.stop())
  linkSync(join(otherDir, CREDENTIAL_FILE), join(otherDir, "credential-copy.key"))
  await assert.rejects(ServiceClient.connect({ dir: otherDir }), failure("untrusted_path"))
  rmSync(join(otherDir, "credential-copy.key"))
  // An oversize key is never read, and counts as unusable.
  privateFile(join(otherDir, CREDENTIAL_FILE), "x".repeat(2_000_000))
  await assert.rejects(ServiceClient.connect({ dir: otherDir }), failure("malformed_state"))
})

test("a client refuses a running instance whose durable identity is missing, damaged or different", async (t) => {
  const root = profile(t)
  const { server } = await started(t, root)
  void server
  const dir = service(root)
  const identityPath = join(dir, STATE_FILE)
  const original = readFileSync(identityPath, "utf8")
  // A healthy authenticated connection first, so the refusals below are about the mutation and nothing else.
  const healthy = await ServiceClient.connect({ dir })
  assert.equal(((await healthy.call("service.status")) as { sessions: number }).sessions, 1)
  healthy.close()
  rmSync(identityPath)
  await assert.rejects(ServiceClient.connect({ dir }), failure("malformed_state"))
  privateFile(identityPath, "{ no")
  await assert.rejects(ServiceClient.connect({ dir }), failure("malformed_state"))
  privateFile(identityPath, JSON.stringify({ schema_version: 1, service_id: "e".repeat(32), generation: 1 }))
  await assert.rejects(ServiceClient.connect({ dir }), failure("stale_discovery"))
  privateFile(identityPath, original)
  // The bytes are back, but the record is a different object from the one published at readiness: the service no longer
  // opens a session on it (OC21-A06-E7). It refuses (or has stopped itself); it never answers as if nothing happened.
  await assert.rejects(ServiceClient.connect({ dir }), replacedRecordRefusal)
})

test("a folder reached through a link is refused, and a Unicode folder name works", async (t) => {
  const real = profile(t)
  const linked = join(profile(t), "via-link")
  try {
    symlinkSync(real, linked, process.platform === "win32" ? "junction" : "dir")
  } catch {
    return t.skip("links cannot be created here")
  }
  assert.throws(() => verifyPrivate(join(linked, "service"), [], true), failure("untrusted_path"))
  assert.equal(existsSync(join(real, "service")), false, "nothing was created through the link")

  const base = process.platform === "win32" ? homedir() : tmpdir()
  const unicode = join(base, "OC21-A06-\u00fc\u6f22\u5b57-" + randomBytes(4).toString("hex"))
  mkdirSync(unicode, { mode: 0o700 })
  t.after(() => rmSync(unicode, { recursive: true, force: true }))
  await started(t, unicode)
  const client = await ServiceClient.connect({ dir: service(unicode) })
  assert.equal(((await client.call("service.status")) as { sessions: number }).sessions, 1)
  client.close()
  const run = await cli(unicode, ["service", "status", "--json"])
  assert.equal(run.code, 0, run.out + run.err)
})

test("the positive permission cache stays small", (t) => {
  const roots: string[] = []
  for (let i = 0; i < 40; i++) roots.push(service(profile(t)))
  for (const dir of roots) verifyPrivate(dir, [], true)
  assert.ok(verifiedCacheSize() <= 32, `kept ${verifiedCacheSize()}`)
})

test("frames: a character split across reads survives, invalid text and floods are refused", async (t) => {
  const reader = new FrameReader()
  const line = Buffer.from(JSON.stringify({ label: "\u00fc\u6f22\u5b57\ud83d\ude00" }) + "\n", "utf8")
  const cut = line.indexOf(0xf0) + 2 // in the middle of the four-byte character
  assert.deepEqual(
    [...reader.push(line.subarray(0, cut)), ...reader.push(line.subarray(cut))],
    [{ label: "\u00fc\u6f22\u5b57\ud83d\ude00" }],
  )
  assert.throws(() => new FrameReader().push(Buffer.from([0x7b, 0xff, 0xfe, 0x7d, 0x0a])), failure("bad_request"))
  assert.throws(() => new FrameReader().push("{}\n".repeat(10)), failure("bad_request"))
  assert.throws(() => new FrameReader().push("x".repeat(70_000)), failure("bad_request"))

  // Over the wire: the same split reaches the service intact, and two frames at once are an overflow.
  const root = profile(t)
  const { discovery } = await started(t, root)
  const split = await Raw.open(discovery.endpoint.port)
  const h = await split.handshake(service(root))
  const frame = encodeFrame(request(h, 1, "session.attach", { label: "\u00fc\u6f22\u5b57\ud83d\ude00" }))
  const bytes = Buffer.from(frame, "utf8")
  const middle = bytes.indexOf(0xf0) + 2
  split.socket.write(bytes.subarray(0, middle))
  await new Promise((resolve) => setTimeout(resolve, 50))
  split.socket.write(bytes.subarray(middle))
  const answer = await split.next()
  assert.equal(answer.ok, true)
  assert.deepEqual((answer.result as { label: string }).label, "\u00fc\u6f22\u5b57\ud83d\ude00")

  const coalesced = await Raw.open(discovery.endpoint.port)
  const ch = await coalesced.handshake(service(root))
  coalesced.socket.write(
    encodeFrame(request(ch, 1, "service.status", {})) + encodeFrame(request(ch, 2, "service.status", {})),
  )
  await waitFor(() => coalesced.closed, "two frames in one read to be refused")
})

test("nothing an unauthenticated peer says is repeated or trusted", async (t) => {
  const root = profile(t)
  const dir = service(root)
  privateDir(dir)
  const incarnation = randomBytes(16).toString("hex")
  const secret = randomBytes(32).toString("base64url")
  let answer: unknown
  const rogue: Server = createServer((socket) => {
    const reader = new FrameReader()
    socket.on("data", (chunk) => {
      for (const frame of reader.push(chunk) as Array<Record<string, unknown>>)
        if (frame.t === "hello") socket.write(encodeFrame(answer))
    })
  })
  await new Promise<void>((resolve) => rogue.listen(0, "127.0.0.1", resolve))
  t.after(() => void rogue.close())
  privateFile(
    join(dir, DISCOVERY_FILE),
    JSON.stringify({
      schema_version: 1,
      service_id: "a".repeat(32),
      generation: 1,
      incarnation,
      protocol: { min: 1, max: 1 },
      version: "rogue",
      endpoint: { host: "127.0.0.1", port: (rogue.address() as { port: number }).port },
      pid: 1,
      started_at: Date.now(),
    }),
  )
  privateFile(join(dir, STATE_FILE), JSON.stringify({ schema_version: 1, service_id: "a".repeat(32), generation: 1 }))
  privateFile(join(dir, CREDENTIAL_FILE), `oc1.${incarnation}.${secret}\n`)
  const evil = "S3CR3T <script>run()</script> OPENCOMMS_TOKEN=abc"
  for (const reply of [
    {
      t: "hello",
      ok: false,
      error: {
        code: "incompatible_protocol",
        message: evil,
        detail: { min: "x", max: {}, code: "running", ok: true, note: evil },
      },
    },
    { t: "hello", ok: false, error: { code: "totally_made_up", message: evil, detail: { message: evil } } },
  ]) {
    answer = reply
    await assert.rejects(ServiceClient.connect({ dir }), (error: unknown) => {
      assert.ok(error instanceof ServiceError)
      assert.ok(!error.message.includes("S3CR3T") && !JSON.stringify(error.detail).includes("S3CR3T"))
      assert.deepEqual(
        Object.keys(error.detail).filter((key) => !["service_min", "service_max"].includes(key)),
        [],
      )
      return true
    })
  }
  // What the CLI prints can neither be overridden by a detail nor carry anything outside the allowed keys.
  const printed = describeFailure(
    new ServiceError("not_running", "No service.", {
      ok: true,
      code: "running",
      message: "pwn",
      stale_record: true,
      secret: "no",
    }),
  )
  assert.equal(printed.ok, false)
  assert.equal(printed.code, "not_running")
  assert.equal(printed.message, "No service.")
  assert.equal(printed.stale_record, true)
  assert.ok(!("secret" in printed))
  assert.match(
    describeFailure(new ServiceError("untrusted_path", "The folder is open.")).message!,
    /OPENCOMMS_CONFIG_DIR/,
  )
})

test("a stop is a success only when the instance is shown to be gone", async () => {
  const incarnation = "d".repeat(32)
  const never = (code: string) => async () => {
    throw new ServiceError(code as never, "x")
  }
  const proves = async (
    probe: () => Promise<{ service: Record<string, unknown> }>,
    announced: string | undefined,
    locked = false,
  ) => goneProof(incarnation, 10, { probe, announced: () => announced, electionHeld: () => locked })
  assert.equal(await proves(async () => ({ service: { incarnation } }), undefined), false, "it still answers")
  assert.equal(
    await proves(async () => ({ service: { incarnation: "e".repeat(32) } }), undefined),
    true,
    "a different, proven instance",
  )
  for (const code of ["unauthorized", "timeout", "untrusted_path", "unavailable", "stale_discovery", "malformed_state"])
    assert.equal(await proves(never(code), undefined), false, `${code} leaves the question open`)
  assert.equal(await proves(never("not_running"), incarnation), false, "nothing answers but the record still names it")
  assert.equal(await proves(never("not_running"), undefined), true, "nothing answers and nothing is announced")
  assert.equal(await proves(never("not_running"), "f".repeat(32)), true, "another instance is announced")
  assert.equal(
    await proves(never("not_running"), undefined, true),
    false,
    "no record, but a live owner still holds the election",
  )
})

test("a failed cleanup step never strands the stop or the election", async (t) => {
  const root = profile(t)
  const server = new ServiceServer(options(root))
  await server.start()
  cleanup(t, () => server.stop(), /locked by something else/) // the one stop outcome is memoized: this later call sees the same failure
  const lease = (server as unknown as { lease: { release(): void } }).lease
  const realRelease = lease.release.bind(lease)
  let calls = 0
  lease.release = () => {
    calls++
    throw new Error("the folder is locked by something else")
  }
  await assert.rejects(server.stop(), /locked by something else/)
  await server.whenStopped() // released all the same
  assert.equal(calls, 1)
  assert.equal(existsSync(join(service(root), CREDENTIAL_FILE)), false, "the other steps still ran")
  assert.equal(readDiscovery(service(root)), null)
  lease.release = realRelease
  realRelease()
})

test("a start that cannot become ready fails with its own code, leaves no child, and says what to do about a bad location", async (t) => {
  const root = profile(t)
  const dir = service(root)
  privateDir(dir)
  privateFile(join(dir, STATE_FILE), "{ broken")
  const run = await cli(root, ["service", "start", "--json"])
  assert.equal(run.code, EXIT_CODES.malformed_state, run.out + run.err)
  assert.equal(json(run.out).code, "malformed_state")
  assert.equal(existsSync(join(dir, DISCOVERY_FILE)), false)
  assert.equal(readFileSync(join(dir, STATE_FILE), "utf8"), "{ broken")

  // A location the user cannot trust is reported with advice before anything is started.
  if (process.platform === "win32") {
    const open = join(tmpdir(), "OC21-A06-open-" + randomBytes(4).toString("hex"))
    mkdirSync(open)
    t.after(() => rmSync(open, { recursive: true, force: true }))
    const trial = await cli(open, ["service", "start", "--json"])
    if (trial.code === EXIT_CODES.untrusted_path) {
      assert.match(String(json(trial.out).message), /OPENCOMMS_CONFIG_DIR/)
      assert.equal(existsSync(join(open, "service", DISCOVERY_FILE)), false, "nothing was started")
    } else {
      assert.equal(trial.code, 0, "this machine's temp folder is private, so the service started")
      await cli(open, ["service", "stop", "--json"])
    }
  }
})

test("a displaced owner neither overwrites nor removes a successor's records, and the failed cleanup is reported", async (t) => {
  const root = profile(t)
  const dir = service(root)
  const server = new ServiceServer({ ...options(root), leaseCheckMs: 20 })
  const first = await server.start()
  cleanup(t, () => server.stop(), /no longer owns the project|locked|changed/) // the watchdog's stop already failed; this call sees that outcome
  // A successor takes over: the election file now names another owner, and it published its own records.
  const successor = { ...first, incarnation: randomBytes(16).toString("hex"), generation: first.generation + 1 }
  const lock = join(dir, "runtime.lock")
  privateFile(lock, JSON.stringify({ pid: 2 ** 22 + 1, nonce: "successor", at: Date.now() }))
  privateFile(join(dir, DISCOVERY_FILE), JSON.stringify(successor))
  privateFile(join(dir, CREDENTIAL_FILE), `oc1.${successor.incarnation}.${randomBytes(32).toString("base64url")}\n`)
  const kept = hashes(dir)
  // The watchdog notices on its own, stops serving, and touches nothing of the successor's.
  await server.whenStopped()
  assert.deepEqual(
    { ...hashes(dir) },
    { ...kept, [STATE_FILE]: kept[STATE_FILE] },
    "the successor's files are exactly as they were",
  )
  assert.equal(readDiscovery(dir)?.incarnation, successor.incarnation)
  assert.equal(readFileSync(lock, "utf8").includes("successor"), true, "and its election file was not removed")
  await assert.rejects(ServiceClient.connect({ dir, timeoutMs: 1000 }), (e: unknown) => e instanceof ServiceError)
})

test("a check that fails is treated as lost ownership, without an uncaught exception", async (t) => {
  const root = profile(t)
  const server = new ServiceServer({ ...options(root), leaseCheckMs: 20 })
  await server.start()
  cleanup(t, () => server.stop(), /no longer owns the project|inspection itself failed/)
  const lease = (server as unknown as { lease: { verify(): boolean } }).lease
  lease.verify = () => {
    throw new Error("the inspection itself failed")
  }
  await server.whenStopped() // the service stopped by itself instead of claiming to be fine
})

test("an accepted stop admits nothing more at once, and a client takes only a protocol it supports", async (t) => {
  const root = profile(t)
  const { server, discovery } = await started(t, root)
  const a = await ServiceClient.connect({ dir: service(root) })
  const identity = {
    service_id: discovery.service_id,
    generation: discovery.generation,
    incarnation: discovery.incarnation,
  }
  const stopping = a.call("service.stop", { expected: identity })
  // Admissions end when the stop is accepted: a connection made right after the reply is refused, not served.
  await stopping
  assert.equal(server.isStopping, true)
  const late = await Raw.open(discovery.endpoint.port).then(
    (raw) => raw,
    () => null,
  )
  if (late) {
    late.send({ t: "hello", protocol: { min: 1, max: 1 }, nonce: randomBytes(16).toString("hex") })
    await waitFor(() => late.closed || late.frames.length === 0, "the late connection to be dropped", 3000)
    assert.equal(late.frames.length, 0, "no answer was given to a connection made after the stop was accepted")
  }
  a.close()
  await server.whenStopped()

  // A service that answers with a version outside what this client supports is refused before anything else.
  const bad = profile(t)
  const badDir = service(bad)
  privateDir(badDir)
  const incarnation = randomBytes(16).toString("hex")
  const secret = randomBytes(32).toString("base64url")
  const rogue: Server = createServer((socket) => {
    const reader = new FrameReader()
    socket.on("data", (chunk) => {
      for (const frame of reader.push(chunk) as Array<Record<string, unknown>>)
        if (frame.t === "hello")
          socket.write(
            encodeFrame({
              t: "hello",
              ok: true,
              protocol: 9,
              service_id: "a".repeat(32),
              generation: 1,
              incarnation,
              nonce: "0".repeat(32),
              proof: "0".repeat(64),
            }),
          )
    })
  })
  await new Promise<void>((resolve) => rogue.listen(0, "127.0.0.1", resolve))
  t.after(() => void rogue.close())
  privateFile(
    join(badDir, STATE_FILE),
    JSON.stringify({ schema_version: 1, service_id: "a".repeat(32), generation: 1 }),
  )
  privateFile(join(badDir, CREDENTIAL_FILE), `oc1.${incarnation}.${secret}\n`)
  privateFile(
    join(badDir, DISCOVERY_FILE),
    JSON.stringify({
      schema_version: 1,
      service_id: "a".repeat(32),
      generation: 1,
      incarnation,
      protocol: { min: 1, max: 9 },
      version: "rogue",
      endpoint: { host: "127.0.0.1", port: (rogue.address() as { port: number }).port },
      pid: 1,
      started_at: Date.now(),
    }),
  )
  await assert.rejects(ServiceClient.connect({ dir: badDir }), failure("incompatible_protocol"))
})

test("on POSIX, a folder or file open to other users is genuinely refused", (t) => {
  if (process.platform === "win32") return t.skip("POSIX permission modes")
  const root = profile(t)
  const dir = service(root)
  mkdirSync(dir, { recursive: true })
  chmodSync(dir, 0o755)
  assert.throws(() => verifyPrivate(dir), failure("untrusted_path"), "a world-readable folder")
  chmodSync(dir, 0o700)
  writeFileSync(join(dir, STATE_FILE), "{}", { mode: 0o644 })
  chmodSync(join(dir, STATE_FILE), 0o644)
  assert.throws(() => verifyPrivate(dir, [STATE_FILE]), failure("untrusted_path"), "a group- and world-readable file")
  chmodSync(join(dir, STATE_FILE), 0o600)
  assert.doesNotThrow(() => verifyPrivate(dir, [STATE_FILE]))
})

test("contention for the election is waited out for a bounded time; already_running needs a live winner", async (t) => {
  const root = profile(t)
  // Only the one that really starts is registered for shutdown; the others never held anything.
  const attempt = (extra: { contentionMs?: number } = {}) => new ServiceServer({ ...options(root), ...extra })
  const lease = (server: ServiceServer) =>
    (server as unknown as { lease: { acquire(): void } }).lease as { acquire(): void }

  // A winner still publishing holds the mutex for longer than one short wait: the start waits, then wins.
  const slow = attempt()
  const real = lease(slow).acquire.bind(lease(slow))
  let refused = 0
  lease(slow).acquire = () => {
    if (refused++ < 5) throw new OwnershipError("The runtime state is being written by another operation.", "contended")
    real()
  }
  const discovery = await slow.start()
  cleanup(t, () => slow.stop())
  assert.equal(refused, 6, "it waited out five contended answers, then took the election")
  assert.equal(discovery.generation, 1)

  // Contention that never clears ends as a timeout, not as a claim that a service is running, and changes nothing.
  const before = hashes(service(root))
  const stuck = attempt({ contentionMs: 80 })
  lease(stuck).acquire = () => {
    throw new OwnershipError("The runtime state is being written by another operation.", "contended")
  }
  await assert.rejects(stuck.start(), failure("timeout"))
  assert.deepEqual(hashes(service(root)), before)

  // A live winner is what produces already_running, at once and without waiting.
  const loser = attempt({ contentionMs: 5000 })
  const began = Date.now()
  await assert.rejects(loser.start(), failure("already_running"))
  assert.ok(Date.now() - began < 2000, "a real winner is reported without waiting out the contention window")
})

test("an unreadable election record is reported as unknown, never as a running service, and is left untouched", async (t) => {
  const root = profile(t)
  const dir = service(root)
  privateDir(dir)
  for (const damaged of ["{ not json", "", JSON.stringify({ nonce: "x" }), JSON.stringify({ pid: "12" })]) {
    privateFile(join(dir, LOCK_FILE), damaged)
    const before = hashes(dir)

    const run = await cli(root, ["service", "run", "--json"])
    assert.equal(run.code, EXIT_CODES.unavailable, run.out + run.err)
    assert.equal(json(run.out).code, "unavailable")
    assert.notEqual(run.code, EXIT_CODES.already_running)

    const start = await cli(root, ["service", "start", "--json", "--timeout", "1500"])
    assert.notEqual(json(start.out).code, "already_running")
    assert.notEqual(json(start.out).code, "running")

    const status = await cli(root, ["service", "status", "--json"])
    assert.equal(status.code, EXIT_CODES.unavailable, status.out + status.err)
    assert.equal(json(status.out).code, "unavailable")

    assert.deepEqual(hashes(dir), before, "nothing was altered, replaced or taken over")
    assert.equal(existsSync(join(dir, DISCOVERY_FILE)), false)
    assert.equal(existsSync(join(dir, CREDENTIAL_FILE)), false)
  }
  // A readable record whose owner is demonstrably gone is replaced, as before.
  privateFile(join(dir, LOCK_FILE), JSON.stringify({ pid: 2 ** 22 + 1, nonce: "gone", at: 1 }))
  const { discovery } = await started(t, root)
  assert.equal(discovery.generation, 1)
})

test("a different live process holding the election is not a service: nothing is claimed, seized or stopped", async (t) => {
  const root = profile(t)
  const dir = service(root)
  privateDir(dir)
  // A process this test creates and ends: alive, unrelated to the service, listening on nothing.
  const inert = spawn(process.execPath, ["-e", "setTimeout(() => {}, 120000)"], { stdio: "ignore", windowsHide: true })
  cleanup(t, endChild(inert))
  await waitFor(() => inert.pid !== undefined, "the inert process")
  assert.ok(alive(inert.pid!))
  const lock = join(dir, LOCK_FILE)
  privateFile(lock, JSON.stringify({ pid: inert.pid, nonce: "inert", at: 1 }))
  const before = hashes(dir)

  // In process: busy with a live pid, but the holder cannot prove it is a ready service.
  const server = new ServiceServer({ ...options(root), readinessMs: 600 })
  await assert.rejects(server.start(), failure("unavailable"))

  // As commands: run, start and status all say unavailable, none says already_running or running.
  const run = await cli(root, ["service", "run", "--json"])
  assert.equal(run.code, EXIT_CODES.unavailable, run.out + run.err)
  assert.equal(json(run.out).code, "unavailable")
  const start = await cli(root, ["service", "start", "--json", "--timeout", "2500"])
  assert.ok(!["already_running", "running"].includes(String(json(start.out).code)), start.out)
  assert.notEqual(start.code, 0)
  const status = await cli(root, ["service", "status", "--json"])
  assert.equal(status.code, EXIT_CODES.unavailable, status.out + status.err)

  assert.deepEqual(hashes(dir), before, "the election record and everything else are exactly as found")
  assert.ok(alive(inert.pid!), "the other process was not touched")
  assert.equal(existsSync(join(dir, DISCOVERY_FILE)), false)

  // Recovery: once that process is gone, its record is replaced and a real service starts.
  inert.kill()
  await waitFor(() => !alive(inert.pid!), "the inert process to end")
  const { discovery } = await started(t, root)
  assert.equal(discovery.generation, 1)
  const client = await ServiceClient.connect({ dir })
  assert.equal(((await client.call("service.status")) as { pid: number }).pid, process.pid)
  client.close()
})

test("a loser of genuinely simultaneous starts is told already_running only after the winner proves itself", async (t) => {
  const root = profile(t)
  const runs = await Promise.all([1, 2, 3, 4, 5].map(() => cli(root, ["service", "run", "--json"], false)))
  for (const run of runs) cleanup(t, endChild(run.child))
  cleanup(t, () => cli(root, ["service", "stop", "--json", "--timeout", "3000"]))
  await waitFor(
    () => runs.filter(({ child }) => child.exitCode !== null).length === 4,
    "the four losers to leave",
    30_000,
  )
  const summary = runs
    .map(({ child, out }) => `${child.exitCode}:${/"code":"([a-z_]+)"/.exec(out)?.[1] ?? "-"}`)
    .join(" ")
  for (const { child } of runs.filter(({ child }) => child.exitCode !== null))
    assert.equal(child.exitCode, EXIT_CODES.already_running, `exit:code per run: ${summary}`)
  const winner = runs.find(({ child }) => child.exitCode === null)!
  const client = await ServiceClient.connect({ dir: service(root) })
  assert.equal(((await client.call("service.status")) as { pid: number }).pid, winner.child.pid)
  client.close()
  // Stop it properly and see it go.
  const stopped = await cli(root, ["service", "stop", "--json"])
  assert.equal(stopped.code, 0, stopped.out + stopped.err)
  await waitFor(() => winner.child.exitCode !== null, "the winner to exit")
})

test("the election inspection is bounded: a large lock is never read", async (t) => {
  const root = profile(t)
  const dir = service(root)
  privateDir(dir)
  const lock = join(dir, LOCK_FILE)
  privateFile(lock, JSON.stringify({ pid: process.pid, pad: "x".repeat(5_000_000) }))
  const began = Date.now()
  const big = await cli(root, ["service", "status", "--json"])
  assert.equal(big.code, EXIT_CODES.malformed_state, big.out + big.err)
  assert.ok(Date.now() - began < 5000)
  assert.equal(readFileSync(lock, "utf8").length > 5_000_000, true, "and it was left as it was")
})

test("the election inspection never follows a link", async (t) => {
  const root = profile(t)
  const dir = service(root)
  privateDir(dir)
  const lock = join(dir, LOCK_FILE)
  const target = join(root, "elsewhere.json")
  privateFile(target, JSON.stringify({ pid: process.pid }))
  try {
    symlinkSync(target, lock)
  } catch {
    return t.skip("links cannot be created here")
  }
  const linked = await cli(root, ["service", "status", "--json"])
  assert.ok(
    linked.code === EXIT_CODES.unavailable || linked.code === EXIT_CODES.untrusted_path,
    linked.out + linked.err,
  )
  assert.equal(readFileSync(target, "utf8"), JSON.stringify({ pid: process.pid }), "the target was not altered")
})

test("readControl: exact limit is read, one byte more is refused unread, links are refused", (t) => {
  const root = profile(t)
  const dir = service(root)
  privateDir(dir)
  const path = join(dir, "probe.json")
  privateFile(path, "x".repeat(100))
  assert.equal(readControl(path, 100)!.length, 100, "a record exactly at the limit is read")
  assert.throws(() => readControl(path, 99), failure("malformed_state"), "one byte over is refused")
  assert.equal(readControl(join(dir, "absent.json"), 100), null)
  linkSync(path, join(dir, "second-name.json"))
  assert.throws(() => readControl(path, 100), failure("untrusted_path"), "a second hard link is refused")
  assert.equal(readFileSync(path, "utf8"), "x".repeat(100), "and nothing was altered")
})

test("an oversized control record fails every path closed and stays exactly as it was", async (t) => {
  for (const name of [STATE_FILE, DISCOVERY_FILE, CREDENTIAL_FILE, LOCK_FILE]) {
    const root = profile(t)
    const dir = service(root)
    privateDir(dir)
    // Valid-looking content padded past the limit; for the lock, a DEAD process id that would otherwise be replaced.
    const big =
      name === LOCK_FILE
        ? JSON.stringify({ pid: 2 ** 22 + 1, nonce: "dead", at: 1, pad: "x".repeat(CONTROL_LIMITS[name]!) })
        : "x".repeat(CONTROL_LIMITS[name]! + 1)
    privateFile(join(dir, name), big)
    const before = hashes(dir)

    const server = new ServiceServer(options(root))
    await assert.rejects(server.start(), failure("malformed_state"), `${name}: an in-process start`)
    const run = await cli(root, ["service", "run", "--json"])
    assert.equal(run.code, EXIT_CODES.malformed_state, `${name}: ${run.out}${run.err}`)
    const start = await cli(root, ["service", "start", "--json", "--timeout", "3000"])
    assert.notEqual(start.code, 0, `${name}: start`)
    assert.ok(!["running", "already_running"].includes(String(json(start.out).code)), start.out)
    const status = await cli(root, ["service", "status", "--json"])
    assert.equal(status.code, EXIT_CODES.malformed_state, `${name}: status ${status.out}`)

    assert.deepEqual(hashes(dir), before, `${name}: every file is exactly as it was`)
    assert.equal(readdirSync(dir).length, 1, `${name}: nothing was created, preserved or copied`)
  }
})

test("small damaged controls keep their recovery: preserved once, a hint ignored, a key unusable, a stale lock replaced", async (t) => {
  const root = profile(t)
  const dir = service(root)
  privateDir(dir)
  privateFile(join(dir, STATE_FILE), "{ broken")
  const first = new ServiceServer(options(root))
  await assert.rejects(first.start(), failure("malformed_state"))
  const preserved = readdirSync(dir).filter((name) => name.startsWith("state.malformed."))
  assert.equal(preserved.length, 1, "the small original was copied aside once")
  assert.equal(readFileSync(join(dir, STATE_FILE), "utf8"), "{ broken")
  await assert.rejects(new ServiceServer(options(root)).start(), failure("malformed_state"))
  assert.equal(readdirSync(dir).filter((name) => name.startsWith("state.malformed.")).length, 1, "and not again")

  // A small stale discovery hint and a dead owner's lock: the start replaces what it may and works.
  rmSync(join(dir, STATE_FILE))
  rmSync(join(dir, preserved[0]!))
  privateFile(join(dir, DISCOVERY_FILE), "also broken")
  assert.equal(readDiscovery(dir), null)
  privateFile(join(dir, LOCK_FILE), JSON.stringify({ pid: 2 ** 22 + 1, nonce: "old", at: 1 }))
  rmSync(join(dir, DISCOVERY_FILE))
  const { discovery } = await started(t, root)
  assert.equal(discovery.generation, 1)
  const client = await ServiceClient.connect({ dir })
  client.close()
})

test("a record lost while permissions are verified is a confirmed transient change, never a verdict by itself", () => {
  const user = "S-1-5-21-1-2-3-1001"
  const entry = (path: string, missing = false) =>
    missing
      ? { path, missing: true as const, reparse: false, owner: "", rules: [] }
      : { path, reparse: false, owner: user, rules: [{ sid: user, type: "Allow" }] }
  const asked = ["C:\\p\\service", "C:\\p\\service\\state.json", "C:\\p\\service\\runtime.lock"]
  const report = (gone: number[]) => ({
    user,
    entries: asked.map((path, i) => entry(path, gone.includes(i))),
  })

  // Confirmed gone: it is dropped, and what is left is still judged in full.
  const folded = reconcileInspection(report([2]), asked, () => false)
  assert.deepEqual(folded.vanished, [asked[2]])
  assert.equal(folded.report.entries.length, 2)
  assert.doesNotThrow(() => evaluateWindowsAcl(folded.report, asked.slice(0, 2)))
  // What is left can still fail on its own account.
  const open = report([2])
  ;(open.entries[1]!.rules as Array<{ sid: string; type: string }>).push({ sid: "S-1-5-32-545", type: "Allow" })
  assert.throws(
    () => evaluateWindowsAcl(reconcileInspection(open, asked, () => false).report, asked.slice(0, 2)),
    failure("untrusted_path"),
  )
  // Still there although the helper said gone, or the folder itself gone: not a verdict, not trusted.
  assert.throws(() => reconcileInspection(report([2]), asked, () => true), failure("unavailable"))
  assert.throws(() => reconcileInspection(report([0]), asked, () => false), failure("unavailable"))
  // An incomplete answer is never accepted.
  assert.throws(
    () => reconcileInspection({ user, entries: report([]).entries.slice(0, 2) }, asked, () => false),
    failure("untrusted_path"),
  )
  // A real permission problem is not mistaken for a transient change.
  assert.throws(() => evaluateWindowsAcl(report([]), []), failure("untrusted_path"))
})

test("a lock retired between permission and attribute reads is missing, not a link", async (t) => {
  if (process.platform !== "win32") return t.skip("Windows only")
  const dir = service(profile(t))
  privateDir(dir)
  const record = join(dir, STATE_FILE)
  const lock = join(dir, LOCK_FILE)
  const retired = join(dir, "retired.lock")
  privateFile(record, "{ broken")
  privateFile(lock, "test lease")

  // Model the owner releasing its lock during the client's actual PowerShell
  // check. Both names are fixed by this disposable profile. Keep the real
  // ACL lookup, attribute lookup, missing-file check and survivor checks.
  const inspect = childProcess.execFileSync
  const probe = t.mock.method(
    childProcess,
    "execFileSync",
    (program: string, args: string[], options: childProcess.ExecFileSyncOptionsWithStringEncoding) => {
      const paths = options.env?.["OC_ACL_PATHS"]
      if (!paths || !JSON.parse(paths).includes(lock)) return inspect(program, args, options)
      const afterAcl = "[System.IO.File]::GetAccessControl($p)};"
      const hook =
        "if ($p -ceq $env:OC_TEST_LOCK) {Move-Item -LiteralPath $p -Destination $env:OC_TEST_RETIRED -ErrorAction Stop};"
      const command = args.at(-1)!.replace(afterAcl, afterAcl + hook)
      return inspect(program, [...args.slice(0, -1), command], {
        ...options,
        env: { ...options.env, OC_TEST_LOCK: lock, OC_TEST_RETIRED: retired },
      })
    },
  )
  syncBuiltinESMExports()
  try {
    assert.deepEqual(verifyPrivate(dir, [STATE_FILE, LOCK_FILE]), [record])
    assert.equal(existsSync(lock), false)
    assert.equal(readFileSync(retired, "utf8"), "test lease")
    assert.equal(readFileSync(record, "utf8"), "{ broken")
    assert.throws(() => nextGeneration(dir), failure("malformed_state"))
  } finally {
    probe.mock.restore()
    syncBuiltinESMExports()
  }
})

test("the Windows helper reports a vanished path as data and says nothing on stderr", async (t) => {
  if (process.platform !== "win32") return t.skip("Windows only")
  const root = profile(t)
  const dir = service(root)
  privateDir(dir)
  const gone = join(dir, "runtime.lock")
  const stderrWrites: string[] = []
  const realWrite = process.stderr.write.bind(process.stderr)
  process.stderr.write = ((chunk: unknown) => {
    stderrWrites.push(String(chunk))
    return true
  }) as typeof process.stderr.write
  let report
  try {
    report = inspectWindows([dir, gone])
  } finally {
    process.stderr.write = realWrite
  }
  assert.equal(report.entries.length, 2)
  assert.equal(report.entries[0]!.missing, undefined)
  assert.equal(report.entries[1]!.missing, true)
  assert.deepEqual(stderrWrites, [], "nothing, and in particular no private path, reached this process's stderr")
})

test("a start that cannot become ready keeps its own exit code with clean output, over repeated starts", async (t) => {
  const root = profile(t)
  const dir = service(root)
  privateDir(dir)
  privateFile(join(dir, STATE_FILE), "{ broken")
  const before = hashes(dir)
  for (let i = 0; i < 6; i++) {
    const run = await cli(root, ["service", "start", "--json"])
    assert.equal(run.code, EXIT_CODES.malformed_state, `round ${i}: ${run.out}${run.err}`)
    assert.equal(json(run.out).code, "malformed_state")
    assert.equal(run.err, "", "stderr is clean")
    assert.ok(!run.out.includes(root) && !run.err.includes(root), "no private path in any output")
    assert.equal(existsSync(join(dir, DISCOVERY_FILE)), false)
    assert.equal(existsSync(join(dir, LOCK_FILE)), false, "the election was given back")
    assert.equal(readFileSync(join(dir, STATE_FILE), "utf8"), "{ broken")
  }
  const after = hashes(dir)
  const added = Object.keys(after).filter((name) => !(name in before))
  assert.equal(added.length, 1, "only the one preserved copy of the damaged original was added")
  assert.match(added[0]!, /^state\.malformed\./)
})

test("the readiness override can only shorten the configured window, whatever it is given", () => {
  assert.equal(readinessWindow(undefined), READINESS_DEFAULT_MS)
  assert.equal(readinessWindow(Number.POSITIVE_INFINITY), READINESS_DEFAULT_MS)
  assert.equal(readinessWindow(Number.NaN), READINESS_DEFAULT_MS)
  assert.equal(readinessWindow(1e12), READINESS_DEFAULT_MS)
  assert.equal(readinessWindow(-5), 200)
  assert.equal(readinessWindow(0), 200)
  assert.equal(readinessWindow(600), 600)
  assert.equal(readinessWindow("9999" as unknown as number), READINESS_DEFAULT_MS)
})

// ---- OC21-A06-E6: retained records, folder and access; one stop outcome ------------------------------------------

test("E6: after a record vanished, the folder and every survivor must still be the judged objects", () => {
  const before = ["folder-1", "state-1", "lock-1", "cred-1"]
  const present = ["state.json", "runtime.lock", "credential.json"]
  const survivors = ["state.json", "credential.json"] // runtime.lock is the one that vanished
  // One gone, survivors stable: accepted.
  assert.equal(survivorsUnchanged(before, ["folder-1", "state-1", "gone", "cred-1"], present, survivors), true)
  // One gone plus another survivor changed: not trusted.
  assert.equal(survivorsUnchanged(before, ["folder-1", "state-2", "gone", "cred-1"], present, survivors), false)
  assert.equal(survivorsUnchanged(before, ["folder-1", "state-1", "gone", "cred-2"], present, survivors), false)
  // The folder replaced during the same inspection: not trusted.
  assert.equal(survivorsUnchanged(before, ["folder-2", "state-1", "gone", "cred-1"], present, survivors), false)
  // A malformed or short answer is never accepted.
  assert.equal(survivorsUnchanged(before, ["folder-1", "state-1"], present, survivors), false)
  assert.equal(survivorsUnchanged(before.slice(1), before.slice(1), present, survivors), false)
})

test("E6: a retained subject resolves only inside the service folder, whatever the working directory", (t) => {
  const root = profile(t)
  const dir = service(root)
  privateDir(dir)
  privateFile(join(dir, STATE_FILE), "{}")
  const work = join(root, "work")
  mkdirSync(work)
  const here = process.cwd()
  const first = retainedSubject(dir, [STATE_FILE, LOCK_FILE])
  try {
    process.chdir(work)
    privateFile(join(work, STATE_FILE), "{ unrelated }") // an unrelated state.json in the working directory
    assert.equal(retainedSubject(dir, [STATE_FILE, LOCK_FILE]), first, "the working directory plays no part")
    privateFile(join(dir, "other.tmp"), "x") // an ordinary content change in the folder
    assert.equal(
      retainedSubject(dir, [STATE_FILE, LOCK_FILE]),
      first,
      "folder content changes are not a change of the folder",
    )
    privateFile(join(dir, STATE_FILE), "{ changed }")
    assert.notEqual(
      retainedSubject(dir, [STATE_FILE, LOCK_FILE]),
      first,
      "a record that changed is a different subject",
    )
  } finally {
    process.chdir(here) // released before the fixture removes the folder
  }
})

test("E6: a record that vanishes while the check runs leaves only judged survivors; churn on a survivor is retried or refused, never trusted", async (t) => {
  if (process.platform !== "win32") return t.skip("the vanished-record branch is the Windows helper's")
  const root = profile(t)
  const dir = service(root)
  privateDir(dir)
  privateFile(join(dir, STATE_FILE), "{}")
  privateFile(join(dir, CREDENTIAL_FILE), "oc1.x.y")
  // The child removes the lock 150 ms in; in churn mode it also replaces the credential record (the real inspected
  // survivor, credential.key) every 15 ms, by writing a new file and renaming it over, until it ends itself.
  const churn = `
    const fs = require("node:fs"), path = require("node:path")
    const [dir, mode, lock, credential] = process.argv.slice(1)
    const stop = Date.now() + 6000
    setTimeout(() => { try { fs.rmSync(path.join(dir, lock)) } catch {} }, 150)
    const tick = () => {
      if (mode === "churn") {
        try { fs.writeFileSync(path.join(dir, "next.tmp"), "oc1." + Date.now() + ".y"); fs.renameSync(path.join(dir, "next.tmp"), path.join(dir, credential)) } catch {}
      }
      if (Date.now() < stop) setTimeout(tick, 15)
      else process.exit(0)
    }
    tick()
    process.on("SIGTERM", () => process.exit(0))
  `
  const bounded = <T>(promise: Promise<T>, ms: number, what: string) => {
    let timer: ReturnType<typeof setTimeout> | undefined
    return Promise.race([
      promise,
      new Promise<never>(
        (_, reject) => (timer = setTimeout(() => reject(new Error(`Timed out waiting for ${what}`)), ms)),
      ),
    ]).finally(() => clearTimeout(timer))
  }
  for (const mode of ["gone", "churn"]) {
    privateFile(join(dir, LOCK_FILE), "{}")
    const names = [STATE_FILE, LOCK_FILE, CREDENTIAL_FILE]
    const start = retainedSubject(dir, [CREDENTIAL_FILE])
    const child = spawn(process.execPath, ["-e", churn, dir, mode, LOCK_FILE, CREDENTIAL_FILE], {
      stdio: "ignore",
      windowsHide: true,
    })
    const closed = new Promise<void>((resolve) => child.once("close", () => resolve())) // captured before any work
    cleanup(t, endChild(child))
    let outcome: unknown
    try {
      outcome = verifyPrivate(dir, names)
    } catch (error) {
      outcome = error
    }
    // The survivor really was replaced during the scenario in churn mode, and was not in gone mode.
    const moved = retainedSubject(dir, [CREDENTIAL_FILE]) !== start
    if (mode === "churn") assert.equal(moved, true, "the churn replaced the survivor during the check")
    else assert.equal(moved, false, "the stable control: the survivor was not touched")
    if (Array.isArray(outcome)) {
      // Trusting a verdict is only right if what it describes is what is there: the removed lock is not reported.
      assert.ok(
        !outcome.some((path) => path.endsWith(LOCK_FILE)) || existsSync(join(dir, LOCK_FILE)),
        `${mode}: a record that vanished is not reported as judged`,
      )
      if (mode === "gone")
        assert.deepEqual(outcome.map((path) => basename(path)).sort(), [CREDENTIAL_FILE, STATE_FILE].sort())
    } else {
      // Refusal is the correct answer to churn that does not settle, and only then.
      assert.equal(mode, "churn", `a stable survivor with one record gone must not be refused: ${String(outcome)}`)
      assert.ok(failure("unavailable")(outcome), `refused for the right reason: ${String(outcome)}`)
    }
    child.kill()
    await bounded(closed, 10_000, "the churn child to end")
    // Once it has stopped the same check settles on what is there and only then may it be remembered.
    privateFile(join(dir, LOCK_FILE), "{}")
    assert.deepEqual(
      verifyPrivate(dir, names)
        .map((path) => basename(path))
        .sort(),
      [CREDENTIAL_FILE, LOCK_FILE, STATE_FILE].sort(),
    )
  }
})

test("E6: concurrent and later stops see one outcome: settled, unsettled and displaced", async (t) => {
  // Settled.
  const root = profile(t)
  const { server } = await started(t, root)
  const [a, b] = await Promise.all([server.stop(), server.stop()])
  assert.deepEqual(a, { unsettled: 0 })
  assert.deepEqual(b, a)
  assert.deepEqual(await server.stop(), a, "a later call sees the same outcome")
  await server.whenStopped()

  // Unsettled: one request that never ends before the drain window closes.
  const other = profile(t)
  const busy = await started(t, other, { drainMs: 120 })
  busy.server.begin()
  const results = await Promise.all([busy.server.stop(), busy.server.stop(), busy.server.stop()])
  assert.deepEqual(results, [{ unsettled: 1 }, { unsettled: 1 }, { unsettled: 1 }])
  assert.deepEqual(await busy.server.stop(), { unsettled: 1 })

  // Displaced: the election was taken, so teardown refuses; every caller, concurrent or later, gets that same failure.
  const third = profile(t)
  const lostServer = new ServiceServer({ ...options(third), leaseCheckMs: 100_000 })
  await lostServer.start()
  cleanup(t, () => lostServer.stop(), /no longer owns the project|locked|changed/) // the same memoized failure
  const lost = { server: lostServer }
  privateFile(join(service(third), LOCK_FILE), JSON.stringify({ pid: process.pid, nonce: "successor", at: 2 }))
  const settled = await Promise.allSettled([lost.server.stop(), lost.server.stop()])
  const later = await Promise.allSettled([lost.server.stop()])
  const kinds = [...settled, ...later].map((r) => r.status)
  assert.ok(
    kinds.every((kind) => kind === kinds[0]),
    `one outcome for every caller: ${kinds}`,
  )
  if (settled[0]!.status === "rejected")
    assert.equal(
      (later[0] as PromiseRejectedResult).reason,
      (settled[0] as PromiseRejectedResult).reason,
      "the same error",
    )
  await lost.server.whenStopped()
})

test("E6: a healthy service survives unrelated files and an unrelated working directory; a lost or replaced record stops it", async (t) => {
  const here = process.cwd()
  const root = profile(t)
  const work = join(root, "work")
  mkdirSync(work)
  const { server } = await started(t, root, { leaseCheckMs: 40 })
  cleanup(t, () => process.chdir(here)) // also released by the end of the first part below
  process.chdir(work)
  const stopped = () =>
    Promise.race([server.whenStopped().then(() => true), new Promise<boolean>((r) => setTimeout(() => r(false), 600))])
  privateFile(join(work, STATE_FILE), "{ unrelated }") // the report's case: state.json in an unrelated cwd
  privateFile(join(work, DISCOVERY_FILE), "{ unrelated }")
  privateFile(join(service(root), "unrelated.tmp"), "x") // ordinary content changes in the service folder
  assert.equal(await stopped(), false, "no false shutdown for unrelated files or an unrelated working directory")
  assert.equal(server.leaseHeld(), true)
  process.chdir(here)
  // A retained record removed: the service stops serving (two consecutive misses, bounded).
  rmSync(join(service(root), DISCOVERY_FILE))
  assert.equal(
    await Promise.race([
      server.whenStopped().then(() => true),
      new Promise<boolean>((r) => setTimeout(() => r(false), 5000)),
    ]),
    true,
  )

  // A retained record replaced by another with the same name.
  const second = profile(t)
  const next = await started(t, second, { leaseCheckMs: 40 })
  const credential = join(service(second), CREDENTIAL_FILE)
  const kept = readFileSync(credential, "utf8")
  rmSync(credential)
  privateFile(credential, kept) // same content, different object
  assert.equal(
    await Promise.race([
      next.server.whenStopped().then(() => true),
      new Promise<boolean>((r) => setTimeout(() => r(false), 5000)),
    ]),
    true,
  )
})
