/** Operator task reads on disposable project files. Delivery is local to the fixture. */
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { join } from "node:path"
import { test, type TestContext } from "node:test"
import { documentRevision } from "../../../src/core/atomic-file.js"
import { commitDelivery, drainQueue, sendMessage } from "../../../src/core/engine.js"
import { startGuiServer } from "../../../src/gui/server.js"
import type { ApiResult } from "../../../src/orchestrator/api.js"
import { BRIDGE_MAX_LINE_BYTES, dispatchBridgeCommand, type BridgeCoreDeps } from "../../../src/orchestrator/bridge.js"
import { dispatchFixture, ok } from "./dispatch-fixture.js"

type Transcript = {
  task: { task_id: string }
  messages: { content: string; truncated?: boolean }[]
  omitted_messages?: number
}
type Page = { fragment: string; snapshot: string; offset: number; next_offset: number | null; total: number }

async function project(t: TestContext, replies: number) {
  const f = await dispatchFixture(t, "complete")
  const state = f.queue.load()
  const id = f.original.message_id!
  const worker = f.first.member_id!
  state.channels.build!.rate_limit = 200
  assert.deepEqual(
    drainQueue(state, worker).map((m) => m.message_id),
    [id],
  )
  commitDelivery(state, worker, [id], "pull")
  // Each reply costs over 297,000 wire bytes but fewer than 100,000 UTF-16 units.
  const text = "試".repeat(99_000)
  for (let i = 0; i < replies; i++) {
    ok(
      sendMessage(
        state,
        {
          channel: "build",
          to: f.second.member_id!,
          type: "review_response",
          reply_to: id,
          content: i + " Bearer fixture-private\n" + text,
        },
        worker,
      ),
    )
  }
  f.queue.save(state)
  await f.journal.update((journal) => {
    journal.coordination = { stopped: true, emergency_paused_channels: [] }
  })
  const revision = () => [documentRevision(f.journal.file), documentRevision(f.queue.file)]
  const bridge = async (component: "desktop" | "gui" | "tui", args: Record<string, unknown> = {}) => {
    let normalized: boolean | undefined
    const deps = {
      api: f.api,
      normalizeResult(result: ApiResult) {
        normalized = result.ok
        return result
      },
    } as BridgeCoreDeps
    const result = await dispatchBridgeCommand(
      deps,
      { id: "entry", cmd: "task_get", args: { task_id: f.id, ...args } },
      component,
    )
    assert.equal(normalized, result.ok, "reject the full transcript before normalization")
    return result
  }
  return { ...f, revision, bridge }
}

function unavailable(result: ApiResult) {
  assert.equal(result.ok, false, result.message)
  assert.equal(result.code, "response_unavailable")
  assert.equal(result.data, undefined)
  assert.match(result.message, /view=detail/)
  assert.match(result.message, /excerpt/i)
  assert.doesNotMatch(result.message, /fixture-private/)
}

test("operator raw task reads retain small results and reject large native transcripts before normalization", async (t) => {
  const f = await project(t, 14)
  const before = f.revision()
  unavailable(await f.bridge("desktop", { component: "gui", limit: 1_000_000_000 }))
  unavailable(await f.bridge("tui"))
  const direct = f.api.getTask(f.id)
  const http = await f.bridge("gui")
  assert.deepEqual(http, direct)
  const raw = ok<Transcript>(http)
  assert.equal(raw.messages.length, 15)
  assert.ok(raw.messages[1]!.content.length > 99_000)
  const detail = ok<Transcript>(await f.bridge("desktop", { view: "detail" }))
  assert.equal(detail.messages.length, 15)
  assert.equal(detail.messages[1]!.content.length, 4096)
  assert.equal(detail.messages[1]!.truncated, true)
  assert.deepEqual(f.revision(), before)
})

