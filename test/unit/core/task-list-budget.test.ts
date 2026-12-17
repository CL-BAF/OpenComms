/** Exercise the actual list transports with small journals and large derived overlaps. */
import assert from "node:assert/strict"
import { join } from "node:path"
import { test, type TestContext } from "node:test"
import { documentRevision } from "../../../src/core/atomic-file.js"
import { handoverRecipient } from "../../../src/core/engine.js"
import { startGuiServer } from "../../../src/gui/server.js"
import { orchestratorTools } from "../../../src/mcp/orchestrator-tools.js"
import type { ApiResult } from "../../../src/orchestrator/api.js"
import { dispatchBridgeCommand, type BridgeCoreDeps } from "../../../src/orchestrator/bridge.js"
import type { ContextScope } from "../../../src/orchestrator/context.js"
import { EXTENDED_JOURNAL } from "../../../src/orchestrator/journal-limits.js"
import { MAX_TASKS, type TaskRecord } from "../../../src/orchestrator/tasks.js"
import { dispatchFixture, ok } from "./dispatch-fixture.js"

type Board = {
  total: number
  tasks: { task_id: string; conflict_count: number; ownership_conflicts: string[] }[]
}
type Full = { tasks: { task_id: string; ownership_conflicts: string[] }[] }

// Disjoint live files are valid at the same time. Each historical parent
// claim then adds one full task ID per live owner without a large input file.
async function project(t: TestContext, live: number, closed: number) {
  const f = await dispatchFixture(t, "complete")
  const channel = f.queue.load().channels.build!
  const scope = (id: string): ContextScope => {
    const member = channel.members.find((m) => m.session_id === id)!
    return {
      session_id: id,
      host_session_id: member.host_session_id ?? null,
      channels: [{ name: "build", id: channel.id, endpoint: handoverRecipient(member) }],
    }
  }
  const small = scope(f.first.member_id!)
  const large = scope(f.second.member_id!)
  const key = (i: number) => "tsk_" + i.toString(16).padStart(24, "0")
  await f.journal.update((state) => {
    state.coordination = { stopped: true, emergency_paused_channels: [] }
    if (live + closed > MAX_TASKS) state.journal_capacity = EXTENDED_JOURNAL
    for (let i = 1; i < live + closed; i++) {
      const message_id = "ocm_" + i.toString(16).padStart(32, "0")
      const task: TaskRecord = {
        ...f.original,
        task_id: key(i),
        agent_id: f.second.id,
        owner: f.second.id,
        recipient_session_id: large.session_id,
        recipient_endpoint: large.channels![0]!.endpoint,
        message_id,
        related_message_ids: [message_id],
        request_id: null,
        request_fingerprint: null,
        body: 'Review "試験" changes.\n',
        assigned_at: f.original.assigned_at - i,
        execution_state: i <= closed ? "cancelled" : "assigned",
        delivery_state: "delivered",
        ownership: [i <= closed ? "src" : "src/change-" + i + ".ts"],
      }
      delete task.assignment_digest
      delete task.request_target
      state.tasks.push(task)
    }
  })
  const revision = () => [documentRevision(f.journal.file), documentRevision(f.queue.file)]
  const unchanged = revision()
  const bridge = async (component: "desktop" | "gui" | "tui", args: Record<string, unknown> = {}) => {
    let normalized: boolean | undefined
    const deps = {
      api: f.api,
      normalizeResult(result: ApiResult) {
        normalized = result.ok
        return result
      },
    } as BridgeCoreDeps
    const result = await dispatchBridgeCommand(deps, { id: "fixture", cmd: "tasks_list", args }, component)
    assert.equal(normalized, result.ok, "an oversized list must be rejected before normalization")
    return result
  }
  const verifyBoard = (board: Board, scoped = false) => {
    assert.equal(board.total, live + closed - Number(scoped))
    const first = board.tasks.find((task) => task.task_id === key(1))!
    assert.equal(first.conflict_count, live)
    assert.equal(first.ownership_conflicts.length, 8)
    assert.equal(first.ownership_conflicts.includes(f.id), !scoped)
  }
  return { ...f, bridge, small, large, verifyBoard, check: () => assert.deepEqual(revision(), unchanged) }
}

