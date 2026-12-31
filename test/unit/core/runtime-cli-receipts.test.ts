/**
 * The runtime CLI never repeats a write that may have happened, and never mistakes an answer for readiness
 * (OC21-A22: L2, L4, O2). The console is a scripted test double reached through the injected client; nothing listens on a
 * port, no console is started, and every config folder is disposable.
 */
import assert from "node:assert/strict"
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { runRuntimeCommand } from "../../../src/cli/runtime-cli.js"
import { settingsFile } from "../../../src/runtime/settings.js"

const base = "http://127.0.0.1:4919"

interface Captured {
  url: string
  method: string
  body: Record<string, any> | undefined
  headers: Record<string, string>
}

type Handler = (call: Captured, index: number) => Response | Promise<Response>

/** A console double: every request is recorded, and the handler decides the answer (or throws, as a lost reply does). */
function double(handler: Handler) {
  const captured: Captured[] = []
  const fetch = async (url: string, init?: unknown) => {
    const request = (init ?? {}) as { method?: string; body?: string; headers?: Record<string, string> }
    const call: Captured = {
      url,
      method: request.method ?? "GET",
      body: request.body === undefined ? undefined : JSON.parse(request.body),
      headers: request.headers ?? {},
    }
    captured.push(call)
    return handler(call, captured.length - 1)
  }
  return { base, fetch, captured }
}

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } })

/** The structured error a refused first connection produces (a code on the error or its cause, never text). */
const refused = () =>
  Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error("connect"), { code: "ECONNREFUSED" }) })

async function withConfig<T>(fn: () => Promise<T>): Promise<T> {
  const root = mkdtempSync(join(tmpdir(), "oc-receipts-"))
  const previous = process.env["OPENCOMMS_CONFIG_DIR"]
  process.env["OPENCOMMS_CONFIG_DIR"] = join(root, "config")
  try {
    return await fn()
  } finally {
    if (previous === undefined) delete process.env["OPENCOMMS_CONFIG_DIR"]
    else process.env["OPENCOMMS_CONFIG_DIR"] = previous
    rmSync(root, { recursive: true, force: true })
  }
}

const add = [
  "providers",
  "add",
  "--id",
  "prov_1",
  "--kind",
  "openai-compatible",
  "--url",
  "http://127.0.0.1:4919",
  "--model",
  "m",
]

// ---- writes ------------------------------------------------------------------------------------------------------

test("a write that may have reached the console is never applied locally: one dispatch, an exact result, no settings", async () => {
  const outcomes: Array<[string, Handler, number | "nonzero", RegExp | null]> = [
    [
      "a reset after the request",
      () => {
        throw Object.assign(new Error("socket hang up"), { code: "ECONNRESET" })
      },
      "nonzero",
      /uncertain/i,
    ],
    [
      "a timeout",
      () => {
        throw Object.assign(new Error("The operation was aborted"), { name: "TimeoutError" })
      },
      "nonzero",
      /uncertain/i,
    ],
    ["a refusal (403)", () => json({ ok: false, message: "oc21-refusal-marker" }, 403), 4, /oc21-refusal-marker/],
    ["a server error", () => json({ ok: false, message: "boom" }, 500), "nonzero", /uncertain/i],
    ["an answer that is not JSON", () => new Response("<html>oops</html>", { status: 200 }), "nonzero", /uncertain/i],
    [
      "a receipt for another request",
      () => json({ ok: true, message: "saved" }, 200, { "X-OpenComms-Request-Id": "someone-else" }),
      "nonzero",
      /does not match|uncertain/i,
    ],
    ["a different project is open (409)", () => json({ ok: false, message: "other project" }, 409), 3, /other project/],
    [
      "a challenge-like error that only says refused in words",
      () => {
        throw new Error("ECONNREFUSED")
      },
      "nonzero",
      /uncertain/i,
    ],
  ]
  for (const [label, handler, code, pattern] of outcomes) {
    const client = double(handler)
    await withConfig(async () => {
      const result = await runRuntimeCommand(add, undefined, client)
      assert.equal(client.captured.length, 1, `${label}: exactly one dispatch`)
      assert.equal(client.captured[0]!.method, "POST")
      if (code === "nonzero") assert.notEqual(result.code, 0, label)
      else assert.equal(result.code, code, label)
      if (pattern) assert.match(result.output, pattern, label)
      assert.equal(existsSync(settingsFile()), false, `${label}: nothing was written locally`)
    })
  }
})

