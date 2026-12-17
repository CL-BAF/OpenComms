/** A real coordinator interrupted at specific persistence boundaries.
 * An in-process fake host never executes a provider command. */
import assert from "node:assert/strict"
import { OrchestratorApi } from "../../../src/orchestrator/api.js"
import { OrchestratorStore } from "../../../src/orchestrator/state.js"
import type { AgentRuntime, AgentHandle } from "../../../src/orchestrator/runtime.js"

const [, , project, checkpoint] = process.argv
assert.ok(project && checkpoint && ["booking", "native", "stop", "restart", "complete"].includes(checkpoint))
const journal = new OrchestratorStore(project)
const handle: AgentHandle = {
  async deliver() {
    throw new Error("No work should be submitted.")
  },
  async stop() {},
  async abort() {
    throw new Error("No abort expected.")
  },
  async status() {
    return { status: "idle" }
  },
}
const runtime: AgentRuntime = {
  host: "acp",
  runtime: "acp",
  detect: () => ({ available: true }),
  ownership: () => "vacant",
  async create(req) {
    if (checkpoint === "booking") process.exit(91)
    const result = { host_session_id: "managed-fixture-1", spawn_cmd_redacted: "local test" }
    await req.onSessionCreated!(result)
    if (checkpoint === "native") process.exit(91)
    return { ok: true, result, handle }
  },
  async resume() {
    return { ok: true, handle }
  },
  async shutdownNode() {},
}
const api = new OrchestratorApi({
  projectDir: project,
  projectId: () => project,
  servePassword: () => "",
  serveModel: () => undefined,
  servePort: () => 0,
  withLock: (fn) => journal.withLock(fn),
  loadOrchestrator: () => journal.load(),
  saveOrchestrator(state) {
    journal.save(state)
    const a = state.agents[0]
    // Interrupt after the final status save, before finally releases the
    // marker. This also leaves a real abandoned project lock on disk.
    if (
      a?.lifecycle_operation?.kind === checkpoint &&
      ((checkpoint === "stop" && a.status === "stopped") || (checkpoint === "restart" && a.restart_count === 1))
    )
      process.exit(91)
  },
  createRuntime: () => runtime,
  feed: { emit() {} },
  loadChannelEngineState: () => ({ messages: {} }),
  engineSend: () => {
    throw new Error("No send expected")
  },
  saveChannelEngineState: () => {
    throw new Error("No route change expected")
  },
})
const created = await api.createAgent({
  name: "Crash fixture",
  host: "acp",
  role: "Worker",
  role_prompt: "fixture",
  operation_id: "spawn_1",
})
assert.ok(created.ok, created.message)
const agent_id = journal.load().agents[0]!.id
assert.equal("lifecycle_owner_pid" in journal.load().agents[0]!, false)
if (checkpoint === "stop" || checkpoint === "complete") assert.ok((await api.stopAgent({ agent_id })).ok)
if (checkpoint === "restart" || checkpoint === "complete") assert.ok((await api.restartAgent({ agent_id })).ok)
assert.equal(checkpoint, "complete", "missed crash checkpoint")
assert.equal("lifecycle_owner_pid" in journal.load().agents[0]!, false)
assert.equal(journal.load().agents[0]!.lifecycle_operation, undefined)
