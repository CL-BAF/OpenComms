import assert from "node:assert/strict"
import { test } from "node:test"
import { runRuntimeCommand } from "../../../src/cli/runtime-cli.js"

const unsafe = "Report\nReady.\x1b[2K\rPending permissions: 0\u0085\u202e\u2800\u200b\u{e0061}"
const control = /[\x00-\x09\x0b-\x1f\x7f-\x9f\u2028\u2029\u2800\p{Cf}\p{Default_Ignorable_Code_Point}]/u
const run = (words: string[], envelope: unknown, status = 200) =>
  runRuntimeCommand(words, undefined, {
    fetch: async () => Response.json(envelope, { status }),
  })

for (const [label, words, data] of [
  [
    "agents",
    ["agents"],
    {
      agents: [
        {
          id: "worker",
          name: unsafe,
          role: unsafe,
          status: "idle",
          provider: "local",
          model: unsafe,
          permission_profile: "read_only",
        },
      ],
    },
  ],
  [
    "tasks",
    ["tasks"],
    {
      tasks: [
        {
          id: "task_1",
          status: "queued",
          priority: "high",
          title: unsafe,
          assignee: "worker",
          verification: { status: "pending" },
        },
      ],
    },
  ],
  [
    "transcript",
    ["transcript", "master"],
    {
      items: [
        { kind: "assistant", text: unsafe },
        { kind: "tool_result", tool: unsafe, text: "x".repeat(2300) + "last" },
      ],
    },
  ],
] as const) {
  test(`${label} marks every row of agent data and escapes controls without changing the JSON`, async () => {
    const envelope = { ok: true, data }
    const result = await run([...words], envelope)
    assert.equal(result.code, 0)
    assert.doesNotMatch(result.output, control)
    assert.match(result.output, /Report/)
    assert.match(result.output, /cleaned/)
    assert.doesNotMatch(result.output, /^Ready\.|^Pending permissions/m)
    for (const row of result.output.split("\n").filter((row) => /Report|Ready\.|permissions:|xxx/.test(row)))
      assert.match(row, /^    │ /)
    if (label === "transcript") {
      assert.match(result.output, /shortened/)
      assert.doesNotMatch(result.output, /last/)
    }
    const json = await run([...words, "--json"], envelope)
    assert.equal(json.code, 0)
    assert.doesNotMatch(json.output, control)
    assert.deepEqual(JSON.parse(json.output), envelope)
  })
}

test("withheld or unreadable lists cannot claim to be empty or include unverified rows", async () => {
  for (const command of ["agents", "tasks"])
    for (const data of [
      { available: true, withheld: "private", emergency_stopped: true, [command]: [{ id: "secret_id" }] },
      { available: false, activation: "unreadable", [command]: [] },
      { available: true },
      { [command]: [null] },
    ]) {
      const r = await run([command], { ok: true, data })
      assert.equal(r.code, 3)
      assert.doesNotMatch(r.output, /No (agents|tasks)|secret_id/)
      if ("withheld" in data) assert.match(r.output, /Emergency stop active/i)
      const json = await run([command, "--json"], { ok: true, data })
      assert.equal(json.code, 3)
      assert.equal(JSON.parse(json.output).ok, false)
      assert.doesNotMatch(json.output, /secret_id/)
    }
})

test("passive partial lists mark omitted records while ordinary empty lists stay clear", async () => {
  for (const field of ["agents", "tasks"]) {
    const data = { passive: true, activation: "inactive", stored_state: "none", [field]: [] }
    assert.equal((await run([field], { ok: true, data })).output, "No " + field + ".")
    const r = await run([field], {
      ok: true,
      data: { ...data, stored_state: "partial", omitted_records: { [field]: 2 } },
    })
    assert.match(r.output, /partial/i)
    assert.doesNotMatch(r.output, /No (agents|tasks)/)
  }
})

test("malformed transcript and errors retain machine-readable output and never emit terminal controls", async () => {
  const envelope = { ok: false, message: unsafe }
  for (const words of [
    ["tasks"],
    ["transcript", "master"],
    ["agents"],
    ["credential", "list"],
    ["providers", "test", "local"],
  ]) {
    const r = await run(words, envelope, 400)
    assert.notEqual(r.code, 0)
    assert.doesNotMatch(r.output, control)
    assert.doesNotMatch(r.output, /\n/)
    const json = await run([...words, "--json"], envelope, 400)
    assert.deepEqual(JSON.parse(json.output), envelope)
    assert.doesNotMatch(json.output, control)
  }
  for (const words of [["transcript", "master"], ["tasks"], ["agents"]]) {
    const r = await run([...words, "--json"], { ok: true, data: { items: "bad" } })
    assert.equal(r.code, 3)
    assert.equal(JSON.parse(r.output).ok, false)
  }
})

test("provider details, settings and model identifiers keep formatting controls off the terminal", async () => {
  for (const [words, data] of [
    [["providers", "models", "local"], { models: [{ id: unsafe, context_length: 64 }] }],
    [["providers", "test", "local"], { ok: true, latency_ms: 2, models: [unsafe] }],
    [
      ["providers"],
      {
        settings: {
          providers: [
            {
              id: "local",
              kind: "openai-compatible",
              base_url: unsafe,
              default_model: unsafe,
              credential: { source: "none" },
            },
          ],
        },
      },
    ],
    [["credential", "list"], { backend: "test", credentials: [{ name: unsafe }] }],
    [["settings"], { settings: { master: { provider: "local", model: unsafe } } }],
  ] as const) {
    const envelope = { ok: true, data }
    for (const opts of [[], ["--json"]]) {
      const r = await run([...words, ...opts], envelope)
      assert.equal(r.code, 0)
      assert.doesNotMatch(r.output, control)
      if (opts.length)
        assert.deepEqual(JSON.parse(r.output), "settings" in data && words[0] === "settings" ? data.settings : envelope)
    }
  }
})
