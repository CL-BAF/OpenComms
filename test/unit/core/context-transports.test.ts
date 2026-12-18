/** Real loopback and native command dispatch share the same project and journal. */
import assert from "node:assert/strict"
import { test } from "node:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { startGuiServer } from "../../../src/gui/server.js"
import { exposeConsoleKey } from "../../../src/gui/access.js"
import { dispatchBridgeCommand } from "../../../src/orchestrator/bridge.js"
import type { ApiResult } from "../../../src/orchestrator/api.js"
import { taskContext } from "../../../src/cli/tasks.js"

test("Project context filters, pagination and history survive HTTP and native command dispatch", async () => {
  const root = mkdtempSync(join(tmpdir(), "oc-context-wire-"))
  const projectDir = join(root, "project")
  mkdirSync(projectDir)
  const previous = process.env.OPENCOMMS_CONFIG_DIR
  const previousPort = process.env.OPENCOMMS_ORCH_API_PORT
  process.env.OPENCOMMS_CONFIG_DIR = join(root, "fixture-config")
  try {
    const handle = await startGuiServer({ projectDir, port: 0, hostname: "127.0.0.1" })
    let key: ReturnType<typeof exposeConsoleKey> | undefined
    try {
      key = exposeConsoleKey(handle.port, handle.token)
      const core = handle.bridgeDeps()!
      const deps = { ...core, getCoreDeps: handle.bridgeDeps, write: () => {}, error: () => {} }
      let sequence = 0
      const native = (cmd: string, args: Record<string, unknown>) =>
        dispatchBridgeCommand(deps, { id: "fixture-" + ++sequence, cmd, args })
      const http = async (path: string, body?: object) => {
        const response = await fetch("http://127.0.0.1:" + handle.port + "/api/orchestrator/context" + path, {
          method: body ? "POST" : "GET",
          headers: {
            "Content-Type": "application/json",
            Authorization: "Bearer " + handle.token,
            "X-OpenComms-Project": core.projectEpoch!,
          },
          body: body ? JSON.stringify(body) : undefined,
          signal: AbortSignal.timeout(5_000),
        })
        const result = (await response.json()) as ApiResult
        assert.ok(result.ok, result.message)
        return result.data as {
          record: { id: string }
          records: { id: string }[]
          context: { id: string }[]
          next_offset: number | null
        }
      }
      const original = {
        kind: "decision",
        status: "accepted",
        category: "Architecture",
        tags: ["Journal", "Durability"],
        decision_key: "project state",
        title: "Persistence",
        body: "Keep project files.",
      }
      const first = await http("", original)
      const update = {
        ...original,
        body: "Retain backups too.",
        supersedes: [first.record.id],
        request_id: "retry-same-operation",
      }
      const second = await native("context_add", update)
      assert.ok(second.ok, second.message)
      const id = (second.data as { record: { id: string } }).record.id
      assert.equal((await http("", update)).record.id, id)
      const list = await http("?tag=journal&category=Architecture&decision_key=project%20state&limit=1")
      assert.equal(list.records[0]!.id, id)
      assert.equal(list.next_offset, 1)
      assert.equal((await http("?offset=1&limit=1")).records[0]!.id, first.record.id)
      assert.deepEqual((await http("?query=backups&tag=other")).records, [])
      const handoff = await http("/handoff?kind=decision&include_history=false")
      assert.deepEqual(
        handoff.context.map((r) => r.id),
        [id],
      )
      const full = await native("context_handoff", { tag: "journal", include_history: true })
      assert.equal((full.data as { context: unknown[] }).context.length, 2)
      const filtered = await native("context_list", { id: first.record.id, include_history: false })
      assert.equal((filtered.data as { total: number }).total, 0)
      process.env.OPENCOMMS_ORCH_API_PORT = String(handle.port)
      const cli = async (...args: string[]) => {
        const result = await taskContext([...args, "--project", projectDir, "--json"])
        const parsed = JSON.parse(result.output)
        assert.equal(result.code, 0, parsed.message)
        return parsed.data
      }
      assert.equal((await cli("list", "--tag", "Journal", "--search", "backups")).records[0].id, id)
      assert.equal((await cli("handoff", "--decision-key", "project state", "--history")).context.length, 2)
      const file = join(root, "context.json")
      writeFileSync(
        file,
        JSON.stringify({
          kind: "question",
          status: "open",
          title: "Restore",
          body: "Check a restore.",
          related_context: [id],
        }),
      )
      const question = await cli("add", "--record-file", file)
      assert.equal((await http("?kind=question")).records[0]!.id, question.record.id)
    } finally {
      key?.close()
      await handle.close()
    }
  } finally {
    if (previous === undefined) delete process.env.OPENCOMMS_CONFIG_DIR
    else process.env.OPENCOMMS_CONFIG_DIR = previous
    if (previousPort === undefined) delete process.env.OPENCOMMS_ORCH_API_PORT
    else process.env.OPENCOMMS_ORCH_API_PORT = previousPort
    rmSync(root, { recursive: true, force: true })
  }
})