test("only a refused first connection (structured, before anything was sent) allows the local write, with its own operation id", async () => {
  const client = double(() => {
    throw refused()
  })
  await withConfig(async () => {
    const result = await runRuntimeCommand(add, undefined, client)
    assert.equal(client.captured.length, 1, "the console was tried once")
    assert.equal(result.code, 0, result.output)
    const stored = JSON.parse(readFileSync(settingsFile(), "utf8"))
    assert.equal(stored.providers.length, 1)
    assert.equal(stored.providers[0].id, "prov_1")
  })
  // The same error written as text, with no code, is not proof of anything.
  const textual = double(() => {
    throw new Error("connect ECONNREFUSED 127.0.0.1:4919")
  })
  await withConfig(async () => {
    const result = await runRuntimeCommand(add, undefined, textual)
    assert.notEqual(result.code, 0)
    assert.equal(existsSync(settingsFile()), false)
  })
})

test("reading settings and credentials with no console answers from the stored values and creates nothing", async () => {
  for (const failure of [
    () => {
      throw refused()
    },
    () => {
      throw new Error("socket hang up")
    },
    () => json({ ok: false, message: "refused" }, 403),
  ]) {
    const client = double(failure as Handler)
    await withConfig(async () => {
      const listed = await runRuntimeCommand(["--json", "providers"], undefined, client)
      assert.equal(listed.code, 0, listed.output)
      assert.deepEqual(JSON.parse(listed.output).data.settings.providers, [])
      const credentials = await runRuntimeCommand(
        ["--json", "credential", "list"],
        undefined,
        double(failure as Handler),
      )
      assert.equal(JSON.parse(credentials.output).ok, true)
      assert.equal(existsSync(settingsFile()), false, "a read creates no settings file")
    })
  }
})

// ---- start and status: facts, not a bare ok ---------------------------------------------------------------------

const answer = (data: Record<string, unknown>) => json({ ok: true, data })
const inactive = {
  available: false,
  active: false,
  ready: false,
  activation: "inactive",
  configured: false,
  emergency_stopped: false,
}

/** A console that reports `before` until it is told to activate, then `after`. */
function console_(before: Record<string, unknown>, after: Record<string, unknown> = before, control?: Handler) {
  let activated = false
  return double((call, index) => {
    if (call.method === "POST") {
      activated = true
      return control ? control(call, index) : json({ ok: true, data: { open: true, activation: "active" } })
    }
    return answer(activated ? after : before)
  })
}
const posts = (client: { captured: Captured[] }) => client.captured.filter((c) => c.method === "POST")

test("start activates only an idle, eligible project, once, with its own operation id, and says what is and is not true", async () => {
  const active = {
    available: true,
    active: true,
    activation: "active",
    configured: false,
    ready: false,
    emergency_stopped: false,
  }
  const client = console_(inactive, active)
  const result = await runRuntimeCommand(["start", "--json"], undefined, client)
  assert.equal(posts(client).length, 1)
  const sent = posts(client)[0]!
  assert.equal(sent.url, `${base}/api/runtime/control`)
  assert.equal(sent.body?.["action"], "activate")
  assert.match(String(sent.body?.["operation_id"]), /^[0-9a-f-]{36}$/)
  assert.equal(result.code, 0, "activated, though it still needs setup")
  const facts = JSON.parse(result.output)
  assert.deepEqual(
    [
      facts.listening,
      facts.active,
      facts.configured,
      facts.stopped,
      facts.ready,
      facts.needs_setup,
      facts.activation_request.outcome,
    ],
    [true, true, false, false, false, true, "accepted"],
  )
  // Configured and ready is a different answer from active-but-needs-setup.
  const ready = console_(inactive, { ...active, configured: true, ready: true })
  const fine = JSON.parse((await runRuntimeCommand(["start", "--json"], undefined, ready)).output)
  assert.deepEqual([fine.ready, fine.needs_setup], [true, false])
})

test("an incomplete startup is visible in status and can be retried once against the reviewed revision", async () => {
  const done = { ...inactive, available: true, active: true, activation: "active", configured: true, ready: true }
  const interrupted = {
    ...done,
    ready: false,
    startup_pending: true,
    startup_revision: "attempt-1",
    queued_messages: 2,
  }
  const passive = console_(interrupted)
  const state = await runRuntimeCommand(["status"], undefined, passive)
  assert.equal(state.code, 3)
  assert.match(state.output, /startup incomplete/i)
  assert.match(state.output, /runtime start/)
  assert.equal(posts(passive).length, 0)
  for (const extra of [
    { emergency_stopped: true },
    { project_stop: true },
    { startup_revision: "" },
    { ready: true },
    { settings_unavailable: "damaged" },
  ]) {
    const guarded = console_({ ...interrupted, ...extra })
    const response = await runRuntimeCommand(["start", "--json"], undefined, guarded)
    assert.equal(response.code, 3)
    assert.equal(JSON.parse(response.output).ready, false)
    assert.equal(posts(guarded).length, 0)
  }
  const client = console_(interrupted, done)
  const recovered = await runRuntimeCommand(["start", "--json"], undefined, client)
  assert.equal(recovered.code, 0)
  const result = JSON.parse(recovered.output)
  assert.equal(result.ready, true)
  assert.equal(result.activation_request.observed_waiting, 2)
  assert.deepEqual(
    posts(client).map((c) => c.body?.expected_startup),
    ["attempt-1"],
  )
})

