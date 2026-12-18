import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, realpathSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, dirname, join } from "node:path"
import { StateStore } from "../../../src/core/store.js"
import { createChannel, joinChannel, sendMessage } from "../../../src/core/engine.js"
import { deliverViaSpawn, type SpawnRunnerDeps } from "../../../src/hosts/spawn-delivery.js"

// Exercise the durable state path but substitute a callback for every host invocation.
for (const reason of ["paused", "cooldown", "budget", "eligible"]) {
  test("spawn budget counts only deliverable mail when a large channel is " + reason, async (t) => {
    const parent = realpathSync.native(tmpdir())
    const dir = mkdtempSync(join(parent, "opencomms-argv-"))
    t.after(() => {
      assert.equal(dirname(realpathSync.native(dir)), parent)
      assert.ok(basename(dir).startsWith("opencomms-argv-"))
      rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
    })
    const store = new StateStore(dir)
    const state = store.load()
    for (const channel of ["large", "small"]) {
      const common = { channel, project_id: "project", worktree: dir, role_prompt: "fixture" }
      assert.ok(createChannel(state, { ...common, session_id: "sender", role: "Builder" }).ok)
      assert.ok(
        joinChannel(state, {
          ...common,
          session_id: "reader",
          role: "Reviewer",
          host: "claude-code",
          surface: "mcp",
          delivery_mode: "spawn_push",
          host_session_id: "fixture-only",
        }).ok,
      )
      const content = channel === "large" ? "\u2603".repeat(50_000) : "eligible mail"
      assert.ok(sendMessage(state, { channel, content }, "sender").ok)
    }
    const large = state.channels.large!
    if (reason === "paused") large.paused = true
    if (reason === "cooldown") large.cooldown_until.reader = Date.now() + 60_000
    if (reason === "budget") {
      large.budgets.max_delivered_messages = 1
      large.delivered_total = 1
    }
    const [first, second] = state.queues.reader!
    assert.ok(first && second)
    store.save(state)
    const frames: string[] = []
    const deps: SpawnRunnerDeps = {
      cwd: dir,
      withLock: (fn) => store.withLock(fn),
      load: () => store.load(),
      save: (next) => store.save(next),
      recordError: () => {},
      spawn: async (_command, message) => {
        frames.push(message)
        return { ok: true, stdout: "fixture" }
      },
    }
    const result = await deliverViaSpawn(
      deps,
      large.members.find((m) => m.session_id === "reader")!,
    )
    const after = store.load()
    assert.equal(after.messages[first]?.delivery_status, "pending")
    assert.equal(after.messages[first]?.attempts, 0)
    assert.equal(after.channels.large?.delivered_total, large.delivered_total)
    if (reason === "eligible") {
      assert.equal(result.status, "skipped")
      assert.match(result.detail, /argv limit/)
      assert.equal(frames.length, 0)
      assert.deepEqual(after, state)
    } else {
      assert.equal(result.status, "delivered")
      assert.equal(frames.length, 1)
      assert.match(frames[0]!, /eligible mail/)
      assert.doesNotMatch(frames[0]!, /\u2603/)
      assert.deepEqual(after.queues.reader, [first])
      assert.equal(after.messages[second]?.delivery_status, "delivered")
    }
  })
}
