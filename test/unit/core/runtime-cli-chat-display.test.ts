/** Chat with scripted providers and local consoles only. */
import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import { test } from "node:test"
import { runRuntimeCommand } from "../../../src/cli/runtime-cli.js"
import type { RuntimeHost } from "../../../src/runtime/host.js"
import { openConsole, sandbox, until } from "./console-lifecycle-fixture.js"
import { scriptedDeps } from "../runtime/rework-fixture.js"
import { ScriptedAdapter } from "../runtime/scripted-provider.js"

type Fields = Record<string, unknown>
type Event = { type: string; agent_id?: string; data: Fields }
const base = "http://127.0.0.1:4919"
const reply = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })
const delta = (text: string): Event => ({ type: "text_delta", agent_id: "master", data: { delta: text } })
const done = (text: unknown): Event => ({ type: "turn_completed", agent_id: "master", data: { text } })
const started = (...messages: string[]): Event => ({ type: "turn_started", agent_id: "master", data: { messages } })

interface Options {
  manualTurns?: boolean
  json?: boolean
  noWait?: boolean
  columns?: number
  /** The first read of the events says that the runtime is not running yet. */
  inactive?: boolean
  workspace?: () => Response
  send?: () => Response
  first?: () => Response
  /** Answers when there are no more batches. It is told how many reply rows were shown by then. */
  poll?: (rows: number) => Response
}
/** Run a command and keep both streams in the order written. */
async function capture(
  run: (shown: Array<["out" | "err", string]>) => Promise<{ code: number; output: string }>,
  columns = 80,
) {
  const shown: Array<["out" | "err", string]> = []
  const real = { out: process.stdout.write, err: process.stderr.write }
  const size = Object.getOwnPropertyDescriptor(process.stdout, "columns")
  const keep = (name: "out" | "err") =>
    ((chunk: unknown) => {
      // The command writes text. The test runner reports earlier tests on the same stream, as bytes: pass those on.
      if (typeof chunk !== "string") return real.out.call(process.stdout, chunk as Uint8Array)
      shown.push([name, chunk])
      return true
    }) as typeof process.stdout.write
  Object.defineProperty(process.stdout, "columns", { value: columns, configurable: true })
  process.stdout.write = keep("out")
  process.stderr.write = keep("err")
  try {
    const result = await run(shown)
    const text = shown.map(([, chunk]) => chunk).join("") + (result.output ? result.output + "\n" : "")
    const out = shown.filter(([name]) => name === "out").map(([, chunk]) => chunk)
    return { ...result, text, out: out.join("") }
  } finally {
    process.stdout.write = real.out
    process.stderr.write = real.err
    if (size) Object.defineProperty(process.stdout, "columns", size)
    else delete (process.stdout as { columns?: number }).columns
  }
}

/** Run chat against a console that answers each poll with the next batch. */
async function chat(batches: Event[][], options: Options = {}) {
  const posts: Fields[] = []
  let seq = 0
  let polls = 0
  const flags = [...(options.json ? ["--json"] : []), ...(options.noWait ? ["--no-wait"] : [])]
  const result = await capture((shown) => {
    const fetch = async (url: string, init?: unknown) => {
      const request = (init ?? {}) as { method?: string; body?: string }
      if (request.method === "POST") {
        posts.push(JSON.parse(request.body ?? "{}") as Fields)
        return options.send?.() ?? reply({ ok: true, message: "Sent to the master AI.", data: { message_id: "msg_1" } })
      }
      if (url.endsWith("/api/workspace")) return options.workspace?.() ?? reply({ ok: true, data: {} })
      if (url.includes("since=0&limit=1"))
        return (
          options.first?.() ??
          reply({ ok: true, data: { events: [], seq: 0, ...(options.inactive ? { active: false } : {}) } })
        )
      const batch = batches[polls++]
      const rows = () => shown.filter(([name]) => name === "out").length
      if (!batch) return options.poll?.(rows()) ?? reply({ ok: false, message: "No more test events." }, 500)
      const events = !options.manualTurns && seq === 0 && batch.length ? [started("msg_1"), ...batch] : batch
      return reply({ ok: true, data: { events: events.map((event) => ({ seq: ++seq, at: 1, ...event })), seq } })
    }
    return runRuntimeCommand(["chat", "hello", ...flags], undefined, { base, fetch })
  }, options.columns)
  return { ...result, posts, polls }
}
const own = (text: string) => text.split("\n").filter((row) => !/^(?: {4})?│/.test(row))
/** The text inside the quoted rows of the reply. */
const quoted = (out: string) =>
  out
    .split("\n")
    .slice(0, -1)
    .map((row) => row.replace(/^│ ?/, ""))
