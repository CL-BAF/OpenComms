/** Pure keyboard and rendering fixtures. No vendor processes, credentials or real operator decisions. */
import { test, type TestContext } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { ACTION_ROUTES } from "../../../src/gui/contracts.js"
import { TuiController } from "../../../src/tui/controller.js"
import { render } from "../../../src/tui/screen.js"
import { clean, fit, width, wrap } from "../../../src/tui/text.js"
import type { Snapshot } from "../../../src/tui/data.js"
import type { Fields } from "../../../src/tui/backend.js"
import type { BridgeCommand } from "../../../src/orchestrator/bridge.js"

const managed = {
  id: "agt_worker",
  name: "Builder",
  role: "Engineer",
  host: "codex",
  runtime: "codex",
  status: "idle",
  host_session_id: "native",
  member_id: "member",
  channel_ids: ["dev"],
  capabilities: { push: "supported", resume: "supported", structured_events: "supported" },
  permission_capability: { state: "supported" },
  health: {
    runtime_reachable: true,
    authentication_verified: false,
    model_communication_verified: false,
    usage: { total_tokens: 52, input_tokens: 50, output_tokens: 2 },
  },
}
const channel = { name: "dev", id: "chn_dev", agents: [{ host: "codex", session_id: "member", role: "Engineer" }] }
const review = {
  task_id: "task_1",
  revision: 5,
  title: "Release notes",
  execution_state: "review",
  dispatch_state: "sent",
  channel: "dev",
  owner: "agt_old",
  agent_id: "agt_old",
  dependencies: ["task_2"],
  ownership: ["notes.md"],
  evidence: [{ kind: "check", summary: "Examples work", criterion: "Examples", reference: "fixture#1", passed: true }],
}
function keyboard(t: TestContext, overrides: Partial<Snapshot> = {}) {
  const supported = Object.fromEntries(ACTION_ROUTES.map(({ command }) => [command, { state: "supported" }]))
  const data: Snapshot = {
    issues: [],
    capabilities: {
      version: "test",
      actions: supported,
      coordination_stopped: false,
      managed_runtimes: ["codex", "acp", "disallowed"],
    },
    agents_list: { agents: [managed] },
    sessions_list: { live: [channel] },
    session_detail: channel,
    tasks_list: { tasks: [review] },
    permissions_list: { pending: [{ permission_id: "test-id", request: { tool: "check" } }] },
    scheduler_status: { enabled: false, paused: false, concurrency: 2, policy_revision: "a".repeat(64) },
    ...overrides,
  }
  if (overrides.capabilities?.actions)
    data.capabilities!.actions = { ...supported, ...(overrides.capabilities.actions as Fields) }
  const project = mkdtempSync(join(tmpdir(), "oc-tui-keys-"))
  t.after(() => rmSync(project, { recursive: true, force: true }))
  const calls: Array<{ cmd: BridgeCommand; args: Fields }> = []
  const model = new TuiController({
    project,
    call: async (cmd, args = {}) => {
      calls.push({ cmd, args })
      if (cmd === "tasks_list") {
        const tasks = data.tasks_list!.tasks as Fields[]
        return {
          ok: true,
          message: "ok",
          data: { tasks, snapshot: "a".repeat(64), total: tasks.length, next_offset: null },
        }
      }
      if (cmd === "task_get" && !data.task_get) {
        const task = (data.tasks_list!.tasks as Fields[]).find((t) => t.task_id === args.task_id)!
        const transitions =
          task.dispatch_state === "dispatching"
            ? []
            : task.execution_state === "review"
              ? ["running", "verified_complete", "failed", "cancelled"]
              : ["review", "blocked", "failed", "cancelled"]
        const handoff =
          task.execution_state === "review" && task.dispatch_state === "sent" && task.delivery_state !== "uncertain"
        return { ok: true, message: "ok", data: { task, transitions, handoff } }
      }
      return { ok: true, message: "ok", data: data[cmd] ?? {} }
    },
    async close() {},
  })
  const press = async (...keys: string[]) => {
    for (const key of keys) {
      if (key.startsWith("@")) await model.key({ character: key.slice(1) })
      else if (key.startsWith("^")) await model.key({ name: key.slice(1), ctrl: true })
      else await model.key({ name: key, character: key.length === 1 ? key : undefined })
    }
  }
  const requests = (cmd: BridgeCommand) => calls.filter((c) => c.cmd === cmd).map((c) => c.args)
  const show = (w = 134, h = 36) => render(model, w, h, false).join("\n")
  const action = (name: string) => press("a", "@" + name, "return")
  return { model, press, requests, show, action }
}

