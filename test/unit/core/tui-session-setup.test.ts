/** Guided setup in the terminal, on a real local coordinator. No provider runtime or linked host. */
import assert from "node:assert/strict"
import { mkdtempSync, realpathSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test, type TestContext } from "node:test"
import { completeJoinStep, joinCommandFor, joinSessionPrompt, joinStepRecord } from "../../../src/cli/join-command.js"
import { openCoordinator } from "../../../src/tui/backend.js"
import { TuiController } from "../../../src/tui/controller.js"
import { render } from "../../../src/tui/screen.js"
import { connectionLines, sessionPrompt, setupLines, setupRequest } from "../../../src/tui/session-setup.js"

async function local(t: TestContext) {
  const project = realpathSync.native(mkdtempSync(join(tmpdir(), "oc-setup-")))
  const old = process.env.OPENCOMMS_CONFIG_DIR
  process.env.OPENCOMMS_CONFIG_DIR = join(project, "prefs")
  const backend = await openCoordinator(project)
  const copies: string[] = []
  backend.copyConnection = async (value) => !!copies.push(value)
  t.after(async () => {
    await backend.close()
    if (old === undefined) delete process.env.OPENCOMMS_CONFIG_DIR
    else process.env.OPENCOMMS_CONFIG_DIR = old
    rmSync(project, { recursive: true, force: true, maxRetries: 4 })
  })
  const model = new TuiController(backend)
  const keys = async (...names: string[]) => {
    for (const key of names)
      await model.key(
        key.startsWith("@")
          ? { character: key.slice(1), paste: true }
          : key.startsWith("^")
            ? { name: key.slice(1), ctrl: true }
            : { name: key, character: key.length === 1 ? key : undefined },
      )
  }
  await keys("3", "n", "@review", "^s", "y", "e", "s", "return")
  const info = () => {
    assert.ok(model.modal?.kind === "info", model.notice)
    return model.modal.lines
  }
  return { model, keys, info, copies, backend }
}
function setupFor(host: string, role: string) {
  const setup = joinCommandFor("review", host, role)
  assert.ok("steps" in setup)
  return setup
}
const filled = { member_id: "setup-one", instructions: "Review changes, and don't merge." }

test("a changed template, a full roster and a managed or different session cannot supply a copyable prompt", () => {
  const setup = { ...setupFor("codex", "Lead") }
  const form = { ...filled, host: "codex", channel: "review", role: "Lead" }
  const room = { name: "review", id: "room", roster_revision: "current", agents: [] }
  const member = { session_id: filled.member_id, host: "codex", role: "Lead" }
  assert.equal(typeof sessionPrompt(setup, form, room), "object")
  assert.equal(typeof sessionPrompt(setup, form, { ...room, agents: [member] }), "object")
  for (const change of [
    { paused: true },
    { roster_revision: null },
    { agents: [{}] },
    { agents: [{ ...member, role: "Other" }] },
    { agents: [{ ...member, operating_mode: "managed" }] },
    { agents: [{ ...member, host: "claude-code" }] },
    { agents: [{ ...member, session_id: "else", role: "Other" }], max_members: 1 },
  ])
    assert.equal(typeof sessionPrompt(setup, form, { ...room, ...change }), "string")
  assert.equal(typeof sessionPrompt({ ...setup, steps: setup.steps.slice(1) }, form, room), "string")
})

for (const [host, name, move] of [
  ["codex", "Codex", []],
  ["claude-code", "Claude Code", ["right"]],
] as const)
  test(`one ${host} session prompt uses the shared commands, previews the exact text and copies only on a keypress`, async (t) => {
    const { model, keys, info, copies, backend } = await local(t)
    await keys(
      "u",
      "tab",
      ...move,
      "tab",
      "@" + filled.member_id,
      "tab",
      "@Reviewer",
      "tab",
      "@" + filled.instructions,
      "^s",
    )
    const steps = info()
    const setup = setupFor(host, "Reviewer")
    const preview = joinSessionPrompt(
      "review",
      name,
      setup.steps.map((step) => ({ step, completed: completeJoinStep(step, filled) })),
    )
    assert.ok(preview)
    assert.match(render(model, 40, 14, false).join("\n"), /C copy/)
    await keys("@c", "@p")
    assert.deepEqual(info(), steps)
    await keys("p")
    assert.equal(info().join("\n"), preview)
    await keys("end", "home")
    assert.deepEqual(copies, [])
    await keys("c")
    assert.deepEqual(copies, [preview])
    assert.match(model.notice, /copied/i)
    await keys("p")
    assert.deepEqual(info(), steps)
    backend.copyConnection = async () => {
      throw new Error("OS-specific detail")
    }
    await keys("c")
    assert.match(model.notice, /clipboard/i)
    assert.doesNotMatch(model.notice, /OS-specific/)
    assert.equal(info().join("\n"), steps.join("\n"))
    await keys("e")
    assert.ok(model.modal?.kind === "form")
    assert.deepEqual(model.modal.values, ["review", host, filled.member_id, "Reviewer", filled.instructions])
    assert.deepEqual(copies, [preview])
    assert.deepEqual(model.rows[0]?.value.agents, [])
  })

