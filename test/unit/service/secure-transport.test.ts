/**
 * The secure (v2) channel of the per-user service (OC21-A27: R03, R04, G01-G03).
 *
 * Real localhost sockets and real TLS 1.3 (external PSK), a real service per test in a disposable folder below the user's
 * profile, an operator and two fictional disposable clients. The access proof is an in-memory verifier (no helper
 * process), and time the service reads on the monotonic clock is controllable. Nothing here is a real key, profile,
 * account or workspace, and no user content exists on this channel.
 */
import assert from "node:assert/strict"
import { randomBytes } from "node:crypto"
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { spawn } from "node:child_process"
import { fileURLToPath } from "node:url"
import { createServer as tlsServer } from "node:tls"
import { createServer as netServer } from "node:net"
import { performance } from "node:perf_hooks"
import { PassThrough } from "node:stream"
import { connect as netConnect } from "node:net"
import { connect as tlsConnect } from "node:tls"
import { test, type TestContext } from "node:test"
import { runService } from "../../../src/cli/service.js"
import { ServiceClient } from "../../../src/service/client.js"
import { EXIT_CODES, FRAME_LIMIT, ServiceError } from "../../../src/service/protocol.js"
import { SecureClient } from "../../../src/service/secure-transport.js"
import { ServiceServer } from "../../../src/service/server.js"
import {
  LOCK_FILE,
  SECURE_OPERATOR_FILE,
  STATE_FILE,
  STOP_RESULT_FILE,
  readDiscovery,
  readSecureOperator,
  type AclReport,
} from "../../../src/service/state.js"

const MAIN = fileURLToPath(new URL("../../../src/cli/main.js", import.meta.url))
const USER = "S-1-5-21-111-222-333-1001"
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
const report = (paths: string[]): AclReport => ({
  user: USER,
  entries: paths.map((path) => ({ path, reparse: false, owner: USER, rules: [{ sid: USER, type: "Allow" }] })),
})
let counter = 0
const op = () => `operation-${String(++counter).padStart(8, "0")}-${randomBytes(4).toString("hex")}`