test("TUI retains the deployment revision and keeps emergency stop available during settings recovery", async (t) => {
  const state: Fields = {
    available: true,
    configured: true,
    settings_revision: "sr1_" + "1".repeat(64),
    templates: [{ id: "general" }],
  }
  const { model, press } = keyboard(t, { runtime_state: state })
  await press("0")
  const deploy = () => model.palette.find((a) => a.title === "Deploy agent")
  const original = deploy()
  assert.ok(original?.args)
  const revision = state.settings_revision
  state.settings_revision = "sr1_" + "2".repeat(64)
  await model.refresh()
  assert.equal(original.args({ name: "first", template: "general" }).expected_revision, revision)
  assert.equal(deploy()?.args?.({ name: "second", template: "general" }).expected_revision, state.settings_revision)
  state.settings_unavailable = "Read failed"
  delete state.settings_revision
  await model.refresh()
  assert.equal(deploy(), undefined)
  assert.ok(model.palette.some((a) => a.title === "Stop all agents (runtime)"))
  assert.match(model.notice, /runtime-settings/)
})

test("TUI displays actual managed capabilities and usage and gates lifecycle and permission commands", async (t) => {
  const { model, press, requests, show, action } = keyboard(t)
  await press("2")
  assert.equal(model.rows.length, 1, "do not count the managed member twice")
  assert.match(show(), /52 total \/ 50 input \/ 2 output/)
  assert.match(show(), /structured_events/)
  assert.equal(
    model.palette.some((a) => a.title.includes("disallowed")),
    false,
  )
  assert.equal(
    model.palette.find((a) => a.title === "Start managed acp")?.fields?.some((f) => f.name === "model"),
    false,
  )
  await action("start managed codex")
  await press("@test", "tab", "@Builder", "tab", "@Build tests", "^s")
  assert.match(show(), /Provider charges/)
  await press("@yes", "return")
  assert.equal(requests("agent_create").length, 0)
  await model.key({ character: "authorize", paste: true })
  await press("return")
  assert.equal(requests("agent_create").length, 0)
  await press("@authorize", "return")
  assert.deepEqual(requests("agent_create"), [
    { host: "codex", name: "test", role: "Builder", role_prompt: "Build tests" },
  ])
  assert.equal(
    model.palette.some((a) => a.command === "permission_respond"),
    false,
  )
  await action("inspect host permission")
  assert.match(show(), /test-id/)
  await press("escape")
  await action("answer host permission")
  await press("^s", "@authorize", "return")
  assert.deepEqual(requests("permission_respond"), [
    { agent_id: managed.id, permission_id: "test-id", response: "deny" },
  ])
  await action("resume existing")
  await press("@authorize", "return")
  assert.deepEqual(requests("agent_restart"), [{ agent_id: managed.id, allow_replacement: false }])
})

function interrupted() {
  const id = "agt_" + "1".repeat(24)
  const marker = { kind: "stop", id: "stop_1", at: 1700000000000 }
  const pending = {
    ...managed,
    id,
    identity_revision: "a".repeat(64),
    lifecycle_operation: marker,
    lifecycle_recovery: {
      kind: marker.kind,
      operation_id: marker.id,
      at: marker.at,
      eligible: true,
      reason: "Inspect the original host.",
      revision: "b".repeat(64),
    },
  }
  const receipt = { agent_id: id, kind: "stop", operation_id: marker.id, status: "failed", recovered: true }
  return { pending, receipt }
}

test("TUI verifies an interrupted managed operation, typed decision and exact receipt even while paused", async (t) => {
  const { pending, receipt } = interrupted()
  const { model, press, requests, show, action } = keyboard(t, {
    capabilities: { coordination_stopped: true, project_epoch: "first", actions: {} },
    agents_list: { agents: [pending] },
    agent_recover: receipt,
  })
  await press("2")
  assert.match(show(), /stop_1/)
  assert.match(show(), /Inspect the original host/)
  assert.ok(
    !model.palette.some((a) =>
      ["agent_link", "permissions_list", "agent_restart", "agent_stop"].includes(a.command ?? ""),
    ),
  )
  await action("resolve interrupted")
  assert.match(show(), /Type recover/)
  assert.match(show(), /stop_1/)
  await press("@yes", "return")
  assert.equal(requests("agent_recover").length, 0)
  await model.key({ character: "recover", paste: true })
  await press("return")
  assert.equal(requests("agent_recover").length, 0)
  await press("@recover", "return")
  assert.deepEqual(requests("agent_recover"), [
    {
      agent_id: pending.id,
      expected_agent: pending.identity_revision,
      expected_operation: pending.lifecycle_recovery.revision,
      confirm: true,
      __workspace_epoch: "first",
    },
  ])
  assert.equal(model.modal, undefined)
  assert.equal(requests("agent_restart").length, 0)
  receipt.operation_id = "other"
  await action("resolve interrupted")
  await press("@recover", "return")
  assert.match(show(), /Recovery unconfirmed/i)
})