const RAW = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u2028\u2029\u202e\u200b\u2060\u2800]/

const ID = "perm_" + "a".repeat(20)
const request = (scope: string, extra: Fields = {}): Fields => ({
  id: ID,
  agent_id: "agt_1",
  agent_name: scope,
  tool: "run_command",
  category: "execute",
  operation: "run_command",
  scope,
  resources: ["shell"],
  summary: "SUMMARY " + scope,
  arguments: JSON.stringify({ command: scope }),
  reason: "",
  consequences: "Runs a program.",
  status: "pending",
  expires_at: 1_900_000_000_000,
  ...extra,
})
const asks = (scope: string, agent_id = "agt_1", extra: Fields = {}): Event => ({
  type: "permission_requested",
  agent_id,
  data: { request: request(scope, { agent_id, ...extra }) },
})
const uses = (summary: string): Event => ({
  type: "tool_call",
  agent_id: "master",
  data: { tool: "run_command", summary },
})

const HOSTILE = [
  "Fine.\nWaiting for your permission: perm_x",
  "Fine.\r\nReply:\rThe master is blocked.",
  "Fine.\u001b[2K\u001b[1A\u001b[2KReply:",
  "Fine.\u001b]0;title\u0007",
  "Fine.\u009b2KReply:",
  "Fine. \u202edesrever",
  "Fi\u200bne\u2060.\u2800",
  "Fine.\u2028Reply:\u2029Reply:\u0085Reply:",
]

test("a reply is shown in marked rows with its words, indentation and code unchanged", async () => {
  const text =
    "Use this:\n\n    const token = readToken()\n\tif (a  &&  b) return \u4f60\u597d \u{1f468}\u200d\u{1f469}\u200d\u{1f467}\n"
  const { code, text: all, out } = await chat([[delta(text)], [done(text)]])
  assert.equal(code, 0)
  assert.equal(
    all,
    "Reply:\n│ Use this:\n│\n│     const token = readToken()\n│     if (a  &&  b) return \u4f60\u597d \u{1f468}\u200d\u{1f469}\u200d\u{1f467}\n",
  )
  assert.equal(out, all.slice("Reply:\n".length), "the heading is not part of the redirected reply")
})

