/** Exercise the real controller, chunk reader and renderer. Only the local
 * bridge replies are fixtures. No host, networking or persisted preferences. */
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test, type TestContext } from "node:test"
import type { ApiResult } from "../../../src/orchestrator/api.js"
import type { Fields } from "../../../src/tui/backend.js"
import { TuiController } from "../../../src/tui/controller.js"
import { render } from "../../../src/tui/screen.js"
import { readTask } from "../../../src/tui/task-pages.js"
import { width } from "../../../src/tui/text.js"

const snapshot = "a".repeat(64)
const epoch = "workspace-A"
const task = {
  task_id: "task_history",
  title: "Task inspection",
  owner: "worker",
  revision: 21,
  execution_state: "running",
  channel_id: "channel-dev",
  dispatch_state: "sent",
  delivery_state: "delivered",
  acceptance_criteria: ["Test"],
  artifacts: [],
}
const evidence = (summary: string) => ({ kind: "check", criterion: "Test", summary, reference: "result", passed: true })
function detail(offset: number) {
  const total = 5
  const end = Math.min(total, offset + 2)
  const history = Array.from({ length: end - offset }, (_, i) => {
    const revision = 22 - end + i
    return {
      revision,
      from: "running",
      to: "review",
      actor_id: "worker",
      superseded_evidence: [evidence("old proof " + revision)],
    }
  })
  return {
    task: { ...task, evidence: [evidence("current proof")], history, history_omitted: 16 },
    history_page: { offset, total, next_offset: end < total ? end : null, snapshot },
    transitions: ["review"],
    handoff: false,
  }
}
const ok = (data: unknown): ApiResult => ({ ok: true, message: "ok", data })
function bytePage(data: unknown, args: Fields) {
  const buffer = Buffer.from(JSON.stringify(data))
  const offset = Number(args.offset ?? 0)
  const end = offset ? buffer.length : 171
  return ok({
    offset,
    total: buffer.length,
    next_offset: end === buffer.length ? null : end,
    fragment: buffer.subarray(offset, end).toString("base64"),
    snapshot: createHash("sha256").update(buffer).digest("hex"),
  })
}
async function fixture(
  t: TestContext,
  reply: (args: Fields) => ApiResult | Promise<ApiResult> = (args) => ok(detail(Number(args.history_offset ?? 0))),
) {
  const project = mkdtempSync(join(tmpdir(), "tui-history-"))
  t.after(() => rmSync(project, { recursive: true, force: true }))
  const reads: Fields[] = []
  const commands: string[] = []
  const model = new TuiController({
    project,
    call: async (cmd, args = {}) => {
      commands.push(cmd)
      if (cmd === "capabilities")
        return ok({ project_epoch: epoch, actions: { task_transition: { state: "supported" } } })
      if (cmd === "tasks_list") return ok({ tasks: [task], total: 1, next_offset: null, snapshot })
      if (cmd === "task_get") {
        reads.push(args)
        return reply(args)
      }
      return ok({})
    },
    async close() {},
  })
  const press = async (...keys: string[]) => {
    for (const name of keys) await model.key({ name, character: name.length === 1 ? name : undefined })
  }
  const show = (columns = 108, rows = 29) => {
    const lines = render(model, columns, rows, false)
    assert.equal(lines.length, rows)
    assert.ok(lines.every((line) => width(line) < columns))
    return lines.join("\n")
  }
  await press("4")
  return { model, reads, commands, press, show }
}