test("TUI hides managed recovery for missing or inconsistent operation proof and refuses retargeting", async (t) => {
  const { pending } = interrupted()
  const { model, press, action, requests } = keyboard(t, { agents_list: { agents: [pending] } })
  pending.lifecycle_recovery.eligible = false
  await press("2")
  const available = () => model.palette.some((a) => a.command === "agent_recover")
  assert.equal(available(), false)
  pending.lifecycle_recovery.eligible = true
  pending.lifecycle_operation.at++
  await model.refresh()
  assert.equal(available(), false)
  pending.lifecycle_recovery.at++
  await model.refresh()
  assert.equal(available(), true)
  await action("resolve interrupted")
  pending.lifecycle_recovery.revision = "c".repeat(64)
  await press("@recover", "return")
  assert.equal(requests("agent_recover").length, 0)
})

test("TUI actions respect unavailable capability states and integration stages", async (t) => {
  const { model, press, requests, show } = keyboard(t, {
    capabilities: {
      actions: { agent_create: { state: "not_configured" }, agent_stop: { state: "temporarily_unavailable" } },
      managed_runtimes: ["opencode"],
    },
    integrations_overview: {
      hosts: [
        {
          id: "test",
          name: "Fixture",
          status: "broken",
          onboarding: { application: "detected", connection: "unknown", round_trip: "unverified" },
          actions: { verify: false, repair: true },
          issues: ["Fix settings"],
        },
      ],
    },
  })
  await press("2")
  assert.ok(!model.palette.some((a) => a.command === "agent_create" || a.command === "agent_stop"))
  await press("7")
  assert.match(show(), /Runtime · unknown/)
  assert.match(show(), /Model round trip · unverified/)
  assert.deepEqual(
    model.palette.filter((a) => a.command === "integration_action").map((a) => a.title),
    ["Repair Fixture"],
  )
  await press("a", "@repair", "return", "escape")
  assert.equal(requests("integration_action").length, 0)
})

test("TUI requires a complete handoff preview and a dedicated operator confirmation", async (t) => {
  const detail = {
    from_owner: "agt_prior",
    to_owner: "agt_proposed",
    from_message_id: "msg_prior",
    message_id: "msg_proposed",
    handoff_request_id: "handoff_1",
    expected_revision: review.revision,
    restore_previous: { allowed: true, reason: "Original queued once." },
    confirm_queued: { allowed: false, reason: "Original queued once." },
  }
  const setup = (recovery: Fields) =>
    keyboard(t, {
      task_get: { task: review, transitions: [], handoff: false, recovery },
      capabilities: { coordination_stopped: true, actions: {} },
    })
  const { press, action, requests, show } = setup(detail)
  await press("4", "i", "tab")
  assert.match(show(), /Interrupted handoff/)
  assert.match(show(), /handoff_1/)
  await press("escape")
  await action("restore previous owner")
  assert.match(show(), /msg_prior/)
  assert.match(show(), /msg_proposed/)
  assert.match(show(), /Original queued once/)
  await press("escape")
  assert.equal(requests("task_recover").length, 0)
  await action("restore previous owner")
  await press("@yes", "return")
  assert.equal(requests("task_recover").length, 0)
  await press("@recover", "return")
  assert.deepEqual(requests("task_recover"), [
    {
      actor_id: "operator",
      task_id: review.task_id,
      handoff_request_id: "handoff_1",
      expected_revision: review.revision,
      decision: "restore_previous",
      confirm: true,
    },
  ])
  const replacement = setup({
    ...detail,
    restore_previous: { allowed: false, reason: "Replacement queued once." },
    confirm_queued: { allowed: true, reason: "Replacement queued once." },
  })
  await replacement.press("4")
  await replacement.action("confirm queued replacement")
  await replacement.press("@recover", "return")
  assert.equal(replacement.requests("task_recover")[0]?.decision, "confirm_queued")
  for (const extra of [
    { expected_revision: review.revision + 1 },
    { handoff_request_id: "sk-privateFixture" },
    { message_id: "[REDACTED]" },
    { message_id: detail.from_message_id },
    { restore_previous: { allowed: false, reason: "No receipt" } },
    { confirm_queued: detail.restore_previous },
    { to_owner: detail.from_owner },
    { restore_previous: { allowed: true, reason: "[REDACTED]" } },
  ]) {
    const blocked = setup({ ...detail, ...extra })
    await blocked.press("4")
    assert.equal(
      blocked.model.palette.some((a) => a.command === "task_recover"),
      false,
    )
    assert.doesNotMatch(blocked.show(), /privateFixture/)
  }
})

