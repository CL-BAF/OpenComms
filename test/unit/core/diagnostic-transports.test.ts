import assert from "node:assert/strict"
import { test } from "node:test"
import { mkdtempSync, realpathSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, dirname, join } from "node:path"
import { diagnosticCommand } from "../../../src/cli/diagnostic-command.js"
import { logDiagnostic, type DiagnosticReport } from "../../../src/core/diagnostics.js"
import { startGuiServer } from "../../../src/gui/server.js"
import { dispatchBridgeCommand } from "../../../src/orchestrator/bridge.js"
import type { ApiResult } from "../../../src/orchestrator/api.js"

test("CLI JSON, authenticated loopback and native command dispatch expose the same bounded diagnostic rows", async () => {
  const parent = realpathSync.native(tmpdir())
  const projectDir = mkdtempSync(join(parent, "oc-diag-boundary-"))
  const previous = process.env.OPENCOMMS_CONFIG_DIR
  process.env.OPENCOMMS_CONFIG_DIR = join(projectDir, "fixture-config")
  try {
    const gui = await startGuiServer({ projectDir, port: 0, hostname: "127.0.0.1" })
    try {
      const deps = gui.bridgeDeps()!
      const secret = "private-fixture-reference"
      assert.ok(logDiagnostic(projectDir, { component: "gui", code: "request_failed", correlation_id: secret }))
      assert.ok(logDiagnostic(projectDir, { component: "tui", code: "request_completed", task_id: secret }))
      const response = await fetch("http://127.0.0.1:" + gui.port + "/api/diagnostics/export?limit=1", {
        signal: AbortSignal.timeout(5000),
        headers: { Authorization: "Bearer " + gui.token, "X-OpenComms-Project": deps.projectEpoch! },
      })
      assert.equal(response.status, 200)
      const http = (await response.json()) as ApiResult
      const native = await dispatchBridgeCommand(deps, {
        id: "diag-reading",
        cmd: "diagnostic_export",
        args: { limit: 1 },
      })
      const cli = await diagnosticCommand(
        "diagnostics",
        new Map([
          ["json", ""],
          ["limit", "1"],
        ]),
        projectDir,
      )
      assert.equal(cli.code, 0)
      const report = JSON.parse(cli.output) as DiagnosticReport
      assert.equal(report.events.length, 1)
      assert.equal(report.errors.length, 1)
      assert.equal(report.events[0]?.code, "request_completed")
      assert.equal(report.errors[0]?.code, "request_failed")
      assert.equal(report.summary.events_truncated, true)
      for (const result of [http, native]) {
        assert.ok(result.ok, result.message)
        const data = result.data as DiagnosticReport
        assert.deepEqual(data.summary, report.summary)
        assert.deepEqual(data.events, report.events)
        assert.deepEqual(data.errors, report.errors)
        assert.deepEqual(data.queues, report.queues)
        assert.deepEqual(data.handover_ms, report.handover_ms)
      }
      const serialized = JSON.stringify([http, native, report])
      for (const value of [secret, basename(projectDir), gui.token]) assert.ok(!serialized.includes(value))
    } finally {
      await gui.close()
    }
  } finally {
    if (previous === undefined) delete process.env.OPENCOMMS_CONFIG_DIR
    else process.env.OPENCOMMS_CONFIG_DIR = previous
    assert.equal(dirname(realpathSync.native(projectDir)), parent)
    assert.ok(basename(projectDir).startsWith("oc-diag-boundary-"))
    rmSync(projectDir, { recursive: true, force: true, maxRetries: 3 })
  }
})