test("O moves toward older retained transitions, N returns to newest, and Esc reloads current evidence", async (t) => {
  const { model, reads, commands, press, show } = await fixture(t)
  assert.deepEqual(reads, [{ view: "detail", task_id: task.task_id, history_offset: 0, __workspace_epoch: epoch }])
  assert.match(model.details.join("\n"), /4–5\/5/)
  await press("i")
  assert.match(show(), /History 4–5\/5/)
  assert.match(show(), /Earlier transitions omitted · 16/)
  assert.match(show(36, 10), /O older/)
  await press("n")
  await model.key({ name: "o", ctrl: true })
  await model.key({ name: "o", paste: true, character: "o" })
  assert.equal(await model.refresh(), false)
  assert.equal(reads.length, 1)
  await press("o")
  assert.deepEqual(reads[1], { ...reads[0], history_offset: 2, history_snapshot: snapshot })
  assert.match(show(), /History 2–3\/5/)
  assert.match(show(), /Revision 18/)
  assert.match(show(36, 10), /N newest/)
  await press("right")
  assert.match(show(), /Revision 19/)
  await press("tab")
  assert.match(show(), /old proof 18/)
  await press("e", "return", "q")
  await model.key({ name: "s", ctrl: true })
  assert.equal(model.modal?.kind, "reader")
  await press("o", "o")
  assert.equal(reads.length, 3, "the oldest page has no continuation")
  assert.match(show(), /History 1\/5/)
  assert.doesNotMatch(show(), /O older/)
  assert.match(show(), /Revision 17/)
  await press("n")
  assert.deepEqual(reads[3], reads[0])
  assert.match(show(), /Revision 20/)
  await press("o", "escape")
  assert.equal(model.modal, undefined)
  assert.deepEqual(reads.at(-1), reads[0], "closing an older window refreshes the live selection")
  assert.deepEqual(model.detail.task, detail(0).task)
  await press("e", "tab")
  assert.match(show(), /current proof/)
  assert.doesNotMatch(show(), /old proof/)
  assert.ok(!commands.includes("task_transition"))
})

test("history and byte cursors stay independent on every fragment", async (t) => {
  const { reads, press, show } = await fixture(t, (args) => bytePage(detail(Number(args.history_offset ?? 0)), args))
  await press("i", "o", "n")
  assert.equal(reads.length, 6)
  for (const index of [0, 2, 4]) {
    const first = reads[index]!
    const next = reads[index + 1]!
    assert.equal(first.offset, undefined)
    assert.equal(first.history_offset, index === 2 ? 2 : 0)
    assert.equal(first.history_snapshot, index === 2 ? snapshot : undefined)
    const pass = detail(Number(first.history_offset))
    assert.deepEqual(next, {
      ...first,
      offset: 171,
      snapshot: createHash("sha256").update(JSON.stringify(pass)).digest("hex"),
    })
  }
  assert.match(show(), /History 4–5\/5/)
})

test("only a successful first read without history metadata can use the legacy shape", async (t) => {
  const legacy = { task: detail(0).task, transitions: [], handoff: false }
  assert.ok((await readTask(async () => ok(legacy), task)).ok)
  const { press, show, reads } = await fixture(t, () => ok(legacy))
  await press("i", "o", "n")
  assert.equal(reads.length, 1)
  assert.doesNotMatch(show(), /O older|N newest/)
  for (const history_page of [
    null,
    undefined,
    { ...detail(0).history_page, offset: 1 },
    { ...detail(0).history_page, next_offset: 0 },
    { ...detail(0).history_page, snapshot: "bad" },
  ]) {
    const result = await readTask(async () => ok({ ...legacy, history_page }), task)
    assert.equal(result.ok, false)
  }
})

test("a stale, missing or malformed continuation cannot supply evidence or bypass the current workspace", async (t) => {
  const window = detail(2)
  const replacements: Record<string, () => ApiResult> = {
    stale: () => ({ ok: false, code: "snapshot_changed", message: "untrusted detail" }),
    unavailable: () => ({ ok: false, code: "response_unavailable", message: "untrusted detail" }),
    workspace: () => ({
      ok: false,
      code: "temporarily_unavailable",
      data: { reason: "workspace_changed" },
      message: "untrusted detail",
    }),
    exception: () => {
      throw new Error("untrusted detail")
    },
    absent: () => ok({ task: window.task, transitions: [], handoff: false }),
    snapshot: () => ok({ ...window, history_page: { ...window.history_page, snapshot: "d".repeat(64) } }),
    count: () => ok({ ...window, history_page: { ...window.history_page, total: 6 } }),
    omission: () => ok({ ...window, task: { ...window.task, history_omitted: 15 } }),
    order: () => ok({ ...window, task: { ...window.task, history: window.task.history.slice().reverse() } }),
    staleTask: () => ok({ ...window, task: { ...window.task, revision: 22 } }),
    foreign: () => ok({ ...window, task: { ...window.task, task_id: "other" } }),
    drift: () => ok({ ...window, task: { ...window.task, delivery_state: "uncertain" } }),
  }
  for (const [label, replace] of Object.entries(replacements))
    await t.test(label, async (child) => {
      const { model, show, press, reads } = await fixture(child, (args) =>
        args.history_offset === 2 ? replace() : ok(detail(0)),
      )
      await press("i", "o")
      assert.equal(reads.length, 2)
      assert.match(show(), /changed|unavailable|incomplete/i)
      assert.match(show(), /refresh/i)
      assert.doesNotMatch(show(), /untrusted detail|old proof|current proof/)
      assert.equal(model.detail.task, undefined)
      await press("e", "o", "n")
      assert.equal(reads.length, 2)
      await press("escape", "r")
      assert.deepEqual(reads.at(-1), reads[0])
    })
})