test("start never activates, and never signals readiness, for a busy, unreadable, stopped or older-console answer", async () => {
  const cases: Array<[string, Record<string, unknown>, number]> = [
    ["owned by another process", { ...inactive, activation: "owned_elsewhere" }, 3],
    ["unreadable storage", { ...inactive, activation: "unreadable" }, 6],
    ["idle but stopped", { ...inactive, emergency_stopped: true, project_stop: true }, 3],
    [
      "active but stopped",
      { available: true, active: true, activation: "active", configured: true, ready: true, emergency_stopped: true },
      3,
    ],
    ["an older console that only says unavailable", { available: false, reason: "not started" }, 0],
  ]
  for (const [label, data, code] of cases) {
    const client = console_(data)
    const result = await runRuntimeCommand(["start", "--json"], undefined, client)
    assert.equal(posts(client).length, 0, `${label}: no activation was requested`)
    assert.equal(result.code, code, label)
    const facts = JSON.parse(result.output)
    assert.equal(facts.ready, false, `${label}: never ready`)
    if (code !== 0) assert.equal(facts.ok, false, label)
  }
})

test("a refused or lost activation is reported with its operation id and is never asked again", async () => {
  const refusedStart = console_(inactive, inactive, () => json({ ok: false, message: "oc21-no-activation" }, 403))
  const result = await runRuntimeCommand(["start"], undefined, refusedStart)
  assert.equal(posts(refusedStart).length, 1)
  assert.equal(result.code, 4)
  assert.match(result.output, /oc21-no-activation/)
  const id = String(posts(refusedStart)[0]!.body?.["operation_id"])
  assert.ok(result.output.includes(id), "the operation id is in the report")
  assert.doesNotMatch(result.output, /ready\./i)

  const lost = console_(inactive, inactive, () => {
    throw Object.assign(new Error("socket hang up"), { code: "ECONNRESET" })
  })
  const unknown = await runRuntimeCommand(["start", "--json"], undefined, lost)
  assert.equal(posts(lost).length, 1, "not retried")
  assert.notEqual(unknown.code, 0)
  const facts = JSON.parse(unknown.output)
  assert.equal(facts.ok, false)
  assert.match(facts.message, /not asked again/i)
  assert.ok(facts.message.includes(String(posts(lost)[0]!.body?.["operation_id"])))
})

test("a console that cannot be verified is not replaced by a second one", async () => {
  for (const handler of [
    () => {
      throw Object.assign(new Error("socket hang up"), { code: "ECONNRESET" })
    },
    () => new Response("not json", { status: 200 }),
    () => json({ ok: false, message: "unverifiable" }, 500),
  ] as Handler[]) {
    const client = double(handler)
    const result = await runRuntimeCommand(["start"], undefined, client)
    assert.notEqual(result.code, 0)
    assert.match(result.output, /No new console was started/)
    assert.equal(
      client.captured.every((c) => c.method === "GET"),
      true,
      "nothing but the probe was sent",
    )
  }
})

test("status exit codes follow the facts: only an active runtime is zero", async () => {
  const cases: Array<[string, Record<string, unknown>, number]> = [
    [
      "ready",
      { available: true, active: true, activation: "active", configured: true, ready: true, emergency_stopped: false },
      0,
    ],
    [
      "active and needing setup",
      {
        available: true,
        active: true,
        activation: "active",
        configured: false,
        ready: false,
        emergency_stopped: false,
      },
      0,
    ],
    ["inactive", inactive, 3],
    ["owned elsewhere", { ...inactive, activation: "owned_elsewhere" }, 3],
    ["unreadable", { ...inactive, activation: "unreadable" }, 6],
    [
      "stopped",
      { available: true, active: true, activation: "active", configured: true, ready: false, emergency_stopped: true },
      3,
    ],
  ]
  for (const [label, data, code] of cases) {
    const result = await runRuntimeCommand(
      ["status", "--json"],
      undefined,
      double(() => answer(data)),
    )
    assert.equal(result.code, code, label)
    const facts = JSON.parse(result.output).data
    assert.equal(facts.listening, true)
    assert.equal(typeof facts.ready, "boolean")
    assert.equal(facts.ready, label === "ready", label)
  }
})
