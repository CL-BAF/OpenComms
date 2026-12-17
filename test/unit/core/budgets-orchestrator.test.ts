/** Orchestrator assignment must inherit channel handover and runtime budgets. */

import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { OrchestratorStore, newAgentId } from "../../../src/orchestrator/state.js"
import { OrchestratorApi } from "../../../src/orchestrator/api.js"
import { createOrchestratorFeed } from "../../../src/orchestrator/events.js"
import { StateStore } from "../../../src/core/store.js"
import {
  createChannel,
  joinChannel,
  sendMessage,
  sendMessageAsOperator,
  drainForDelivery,
} from "../../../src/core/engine.js"
import type { CreateInput, State } from "../../../src/core/types.js"

const PROJECT = "proj_budget"
const recipient = "worker-route"

function fixture(dir: string, channel: string, budgets: CreateInput["budgets"]) {
  const channelStore = new StateStore(dir)
  const store = new OrchestratorStore(dir, channelStore)
  const agentId = newAgentId()
  const engineState = channelStore.load()
  const common = { channel, project_id: PROJECT, worktree: dir }
  assert.ok(
    createChannel(engineState, {
      ...common,
      role: "Coordinator",
      role_prompt: "coord",
      session_id: "op0",
      budgets,
    }).ok,
  )
  assert.ok(
    joinChannel(engineState, {
      ...common,
      session_id: recipient,
      role: "Worker",
      role_prompt: "w",
      host: "opencode",
      surface: "api",
      delivery_mode: "pull",
      host_session_id: "ses_worker",
      stale_policy: { mode: "none", window_ms: null },
    }).ok,
  )
  const state = store.load()
  state.agents.push({
    id: agentId,
    name: "worker",
    host: "opencode",
    role: "Worker",
    role_prompt: "w",
    runtime: "opencode",
    node_id: state.local_node_id,
    worktree: dir,
    status: "running",
    member_id: recipient,
    host_session_id: "ses_worker",
    spawn_cmd_redacted: "cmd",
    designated: null,
    channel_ids: [channel],
    last_heartbeat: null,
    created_at: Date.now(),
    restart_count: 0,
    model: "opencode/big-pickle",
  })
  store.save(state)
  let calls = 0
  const api = new OrchestratorApi({
    projectDir: dir,
    servePassword: () => "",
    serveModel: () => "opencode/big-pickle",
    servePort: () => 0,
    withLock: (fn) => store.withLock(fn),
    loadOrchestrator: () => store.load(),
    saveOrchestrator: (s) => store.save(s),
    loadChannelEngineState: () => channelStore.load(),
    saveChannelEngineState: (s) => channelStore.save(s as State),
    engineSend: (snapshot, input) => {
      calls++
      return sendMessageAsOperator(snapshot as State, {
        channel: input.channel,
        content: input.content,
        type: input.message_type,
        to: input.to,
      })
    },
    feed: createOrchestratorFeed(async (fn) => {
      const s = store.load()
      const seq = fn(s)
      store.save(s)
      return seq
    }),
    projectId: () => PROJECT,
  })
  return {
    engineState,
    async assign() {
      channelStore.save(engineState)
      const assigned = await api.assignTask({
        agent_id: agentId,
        task: { title: "Work", body: "Do the thing", channel },
      })
      assert.equal(calls, 1, assigned.message)
      assert.deepEqual(channelStore.load().messages, engineState.messages)
      assert.equal(store.load().tasks[0]?.dispatch_state, "failed")
      return assigned
    },
  }
}

test("M5 budgets: orchestrator task assignment respects the channel message budget (no bypass)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ocm-budget-"))
  try {
    const { engineState, assign } = fixture(dir, "budgeted", { max_delivered_messages: 1 })
    // Handover consumes the budget when drained, before host acceptance.
    assert.ok(sendMessage(engineState, { channel: "budgeted", content: "consume budget" }, "op0").ok)
    assert.equal(drainForDelivery(engineState, recipient).length, 1)
    assert.equal(engineState.channels.budgeted!.delivered_total, 1)
    const assigned = await assign()
    assert.equal(assigned.ok, false)
    assert.match(assigned.message, /message budget/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("M5 budgets: orchestrator task assignment respects the runtime budget", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ocm-runtime-"))
  try {
    const { engineState, assign } = fixture(dir, "runtime", { max_runtime_ms: 60_000 })
    engineState.channels["runtime"]!.created_at = Date.now() - 120_000
    const assigned = await assign()
    assert.equal(assigned.ok, false)
    assert.match(assigned.message, /runtime budget/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