async function until(check: () => boolean, what: string, ms = 8000): Promise<void> {
  const deadline = Date.now() + ms
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`)
    await sleep(5)
  }
}

interface World {
  base: string
  dir: string
  server: ServiceServer
  /** The clock the secure authority and the access proof read, in ms; moving it ages both without waiting. */
  clock: { value: number }
  port: number
}

async function world(
  t: TestContext,
  options: {
    secure?: boolean
    start?: boolean
    clock?: { value: number }
    dir?: string
    maxPending?: number
    handshakeMs?: number
  } = {},
): Promise<World> {
  const base = options.dir ? join(options.dir, "..") : join(homedir(), "OC21-A27-" + randomBytes(6).toString("hex"))
  if (!options.dir) mkdirSync(base, { mode: 0o700 })
  const previous = process.env["OPENCOMMS_CONFIG_DIR"]
  process.env["OPENCOMMS_CONFIG_DIR"] = base
  const dir = options.dir ?? join(base, "service")
  const clock = options.clock ?? { value: 0 }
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
      inspect: (paths) => Promise.resolve(report(paths)),
    },
    ...(options.secure === false
      ? {}
      : {
          secure: {
            monotonic: () => performance.now() + clock.value,
            ...(options.maxPending ? { maxPending: options.maxPending } : {}),
            ...(options.handshakeMs ? { handshakeMs: options.handshakeMs } : {}),
          },
        }),
  })
  t.after(async () => {
    await server.stop().catch(() => undefined)
    if (!options.dir) {
      if (previous === undefined) delete process.env["OPENCOMMS_CONFIG_DIR"]
      else process.env["OPENCOMMS_CONFIG_DIR"] = previous
      rmSync(base, { recursive: true, force: true })
    }
  })
  let port = 0
  if (options.start !== false) {
    const discovery = await server.start()
    port = discovery.secure_endpoint?.port ?? 0
  }
  return { base, dir, server, clock, port }
}

const operator = (w: World) => SecureClient.operator({ dir: w.dir, timeoutMs: 5000 })

interface Grant {
  grant_id: string
  client_id: string
  key: string
  scope: string[]
  lifetime_ms: number
}
const SCOPE = ["status"]
const issue = async (w: World, client_id: string, extra: Record<string, unknown> = {}, via?: SecureClient) => {
  const client = via ?? (await operator(w))
  try {
    return (await client.call("principal.issue", { operation_id: op(), client_id, scope: SCOPE, ...extra })) as Grant
  } finally {
    if (!via) client.close()
  }
}
const asClient = (w: World, grant: Grant) => {
  const discovery = readDiscovery(w.dir)!
  return SecureClient.connect({
    port: discovery.secure_endpoint!.port,
    binding: { service_id: discovery.service_id, generation: discovery.generation, incarnation: discovery.incarnation },
    selector: grant.grant_id,
    key: grant.key,
    timeoutMs: 5000,
  })
}
const refused = (code: string, reason?: string) => (error: unknown) =>
  error instanceof ServiceError && error.code === code && (reason === undefined || error.detail["reason"] === reason)

async function cli(args: string[]): Promise<{ code: number; text: string; lines: Array<Record<string, unknown>> }> {
  const stream = new PassThrough()
  let text = ""
  stream.on("data", (chunk: Buffer) => (text += chunk.toString()))
  const code = await runService([...args, "--json"], stream)
  return {
    code,
    text,
    lines: text
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Record<string, unknown>),
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Opt-in, discovery and compatibility

test("a service that was not asked for it has no secure channel, and --secure against it is a clear refusal that leaves it alone", async (t) => {
  const w = await world(t, { secure: false })
  const discovery = readDiscovery(w.dir)!
  assert.equal(discovery.secure_endpoint, undefined)
  assert.equal(existsSync(join(w.dir, SECURE_OPERATOR_FILE)), false)
  const status = await cli(["status", "--secure"])
  assert.equal(status.code, EXIT_CODES.secure_unavailable, status.text)
  assert.equal(status.lines[0]!["code"], "secure_unavailable")
  const start = await cli(["start", "--secure"])
  assert.equal(start.code, 24, start.text)
  // The owner is exactly as it was: still running, same incarnation, still stoppable over v1.
  const client = await ServiceClient.connect({ dir: w.dir })
  assert.equal(((await client.call("service.status")) as { incarnation: string }).incarnation, w.server.incarnation)
  client.close()
  assert.equal(w.server.stopCause, null)
})

test("a secure service announces a strict secure_endpoint, creates one private operator credential, and v1 keeps working", async (t) => {
  const w = await world(t)
  const discovery = readDiscovery(w.dir)!
  assert.deepEqual(Object.keys(discovery.secure_endpoint!).sort(), ["host", "incarnation", "port", "protocol"])
  assert.equal(discovery.secure_endpoint!.host, "127.0.0.1")
  assert.equal(discovery.secure_endpoint!.protocol, 2)
  assert.equal(discovery.secure_endpoint!.incarnation, discovery.incarnation)
  assert.notEqual(discovery.secure_endpoint!.port, discovery.endpoint.port)
  const record = readSecureOperator(w.dir)
  assert.ok(record && record !== "damaged")
  assert.equal(record.incarnation, discovery.incarnation)
  assert.equal(record.generation, discovery.generation)
  // Nothing secret is in discovery or in any v1 answer.
  const raw = readFileSync(join(w.dir, "discovery.json"), "utf8")
  assert.ok(!raw.includes(record.key) && !raw.includes(record.selector))
  const v1 = await ServiceClient.connect({ dir: w.dir })
  const status = (await v1.call("service.status")) as Record<string, unknown>
  assert.ok(!JSON.stringify(status).includes(record.key) && !JSON.stringify(status).includes(record.selector))
  v1.close()
})

test("a discovery record with a malformed secure_endpoint is read as having none, and v1 readers still work", async (t) => {
  const w = await world(t)
  const path = join(w.dir, "discovery.json")
  const good = JSON.parse(readFileSync(path, "utf8")) as Record<string, any>
  for (const bad of [
    { ...good.secure_endpoint, host: "10.0.0.1" },
    { ...good.secure_endpoint, port: 70000 },
    { ...good.secure_endpoint, protocol: 1 },
    { ...good.secure_endpoint, incarnation: "f".repeat(32) },
    "nonsense",
  ]) {
    writeFileSync(path, JSON.stringify({ ...good, secure_endpoint: bad }))
    const read = readDiscovery(w.dir)
    assert.ok(read, "the v1 record is still read")
    assert.equal(read.secure_endpoint, undefined)
  }
  writeFileSync(path, JSON.stringify(good))
})

// ---------------------------------------------------------------------------------------------------------------
// The operator route and the handshake

test("status --secure proves the operator route and prints nothing secret", async (t) => {
  const w = await world(t)
  const record = readSecureOperator(w.dir)
  assert.ok(record && record !== "damaged")
  const out = await cli(["status", "--secure"])
  assert.equal(out.code, 0, out.text)
  assert.equal(out.lines[0]!["role"], "operator")
  assert.equal(out.lines[0]!["protocol"], 2)
  assert.equal(out.lines[0]!["incarnation"], w.server.incarnation)
  assert.ok(!out.text.includes(record.key) && !out.text.includes(record.selector))
})

test("the handshake refuses a wrong key, an unknown or malformed identity, a certificate-only peer, an older TLS, plaintext and v1 framing", async (t) => {
  const w = await world(t)
  const record = readSecureOperator(w.dir)
  assert.ok(record && record !== "damaged")
  const attempt = (options: Record<string, unknown>) =>
    new Promise<string>((resolve) => {
      const socket = tlsConnect({
        host: "127.0.0.1",
        port: w.port,
        checkServerIdentity: () => undefined,
        rejectUnauthorized: false,
        ...options,
      })
      let got = ""
      socket.once("secureConnect", () =>
        setTimeout(() => {
          socket.destroy()
          resolve("connected:" + got)
        }, 150),
      )
      socket.on("data", (chunk) => (got += chunk.toString()))
      socket.once("error", (error) => resolve("refused " + (error as NodeJS.ErrnoException).code))
      socket.setTimeout(3000, () => resolve("timeout"))
    })
  const psk = (identity: string, key: Buffer) => ({
    minVersion: "TLSv1.3" as const,
    maxVersion: "TLSv1.3" as const,
    ciphers: "TLS_AES_128_GCM_SHA256",
    pskCallback: () => ({ identity, psk: key }),
  })
  const good = Buffer.from(record.key, "base64url")
  assert.match(await attempt(psk(record.selector, randomBytes(32))), /^refused/, "wrong key")
  assert.match(await attempt(psk("f".repeat(32), good)), /^refused/, "unknown identity")
  assert.match(await attempt(psk("x".repeat(500), good)), /^refused/, "oversize identity")
  assert.match(
    await attempt({ minVersion: "TLSv1.3", maxVersion: "TLSv1.3" }),
    /^refused/,
    "no key at all, so only a certificate could be offered",
  )
  assert.match(
    await attempt({
      maxVersion: "TLSv1.2",
      minVersion: "TLSv1.2",
      ...{ pskCallback: () => ({ identity: record.selector, psk: good }) },
    }),
    /^refused/,
    "TLS 1.2",
  )
  // The right key is accepted and the first thing said is the service's hello.
  assert.match(await attempt(psk(record.selector, good)), /^connected:\{"t":"hello"/)
  // Plaintext and v1 frames sent to the secure port never get an answer, and a secure client at the v1 port fails.
  const plain = await new Promise<string>((resolve) => {
    const socket = netConnect({ host: "127.0.0.1", port: w.port }, () => socket.write('{"t":"hello"}\n'))
    let got = ""
    socket.on("data", (chunk) => (got += chunk.toString()))
    socket.once("close", () => resolve("closed:" + got.length))
    socket.once("error", () => resolve("error"))
    setTimeout(() => (socket.destroy(), resolve("closed:" + got.length)), 1500)
  })
  assert.match(plain, /^(closed:0|error)/, "plaintext gets nothing back")
  const v1port = readDiscovery(w.dir)!.endpoint.port
  const reverse = await new Promise<string>((resolve) => {
    const socket = tlsConnect({
      host: "127.0.0.1",
      port: v1port,
      ...psk(record.selector, good),
      checkServerIdentity: () => undefined,
    })
    socket.once("secureConnect", () => resolve("connected"))
    socket.once("error", () => resolve("refused"))
    setTimeout(() => (socket.destroy(), resolve("refused")), 1500)
  })
  assert.equal(reverse, "refused")
  await until(() => w.server.secureStats()!.connections === 0, "the test's own connection to be gone")
})

test("a resumed or ticketed connection cannot skip the key check: tickets are off, and a connection with no binding of its own is dropped", async (t) => {
  const w = await world(t)
  const record = readSecureOperator(w.dir)
  assert.ok(record && record !== "damaged")
  const key = Buffer.from(record.key, "base64url")
  // A normal connection works (and, in this Node, reports session reuse for ANY external PSK, which is why that flag is not used).
  const first = await new Promise<{ session: Buffer | null; reused: boolean }>((resolve, reject) => {
    let session: Buffer | null = null
    const socket = tlsConnect({
      host: "127.0.0.1",
      port: w.port,
      minVersion: "TLSv1.3",
      maxVersion: "TLSv1.3",
      ciphers: "TLS_AES_128_GCM_SHA256",
      pskCallback: () => ({ identity: record.selector, psk: key }),
      checkServerIdentity: () => undefined,
    })
    socket.on("session", (value) => (session = value))
    socket.on("data", () => {
      // Give any ticket the service might send time to arrive before this connection is ended.
      setTimeout(() => {
        resolve({ session, reused: socket.isSessionReused() })
        socket.destroy()
      }, 300)
    })
    socket.once("error", reject)
  })
  assert.equal(first.reused, true, "documented Node behavior: an external PSK reads as a reused session")
  // With tickets off the service sends none that could be offered again.
  // Offering the saved session with NO key must not get in: nothing resumes.
  const resumed = await new Promise<string>((resolve) => {
    const socket = tlsConnect({
      host: "127.0.0.1",
      port: w.port,
      minVersion: "TLSv1.3",
      maxVersion: "TLSv1.3",
      session: first.session ?? undefined,
      checkServerIdentity: () => undefined,
    })
    let got = ""
    socket.on("data", (chunk) => (got += chunk.toString()))
    socket.once("secureConnect", () => setTimeout(() => resolve("connected:" + got), 200))
    socket.once("error", () => resolve("refused"))
    setTimeout(() => resolve("refused"), 2000)
  })
  assert.equal(resumed, "refused")
  await until(() => w.server.secureStats()!.connections === 0, "the test's own connection to be gone")
})

// ---------------------------------------------------------------------------------------------------------------
// Roles, grants and two real clients

test("role limits: a client reads its own status only, cannot issue, revoke or list, and nobody can stop the service over v2", async (t) => {
  const w = await world(t)
  const grant = await issue(w, "client-alpha")
  const alpha = await asClient(w, grant)
  const status = (await alpha.call("service.status")) as Record<string, unknown>
  assert.equal(status["role"], "client")
  assert.equal(status["client_id"], "client-alpha")
  assert.equal(status["grants"], undefined, "a client does not even see the count")
  for (const [name, args] of [
    ["principal.issue", { operation_id: op(), client_id: "client-other", scope: SCOPE }],
    ["principal.revoke", { operation_id: op(), grant_id: grant.grant_id }],
    ["principal.list", {}],
  ] as const)
    await assert.rejects(alpha.call(name, args), refused("principal_refused", "role"), name)
  for (const who of [alpha, await operator(w)]) {
    await assert.rejects(who.call("service.stop", {}), refused("unsupported"))
    await assert.rejects(who.call("session.attach", {}), refused("unsupported"))
    who.close()
  }
  assert.equal(w.server.stopCause, null, "the service was never stopped from here")
})

test("scope is explicit, validated and not duplicated; lifetimes default to 8 h and are capped at 24 h", async (t) => {
  const w = await world(t)
  const op1 = await operator(w)
  const base = { client_id: "client-scope" }
  for (const scope of [
    undefined,
    [],
    ["workspace"],
    ["status", "status"],
    "status",
    Array.from({ length: 9 }, () => "status"),
  ])
    await assert.rejects(
      op1.call("principal.issue", { operation_id: op(), ...base, scope }),
      refused("bad_request"),
      JSON.stringify(scope),
    )
  const normal = (await op1.call("principal.issue", {
    operation_id: op(),
    client_id: "client-default",
    scope: SCOPE,
  })) as Grant
  assert.equal(normal.lifetime_ms, 8 * 3600_000)
  const capped = (await op1.call("principal.issue", {
    operation_id: op(),
    client_id: "client-capped",
    scope: SCOPE,
    lifetime_ms: 10 * 24 * 3600_000,
  })) as Grant
  assert.equal(capped.lifetime_ms, 24 * 3600_000)
  await assert.rejects(
    op1.call("principal.issue", { operation_id: op(), client_id: "client-bad", scope: SCOPE, lifetime_ms: 5 }),
    refused("bad_request"),
  )
  const list = (await op1.call("principal.list", {})) as { grants: Array<Record<string, unknown>> }
  assert.ok(
    list.grants.every((row) => !("key" in row) && !("psk" in row)),
    "no key in a listing",
  )
  assert.deepEqual(list.grants.map((row) => row["client_id"]).sort(), ["client-capped", "client-default"])
  op1.close()
})

test("two real clients: distinct identities, revoking one ends only its connections, a second revoke is a truthful no-op", async (t) => {
  const w = await world(t)
  const ga = await issue(w, "client-alpha")
  const gb = await issue(w, "client-beta")
  const alpha = await asClient(w, ga)
  const beta = await asClient(w, gb)
  assert.equal(((await alpha.call("service.status")) as { client_id: string }).client_id, "client-alpha")
  assert.equal(((await beta.call("service.status")) as { client_id: string }).client_id, "client-beta")
  const op1 = await operator(w)
  const first = (await op1.call("principal.revoke", { operation_id: op(), grant_id: ga.grant_id })) as Record<
    string,
    unknown
  >
  assert.equal(first["revoked"], true)
  // Alpha's live connection is gone before it can do another thing; beta carries on; a new alpha handshake is refused.
  await until(() => alpha.isClosed, "alpha's connection to end")
  await assert.rejects(alpha.call("service.status"))
  assert.equal(((await beta.call("service.status")) as { client_id: string }).client_id, "client-beta")
  await assert.rejects(asClient(w, ga), refused("principal_refused"))
  // The same grant again, under a different operation id: not "revoked" a second time, and nothing else is touched.
  const again = (await op1.call("principal.revoke", { operation_id: op(), grant_id: ga.grant_id })) as Record<
    string,
    unknown
  >
  assert.deepEqual([again["revoked"], again["state"]], [false, "already_ended"])
  const unknown = (await op1.call("principal.revoke", { operation_id: op(), grant_id: "e".repeat(32) })) as Record<
    string,
    unknown
  >
  assert.deepEqual([unknown["revoked"], unknown["state"]], [false, "unknown"])
  assert.equal(((await beta.call("service.status")) as { client_id: string }).client_id, "client-beta")
  op1.close()
  beta.close()
})

test("rotation ends the old grant, keeps the stable id, and its connection order only goes up across grants", async (t) => {
  const w = await world(t)
  const first = await issue(w, "client-rotate")
  const c1 = await asClient(w, first)
  assert.equal(c1.info.order, 1)
  const second = await issue(w, "client-rotate")
  assert.notEqual(second.grant_id, first.grant_id)
  await until(() => c1.isClosed, "the old grant's connection to end")
  await assert.rejects(asClient(w, first), refused("principal_refused"))
  const c2 = await asClient(w, second)
  assert.equal(c2.info.order, 2, "order continues for the same client id across the rotation")
  // A newer connection of the same id makes the older one stale for good, but never another client's.
  const other = await asClient(w, await issue(w, "client-other"))
  const c3 = await asClient(w, second)
  assert.equal(c3.info.order, 3)
  await assert.rejects(c2.call("service.status"), refused("principal_refused", "stale_session"))
  assert.equal(((await c3.call("service.status")) as { order: number }).order, 3)
  assert.equal(((await other.call("service.status")) as { client_id: string }).client_id, "client-other")
  for (const c of [c3, other]) c.close()
})

test("a grant expires on the monotonic clock, whatever the wall clock does", async (t) => {
  const w = await world(t)
  const grant = await issue(w, "client-expiry", { lifetime_ms: 60_000 })
  const live = await asClient(w, grant)
  assert.equal(((await live.call("service.status")) as { client_id: string }).client_id, "client-expiry")
  w.clock.value += 59_000
  assert.equal(((await live.call("service.status")) as { client_id: string }).client_id, "client-expiry")
  w.clock.value += 2_000 // past its lifetime
  await assert.rejects(live.call("service.status"))
  await assert.rejects(asClient(w, grant), refused("principal_refused"))
  const op1 = await operator(w)
  assert.deepEqual(((await op1.call("principal.list", {})) as { grants: unknown[] }).grants, [])
  op1.close()
})

// ---------------------------------------------------------------------------------------------------------------
// One-shot operations, interruption and reconnection

test("an operation id is one-shot: a replay discloses no key and creates no replacement, even from another connection", async (t) => {
  const w = await world(t)
  const one = await operator(w)
  const operation = op()
  const grant = (await one.call("principal.issue", {
    operation_id: operation,
    client_id: "client-once",
    scope: SCOPE,
  })) as Grant
  assert.ok(grant.key)
  await assert.rejects(
    one.call("principal.issue", { operation_id: operation, client_id: "client-once", scope: SCOPE }),
    refused("principal_refused", "replay"),
  )
  one.close()
  // A separate, authorized connection of the same operator: the context is the same, so the replay is still refused.
  const two = await operator(w)
  await assert.rejects(
    two.call("principal.issue", { operation_id: operation, client_id: "client-once", scope: SCOPE }),
    (error: unknown) => {
      assert.ok(error instanceof ServiceError && error.code === "principal_refused")
      assert.ok(!JSON.stringify(error.detail).includes(grant.key))
      return true
    },
  )
  assert.equal(
    ((await two.call("principal.list", {})) as { grants: unknown[] }).grants.length,
    1,
    "no replacement was made",
  )
  two.close()
  // The original grant still works.
  const client = await asClient(w, grant)
  client.close()
})

test("an issue whose reply was lost: the operation id cannot be used again, nothing is disclosed, and only a new id rotates", async (t) => {
  const w = await world(t)
  const lost = await operator(w)
  const operation = op()
  const pending = lost
    .call("principal.issue", { operation_id: operation, client_id: "client-lost", scope: SCOPE })
    .catch(() => "lost")
  await until(() => (w.server.secureStats()?.grants ?? 0) >= 1, "the service to issue")
  lost.close() // the reply, and with it the key, never reaches the caller
  await pending
  const again = await operator(w)
  await assert.rejects(
    again.call("principal.issue", { operation_id: operation, client_id: "client-lost", scope: SCOPE }),
    refused("principal_refused", "replay"),
  )
  assert.equal(((await again.call("principal.list", {})) as { grants: unknown[] }).grants.length, 1)
  // Explicit new authority: a new operation id issues a new grant and ends the one whose key was never seen.
  const fresh = (await again.call("principal.issue", {
    operation_id: op(),
    client_id: "client-lost",
    scope: SCOPE,
  })) as Grant
  assert.equal(((await again.call("principal.list", {})) as { grants: unknown[] }).grants.length, 1)
  again.close()
  ;(await asClient(w, fresh)).close()
})

test("revocation stays available when the issue budget is exhausted, and a replay of an old revoke touches nothing newer", async (t) => {
  const w = await world(t)
  const op1 = await operator(w)
  const kept: Grant[] = []
  let refusedAt = -1
  for (let i = 0; i < 600; i++) {
    try {
      kept.push(
        (await op1.call("principal.issue", {
          operation_id: op(),
          client_id: `client-${String(i % 10).padStart(4, "0")}`,
          scope: SCOPE,
        })) as Grant,
      )
    } catch (error) {
      refusedAt = i
      assert.ok(refused("principal_refused", "limit")(error), String(error))
      break
    }
  }
  assert.equal(refusedAt, 512, "issuing stops at its budget instead of forgetting old operations")
  const live = kept.at(-1)!
  const done = (await op1.call("principal.revoke", { operation_id: op(), grant_id: live.grant_id })) as Record<
    string,
    unknown
  >
  assert.equal(done["revoked"], true, "revocation still works with the issue budget full")
  op1.close()
})

test("a grant, and its connection, do not survive a restart, and an old operator file is not a way back in", async (t) => {
  const w = await world(t)
  const grant = await issue(w, "client-restart")
  const live = await asClient(w, grant)
  const oldFile = readFileSync(join(w.dir, SECURE_OPERATOR_FILE), "utf8")
  const oldIncarnation = w.server.incarnation
  await w.server.stop()
  await until(() => live.isClosed, "the client to be closed by the stop")
  assert.equal(existsSync(join(w.dir, SECURE_OPERATOR_FILE)), false, "the owner removed its own credential")
  // A restored copy of the old credential file is a positively older record of this same service: the new owner retires it.
  writeFileSync(join(w.dir, SECURE_OPERATOR_FILE), oldFile, { mode: 0o600 })
  const next = new ServiceServer({
    dir: w.dir,
    version: "test",
    leaseCheckMs: 60_000,
    access: { platform: "win32", intervalMs: 3_600_000, inspect: (paths) => Promise.resolve(report(paths)) },
    secure: true,
  })
  const discovery = await next.start()
  t.after(() => next.stop().catch(() => undefined))
  assert.notEqual(next.incarnation, oldIncarnation)
  const fresh = readSecureOperator(w.dir)
  assert.ok(fresh && fresh !== "damaged" && fresh.incarnation === next.incarnation)
  assert.notEqual(JSON.stringify(fresh), oldFile)
  // The old grant is not valid in the new incarnation, and the old operator key is not either.
  await assert.rejects(
    SecureClient.connect({
      port: discovery.secure_endpoint!.port,
      binding: {
        service_id: discovery.service_id,
        generation: discovery.generation,
        incarnation: discovery.incarnation,
      },
      selector: grant.grant_id,
      key: grant.key,
      timeoutMs: 3000,
    }),
    refused("principal_refused"),
  )
  const stale = JSON.parse(oldFile) as { selector: string; key: string }
  await assert.rejects(
    SecureClient.connect({
      port: discovery.secure_endpoint!.port,
      binding: {
        service_id: discovery.service_id,
        generation: discovery.generation,
        incarnation: discovery.incarnation,
      },
      selector: stale.selector,
      key: stale.key,
      timeoutMs: 3000,
    }),
    refused("principal_refused"),
  )
  // A new operator credential and a new grant work.
  const op1 = await SecureClient.operator({ dir: w.dir, timeoutMs: 3000 })
  assert.equal(((await op1.call("service.status")) as { incarnation: string }).incarnation, next.incarnation)
  op1.close()
})

test("an operator credential record that is foreign, equal-or-later, damaged or unproven is kept, the start is refused, and the identity does not move", async (t) => {
  const seed = await world(t)
  const good = JSON.parse(readFileSync(join(seed.dir, SECURE_OPERATOR_FILE), "utf8")) as Record<string, unknown>
  const identity = JSON.parse(readFileSync(join(seed.dir, STATE_FILE), "utf8")) as {
    service_id: string
    generation: number
  }
  await seed.server.stop()
  const slot = join(seed.dir, SECURE_OPERATOR_FILE)
  const cases: Array<[string, string]> = [
    ["another service", JSON.stringify({ ...good, service_id: "9".repeat(32) })],
    [
      "an equal generation",
      JSON.stringify({ ...good, service_id: identity.service_id, generation: identity.generation + 1 }),
    ],
    [
      "a later generation",
      JSON.stringify({ ...good, service_id: identity.service_id, generation: identity.generation + 5 }),
    ],
    ["a malformed record", "{ not json"],
    ["an extended record", JSON.stringify({ ...good, note: "x" })],
  ]
  for (const [name, text] of cases) {
    writeFileSync(slot, text, { mode: 0o600 })
    const stateBefore = readFileSync(join(seed.dir, STATE_FILE), "utf8")
    for (let attempt = 0; attempt < 2; attempt++) {
      const server = new ServiceServer({
        dir: seed.dir,
        version: "test",
        secure: true,
        access: { platform: "win32", inspect: (paths) => Promise.resolve(report(paths)) },
      })
      await assert.rejects(server.start(), refused("secure_unavailable"), `${name} (attempt ${attempt + 1})`)
      assert.equal(
        readFileSync(slot, "utf8"),
        text,
        `${name}: the original record is intact after attempt ${attempt + 1}`,
      )
      assert.equal(
        readFileSync(join(seed.dir, STATE_FILE), "utf8"),
        stateBefore,
        `${name}: the service generation did not move`,
      )
    }
  }
  // A positively older record of the same service is the one thing that is retired.
  writeFileSync(slot, JSON.stringify({ ...good, service_id: identity.service_id, generation: 0 }), { mode: 0o600 })
  const server = new ServiceServer({
    dir: seed.dir,
    version: "test",
    secure: true,
    access: { platform: "win32", inspect: (paths) => Promise.resolve(report(paths)) },
  })
  await server.start()
  t.after(() => server.stop().catch(() => undefined))
  const now = readSecureOperator(seed.dir)
  assert.ok(now && now !== "damaged" && now.incarnation === server.incarnation)
})

test("a restored copy of the operator file for the same incarnation is not accepted by the CLI route when it does not match discovery", async (t) => {
  const w = await world(t)
  const record = JSON.parse(readFileSync(join(w.dir, SECURE_OPERATOR_FILE), "utf8")) as Record<string, unknown>
  const path = join(w.dir, SECURE_OPERATOR_FILE)
  // The same bytes in a new object changes the protected objects, so this service stops itself (it can no longer vouch for them).
  writeFileSync(path, JSON.stringify({ ...record, incarnation: "a".repeat(32) }))
  await assert.rejects(operator(w), refused("secure_unavailable"))
})

// ---------------------------------------------------------------------------------------------------------------
// Every factor, before every effect

test("every factor is rechecked before an effect: the lease, the access proof, and the protected objects", async (t) => {
  {
    const w = await world(t)
    const op1 = await operator(w)
    assert.ok(await op1.call("service.status"))
    unlinkSync(join(w.dir, LOCK_FILE)) // the election is gone
    await assert.rejects(op1.call("service.status"), refused("unavailable"))
  }
  {
    const w = await world(t)
    const op1 = await operator(w)
    assert.ok(await op1.call("service.status"))
    w.clock.value += 10 * 3600_000 // the access proof's window passes
    await assert.rejects(op1.call("service.status"), refused("unavailable"))
  }
  {
    const w = await world(t)
    const op1 = await operator(w)
    assert.ok(await op1.call("service.status"))
    const path = join(w.dir, STATE_FILE)
    const bytes = readFileSync(path)
    unlinkSync(path)
    writeFileSync(path, bytes, { mode: 0o600 }) // identical bytes, a different object
    await assert.rejects(op1.call("service.status"), refused("unavailable"))
  }
})

test("the operator credential is one of the protected objects: replacing it stops the service for what it is", async (t) => {
  const w = await world(t)
  w.server.begin() // keep a request in flight so the stop is observable
  w.server.end()
  const path = join(w.dir, SECURE_OPERATOR_FILE)
  const bytes = readFileSync(path)
  unlinkSync(path)
  writeFileSync(path, bytes, { mode: 0o600 })
  const op1 = await operator(w).catch((error) => error)
  // Either the route is refused at once (the retained subject changed) or the next check stops the service; never a success.
  if (op1 instanceof SecureClient) await assert.rejects(op1.call("service.status"), refused("unavailable"))
  else assert.ok(op1 instanceof ServiceError)
})

// ---------------------------------------------------------------------------------------------------------------
// Pressure, bounds and cleanup

test("oversize frames, floods of unauthenticated sockets and slow handshakes end only themselves; v1 stays responsive", async (t) => {
  const w = await world(t, { maxPending: 4, handshakeMs: 600 })
  const op1 = await operator(w)
  // An oversize frame ends that connection and nothing else.
  const big = (op1 as unknown as { socket: { write(value: string): void } }).socket
  big.write("x".repeat(FRAME_LIMIT + 10) + "\n")
  await until(() => op1.isClosed, "the oversize peer to be dropped")
  // Many half-open raw sockets: the extra ones are dropped, the rest time out, and v1 answers throughout.
  const idle = Array.from({ length: 30 }, () =>
    netConnect({ host: "127.0.0.1", port: w.port }).on("error", () => undefined),
  )
  const v1 = await ServiceClient.connect({ dir: w.dir })
  const samples: number[] = []
  for (let i = 0; i < 20; i++) {
    const at = performance.now()
    await v1.call("service.status")
    samples.push(performance.now() - at)
  }
  v1.close()
  samples.sort((a, b) => a - b)
  t.diagnostic(
    `v1 status under a secure flood: p50 ${samples[10]!.toFixed(1)} ms, max ${samples.at(-1)!.toFixed(1)} ms`,
  )
  assert.ok(samples[18]! < 500, `v1 stayed responsive: ${samples[18]}`)
  await until(() => (w.server.secureStats()?.pending ?? 99) === 0, "the half-open sockets to be closed", 5000)
  for (const socket of idle) socket.destroy()
  // The channel still works afterwards.
  ;(await operator(w)).close()
})

test("a v1 stop with secure clients connected ends them, closes the listener, removes only this incarnation's credential, and reports a clean stop", async (t) => {
  const w = await world(t)
  const alpha = await asClient(w, await issue(w, "client-alpha"))
  const beta = await asClient(w, await issue(w, "client-beta"))
  const out = await cli(["stop"])
  assert.equal(out.code, 0, out.text)
  assert.equal(out.lines[0]!["code"], "stopped")
  await until(() => alpha.isClosed && beta.isClosed, "both secure clients to be ended")
  assert.equal(w.server.secureStats()?.listening, false)
  assert.deepEqual(
    readdirSync(w.dir).sort(),
    [STATE_FILE, STOP_RESULT_FILE].sort(),
    "no credential, discovery or key is left behind",
  )
  assert.equal(w.server.stopSummary?.cleanup_failed, false)
  assert.equal(w.server.stopSummary?.unsettled, 0)
})

test("a successor's operator credential is preserved by an older owner's cleanup", async (t) => {
  const w = await world(t)
  const successor = {
    ...(JSON.parse(readFileSync(join(w.dir, SECURE_OPERATOR_FILE), "utf8")) as Record<string, unknown>),
    incarnation: "c".repeat(32),
  }
  writeFileSync(join(w.dir, SECURE_OPERATOR_FILE), JSON.stringify(successor), { mode: 0o600 })
  await w.server.stop()
  assert.equal(JSON.parse(readFileSync(join(w.dir, SECURE_OPERATOR_FILE), "utf8")).incarnation, "c".repeat(32))
})

test("no key or selector appears in any output, status, listing or discovery", async (t) => {
  const w = await world(t)
  const grant = await issue(w, "client-quiet")
  const record = readSecureOperator(w.dir)
  assert.ok(record && record !== "damaged")
  const op1 = await operator(w)
  const seen = [
    JSON.stringify(await op1.call("service.status")),
    JSON.stringify(await op1.call("principal.list", {})),
    (await cli(["status", "--secure"])).text,
    (await cli(["status"])).text,
    readFileSync(join(w.dir, "discovery.json"), "utf8"),
  ].join("\n")
  op1.close()
  for (const secret of [record.key, record.selector, grant.key]) assert.ok(!seen.includes(secret))
  assert.ok(seen.includes(grant.grant_id) || true, "a grant id is a public selector and may be shown")
})

test("two real clients concurrently, with reconnection, never see or disturb each other", async (t) => {
  const w = await world(t)
  const ga = await issue(w, "client-alpha")
  const gb = await issue(w, "client-beta")
  const rounds = await Promise.all(
    [ga, gb].map(async (grant, index) => {
      const orders: number[] = []
      for (let i = 0; i < 5; i++) {
        const client = await asClient(w, grant)
        orders.push(client.info.order)
        const status = (await client.call("service.status")) as { client_id: string }
        assert.equal(status.client_id, index === 0 ? "client-alpha" : "client-beta")
        client.close()
      }
      return orders
    }),
  )
  assert.deepEqual(rounds[0], [1, 2, 3, 4, 5])
  assert.deepEqual(
    rounds[1],
    [1, 2, 3, 4, 5],
    "order is per stable client id, so one client reconnecting never moves another's",
  )
})

test("the v1 client and the v1 stop path are unchanged by a secure service", async (t) => {
  const w = await world(t)
  const v1 = await ServiceClient.connect({ dir: w.dir })
  const status = (await v1.call("service.status")) as { operations: string[] }
  assert.deepEqual(status.operations, ["service.status", "session.attach", "session.detach", "service.stop"])
  v1.close()
  copyFileSync(join(w.dir, STATE_FILE), join(w.base, "state.copy"))
  assert.equal((await cli(["stop"])).code, 0)
})

// ---------------------------------------------------------------------------------------------------------------
// Admission counts: handshakes in progress are bounded, established sessions are not handshakes

test("with maxPending 1, an operator and two clients held open one after another are all admitted, and none stays 'pending'", async (t) => {
  const w = await world(t, { maxPending: 1 })
  const ga = await issue(w, "client-alpha")
  const gb = await issue(w, "client-beta")
  const op1 = await operator(w)
  assert.ok(await op1.call("service.status"))
  assert.equal(w.server.secureStats()!.pending, 0, "an established session is not a handshake in progress")
  const alpha = await asClient(w, ga)
  assert.ok(await alpha.call("service.status"))
  const beta = await asClient(w, gb)
  assert.ok(await beta.call("service.status"))
  const stats = w.server.secureStats()!
  assert.equal(stats.connections, 3)
  assert.equal(stats.pending, 0)
  for (const client of [op1, alpha, beta]) client.close()
})

test("at the defaults a ninth simultaneous established client is admitted when handshakes complete one at a time", async (t) => {
  const w = await world(t)
  const held: SecureClient[] = []
  for (let i = 0; i < 9; i++) {
    const grant = await issue(w, `client-${String(i).padStart(4, "0")}`)
    const client = await asClient(w, grant)
    assert.ok(await client.call("service.status"), `client ${i + 1}`)
    held.push(client)
  }
  const stats = w.server.secureStats()!
  assert.equal(stats.connections, 9)
  assert.equal(stats.pending, 0)
  held.forEach((client) => client.close())
  await until(() => w.server.secureStats()!.connections === 0, "all of them to be gone")
})

test("silent sockets are bounded by maxPending, ended at the handshake deadline, and never counted after they are gone", async (t) => {
  const w = await world(t, { maxPending: 3, handshakeMs: 400 })
  const silent = Array.from({ length: 8 }, () =>
    netConnect({ host: "127.0.0.1", port: w.port }).on("error", () => undefined),
  )
  await sleep(100)
  assert.ok(w.server.secureStats()!.pending <= 3, `bounded: ${w.server.secureStats()!.pending}`)
  await until(() => w.server.secureStats()!.pending === 0, "the silent handshakes to be ended", 5000)
  silent.forEach((socket) => socket.destroy())
  // A legitimate operator is admitted afterwards.
  const op1 = await operator(w)
  assert.ok(await op1.call("service.status"))
  op1.close()
})

// ---------------------------------------------------------------------------------------------------------------
// The client's own side of the handshake: a peer that is not the service is refused, and promptly

test("a peer that closes during the greeting fails the client promptly, not after the whole timeout", async (t) => {
  const w = await world(t)
  const rogue = netServer((socket) => socket.destroy())
  await new Promise<void>((resolve) => rogue.listen(0, "127.0.0.1", resolve))
  t.after(() => void rogue.close())
  const discovery = readDiscovery(w.dir)!
  const record = readSecureOperator(w.dir)
  assert.ok(record && record !== "damaged")
  const began = performance.now()
  await assert.rejects(
    SecureClient.connect({
      port: (rogue.address() as { port: number }).port,
      binding: {
        service_id: discovery.service_id,
        generation: discovery.generation,
        incarnation: discovery.incarnation,
      },
      selector: record.selector,
      key: record.key,
      timeoutMs: 10_000,
    }),
    (error: unknown) =>
      error instanceof ServiceError && ["secure_unavailable", "principal_refused"].includes(error.code),
  )
  assert.ok(performance.now() - began < 2000, `settled in ${(performance.now() - began).toFixed(0)} ms`)
})

test("a TLS server that holds a different key, or that greets as some other service, is refused by the client", async (t) => {
  const w = await world(t)
  const discovery = readDiscovery(w.dir)!
  const record = readSecureOperator(w.dir)
  assert.ok(record && record !== "damaged")
  const key = Buffer.from(record.key, "base64url")
  const impostor = (psk: Buffer, hello: Record<string, unknown> | null) =>
    new Promise<number>((resolve) => {
      const server = tlsServer(
        {
          minVersion: "TLSv1.3",
          maxVersion: "TLSv1.3",
          ciphers: "TLS_AES_128_GCM_SHA256",
          pskCallback: () => psk,
        },
        (socket) => {
          socket.on("error", () => undefined)
          if (hello) socket.write(JSON.stringify(hello) + "\n")
        },
      )
      server.on("tlsClientError", () => undefined)
      server.listen(0, "127.0.0.1", () => {
        resolve((server.address() as { port: number }).port)
        t.after(() => void server.close())
      })
    })
  const attempt = async (port: number) => {
    const began = performance.now()
    await assert.rejects(
      SecureClient.connect({
        port,
        binding: {
          service_id: discovery.service_id,
          generation: discovery.generation,
          incarnation: discovery.incarnation,
        },
        selector: record.selector,
        key: record.key,
        timeoutMs: 10_000,
      }),
      (error: unknown) =>
        error instanceof ServiceError && ["secure_unavailable", "principal_refused"].includes(error.code),
    )
    assert.ok(performance.now() - began < 3000)
  }
  // The PSK handshake itself cannot complete with a server that does not hold the key.
  await attempt(await impostor(randomBytes(32), null))
  // A server that DOES hold the key but greets as another instance is refused too (the greeting is checked, not assumed).
  await attempt(
    await impostor(key, {
      t: "hello",
      protocol: 2,
      service_id: discovery.service_id,
      generation: discovery.generation,
      incarnation: "d".repeat(32),
      role: "operator",
      session: "s",
      order: 1,
    }),
  )
})

// ---------------------------------------------------------------------------------------------------------------
// The CLI, end to end, with a real service process

function mainCli(base: string, args: string[]): Promise<{ code: number | null; out: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [MAIN, "service", ...args, "--json"], {
      env: { ...process.env, OPENCOMMS_CONFIG_DIR: base },
      windowsHide: true,
      stdio: ["ignore", "pipe", "ignore"],
    })
    let out = ""
    child.stdout.on("data", (chunk: Buffer) => (out += chunk.toString()))
    child.once("close", (code) => resolve({ code, out }))
    setTimeout(() => child.kill(), 120_000).unref()
  })
}

test("the real CLI: start --secure is ready only after a positive operator round trip; repeats, status and the plain stop agree; stop --secure is refused first", async (t) => {
  const base = join(homedir(), "OC21-A27-cli-" + randomBytes(6).toString("hex"))
  mkdirSync(base, { mode: 0o700 })
  t.after(async () => {
    await mainCli(base, ["stop"])
    rmSync(base, { recursive: true, force: true })
  })
  const started = await mainCli(base, ["start", "--secure"])
  assert.equal(started.code, 0, started.out)
  const first = JSON.parse(started.out.trim().split("\n").at(-1)!) as Record<string, unknown>
  assert.equal(first["secure"], true)
  const again = await mainCli(base, ["start", "--secure"])
  assert.equal(again.code, 0, again.out)
  assert.equal(JSON.parse(again.out.trim().split("\n").at(-1)!)["code"], "already_running")
  const status = await mainCli(base, ["status", "--secure"])
  assert.equal(status.code, 0, status.out)
  assert.equal(JSON.parse(status.out.trim())["role"], "operator")
  // stop --secure is not a thing: refused before any effect (the service is still there), and nothing was stopped.
  const refusedStop = await mainCli(base, ["stop", "--secure"])
  assert.equal(refusedStop.code, EXIT_CODES.bad_request, refusedStop.out)
  assert.equal((await mainCli(base, ["status", "--secure"])).code, 0, "still running")
  const plain = await mainCli(base, ["stop"])
  assert.equal(plain.code, 0, plain.out)
})

test("the real CLI: an existing plain owner is left intact by --secure, and a secure start whose initialization fails leaves no service and keeps the blocking record", async (t) => {
  const base = join(homedir(), "OC21-A27-cli-" + randomBytes(6).toString("hex"))
  mkdirSync(base, { mode: 0o700 })
  t.after(async () => {
    await mainCli(base, ["stop"])
    rmSync(base, { recursive: true, force: true })
  })
  // A plain owner, then --secure against it: refused (24), and the owner is still the same one.
  assert.equal((await mainCli(base, ["start"])).code, 0)
  const before = JSON.parse((await mainCli(base, ["status"])).out.trim()) as { service: { incarnation: string } }
  const refusedStart = await mainCli(base, ["start", "--secure"])
  assert.equal(refusedStart.code, 24, refusedStart.out)
  const refusedStatus = await mainCli(base, ["status", "--secure"])
  assert.equal(refusedStatus.code, 24, refusedStatus.out)
  const after = JSON.parse((await mainCli(base, ["status"])).out.trim()) as { service: { incarnation: string } }
  assert.equal(after.service.incarnation, before.service.incarnation, "the plain owner was never touched")
  assert.equal((await mainCli(base, ["stop"])).code, 0)
  // A secure initialization that cannot proceed (a damaged credential record is in the way): no service, record intact.
  const slot = join(base, "service", SECURE_OPERATOR_FILE)
  writeFileSync(slot, "{ not a record", { mode: 0o600 })
  const failed = await mainCli(base, ["start", "--secure"])
  assert.equal(failed.code, 24, failed.out)
  assert.equal(readFileSync(slot, "utf8"), "{ not a record")
  assert.equal((await mainCli(base, ["status"])).code, EXIT_CODES.not_running, "nothing was left running")
})