function unavailable(result: ApiResult) {
  assert.equal(result.ok, false, result.message)
  assert.equal(result.code, "response_unavailable")
  assert.equal(result.data, undefined)
  assert.match(result.message, /board/i)
}

test("native full lists stop before normalization while HTTP, direct and board reads retain their shapes", async (t) => {
  const f = await project(t, 512, 256) // 4,063,232 bytes of conflict IDs alone
  unavailable(await f.bridge("desktop", { component: "gui", maxBytes: 999_999_999 }))
  unavailable(await f.bridge("tui"))
  const direct = ok<Full>(f.api.listTasks())
  const http = ok<Full>(await f.bridge("gui"))
  assert.equal(http.tasks.length, 768)
  assert.equal(http.tasks[1]!.ownership_conflicts.length, 512)
  assert.deepEqual(http, direct)
  f.verifyBoard(ok<Board>(await f.bridge("desktop", { view: "board" })))
  f.check()
})

test("HTTP refuses an oversized extended list with 413 and serves the same snapshot as a board", async (t) => {
  const f = await project(t, 1024, 1080) // 34,283,520 bytes of conflict IDs alone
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
    const get = (query = "") =>
      fetch("http://127.0.0.1:" + server.port + "/api/orchestrator/tasks" + query, {
        headers: { Authorization: "Bearer " + server.token },
        redirect: "error",
      })
    const full = await get()
    assert.equal(full.status, 413)
    const failure = (await full.json()) as ApiResult & { request_id: string }
    unavailable(failure)
    assert.equal(failure.request_id, full.headers.get("X-OpenComms-Request-Id"))
    const page = await get("?view=board")
    assert.equal(page.status, 200)
    f.verifyBoard(ok<Board>((await page.json()) as ApiResult))
    const invalid = await get("?view=board&offset=1")
    assert.equal(invalid.status, 400)
    assert.equal(((await invalid.json()) as ApiResult).code, "invalid_input")
  } finally {
    await server.close()
  }
  f.check()
})

test("MCP stops inside the shared projection after member filtering and preserves scoped board counts", async (t) => {
  const f = await project(t, 512, 1080) // 17,141,760 bytes of conflict IDs alone
  assert.equal(ok<Full>(await f.bridge("gui")).tasks.length, 1592)
  const list = f.api.listTasks.bind(f.api)
  let projected: boolean | undefined
  f.api.listTasks = (...args) => {
    const result = list(...args)
    projected = result.ok
    return result
  }
  async function read(identity: ContextScope, args: Record<string, unknown> = {}) {
    const tool = orchestratorTools(f.api, false, () => identity).find((item) => item.name === "opencomms_task_list")!
    const response = await tool.execute(args)
    return JSON.parse(response.text) as ApiResult
  }
  const result = await read(f.large)
  unavailable(result)
  assert.equal(projected, false, "reject before returning every conflict array to the MCP tool")
  assert.match(result.message, /opencomms_task_list.*next_offset.*snapshot/i)
  const member = ok<Full>(await read(f.small))
  assert.deepEqual(
    member.tasks.map((row) => row.task_id),
    [f.id],
  )
  const board = ok<Board>(await read(f.large, { view: "board" }))
  f.verifyBoard(board, true)
  assert.equal(board.tasks.length, 100)
  f.check()
})

test("the preflight counts the visible UTF-8 data, JSON escapes, separators and inline envelope exactly", async (t) => {
  const f = await project(t, 10, 2)
  assert.deepEqual(await f.bridge("desktop"), f.api.listTasks())
  const full = f.api.listTasks({}, f.large)
  const wire = JSON.stringify(full)
  const exact = Buffer.byteLength(wire)
  assert.ok(exact > wire.length)
  assert.ok(wire.includes('\\"') && wire.includes("\\n"))
  assert.deepEqual(f.api.listTasks({}, f.large, "mcp", exact), full)
  unavailable(f.api.listTasks({}, f.large, "mcp", exact - 1))
  assert.deepEqual(f.api.listTasks({}, f.large), full)
  f.check()
})
