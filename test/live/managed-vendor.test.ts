/** Opt-in paid/authenticated vendor execution. Protocol fixtures are separate unit tests. */
import { test } from "node:test"
import assert from "node:assert/strict"
import { randomBytes } from "node:crypto"
import { createAcpRuntime } from "../../src/orchestrator/runtimes/acp.js"
import { createHttpTransport, createOpencodeRuntime } from "../../src/orchestrator/runtimes/opencode.js"
import { formatUntrustedMessage } from "../../src/core/engine.js"
import type { MessageEnvelope } from "../../src/core/types.js"
import { completedReply, managedSettings, resumeRecord } from "./managed-check.js"

const settings = managedSettings(process.env)
function assignment(token: string): string {
  return formatUntrustedMessage(
    {
      message_id: "ocm_live",
      channel_id: "ch_live",
      sender_session_id: "operator_live",
      sender_role: "Operator",
      recipient_session_id: "managed_live",
      recipient_role: "Verifier",
      timestamp: Date.now(),
      message_type: "manual",
      content: `Reply with exactly ${token}. Do not call tools or change any files.`,
      reply_to: null,
      hop_count: 0,
      correlation_id: "cor_live",
      delivery_status: "pending",
      delivered_at: null,
      attempts: 0,
    } as MessageEnvelope,
    "live-verification",
  )
}

test(
  "LIVE managed ACP handshake/new/prompt/load preserves identity and receives a real agent text reply",
  { skip: settings?.host !== "acp", timeout: 240_000 },
  async () => {
    assert.ok(settings?.host === "acp")
    const projectDir = settings.project
    let observed = ""
    let session: string | undefined
    const runtime = createAcpRuntime({
      projectDir,
      command: settings.command,
      onSessionUpdate(params) {
        const payload = params as {
          sessionId?: string
          update?: { sessionUpdate?: string; content?: { type?: string; text?: string } }
        }
        if (
          session &&
          payload.sessionId === session &&
          payload.update?.sessionUpdate === "agent_message_chunk" &&
          payload.update.content?.type === "text"
        )
          observed = (observed + (payload.update.content.text ?? "")).slice(-100_000)
      },
    })
    try {
      const detected = await runtime.detect()
      assert.equal(detected.available, true, detected.detail)
      const request = {
        agent_id: "live",
        name: "OpenComms verification",
        role: "Verifier",
        role_prompt: "Answer the explicit verification message. Avoid all tools and file changes.",
        worktree: projectDir,
      }
      const created = await runtime.create(request)
      assert.ok(created.ok, created.ok ? "" : created.message)
      session = created.result.host_session_id
      const token = `OPENCOMMS_LIVE_${randomBytes(8).toString("hex")}`
      assert.equal(await created.handle.deliver(assignment(token)), "delivered")
      assert.ok(
        observed.trim() === token,
        "Real agent text from the created session must match the unique verification token",
      )
      await created.handle.stop()
      const resumed = await runtime.resume(resumeRecord("acp", request, created.result))
      assert.ok(resumed.ok, resumed.ok ? "" : resumed.message)
      assert.equal((await resumed.handle.status()).status, "idle")
    } finally {
      await runtime.shutdownNode()
    }
  },
)

test(
  "LIVE managed OpenCode create/accept/complete/resume observes an actual assistant reply",
  { skip: settings?.host !== "opencode", timeout: 240_000 },
  async () => {
    assert.ok(settings?.host === "opencode")
    const { origin, username, password, project: projectDir, model } = settings
    const transport = createHttpTransport(origin, password, username, projectDir)
    const runtime = createOpencodeRuntime({
      projectDir,
      port: Number(new URL(origin).port || "80"),
      transport,
      env: { OPENCOMMS_ORCH_SERVE_PASSWORD: password },
    })
    const request = {
      agent_id: "live",
      name: "OpenComms verification",
      role: "Verifier",
      role_prompt: "Only reply to explicit verification messages. Do not call tools or change files.",
      worktree: projectDir,
      model: model.providerID + "/" + model.modelID,
    }
    try {
      const created = await runtime.create(request)
      assert.ok(created.ok, created.ok ? "" : created.message)
      try {
        const deadline = Date.now() + 180_000
        while ((await created.handle.status()).status !== "idle" && Date.now() < deadline)
          await new Promise((resolve) => setTimeout(resolve, 500))
        assert.equal((await created.handle.status()).status, "idle")
        const token = `OPENCOMMS_LIVE_${randomBytes(8).toString("hex")}`
        assert.equal(await created.handle.deliver(assignment(token)), "delivered")
        const session = created.result.host_session_id
        let received = false
        while (Date.now() < deadline) {
          if (completedReply(await transport.messages(session), session, token)) {
            received = true
            break
          }
          await new Promise((resolve) => setTimeout(resolve, 500))
        }
        assert.ok(
          received,
          "A successful assistant completion on the created session must match the unique verification token",
        )
        const resumed = await runtime.resume(resumeRecord("opencode", request, created.result))
        assert.ok(resumed.ok, resumed.ok ? "" : resumed.message)
      } finally {
        await created.handle.stop()
      }
    } finally {
      await runtime.shutdownNode()
    }
  },
)