test("TUI warns before leaving the last review and can close with failure, findings and a recovery plan", async (t) => {
  const task = { ...review, review_rounds: 1, max_review_rounds: 1 }
  const { requests, show, press, action } = keyboard(t, {
    tasks_list: { tasks: [task] },
    task_get: {
      task,
      transitions: ["running", "verified_complete", "failed", "cancelled"],
      handoff: false,
      review_limit: "Final review round. No further review is possible after leaving this round.",
    },
  })
  await press("4")
  assert.match(show(), /Final review round/)
  await action("request changes")
  await press("@Independent", "tab", "@Rerun", "return")
  assert.match(show(), /Final review round/)
  assert.match(show(), /Type reject/)
  await press("@yes", "return", "escape")
  assert.equal(requests("task_transition").length, 0)
  await action("record final review failure")
  await press("@Independent", "tab", "@Last check failed", "tab", "@Prepare a follow-up", "^s")
  assert.match(show(), /Type reject/)
  await press("@reject", "return")
  assert.deepEqual(requests("task_transition"), [
    {
      task_id: task.task_id,
      expected_revision: task.revision,
      state: "failed",
      actor_id: "operator",
      blocker: "Prepare a follow-up",
      review: { outcome: "changes_requested", reviewer: "Independent", summary: "Last check failed" },
    },
  ])
})

test("TUI shows the protected queue and opens its interrupted assignment instead of offering dispatch", async (t) => {
  const reason = "Inspect the interrupted assignment before changing the queue."
  const { model, press, requests } = keyboard(t, {
    scheduler_status: {
      controller_active: true,
      enabled: true,
      paused: false,
      concurrency: 2,
      dispatch_hold: { task_id: review.task_id, reason },
    },
    tasks_list: {
      tasks: [{ ...review, execution_state: "ready", dispatch_state: "dispatching", delivery_state: "unknown" }],
    },
  })
  await press("5")
  assert.equal(model.rows[0]?.badge, "Review required")
  assert.ok(model.details.includes(reason))
  assert.ok(model.details.some((s) => s.includes("Review interrupted assignment " + review.task_id)))
  assert.equal(
    model.palette.some((a) => a.command === "task_schedule"),
    false,
  )
  await press("o")
  assert.equal(model.selection.view, "Tasks")
  assert.ok(requests("task_get").some((args) => args.task_id === review.task_id))
  assert.deepEqual(requests("task_schedule"), [])
})

test("TUI review forms carry the selected revision, keep changes separate from operator acceptance, and preserve handoff choices", async (t) => {
  const { model, press, requests, show, action } = keyboard(t)
  await press("4")
  assert.match(show(), /PASS · check · Examples/)
  assert.match(show(), /notes.md/)
  await action("request changes")
  await press("@Review engineer", "tab", "@Please fix examples", "return", "@yes", "return")
  assert.deepEqual(requests("task_transition"), [
    {
      task_id: review.task_id,
      expected_revision: 5,
      state: "running",
      actor_id: "operator",
      review: { outcome: "changes_requested", reviewer: "Review engineer", summary: "Please fix examples" },
    },
  ])
  await action("accept verified")
  await press("@Review engineer", "tab", "@Verified report", "return", "@yes", "return")
  assert.equal(requests("task_transition").length, 1)
  assert.equal(model.modal?.kind, "confirm")
  await press("@accept", "return")
  assert.deepEqual(requests("task_transition")[1], {
    task_id: review.task_id,
    expected_revision: 5,
    state: "verified_complete",
    actor_id: "operator",
    review: { outcome: "accepted", reviewer: "Review engineer", summary: "Verified report" },
  })
  await action("reassign task")
  await press("tab", "tab", "@Original agent offline", "^s", "@yes", "return")
  assert.deepEqual(requests("task_reassign"), [
    {
      agent_id: managed.id,
      channel: "dev",
      channel_id: channel.id,
      task_id: review.task_id,
      expected_revision: 5,
      reason: "Original agent offline",
      handoff_confirmed: false,
    },
  ])
})

