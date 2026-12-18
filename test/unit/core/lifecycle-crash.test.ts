import { test } from "node:test"
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdtempSync, mkdirSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { startGuiServer } from "../../../src/gui/server.js"
import { dispatchBridgeCommand } from "../../../src/orchestrator/bridge.js"
import { OrchestratorStore } from "../../../src/orchestrator/state.js"

const worker = fileURLToPath(new URL("./lifecycle-crash-worker.js", import.meta.url))
type Display = {
  id: string
  identity_revision: string
  lifecycle_recovery: null | {
    kind: string
    operation_id: string
    eligible: boolean
    reason: string
    revision: string
  }
}

for (const at of ["booking", "native", "stop", "restart", "complete"]) {
  test(
    "coordinator exit at " + at + " preserves managed identity across restart and guards project switch",
    async (t) => {
      const dir = mkdtempSync(join(tmpdir(), "oc-lifecycle-crash-"))
      t.after(() => rmSync(dir, { recursive: true, force: true }))
      const project = join(dir, "source"),
        other = join(dir, "other")
      mkdirSync(project)
      mkdirSync(other)
      const previous = process.env.OPENCOMMS_CONFIG_DIR
      process.env.OPENCOMMS_CONFIG_DIR = join(dir, "private-config")
      t.after(() => {
        if (previous === undefined) delete process.env.OPENCOMMS_CONFIG_DIR
        else process.env.OPENCOMMS_CONFIG_DIR = previous
      })
      const run = spawnSync(process.execPath, [worker, project, at], {
        windowsHide: true,
        encoding: "utf8",
        timeout: 20000,
      })
      assert.ifError(run.error)
      assert.equal(run.status, at === "complete" ? 0 : 91, run.stderr)
      const journal = new OrchestratorStore(project)
      const original = journal.load().agents[0]!
      if (at === "complete") {
        assert.equal(original.status, "running")
        assert.equal(original.lifecycle_operation, undefined)
        assert.ok(!("lifecycle_owner_pid" in original))
        return
      }
      assert.equal(original.host_session_id, at === "booking" ? null : "managed-fixture-1")
      const server = await startGuiServer({ projectDir: project, hostname: "127.0.0.1", port: 0 })
      try {
        const invoke = (cmd: string, args: Record<string, unknown> = {}) =>
          dispatchBridgeCommand(server.bridgeDeps()!, { id: "test-" + cmd, cmd, args })
        const result = await invoke("agents_list")
        assert.ok(result.ok, result.message)
        const [a] = (result.data as { agents: Display[] }).agents
        assert.ok(a)
        assert.ok(!("lifecycle_owner_pid" in a))
        const info = a.lifecycle_recovery
        assert.ok(info, "missing recovery descriptor")
        assert.equal(info.eligible, true, info.reason)
        assert.equal(info.kind, original.lifecycle_operation?.kind ?? "create")
        assert.equal(info.operation_id, original.lifecycle_operation?.id ?? "spawn_1")
        assert.equal((original as { lifecycle_owner_pid?: number }).lifecycle_owner_pid, run.pid)
        const blocked = await invoke("workspace_select", { path: other })
        assert.equal(blocked.ok, false)
        assert.match(blocked.message, /managed ACP/)
        const args = {
          agent_id: a.id,
          expected_agent: a.identity_revision,
          expected_operation: info.revision,
          confirm: true,
        }
        const epoch = server.bridgeDeps()!.projectEpoch!
        const post = async (params: Record<string, unknown>) =>
          fetch("http://127.0.0.1:" + server.port + "/api/orchestrator/agents/recover", {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: "Bearer " + server.token,
              "X-OpenComms-Project": epoch,
            },
            body: JSON.stringify(params),
          })
        const declined = await post({ ...args, confirm: false })
        assert.equal(declined.status, 400)
        await declined.text()
        assert.deepEqual(journal.load().agents[0], original)
        if (at === "booking" || at === "restart") {
          const response = await post(args)
          const payload = (await response.json()) as { data: { recovered: boolean } }
          assert.equal(response.status, 200, JSON.stringify(payload))
          assert.equal(payload.data.recovered, true)
        } else {
          const recovered = await invoke("agent_recover", args)
          assert.ok(recovered.ok, recovered.message)
        }
        const stale = await post(args)
        assert.equal(stale.status, 409)
        assert.equal(((await stale.json()) as { code: string }).code, "snapshot_changed")
        const state = journal.load()
        const after = state.agents[0]!
        assert.equal(after.status, "failed")
        assert.match(after.status_detail!, /unknown/)
        assert.ok(!("lifecycle_owner_pid" in after))
        assert.equal(after.lifecycle_operation, undefined)
        for (const field of [
          "host_session_id",
          "member_id",
          "id",
          "worktree",
          "operation_id",
          "restart_count",
        ] as const) {
          assert.equal(after[field], original[field])
        }
        assert.equal(
          state.events.filter((e) => e.type === "agent_lifecycle_recovered" && e.agent_id === a.id).length,
          1,
        )
        const next = await invoke("agents_list")
        assert.equal((next.data as { agents: Display[] }).agents[0]!.lifecycle_recovery, null)
        const switched = await invoke("workspace_select", { path: other })
        assert.ok(switched.ok, switched.message)
        const old = await invoke("agent_recover", { ...args, __workspace_epoch: epoch })
        assert.equal(old.ok, false)
        assert.equal((old.data as { reason: string }).reason, "workspace_changed")
      } finally {
        await server.close()
      }
    },
  )
}