test("an epoch or project change stops history requests before reading another window", async (t) => {
  for (const field of ["project", "epoch"]) {
    const { model, press, show, reads } = await fixture(t)
    await press("i")
    if (field === "project") model.project += ".other"
    else model.data.capabilities!.project_epoch = "workspace-B"
    await press("o")
    assert.equal(reads.length, 1)
    assert.match(show(), /workspace changed/i)
    assert.equal(model.detail.task, undefined)
  }
})

test("an empty retained history explains prior omissions without offering paging", async (t) => {
  const data = detail(0)
  const { press, show, reads } = await fixture(t, () =>
    ok({
      ...data,
      task: { ...data.task, history: [] },
      history_page: { offset: 0, total: 0, next_offset: null, snapshot },
    }),
  )
  await press("i", "o", "n")
  assert.equal(reads.length, 1)
  assert.match(show(), /History 0\/0/)
  assert.match(show(), /Earlier transitions omitted · 16/)
  assert.doesNotMatch(show(), /O older|N newest/)
})

test("newest is still part of the same frozen read and requires the original history snapshot", async (t) => {
  for (const mode of ["changed", "legacy"]) {
    let newest = 0
    const { press, show, model } = await fixture(t, (args) => {
      if (args.history_offset === 2) return ok(detail(2))
      const data = detail(0)
      if (!newest++) return ok(data)
      if (mode === "legacy") return ok({ task: data.task, handoff: false, transitions: [] })
      return ok({ ...data, history_page: { ...data.history_page, snapshot: "b".repeat(64) } })
    })
    await press("i", "o", "n")
    assert.match(show(), mode === "legacy" ? /incomplete/ : /changed/)
    assert.equal(model.detail.task, undefined)
  }
})

test("overlapping revisions and interrupted byte continuations never expose a partial window", async (t) => {
  for (const mode of ["overlap", "truncated"]) {
    const { press, show, model } = await fixture(t, (args) => {
      if (!args.history_offset) {
        const newest = detail(0)
        newest.task.history[0]!.revision = 19
        return ok(newest)
      }
      if (mode === "overlap") return ok(detail(2))
      if (args.offset) return { ok: false, message: "internal text" }
      return bytePage(detail(2), args)
    })
    await press("i", "o")
    assert.match(show(), /History unavailable/)
    assert.doesNotMatch(show(), /internal text|old proof/)
    assert.equal(model.detail.task, undefined)
  }
})

test("discard delayed history after the workspace changes or the operator closes the reader", async (t) => {
  for (const action of ["workspace", "closed"]) {
    let release!: (result: ApiResult) => void
    const gate = new Promise<ApiResult>((resolve) => {
      release = resolve
    })
    const { model, press, show, reads } = await fixture(t, (args) => (args.history_offset ? gate : ok(detail(0))))
    await press("i")
    const pending = press("o")
    assert.equal(reads.length, 2)
    if (action === "workspace") model.data.capabilities!.project_epoch = "other"
    else await press("escape")
    release(ok(detail(2)))
    await pending
    assert.doesNotMatch(show(), /History 2–3|Revision 18/)
    if (action === "workspace") {
      assert.match(show(), /Workspace changed/)
      assert.equal(model.detail.task, undefined)
    } else {
      assert.equal(model.modal, undefined)
      assert.deepEqual(model.detail.task, detail(0).task)
    }
  }
})