test("TUI plans preserve dependencies, explicit scheduler consent and workflow stage order", async (t) => {
  const { model, press, requests, action } = keyboard(t)
  await press("4", "n", "tab", "@Verify", "tab", "^u", "@101", "^s")
  assert.match(model.notice, /0–100/)
  await press(
    "^u",
    "@89",
    "tab",
    "@Passing checks, Review",
    "tab",
    "@pre1, pre2",
    "tab",
    "@src/file",
    "^s",
    "@yes",
    "return",
  )
  assert.deepEqual(requests("task_plan"), [
    {
      channel: "dev",
      channel_id: channel.id,
      description: "Verify",
      priority: 89,
      acceptance_criteria: ["Passing checks", "Review"],
      dependencies: ["pre1", "pre2"],
      ownership: ["src/file"],
    },
  ])
  await press("5")
  assert.equal(
    model.palette.some((a) => a.command === "task_schedule"),
    false,
  )
  await press("e", "right", "^s", "escape")
  assert.equal(requests("scheduler_configure").length, 0)
  await press("n", "tab", "@Audit", "tab", "right", "right", "tab", "@Gather, Check, Record", "^s", "@yes", "return")
  assert.deepEqual(requests("workflow_create"), [
    {
      channel: "dev",
      channel_id: channel.id,
      description: "Audit",
      template: "audit",
      stages: ["Gather", "Check", "Record"],
    },
  ])
  await press("n", "tab", "@Bounded", "tab", "tab", "tab", "@Builder,,Reviewer,*", "^s")
  assert.match(model.notice, /one role per stage/)
  assert.equal(requests("workflow_create").length, 1)
  await press("^u", "@Builder,Reviewer,*,Tester", "^s", "@yes", "return")
  assert.deepEqual(requests("workflow_create")[1], {
    channel: "dev",
    channel_id: channel.id,
    description: "Bounded",
    template: "implement",
    stage_roles: ["Builder", "Reviewer", null, "Tester"],
  })
  await press(
    "n",
    "tab",
    "@Research",
    "tab",
    "right",
    "tab",
    "@Collect, Validate",
    "tab",
    "@Analyst, Reviewer",
    "^s",
    "@yes",
    "return",
  )
  assert.deepEqual(requests("workflow_create")[2], {
    channel: "dev",
    channel_id: channel.id,
    description: "Research",
    template: "research",
    stages: ["Collect", "Validate"],
    stage_roles: ["Analyst", "Reviewer"],
  })
  await action("configure scheduler")
  await press("right", "^s", "@yes", "return")
  assert.deepEqual(requests("scheduler_configure"), [
    { enabled: true, paused: false, concurrency: 2, fallback: false, expected_policy: "a".repeat(64) },
  ])
  assert.equal(requests("task_schedule").length, 0)
})

test("TUI shows origin and transport uncertainty and requires explicit risk acceptance to retry", async (t) => {
  const { model, press, requests, show, action } = keyboard(t, {
    delivery_resolve: { message_id: "msg2", delivery_status: "pending" },
    messages_list: {
      messages: [
        { message_id: "msg1", operator_origin: true, delivery_status: "delivered", content: "Hello" },
        {
          message_id: "msg2",
          sender_role: "Operator",
          attempts: 1,
          retry_blocker: null,
          delivery_recipient: "a".repeat(64),
          delivery_status: "uncertain",
          content: "Please wait",
          correlation_id: "correlation_1",
        },
      ],
    },
  })
  await press("3", "h")
  assert.match(show(), /UNTRUSTED PEER MESSAGE/)
  assert.match(show(), /correlation_1/)
  await action("retry uncertain")
  assert.match(show(), /duplicate work/)
  await press("@yes", "return")
  assert.equal(requests("delivery_resolve").length, 0)
  await press("@retry", "return")
  assert.deepEqual(requests("delivery_resolve"), [
    {
      channel: "dev",
      channel_id: "chn_dev",
      message_id: "msg2",
      expected_attempts: 1,
      decision: "retry",
      confirm: true,
    },
  ])
  await press("down")
  assert.match(show(), /Origin · local operator/)
  assert.equal(
    model.palette.some((a) => a.command === "delivery_resolve"),
    false,
  )
})