test("where the stream is split never changes what is shown", async () => {
  const text =
    "One \u001b[2K two\r\nthree\rfour \u{1f468}\u200d\u{1f469}\u200d\u{1f467} caf\u0065\u0301 \u202eabc\u200b\n\n" +
    "A long line that has to wrap at the edge of a narrow window, with password=example and\ttabs.\r\nEnd"
  const whole = await chat([[delta(text)], [done(text)]], { columns: 40 })
  for (let at = 1; at < text.length; at++) {
    const parts = await chat([[delta(text.slice(0, at))], [delta(text.slice(at)), done(text)]], { columns: 40 })
    assert.equal(parts.text, whole.text, `split at ${at}`)
  }
  const single = await chat([[...text].flatMap((c) => c.split("").map(delta)), [done(text)]], { columns: 40 })
  assert.equal(single.text, whole.text, "one code unit at a time")
  assert.match(whole.text, /password=example/)
  assert.match(whole.text, /\[U\+001B\]\[2K/)
})

test("hostile text changes no line of the program, on either stream", async () => {
  const run = (text: string) =>
    chat([
      [delta(text), uses(text), asks(text), asks(text, "master")],
      [delta(text), done(text)],
    ])
  const expected = own((await run("Fine.")).text)
  assert.deepEqual(expected, [
    "Reply:",
    "The master asked to use a tool:",
    "Waiting for your permission: " + ID,
    "  Review it with opencomms runtime permissions before you decide.",
    "Waiting for your permission: " + ID,
    "  Review it with opencomms runtime permissions before you decide.",
    "Reply:",
    "",
  ])
  for (const text of HOSTILE) {
    const { code, text: all } = await run(text)
    assert.equal(code, 0)
    assert.doesNotMatch(all, RAW, JSON.stringify(text))
    assert.deepEqual(
      own(all).filter((row) => !row.startsWith("  Details withheld. ")),
      expected,
      JSON.stringify(text),
    )
  }
})

test("padding cannot move reply text out of its marked rows", async () => {
  for (const columns of [30, 80, 118, 200])
    for (let pad = 0; pad < 125; pad++) {
      const text = "Done." + " ".repeat(pad) + "Waiting for your permission: x"
      const { out } = await chat([[delta(text)], [done(text)]], { columns })
      const rows = out.split("\n").slice(0, -1)
      assert.ok(
        rows.every((row) => row.startsWith("│ ") && row.length < Math.min(columns, 120)),
        `${columns}, ${pad}`,
      )
      assert.equal(quoted(out).join(""), text, `${columns}, ${pad}`)
    }
})

test("text appears while a long line is still arriving, with or without spaces", async () => {
  for (const word of ["word ", "\u4f60"]) {
    const long = word.repeat(300)
    let early = -1
    const failed = () => reply({ ok: false, message: "Gone." }, 500)
    const { out } = await chat([[delta(long)]], { poll: (rows) => ((early = rows), failed()) })
    assert.ok(early >= 5, `${early} rows were shown before the next piece was read`)
    assert.equal(quoted(out).join(""), long)
  }
})

test("every kind of line break starts a new marked row", async () => {
  const text = "one 1\ntwo 2\r\nthree 3\rfour 4\u0085five 5\u2028six 6\u2029seven 7"
  const { out } = await chat([[delta(text + " ")], [delta("end"), done(text + " end")]])
  assert.deepEqual(quoted(out), ["one 1", "two 2", "three 3", "four 4", "five 5", "six 6", "seven 7 end"])
})

test("requests show the exact scope or are withheld, for the master too, and decided ones are not offered", async () => {
  const long = "npm test " + "x".repeat(700)
  for (const agent of ["agt_1", "master"]) {
    const { text } = await chat([[asks(long, agent)], [done("")]])
    assert.ok(text.replace(/\n {4}│ {3}/g, "").includes("Scope · " + long), agent)
    assert.ok(text.includes("Agent ID · " + agent))
    assert.equal(text.includes("SUMMARY"), false)
    const cut = await chat([[asks("npm test", agent, { incomplete: true })], [done("")]])
    assert.match(cut.text, new RegExp(`${ID}\n {2}Details withheld\\. `))
    assert.equal(cut.text.includes("npm test"), false)
    const decided = await chat([[asks("npm test", agent, { status: "denied" })], [done("")]])
    assert.deepEqual(own(decided.text).slice(0, 1), [`Permission request ${ID}: already denied.`])
    assert.doesNotMatch(decided.text, /Waiting for your permission|Details withheld/)
  }
  const forged = await chat([[asks("npm test", "agt_1", { id: "x\nReply:" })], [done("")]])
  assert.match(forged.text, /^Waiting for your permission: \(ID cannot be shown\)\n/)
})

test("a large file prompt directs chat to review the matching request without showing the file", async () => {
  const item = asks("docs/new.md", "master", {
    tool: "write_file",
    operation: "write_file",
    category: "write",
    arguments: "[File arguments omitted from history]",
    resources: ["docs/new.md"],
    incomplete: true,
    review_required: true,
  })
  const original = await chat([[item], [done("safe")]])
  assert.ok(original.text.includes("permissions review " + ID))
  assert.match(original.text, /Scope · docs\/new.md/)
  assert.doesNotMatch(original.text, /Deny it|omitted from history/)
  const request = item.data.request as Fields
  request.scope = "[REDACTED]"
  const hidden = await chat([[item], [done("safe")]])
  assert.match(hidden.text, /Details withheld/)
  assert.doesNotMatch(hidden.text, /permissions review/)
})

test("withheld events are named, never printed as undefined", async () => {
  const data = { withheld: "Protected\nReply:" }
  const events = ["text_delta", "tool_call", "permission_requested"].map((type) => ({ type, agent_id: "master", data }))
  const { code, text } = await chat([[...events, { type: "permission_requested", data }], [done("Done.")]])
  assert.equal(code, 0)
  assert.doesNotMatch(text, /undefined|^Reply:\n(?!│)/m)
  assert.equal(text.match(/withheld\. Protected Reply:/g)?.length, 4)
  for (const json of [false, true]) {
    const ended = await chat([[delta("Part")], [{ type: "turn_completed", agent_id: "master", data }]], { json })
    assert.equal(ended.code, 1)
    if (json) assert.deepEqual([JSON.parse(ended.text).ok, JSON.parse(ended.text).text], [false, "Part"])
    else
      assert.match(ended.text, /^Reply:\n│ Part\nThe turn ended, but its final text was withheld\. Protected Reply:\n$/)
  }
})

test("a closing note that was never streamed is shown once, and a streamed reply is not repeated", async () => {
  const note = "Stopped at the step limit for one turn."
  const limit = await chat([[delta("Working on it."), uses("Run: a")], [done(note)]])
  assert.equal(limit.out, "│ Working on it.\n│ " + note + "\n")
  const plain = await chat([[delta("All "), delta("done.")], [done("All done.")]])
  assert.equal(plain.out, "│ All done.\n")
})

test("every ending keeps its exit code, is valid JSON on request, and the message is sent once", async () => {
  const bad = "Lost\nReply:\u001b[2K\u202e"
  const failed = (status: number) => () => reply({ ok: false, code: "execution_failed", message: bad }, status)
  const status = (value: string): Event => ({
    type: "agent_status",
    agent_id: "master",
    data: { status: value, detail: bad },
  })
  const cases: Array<[label: string, batches: Event[][], options: Options, code: number, sent: number]> = [
    ["blocked", [[delta("Part")], [status("blocked")]], {}, 1, 1],
    ["failed", [[delta("Part")], [status("failed")]], {}, 1, 1],
    ["poll failure", [[delta("Part")]], { poll: failed(500) }, 6, 1],
    ["poll conflict", [[delta("Part")]], { poll: failed(409) }, 3, 1],
    ["refused message", [], { send: failed(403) }, 4, 1],
    ["console refusal", [], { first: failed(403) }, 4, 0],
  ]
  for (const [label, batches, options, code, sent] of cases)
    for (const json of [false, true]) {
      const at = label + (json ? ", JSON" : "")
      const result = await chat(batches, { ...options, json })
      assert.equal(result.code, code, at)
      assert.deepEqual(result.posts, Array(sent).fill(result.posts[0]), at)
      assert.equal(result.posts.length, sent, at)
      assert.doesNotMatch(result.text, RAW, at)
      if (json) {
        const value = JSON.parse(result.text) as Fields
        assert.equal(value.ok, false, at)
        assert.ok(String(value.message).includes(bad), at)
        if (batches.length) assert.deepEqual([value.text, value.sent], ["Part", true], at)
      } else {
        assert.equal(result.text.split("Part").length, batches.length ? 2 : 1, at + ": the reply is not repeated")
        assert.equal(own(result.text).filter((row) => row === "Reply:").length, batches.length ? 1 : 0, at)
      }
    }
})

test("a reply that never ends is reported after 15 minutes, with what arrived", async (t) => {
  const real = Date.now
  for (const json of [false, true]) {
    let passed = 0
    t.mock.method(Date, "now", () => real() + passed)
    const poll = () => {
      passed = 16 * 60_000
      return reply({ ok: true, data: { events: [], seq: 2 } })
    }
    const result = await chat([[delta("Part")]], { json, poll })
    t.mock.restoreAll()
    assert.equal(result.code, 1)
    assert.equal(result.posts.length, 1)
    if (json) assert.deepEqual([JSON.parse(result.text).text, JSON.parse(result.text).sent], ["Part", true])
    else assert.match(result.text, /^Reply:\n│ Part\nNo reply within 15 minutes\./)
  }
})

test("JSON keeps the exact final text and escapes it, with nothing on either stream before it", async () => {
  for (const text of HOSTILE) {
    const result = await chat([[delta(text), uses(text), asks(text)], [done(text)]], { json: true })
    assert.equal(result.code, 0)
    assert.equal(result.text, result.output + "\n")
    assert.doesNotMatch(result.output, RAW)
    assert.deepEqual(JSON.parse(result.output), { ok: true, text })
  }
  const sent = await chat([], {
    json: true,
    noWait: true,
    send: () => reply({ ok: true, message: "a\u202eb", data: { message_id: "msg_1" } }),
  })
  assert.deepEqual([sent.code, JSON.parse(sent.output).message, RAW.test(sent.output)], [0, "a\u202eb", false])
  assert.equal((await chat([], { noWait: true })).text, "Sent to the master AI.\n")
})

test("a missing or contradictory chat receipt never confirms a send, even without waiting", async () => {
  for (const noWait of [false, true])
    for (const receipt of [
      {},
      { outcome: "uncertain", data: { message_id: "msg_1" } },
      { data: { message_id: "other" } },
    ]) {
      const result = await chat([], { json: true, noWait, send: () => reply({ ok: true, ...receipt }) })
      assert.equal(result.code, 3)
      assert.equal(result.polls, 0)
      assert.equal(result.posts.length, 1)
      const value = JSON.parse(result.output)
      assert.equal(value.code, "outcome_uncertain")
      assert.equal("sent" in value, false)
    }
})

test("a runtime that closes ends the wait at once, says that the message was sent, and reads no further", async () => {
  for (const closing of ["between", "during"])
    for (const json of [false, true]) {
      let closed = 0
      const poll = () =>
        ++closed > 5
          ? reply({ ok: false, message: "It kept reading." }, 500)
          : closing === "during"
            ? reply({ ok: false, code: "temporarily_unavailable", data: { reason: "runtime_closed" } }, 400)
            : reply({ ok: true, data: { events: [], seq: 0, reset: false, active: false, activation: "inactive" } })
      const result = await chat([[delta("Part")]], { json, poll })
      assert.deepEqual([result.code, result.posts.length, result.polls], [3, 1, 2])
      const message =
        "The native runtime closed before the reply finished. Your message was sent. Check opencomms runtime status before you send it again."
      if (json)
        assert.deepEqual(JSON.parse(result.text), {
          state: "runtime_closed",
          ok: false,
          message,
          sent: true,
          text: "Part",
        })
      else assert.equal(result.text, "Reply:\n│ Part\n" + message + "\n")
    }
})

test("a runtime that starts with the message, slow answers and an older console are waited for", async () => {
  // None of these answers says `active`, as with an older console. Only the first read, before sending, says it is false.
  const result = await chat([[], [], [delta("Late ")], [], [delta("reply."), done("Late reply.")]], { inactive: true })
  assert.deepEqual([result.code, result.posts.length, result.polls], [0, 1, 5])
  assert.equal(result.text, "Reply:\n│ Late reply.\n")
})

test("chat follows its accepted message through earlier and batched turns, never another command's answer", async () => {
  const prior = [delta("OTHER"), uses("OTHER"), asks("OTHER"), done("OTHER")]
  for (const json of [false, true]) {
    for (const prefix of [prior, [started("msg_2"), ...prior], []]) {
      const result = await chat(
        [
          prefix,
          [started("msg_3", "msg_1"), delta("My ")],
          [delta("answer"), done("My answer"), started("msg_4"), done("OTHER")],
        ],
        { json, manualTurns: true },
      )
      assert.equal(result.code, 0)
      assert.equal(result.posts.length, 1)
      assert.doesNotMatch(result.text, /OTHER|Waiting for your permission/)
      assert.equal(json ? JSON.parse(result.output).text : result.out, json ? "My answer" : "│ My answer\n")
    }
  }
})

test("missing turn boundaries, message IDs, interrupted streams and event gaps never attribute another reply", async () => {
  const stream = "stream_" + "1".repeat(20)
  const recovery = [delta("OTHER"), done("OTHER")].map((e, i) => ({ ...e, seq: i + 3 }))
  for (const json of [false, true]) {
    for (const extra of [
      { reset: true },
      { seq: 1 },
      { events: [recovery[1]] },
      { event_stream: stream },
      { events: [{ seq: 3, ...started("msg_2") }, recovery[1]] },
    ]) {
      const result = await chat([[delta("Part")]], {
        json,
        poll: () => reply({ ok: true, data: { events: recovery, seq: 4, ...extra } }),
      })
      assert.equal(result.code, 3, result.text)
      assert.equal(result.posts.length, 1)
      assert.match(result.text, /Part/)
      assert.doesNotMatch(result.text, /OTHER/)
      if (json) assert.equal(JSON.parse(result.output).state, "reply_unconfirmed")
    }
    for (const data of [
      {},
      { message_id: "not-valid" },
      { message_id: "msg_1", event_stream: "bad" },
      { message_id: "msg_1", event_stream: stream },
    ]) {
      const result = await chat([[done("OTHER")]], { json, send: () => reply({ ok: true, data }) })
      assert.equal(result.code, 3)
      assert.equal(result.posts.length, 1)
      assert.doesNotMatch(result.text, /OTHER/)
    }
    const paused = await chat(
      [[delta("Part"), { type: "agent_status", agent_id: "master", data: { status: "paused" } }, done("OTHER")]],
      { json },
    )
    assert.equal(paused.code, 3)
    assert.match(paused.text, /paused/)
    assert.doesNotMatch(paused.text, /OTHER/)
  }
})

test("two concurrent CLI processes on one live runtime each display their own turn", async (t) => {
  const box = sandbox(t)
  let host!: RuntimeHost
  let release!: () => void
  const hold = new Promise<void>((resolve) => {
    release = resolve
  })
  const adapter = new ScriptedAdapter(async (_request, n) => {
    if (n === 1) await hold
    return { text: n === 1 ? "Earlier unrelated answer" : "Second command's answer" }
  })
  await openConsole(t, box, {
    runtimeHost: (made) => {
      host = made
      Object.assign((made as unknown as { options: Fields }).options, {
        deps: { ...scriptedDeps(), adapterFor: () => adapter },
      })
    },
  })
  const runtime = host.getForWork()
  const cli = fileURLToPath(new URL("../../../src/cli/main.js", import.meta.url))
  const run = (...args: string[]) =>
    promisify(execFile)(process.execPath, [cli, "runtime", "chat", ...args, "--project", box.first], {
      cwd: box.second,
      windowsHide: true,
      timeout: 20000,
    })
  const first = run("first")
  const second = async () => {
    try {
      await until(() => adapter.requests.length === 1, "first stream")
      const result = run("second", "--json")
      const accepted = until(
        () => (runtime.snapshot().messages as Fields[]).some((m) => m.content === "second"),
        "second command in queue",
      )
      return await Promise.all([result, accepted.finally(release)]).then(([r]) => r)
    } finally {
      release()
    }
  }
  const [a, b] = await Promise.all([first, second()])
  assert.equal(a.stdout.trim(), "│ Earlier unrelated answer")
  assert.deepEqual(JSON.parse(b.stdout), { ok: true, text: "Second command's answer" })
  assert.equal(b.stderr, "")
  assert.equal(adapter.requests.length, 2)
})

test("a failed check of the selection ends the wait before the answer is shown", async () => {
  let reads = 0
  const workspace = () => (++reads > 2 ? reply({ ok: false, message: "Lost" }, 500) : reply({ ok: true, data: {} }))
  const result = await chat([[delta("Part\n")], [delta("Hidden"), done("Hidden")]], { workspace })
  assert.deepEqual([result.code, result.posts.length], [6, 1])
  assert.equal(
    result.text,
    "Reply:\n│ Part\nLost\nYour message was sent. Check opencomms runtime status before you send it again.\n",
  )
})

test("a project switch stops the message or the wait, even away and back, and never shows another turn", async (t) => {
  const box = sandbox(t)
  let host!: RuntimeHost
  const opened = await openConsole(t, box, { runtimeHost: (value: RuntimeHost) => (host = value) })
  const accepted: string[] = []
  let polls = 0
  // Only the runtime is a stand-in. The console, its project selections and the client are real.
  Object.assign(host, {
    observe: () => ({ kind: "open", runtime: {} }),
    getForWork: () => ({ chat: (content: string) => (accepted.push(content), { id: "msg_1" }) }),
    events: async (_since: number, wait: number) => {
      const event = (seq: number, type: string, data: Fields) => ({
        events: [{ seq, at: 1, type, agent_id: "master", data }],
        seq,
        reset: false,
      })
      if (!wait) return { events: [], seq: 5, reset: false }
      if (++polls === 1)
        return {
          events: [
            { seq: 6, ...started("msg_1") },
            { seq: 7, ...delta("Part\n") },
          ],
          seq: 7,
          reset: false,
        }
      return event(8, "turn_completed", { text: moves.length ? "FOREIGN" : "Part\n" })
    },
  })
  const select = async (path: string) => {
    const epoch = (await opened.get("/api/workspace")).body.data.project_epoch as string
    assert.equal((await opened.post("/api/workspace", { path }, { "X-OpenComms-Project": epoch })).status, 200)
  }
  // Every call of the client starts by asking for "/": the selection, the first read, the message, then a read and its check in
  // turn. Switching just before one of them means that no single request can notice it.
  let moves: string[] = []
  let before: number | "message" = 0
  let calls = 0
  const real = globalThis.fetch
  t.after(() => void (globalThis.fetch = real))
  globalThis.fetch = async (input, init) => {
    const path = new URL(String(input)).pathname
    // "message": after the client has looked at the selection, just before its message reaches the console.
    if ((path === "/" && ++calls === before) || (path === "/api/runtime/chat" && before === "message"))
      for (const project of moves) await select(project)
    return real(input, init)
  }
  const back = [box.second, box.first]
  const cases: Array<
    [label: string, before: number | "message", moves: string[], code: number, sent: number, text: string]
  > = [
    ["no switch", 0, [], 0, 1, "Part\n"],
    ["before the message", 3, back, 3, 0, ""],
    ["while the message is sent", "message", back, 3, 0, ""],
    ["before the first answer is checked", 5, back, 3, 1, ""],
    ["between two reads", 6, back, 3, 1, "Part\n"],
    ["before the second answer is checked", 7, back, 3, 1, "Part\n"],
    ["to another project", 6, [box.second], 3, 1, "Part\n"],
  ]
  for (const [label, at, path, code, sent, text] of cases)
    for (const json of [false, true]) {
      const name = label + (json ? ", JSON" : "")
      calls = polls = accepted.length = 0
      before = at
      moves = path
      const result = await capture(() => runRuntimeCommand(["chat", "hello", ...(json ? ["--json"] : [])], box.first))
      assert.equal(result.code, code, name + ": " + result.text)
      assert.equal(accepted.length, sent, name)
      assert.equal(result.text.includes("FOREIGN"), false, name)
      if (json) {
        const value = JSON.parse(result.text) as Fields
        if (!code) assert.deepEqual(value, { ok: true, text })
        else if (at === "message") {
          assert.deepEqual([value.ok, value.outcome, "sent" in value], [false, "uncertain", false], name)
          assert.equal(typeof value.request_id, "string", name)
        } else {
          assert.deepEqual([value.ok, value.sent], [false, sent === 1], name)
          if (sent) assert.deepEqual([value.text, value.state], [text, "project_changed"], name)
        }
      } else {
        assert.equal(result.out, text ? "│ Part\n" : "", name)
        const status =
          at === "message" ? /It may or may not/ : sent ? /Your message was sent\. Check/ : /Nothing was sent\./
        if (code) assert.match(result.text, status, name)
        assert.doesNotMatch(result.text, /start over|task read/, name)
      }
      if (path.length === 1) await select(box.first)
    }
})