test("copy verifies the exact live channel and original roster immediately before writing", async (t) => {
  const { model, keys, copies, backend } = await local(t)
  const call = backend.call
  await keys("u", "tab", "right", "tab", "@claude", "tab", "@Reviewer", "tab", "@Review", "^s")
  for (const change of [
    { paused: true },
    { id: "replacement" },
    { roster_revision: "other" },
    { agents: [{ session_id: "other", role: "reviewer", host: "codex" }] },
    { agents: [{ session_id: "claude", role: "Other", host: "codex" }] },
  ]) {
    backend.call = async (method, args) => {
      const result = await call(method, args)
      if (method === "sessions_list") Object.assign((result.data as { live: object[] }).live[0]!, change)
      return result
    }
    await keys("c")
    assert.match(model.notice, /refresh|changed|unavailable|used|paused/i)
    assert.deepEqual(copies, [])
  }
  backend.call = call
  await keys("c")
  assert.equal(copies.length, 1)
  backend.canKeepMessage = () => false
  await keys("c")
  assert.equal(copies.length, 1)
})

test("incomplete setups can be edited without copying a template or losing the draft", async (t) => {
  const { model, keys, copies, info } = await local(t)
  await keys("u", "tab", "tab", "@new", "^s", "p", "c")
  assert.ok(info().some((line) => line.includes("Not ready")))
  assert.deepEqual(copies, [])
  assert.doesNotMatch(render(model, 80, 24, false).join("\n"), /C copy/)
  await keys("e")
  assert.ok(model.modal?.kind === "form")
  assert.equal(model.modal.values[2], "new")
})

for (const [host, move] of [
  ["codex", []],
  ["claude-code", ["right"]],
] as const)
  test(`the ${host} steps appear in order with the operator's values and are never run`, async (t) => {
    const { model, keys, info } = await local(t)
    await keys("u", "tab", ...move, "tab", "@" + filled.member_id, "tab", "@Reviewer", "tab")
    await keys("@" + filled.instructions, "^s")
    const lines = info()
    const { steps } = setupFor(host, "Reviewer")
    let from = 0
    for (const [index, step] of steps.entries()) {
      const at = lines.indexOf(`${index + 1}. ${step.title}`, from)
      assert.ok(at >= from, step.title)
      from = at + 1
      const { command } = completeJoinStep(step, filled)
      if (command !== null) assert.ok(lines.indexOf(command, at) > at, command)
    }
    assert.doesNotMatch(lines.join("\n"), /<member-id>|<role>|<instructions>|Not ready/)
    assert.match(lines[0]!, /Nothing has been run/)
    assert.deepEqual(model.data.sessions_list?.live instanceof Array && model.rows[0]?.value.agents, [])
    for (const [w, h] of [
      [120, 30],
      [80, 24],
      [48, 16],
    ] as const)
      assert.match(render(model, w, h, false).join("\n"), /1\. /)
  })

test("a step with missing values is marked not ready instead of offering its template as a command", async (t) => {
  const { keys, info } = await local(t)
  await keys("u", "^s")
  const lines = info()
  assert.ok(lines.includes("Not ready · Enter a member ID in this form first."), lines.join("\n"))
  assert.ok(lines.some((line) => /^Template · opencomms .*<member-id>/.test(line)))
  for (const line of lines.filter((l) => l.startsWith("opencomms ")))
    assert.doesNotMatch(line, /<member-id>|<role>|<instructions>/)
})

test("unsafe text is refused while the form keeps every value", async (t) => {
  const { model, keys } = await local(t)
  for (const [field, value, message] of [
    ["member_id", 'x" & calc', /Member ID/],
    ["role", "9 lives!", /Role/],
    ["instructions", 'say "$(whoami)"', /Instructions/],
  ] as const) {
    await keys("u", "tab", "tab")
    if (field !== "member_id") await keys("tab")
    if (field === "instructions") await keys("tab")
    await keys("@" + value, "^s")
    const modal = model.modal
    assert.ok(modal?.kind === "form", field)
    assert.ok(modal.values.includes(value), field)
    assert.match(model.notice, message)
    await keys("escape")
  }
})

test("the setup request carries only what the shared operation accepts", () => {
  assert.deepEqual(setupRequest({ channel: "review", host: "codex", ...filled }), { name: "review", host: "codex" })
  assert.deepEqual(setupRequest({ channel: "review", host: "codex", role: "Lead" }), {
    name: "review",
    host: "codex",
    role: "Lead",
  })
})

test("recorded progress never marks the real exchange as done", () => {
  const setup = { ...setupFor("codex", "Lead") }
  const heads = (connection?: object) =>
    setupLines(setup, filled, connection && { connection }).filter((line) => /^\d\. /.test(line))
  assert.ok(heads().every((line) => !/Recorded|Started|Configured/.test(line)))
  const pending = heads({ receiver: null, pairing_pending: true })
  assert.match(pending[2]!, /Started$/)
  assert.doesNotMatch(pending[3]!, / · /)
  const paired = heads({ receiver: "mcp", pairing_pending: false })
  assert.match(paired[1]!, /Recorded$/)
  assert.match(paired[3]!, /Configured$/)
  assert.doesNotMatch(paired[4]!, / · /)
  assert.equal(joinStepRecord("confirm", { receiver: "watch" }), "")
})

test("member details use the shared connection wording and keep the old text without it", () => {
  assert.deepEqual(connectionLines(undefined), ["A linked member may be waiting for a hook or an explicit pull."])
  const lines = connectionLines({
    state: "notice_due",
    label: "Reply due",
    detail: "A notification is unanswered.",
    last_observed_at: Date.now(),
    notice: { health: "due", message_at: Date.now() },
  })
  assert.equal(lines[0], "Connection · Reply due")
  assert.equal(lines[1], "A notification is unanswered.")
  assert.match(lines[2]!, /^Receiver last observed · /)
  assert.match(lines[3]!, /^First waiting message · /)
})