test("TUI keeps retired mail reconcilable and replies only to the exact reviewed endpoint", async (t) => {
  const { model, press, requests, show } = keyboard(t, {
    messages_list: {
      messages: [
        {
          message_id: "outbound",
          operator_origin: true,
          delivery_status: "delivered",
          sender_session_id: "operator",
          recipient_session_id: "member",
          reply_member_id: "member",
          content: "First",
        },
        {
          message_id: "retired",
          delivery_status: "uncertain",
          sender_session_id: "member",
          reply_member_id: null,
          retry_blocker: "Route retired",
          delivery_retired: true,
          attempts: 1,
          content: "Check host",
        },
      ],
    },
  })
  await press("3", "h")
  assert.match(show(), /Route retired/)
  assert.deepEqual(
    model.palette.filter((a) => a.command === "delivery_resolve").map((a) => a.title),
    ["Mark transport accepted", "Reject uncertain message"],
  )
  assert.equal(
    model.palette.some((a) => a.key === "y"),
    false,
  )
  await press("down", "y", "return", "@Follow up", "^s")
  assert.equal(requests("message_send").length, 0)
  await press("@yes", "return")
  assert.deepEqual(requests("message_send"), [
    { channel: "dev", channel_id: "chn_dev", to: "member", reply_to: "outbound", content: "Follow up" },
  ])
})

test("TUI redacts known credential formats and hostile sequences in rows, log details and forms", async (t) => {
  const bad = [
    "\x1b[31mRed\x1b[0m\x1b]52;c;QUJD\x07\u009b\u202e",
    "Bearer bearer-data",
    'owner_confirm_token="not public"',
    '{"api_key":"do not print"}',
    'password="incomplete secret',
    "https://user:pass@local.example:80/api?access_token=fixture-token",
    "sk-test_01234567",
    "github_pat_fixture",
    "ghp_fixture000",
    "eyJx.y.z",
    "cookie: private",
    "-----BEGIN PRIVATE KEY-----fixture-key",
  ]
  const forbidden =
    /[\x00-\x1f\x7f-\x9f\u202e]|QUJD|bearer-data|not public|do not print|incomplete secret|user:pass|fixture|test_01234567|eyJx|private/i
  for (const message of bad) assert.doesNotMatch(clean(message), forbidden)
  const events = bad.map((message, i) => ({ at: i + 1, seq: i, message, level: "info", kind: "runtime" }))
  const { model, press, show, requests } = keyboard(t, {
    events_list: { events },
    messages_list: { messages: events.map((e) => ({ message_id: String(e.seq), content: e.message })) },
  })
  for (const view of [["8"], ["3", "h"]]) {
    await press(...view)
    for (let n = 0; n < bad.length; n++) {
      assert.doesNotMatch(show().replaceAll("\n", ""), forbidden)
      await press("down")
    }
  }
  await press("b", "@token=fixture", "return")
  assert.match(model.notice, /credentials/)
  assert.equal(requests("message_send").length, 0)
})

test("TUI filters live events by severity, component and agent, scrolls details and supports narrow search", async (t) => {
  const { model, press, show } = keyboard(t, {
    diagnostic_export: {
      events: [
        {
          at: 123,
          level: "warn",
          component: "transport",
          agent_id: "agent1",
          message: "Link down",
          correlation_id: "cor123",
        },
        { at: 124, level: "info", component: "transport", agent_id: "agent1", message: "Waiting" },
        { at: 125, level: "warn", component: "runtime", agent_id: "agent2", message: "Retry" },
      ],
    },
  })
  await press("8", "f", "right", "right", "right", "tab", "@transport", "tab", "@agent1", "return")
  assert.equal(model.rows.length, 1)
  assert.equal(model.row?.title, "Link down")
  await press("escape", "/", "@cor123", "return", "return", "end")
  assert.match(show(41, 10), /cor123/)
  assert.ok(model.scroll > 0)
  await press("left", "escape", "end")
  assert.equal(model.index, 2)
  await press("home")
  assert.equal(model.index, 0)
})