test("a large task record remains readable through the existing revision-bound operator detail pages", async (t) => {
  const f = await project(t, 0)
  assert.deepEqual(await f.bridge("desktop"), f.api.getTask(f.id))
  const label = "評".repeat(4000)
  await f.journal.update((state) => {
    const task = state.tasks[0]!
    task.artifacts = Array.from({ length: 20 }, (_, i) => i + label.slice(2))
    task.evidence = Array.from({ length: 128 }, (_, i) => ({
      kind: "check",
      criterion: label.slice(2000),
      summary: label,
      reference: i + label.slice(3),
      passed: true,
    }))
  })
  const before = f.revision()
  unavailable(await f.bridge("desktop"))
  const data: Buffer[] = []
  let offset: number | null = 0
  let snapshot: string | undefined
  while (offset !== null) {
    const page: Page = ok(await f.bridge("desktop", { view: "detail", offset, snapshot }))
    assert.equal(page.offset, offset)
    assert.ok(page.total > BRIDGE_MAX_LINE_BYTES)
    assert.ok(Buffer.byteLength(JSON.stringify(page)) < BRIDGE_MAX_LINE_BYTES)
    snapshot ??= page.snapshot
    assert.equal(page.snapshot, snapshot)
    data.push(Buffer.from(page.fragment, "base64"))
    assert.ok(page.next_offset === null || page.next_offset > offset)
    offset = page.next_offset
  }
  const bytes = Buffer.concat(data)
  assert.equal(createHash("sha256").update(bytes).digest("hex"), snapshot)
  assert.ok(bytes.equals(Buffer.from(JSON.stringify(f.api.getTask(f.id, true).data))))
  assert.deepEqual(f.revision(), before)
})

test("loopback returns 413 for a raw transcript above 32 MiB and redacted recent excerpts on detail", async (t) => {
  const f = await project(t, 114)
  const before = f.revision()
  unavailable(await f.bridge("gui"))
  const old = process.env
  process.env = {
    ...old,
    OPENCOMMS_CONFIG_DIR: join(f.deps.projectDir, "settings"),
    OPENCOMMS_NO_SPAWN: "1",
    OPENCOMMS_NO_WIZARD: "1",
    OPENCOMMS_ORCH_SERVE_PASSWORD: "",
  }
  t.after(() => {
    process.env = old
  })
  const server = await startGuiServer({ projectDir: f.deps.projectDir, hostname: "127.0.0.1", port: 0 })
  try {
    const get = (path: string) =>
      fetch("http://127.0.0.1:" + server.port + "/api/orchestrator/tasks/" + path, {
        headers: { Authorization: "Bearer " + server.token },
        redirect: "error",
      })
    const full = await get(f.id)
    assert.equal(full.status, 413)
    const failure = (await full.json()) as ApiResult & { request_id: string }
    unavailable(failure)
    assert.equal(failure.request_id, full.headers.get("X-OpenComms-Request-Id"))
    const detail = await get(f.id + "?view=detail")
    assert.equal(detail.status, 200)
    const data = ok<Transcript>((await detail.json()) as ApiResult)
    assert.equal(data.task.task_id, f.id)
    assert.equal(data.messages.length, 24)
    assert.equal(data.omitted_messages, 91)
    assert.ok(data.messages.every((m) => m.truncated && m.content.includes("[REDACTED]")))
    assert.doesNotMatch(JSON.stringify(data), /fixture-private/)
    const badCursor = await get(f.id + "?view=detail&history_offset=-1")
    const changed = await get(f.id + "?view=detail&history_offset=1&history_snapshot=" + "0".repeat(64))
    assert.equal(((await badCursor.json()) as ApiResult).code, "invalid_input")
    assert.equal(((await changed.json()) as ApiResult).code, "snapshot_changed")
    assert.deepEqual([badCursor.status, changed.status], [400, 409])
    const missing = await get("tsk_" + "0".repeat(24))
    assert.equal(missing.status, 404)
    assert.equal(((await missing.json()) as ApiResult).ok, false)
  } finally {
    await server.close()
  }
  assert.deepEqual(f.revision(), before)
})
