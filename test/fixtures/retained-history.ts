/** Opt-in, memory-intensive historical journal exercise. Run after build:test.
 * A real loopback console serves an authenticated request from each compiled CLI child.
 * Uses the disposable assignment fixture. No configured provider is started. */
import { test } from "node:test"
import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { createHash } from "node:crypto"
import { readFileSync, readdirSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { exposeConsoleKey } from "../../src/gui/access.js"
import { startGuiServer } from "../../src/gui/server.js"
import { validHistoryWindow } from "../../src/orchestrator/task-detail-reader.js"
import { dispatchFixture } from "../unit/core/dispatch-fixture.js"

type Response = {
  ok: boolean
  code?: string
  message: string
  data?: {
    history_page: { snapshot: string; total: number; next_offset: number | null }
    task: { history: { revision: number; superseded_evidence: { reference: string }[] }[] }
  }
}

test(
  "a restored task over 32 MiB survives paged operator inspection, retention and recovery",
  { timeout: 300_000 },
  async (t) => {
    const f = await dispatchFixture(t, "complete")
    const project = f.journal.projectDir
    const earlier = process.env
    process.env = {
      SystemRoot: earlier.SystemRoot,
      PATH: "",
      HOME: project,
      USERPROFILE: project,
      OPENCOMMS_CONFIG_DIR: join(project, "profile"),
      OPENCOMMS_NO_SPAWN: "1",
      OPENCOMMS_NO_WIZARD: "1",
    }
    t.after(() => {
      process.env = earlier
    })
    const total = 27
    await f.journal.update((state) => {
      state.coordination = { stopped: true, emergency_paused_channels: [] }
      const task = state.tasks[0]!
      const original = task.revision
      task.revision += total
      task.execution_state = "running"
      task.history = Array.from({ length: total }, (_, i) => ({
        at: task.updated_at - total + i,
        revision: original + i + 1,
        actor_id: "operator",
        from: i === 0 ? "assigned" : i % 2 ? "running" : "blocked",
        to: i % 2 ? "blocked" : "running",
        blocker: i % 2 ? "prior observation" : null,
        evidence_count: 128,
        review: null,
        superseded_evidence: Array.from({ length: 128 }, (_, j) => ({
          criterion: "c".repeat(2000),
          reference: (i + "-" + j).padEnd(4000, "r"),
          summary: "x".repeat(4000),
          kind: "check",
          passed: true,
        })),
      }))
    })
    const original = f.read()
    const expected = original.history!.map((row) => row.revision)
    const server = await startGuiServer({ projectDir: project, port: 0, hostname: "127.0.0.1" })
    try {
      const key = exposeConsoleKey(server.port, server.token)
      process.env.OPENCOMMS_ORCH_API_PORT = String(server.port)
      try {
        const show = (flags: string[], exit: number) =>
          new Promise<Response>((resolve, reject) => {
            execFile(
              process.execPath,
              [
                fileURLToPath(new URL("../../src/cli/main.js", import.meta.url)),
                "task",
                "show",
                f.id,
                "--detail",
                "--json",
                "--project",
                project,
                ...flags,
              ],
              {
                cwd: project,
                env: process.env,
                timeout: 120_000,
                windowsHide: true,
                maxBuffer: 16 * 1024 * 1024,
                encoding: "utf8",
              },
              (error, stdout, stderr) => {
                try {
                  assert.equal(error?.code ?? 0, exit)
                  assert.ok(!stderr && !stdout.includes(server.token))
                  resolve(JSON.parse(stdout))
                } catch (cause) {
                  reject(cause)
                }
              },
            )
          })
        const bytes = Buffer.byteLength(JSON.stringify(f.detail()))
        assert.ok(bytes > 32 * 1024 * 1024)
        const raw = await show([], 1)
        assert.equal(raw.code, "response_unavailable")
        assert.equal(raw.data, undefined)
        assert.match(raw.message, /--history/)
        const found: number[] = []
        let offset = 0,
          snapshot: string | undefined
        const times: number[] = []
        do {
          const started = performance.now()
          const result = await show(
            ["--history", ...(snapshot ? ["--offset", String(offset), "--snapshot", snapshot] : [])],
            0,
          )
          times.push(Math.round(performance.now() - started))
          assert.ok(result.ok && result.data && validHistoryWindow(result.data, offset, snapshot))
          const page = result.data.history_page
          assert.equal(page.total, total)
          snapshot = page.snapshot
          const rows = result.data.task.history
          for (const row of rows) {
            const proofs = row.superseded_evidence
            assert.equal(proofs.length, 128)
            assert.equal(proofs[127]!.reference, (expected.indexOf(row.revision) + "-127").padEnd(4000, "r"))
          }
          found.unshift(...rows.map((r: { revision: number }) => r.revision))
          offset = page.next_offset ?? total
        } while (offset < total)
        assert.deepEqual(found, expected)
        t.diagnostic(
          JSON.stringify({ detail_bytes: bytes, entries: total, history_pages: times.length, cli_page_ms: times }),
        )
      } finally {
        key.close()
      }
    } finally {
      await server.close()
    }
    const digest = (file: string) => createHash("sha256").update(readFileSync(file)).digest("hex")
    const before = digest(f.journal.file)
    const result = await f.api.transitionTask(f.id, {
      expected_revision: original.revision,
      actor_id: "operator",
      state: "blocked",
      blocker: "recheck",
    })
    assert.ok(result.ok, result.message)
    const after = f.read()
    assert.ok((after.history_omitted ?? 0) > 0)
    const names = readdirSync(f.journal.dir).filter((name) => name.startsWith("orchestrator.backup."))
    assert.equal(names.length, 1)
    assert.equal(digest(join(f.journal.dir, names[0]!)), before)
    await f.journal.restore(names[0]!)
    assert.deepEqual(
      f.read().history!.map((row) => row.revision),
      expected,
    )
    assert.ok(f.journal.load().coordination?.stopped)
    t.diagnostic(
      JSON.stringify({
        omitted: after.history_omitted,
        restored: total,
        coordinator_max_rss_kib: process.resourceUsage().maxRSS,
      }),
    )
  },
)