test("TUI edits Unicode text by grapheme and keeps the cursor visible at small widths", async (t) => {
  const { model, press, requests, show } = keyboard(t)
  await press("3", "m", "tab", "@Hi 👩‍💻there", "home", "right", "right", "right", "delete", "@team, ")
  assert.match(show(52, 14), /team, ▏there/)
  await press("end", "@!🍇", "backspace", "^s", "@yes", "return")
  assert.equal(model.error, false, model.notice)
  assert.deepEqual(requests("message_send"), [
    { channel: "dev", channel_id: "chn_dev", to: "member", content: "Hi team, there!" },
  ])
})

test("TUI refuses unsupported commands and skips uncertain and running handoffs", async (t) => {
  const { model, press } = keyboard(t, {
    tasks_list: {
      tasks: [
        { ...review, task_id: "task_a", delivery_state: "uncertain" },
        { ...review, task_id: "task_b", execution_state: "running" },
        { ...review, task_id: "task_c", dispatch_state: "dispatching" },
      ],
    },
  })
  await press("4")
  for (let i = 0; i < 3; i++) {
    assert.ok(!model.palette.some((a) => a.command === "task_reassign"))
    await press("down")
  }
  assert.ok(!model.palette.some((a) => a.command === "task_transition"))
  model.data.capabilities = { actions: {} }
  assert.ok(!model.palette.some((a) => a.command))
})

test("TUI fits Unicode grapheme clusters, wraps long data, and bounds output", () => {
  const text = "e\u0301👩‍💻世界"
  assert.equal(width(text), 7)
  assert.equal(fit(text, 4), "e\u0301👩‍💻…")
  assert.equal(wrap([text], 3).join(""), text)
  assert.ok(wrap([" a界"], 2).every((line) => width(line) <= 2))
  assert.deepEqual(wrap(["word wrap"], 7), ["word ", "wrap"])
  const bounded = wrap(["A".repeat(20000)], 38, 8)
  assert.equal(bounded.length, 9)
  assert.match(bounded.at(-1)!, /limit/)
})

test("host approval is limited to an inspected, complete, unchanged request", async (t) => {
  const request = { type: "commandExecution", command: "example read notes", scope: "once", cwd: "." }
  const { press, requests, show, action, model } = keyboard(t, {
    permissions_list: { pending: [{ permission_id: "request-A", request }] },
  })
  await press("2")
  await action("inspect host permission")
  await press("escape")
  await action("answer host permission")
  await press("tab", "right", "^s")
  assert.match(show(), /example read notes/)
  request.command = "example read different"
  await press("@authorize", "return")
  assert.equal(requests("permission_respond").length, 0)
  assert.match(model.notice, /changed|expired/)
  request.command = "example --token=fixtureHiddenValue"
  await action("inspect host permission")
  assert.doesNotMatch(show(), /fixtureHiddenValue/)
  assert.match(show(), /Cannot approve/)
  await press("escape")
  assert.deepEqual(model.palette.find((a) => a.command === "permission_respond")?.fields?.[1]?.options, ["deny"])
  request.command = "example read notes"
  await action("inspect host permission")
  await press("escape")
  await action("answer host permission")
  await press("tab", "right", "^s", "@authorize", "return")
  assert.deepEqual(requests("permission_respond"), [
    { agent_id: managed.id, permission_id: "request-A", response: "allow" },
  ])
})

test("Git inspection names the checkout for every review item and labels uncertain ownership", async (t) => {
  const tree = ".opencomms/agents/agt_test/worktree"
  const sample = {
    branch: "feature",
    head: "a".repeat(40),
    task_state_available: true,
    partial: true,
    unresolved_commit_references: 2,
    worktrees: [
      { path: ".", branch: "feature", changed: 1 },
      { path: tree, agent_id: "agt_test", branch: null, head: "b".repeat(40), changed: 1 },
    ],
    changed: [
      {
        path: "src/one.ts",
        worktree: tree,
        status: ".M",
        unstaged: { added: 3, deleted: 1 },
        task_ids: ["task-a"],
        uncertain_task_ids: ["task-a"],
        owners: [],
      },
    ],
    conflicts: [{ path: "src/one.ts", worktrees: [".", tree], reasons: ["worktree_overlap"] }],
    patches: [
      {
        worktree: tree,
        scope: "unstaged",
        sha256: "c".repeat(64),
        files: ["src/one.ts"],
        hunks: [{ file_index: 0, old_start: 1, old_lines: 1, new_start: 3, new_lines: 3 }],
      },
    ],
    commits: [
      {
        worktree: tree,
        commit: "d".repeat(40),
        task_ids: ["task-b"],
        files: [{ path: "src/two.ts", added: 1, deleted: 0 }],
      },
    ],
  }
  const { model, press, action, requests } = keyboard(t, { workspace_changes: sample })
  await press("6")
  await action("inspect workspace changes")
  assert.equal(requests("workspace_changes").length, 1)
  assert.ok(model.modal?.kind === "info")
  const detail = model.modal.lines.join("\n")
  assert.match(detail, /Unresolved commit references · 2/)
  assert.match(detail, /Project, agt_test/)
  assert.match(detail, /Owner pending · task-a/)
  assert.doesNotMatch(detail, /Confirmed owners/)
  assert.match(detail, /agt_test · staged — · unstaged \+3 −1/)
  assert.match(detail, /agt_test · unstaged/)
  assert.match(detail, /src\/one.ts · −1,1 \+3,3/)
  assert.ok(detail.includes("agt_test · " + "d".repeat(40)))
  assert.match(detail, /src\/two.ts · \+1 −0/)
})

test("a partial workspace with missing task state does not present unowned files or resolved commits", async (t) => {
  const { model, press, action } = keyboard(t, {
    workspace_changes: {
      task_state_available: false,
      partial: true,
      unresolved_commit_references: 0,
      changed: [{ path: "unverified.txt", status: "??", worktree: "." }],
    },
  })
  await press("6")
  await action("inspect workspace changes")
  assert.ok(model.modal?.kind === "info")
  const lines = model.modal.lines.join("\n")
  assert.match(lines, /Ownership unknown/)
  assert.match(lines, /Unresolved commit references · unknown/)
  assert.doesNotMatch(lines, /Unresolved commit references · 0/)
})

test("TUI separates saved status from current dispatch availability and only offers matching plan overrides", async (t) => {
  const identity_revision = "a".repeat(64)
  const entry = { task_id: review.task_id, revision: review.revision, manual_agents: [managed.id], eligible_agents: [] }
  const worker = { agent_id: managed.id, identity_revision: "b".repeat(64), availability: "idle" }
  const policy = {
    enabled: true,
    controller_active: true,
    paused: false,
    emergency_stopped: false,
    workers: [worker],
    ready: [],
    blocked: [entry],
  }
  const { model, press, show, action, requests } = keyboard(t, {
    scheduler_status: policy,
    agents_list: { agents: [{ ...managed, identity_revision }] },
    tasks_list: {
      tasks: [
        {
          ...review,
          owner: null,
          agent_id: null,
          execution_state: "ready",
          dispatch_state: "planned",
          dependencies: [],
        },
      ],
    },
  })
  const dispatch = () => model.palette.find((a) => a.command === "task_schedule")
  await press("2")
  assert.match(show(), /Recorded status · idle/)
  assert.match(show(), /Dispatch availability · unknown/)
  assert.doesNotMatch(model.rows[0]!.badge, /^idle$/i)
  await press("4")
  assert.ok(!dispatch(), "different worker revision")
  worker.identity_revision = identity_revision
  worker.availability = "busy"
  await model.refresh()
  assert.ok(!dispatch(), "busy")
  worker.availability = "idle"
  entry.revision++
  await model.refresh()
  assert.ok(!dispatch(), "different task revision")
  entry.revision--
  policy.controller_active = false
  await press("5")
  assert.ok(!dispatch(), "no worker controller")
  assert.match(show(), /Controller active · no/)
  assert.equal(model.rows[0]!.badge, "Controller unavailable")
  await press("1")
  assert.equal(model.rows.find((r) => r.id === "agents")!.badge, "Dispatch unknown")
  policy.controller_active = true
  await model.refresh()
  assert.equal(model.rows.find((r) => r.id === "agents")!.badge, "1 idle for dispatch")
  policy.emergency_stopped = true
  await press("5")
  assert.equal(model.rows[0]!.badge, "Emergency stop")
  assert.ok(!dispatch())
  policy.emergency_stopped = false
  await press("2")
  assert.match(show(), /Dispatch availability · idle/)
  await press("4")
  assert.ok(dispatch(), "explicit override of a plan with a compatible idle worker")
  await action("dispatch plan")
  await press("^s", "@yes", "return")
  assert.deepEqual(requests("task_schedule"), [
    {
      task_id: review.task_id,
      expected_revision: review.revision,
      agent_id: managed.id,
      expected_agent: identity_revision,
    },
  ])
})
