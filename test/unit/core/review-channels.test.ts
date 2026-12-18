/** Independent channel review. Only disposable stores and synthetic host identities. */
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test, type TestContext } from "node:test"
import { runInNewContext } from "node:vm"
import { ArchiveStore } from "../../../src/core/archive.js"
import {
  deleteSession,
  disconnectChannel,
  drainQueue,
  handoverRecipient,
  joinChannel,
  kickChannel,
  markDeliveryUncertain,
  pauseChannel,
  removeMemberAsOperator,
  resolveUncertainDelivery,
  resumeChannel,
  setSessionPausedAsOperator,
  updateRole,
  sendMessage,
} from "../../../src/core/engine.js"
import { StateStore } from "../../../src/core/store.js"
import type { MessageEnvelope } from "../../../src/core/types.js"
import { CHANNELS } from "../../../src/gui/client/channels.js"
import { DIALOGS } from "../../../src/gui/client/dialogs.js"
import { REQUESTS } from "../../../src/gui/client/requests.js"
import { matchesQueueReceipt } from "../../../src/gui/message-receipt.js"
import { cleanDisplayLine } from "../../../src/core/display.js"
import { TIMELINE } from "../../../src/gui/client/timeline.js"
import { resolveAction } from "../../../src/gui/contracts.js"
import { startGuiServer, type GuiServerHandle } from "../../../src/gui/server.js"
import type { ApiResult } from "../../../src/orchestrator/api.js"
import { dispatchBridgeCommand } from "../../../src/orchestrator/bridge.js"
import { channelOperations, rosterRevision, setCoordination } from "../../../src/orchestrator/channels.js"
import { OrchestratorStore } from "../../../src/orchestrator/state.js"

type Page = {
  messages: (MessageEnvelope & { reply_member_id?: string | null; retry_blocker?: string | null })[]
  channel_id: string
  total: number
  next_before_id: string | null
  untrusted_notice: string
}
function data<T = unknown>(result: ApiResult): T {
  assert.equal(result.ok, true, result.message)
  return result.data as T
}
async function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "oc-channel-review-"))
  const dir = join(root, "project")
  mkdirSync(dir)
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const store = new StateStore(dir)
  const archives = new ArchiveStore(dir)
  const orchestrator = new OrchestratorStore(dir, store)
  const ops = channelOperations(store, archives, orchestrator)
  const channel = "work"
  data(await ops.sessionCreate({ name: channel }))
  const state = store.load()
  for (const [session_id, role] of [
    ["first", "Lead"],
    ["second", "Reviewer"],
  ] as const) {
    data(
      joinChannel(state, {
        channel,
        project_id: "gui-local-project",
        worktree: dir,
        session_id,
        role,
        role_prompt: "Fixture review.",
        host: "codex",
        surface: "mcp",
        delivery_mode: "pull",
        host_session_id: "native-" + session_id,
      }),
    )
  }
  store.save(state)
  const guard = () => {
    const current = store.load().channels[channel]!
    return { channel, channel_id: current.id, expected_roster: rosterRevision(current), expected_lifecycle: "active" }
  }
  const original = guard()
  const history = (args = {}) => data<Page>(ops.messagesList({ channel, channel_id: original.channel_id, ...args }))
  return { root, dir, store, archives, orchestrator, ops, channel, guard, original, history }
}

test("pagination retains both broadcast copies and respects the byte budget and exact cursor", async (t) => {
  const { ops, original, history } = await fixture(t)
  const content = "review batch " + "調査".repeat(49_950)
  const broadcast = { ...original, broadcast: true, expected_recipients: ["first", "second"] }
  assert.equal((await ops.messageSend({ ...broadcast, content, expected_recipients: ["first"] })).ok, false)
  assert.equal((await ops.messageSend({ ...broadcast, content, to: "second" })).ok, false)
  for (const index of [1, 2]) data(await ops.messageSend({ ...broadcast, content: content + index }))
  const latest = history()
  assert.equal(latest.total, 4)
  assert.equal(latest.messages.length, 2)
  assert.equal(latest.messages[0]!.timestamp, latest.messages[1]!.timestamp)
  assert.equal(latest.next_before_id, latest.messages[0]!.message_id)
  assert.ok(Buffer.byteLength(JSON.stringify(latest.messages)) < 750_000)
  const ids: string[] = []
  let before_id: string | null = null
  do {
    const page = history({ limit: 1, before_id: before_id ?? undefined })
    assert.equal(page.messages.length, 1)
    ids.push(page.messages[0]!.message_id)
    before_id = page.next_before_id
  } while (before_id && ids.length < 5)
  assert.equal(ids.length, 4)
  assert.equal(new Set(ids).size, 4)
  assert.equal(history({ search: latest.messages[0]!.correlation_id }).total, 2)
  assert.equal(history({ search: "REVIEW BATCH" }).total, 4)
  assert.equal(ops.messagesList({ ...original, before_id: "missing" }).ok, false)
  assert.equal(ops.messagesList({ ...original, before_id: ids[0], before: Date.now() }).ok, false)
})

/** Run the actual client functions in isolation. Only the controls they bind
 * and transport results are supplied here. Layout is covered by Playwright. */
function client(f: Awaited<ReturnType<typeof fixture>>, receipt: "matching" | "absent" | "mismatched" = "matching") {
  const controls = () => ({
    compose: {
      elements: [],
      hidden: false,
      dataset: { channel: f.original.channel_id, roster: f.guard().expected_roster, reply: "" },
      isConnected: true,
      toggleAttribute() {},
      removeAttribute() {},
      reset() {
        nodes.messageBody.value = nodes.messageTarget.value = ""
      },
      oninput() {},
      onsubmit(_event: { preventDefault(): void }): Promise<void> {
        throw new Error("Composer not bound")
      },
    },
    messageTarget: { value: "", onchange() {} },
    messageBody: { value: "", focus() {} },
    sendMessage: { lastChild: { textContent: "" } },
    sendError: { textContent: "" },
    historyRows: { innerHTML: "" },
    messageScroll: { isConnected: true },
    messageQuery: {},
    messageSearch: {},
    historyCount: {},
    historyPages: {},
    clearReply: {},
    replyState: { replaceChildren() {} },
    messageReceipt: { dataset: { channel: f.original.channel_id }, hidden: true },
    sendState: { textContent: "" },
    sendReload: { hidden: true },
    sendReview: { hidden: true },
  })
  let nodes = controls()
  let release!: (result: ApiResult) => void
  const response = new Promise<ApiResult>((resolve) => {
    release = resolve
  })
  const requests: Record<string, unknown>[] = []
  const handlers = new Map<string, (element: { dataset: Record<string, string> }) => void>()
  const hooks = runInNewContext(
    [
      REQUESTS,
      CHANNELS,
      TIMELINE,
      "({ wireTimeline, reset: () => { ++projectEpoch; projectResets.forEach(fn => fn()) } })",
    ].join("\n"),
    {
      document: { querySelector: (selector: string) => nodes[selector.slice(1) as keyof typeof nodes] },
      window: {},
      qAll: () => [],
      refreshCurrent: async () => {},
      matchesQueueReceipt,
      cleanDisplayLine,
      URLSearchParams,
      crypto: { randomUUID: () => "fixture" },
      icon: () => "",
      notice: () => "",
      words: String,
      ago: String,
      stamp: String,
      plural: String,
      refreshQueued: false,
      toast() {},
      bindAll: (selector: string, fn: (element: { dataset: Record<string, string> }) => void) =>
        handlers.set(selector, fn),
      consoleLink: {
        checkTarget() {},
        async request(path: string, opts: { method?: string; body?: string; headers?: Record<string, string> }) {
          const route = resolveAction(path, opts.method || "GET", JSON.parse(opts.body ?? "{}"))
          assert.ok(route)
          if (opts.method === "POST") {
            assert.equal(route.command, "message_send")
            requests.push(route.args)
            const id = opts.headers?.["X-OpenComms-Operation-Id"]
            assert.ok(id)
            assert.equal(id, route.args.request_id)
            return {
              ok: true,
              headers: { get: (key: string) => (key === "X-OpenComms-Request-Id" && receipt !== "absent" ? id : null) },
              json: async () => ({ ...(await response), request_id: receipt === "mismatched" ? "wrong" : id }),
            }
          }
          assert.equal(route.command, "messages_list")
          const result = f.ops.messagesList(route.args)
          return { ok: result.ok, json: () => result }
        },
      },
    },
    { timeout: 1000 },
  ) as { wireTimeline(d: object, saved: boolean, token: number, same: boolean): Promise<void>; reset(): void }
  const attach = async () => {
    nodes.compose.isConnected = nodes.messageScroll.isConnected = false
    nodes = controls()
    const current = f.store.load().channels.work!
    await hooks.wireTimeline(
      { ...current, roster_revision: rosterRevision(current), agents: current.members },
      false,
      0,
      false,
    )
    return nodes
  }
  return {
    attach,
    requests,
    reset: hooks.reset,
    release,
    reply: () => handlers.get("[data-reply]")!({ dataset: { reply: "0" } }),
  }
}

test("provenance uses envelope origin, retains untrusted labels and clears reply on retarget or roster change", async (t) => {
  const f = await fixture(t)
  const state = f.store.load()
  state.channels.work!.members[0]!.role = "Operator"
  const peer = { channel: f.channel, to: "second", content: "<b>peer</b>" }
  assert.equal(sendMessage(state, { ...peer, type: "system" }, "first").ok, false)
  data(sendMessage(state, peer, "first"))
  f.store.save(state)
  data(await f.ops.messageSend({ ...f.guard(), to: "second", content: "local" }))
  const page = f.history()
  assert.match(page.untrusted_notice, /untrusted/i)
  assert.equal(page.messages[0]!.operator_origin, undefined)
  assert.equal(page.messages[1]!.operator_origin, true)
  const ui = client(f)
  const form = await ui.attach()
  assert.match(form.historyRows.innerHTML, /Untrusted peer/)
  assert.match(form.historyRows.innerHTML, /Local operator/)
  assert.match(form.historyRows.innerHTML, /&lt;b&gt;peer&lt;\/b&gt;/)
  assert.ok(!form.historyRows.innerHTML.includes(peer.content))
  ui.reply()
  assert.equal(form.messageTarget.value, "member:first")
  assert.equal(form.compose.dataset.reply, page.messages[0]!.message_id)
  form.messageTarget.value = "broadcast"
  form.messageTarget.onchange()
  assert.equal(form.compose.dataset.reply, "")
  ui.reply()
  form.messageBody.value = "private draft"
  form.compose.oninput()
  const updated = f.store.load()
  updated.channels.work!.members[0]!.host_session_id = "new-native"
  f.store.save(updated)
  const refreshed = await ui.attach()
  assert.equal(refreshed.messageBody.value, "private draft")
  assert.equal(refreshed.messageTarget.value, "")
  assert.equal(refreshed.compose.dataset.reply, "")
  assert.match(refreshed.sendError.textContent, /roster changed/i)
  ui.reset()
  assert.equal((await ui.attach()).messageBody.value, "")
  assert.equal(ui.requests.length, 0)
})

for (const outcome of [
  "accepted",
  "failed",
  "new draft",
  "new project",
  "absent",
  "mismatched",
  "edited back",
] as const) {
  test("navigating during send handles the delayed response for " + outcome, async (t) => {
    const f = await fixture(t)
    const ui = client(f, outcome === "absent" || outcome === "mismatched" ? outcome : "matching")
    const form = await ui.attach()
    form.messageTarget.value = "member:first"
    form.messageBody.value = "initial draft"
    form.compose.oninput()
    const sending = form.compose.onsubmit({ preventDefault() {} })
    assert.equal(ui.requests.length, 1)
    assert.equal(ui.requests[0]!.channel_id, f.original.channel_id)
    assert.equal(ui.requests[0]!.channel, f.channel)
    assert.equal(ui.requests[0]!.expected_roster, f.original.expected_roster)
    assert.equal(ui.requests[0]!.to, "first")
    if (outcome === "new project") ui.reset()
    const reopened = await ui.attach()
    if (outcome === "new draft" || outcome === "new project") {
      reopened.messageTarget.value = "member:first"
      reopened.messageBody.value = outcome === "new draft" ? "replacement" : "initial draft"
      reopened.compose.oninput()
    }
    if (outcome === "edited back") {
      reopened.messageBody.value = "initial draft plus a change"
      reopened.compose.oninput()
      reopened.messageBody.value = "initial draft"
      reopened.compose.oninput()
    }
    if (outcome !== "new project") {
      assert.equal(reopened.compose.hidden, true)
      await reopened.compose.onsubmit({ preventDefault() {} })
      assert.equal(ui.requests.length, 1)
    }
    const data =
      outcome === "failed"
        ? { queued: false }
        : {
            message_ids: ["ocm_" + "a".repeat(32)],
            correlation_id: "cor_" + "b".repeat(32),
            recipients: ["first"],
            delivery_status: "pending",
          }
    ui.release({ ok: outcome !== "failed", message: "fixture response", data })
    await sending
    const unknown = outcome === "absent" || outcome === "mismatched"
    // Unverifiable responses now lock the channel instead of putting the
    // submitted body back into an actionable form.
    if (unknown) {
      assert.equal(reopened.compose.hidden, true)
      assert.match(reopened.sendState.textContent, /outcome unknown/i)
      assert.equal(reopened.messageTarget.value, "")
    } else assert.equal(reopened.compose.hidden, false)
    const expected = outcome === "accepted" || unknown ? "" : outcome === "new draft" ? "replacement" : "initial draft"
    assert.equal(reopened.messageBody.value, expected)
    assert.equal((await ui.attach()).messageBody.value, expected)
    assert.equal(ui.requests.length, 1)
  })
}

for (const change of ["endpoint", "role"] as const) {
  test("a reviewed roster rejects stale " + change + " on send, broadcast and member changes", async (t) => {
    const { store, ops, original, guard, history } = await fixture(t)
    const state = store.load()
    const first = state.channels.work!.members[0]!
    if (change === "endpoint") first.host_session_id = "new-session"
    else first.role = "Maintainer"
    store.save(state)
    const current = guard()
    assert.notEqual(current.expected_roster, original.expected_roster)
    assert.equal((await ops.messageSend({ ...original, to: "first", content: "direct" })).ok, false)
    assert.equal(
      (
        await ops.messageSend({
          ...original,
          broadcast: true,
          expected_recipients: ["first", "second"],
          content: "all",
        })
      ).ok,
      false,
    )
    assert.equal((await ops.memberRole({ ...original, member_id: "first", role: "Editor" })).ok, false)
    assert.equal((await ops.memberRemove({ ...original, target_session_id: "first", confirm: true })).ok, false)
    assert.equal((await ops.sessionSave(original)).ok, false)
    assert.equal((await ops.sessionDelete({ ...original, confirm: true })).ok, false)
    assert.equal(history().total, 0)
    assert.deepEqual(guard(), current)
    data(await ops.messageSend({ ...current, to: "first", content: "reviewed" }))
    assert.deepEqual(guard(), current, "ordinary message traffic leaves the approved roster intact")
  })
}

test("operator dialogs send the reviewed lifecycle and target the exact archive even after name reuse", async (t) => {
  const {
    original: { channel, channel_id: id, expected_roster: roster },
  } = await fixture(t)
  let confirm!: (form: Map<string, string>) => Promise<void>
  const actions: ReturnType<typeof resolveAction>[] = []
  const dialogs = runInNewContext(
    DIALOGS +
      "\nmodal = show; formError = () => {}; ({ openSaveModal, openResumeModal, openDeleteModal, openRemoveModal })",
    {
      esc: String,
      show(_title: string, _markup: string, _label: string, fn: typeof confirm) {
        confirm = fn
      },
      async api(path: string, opts: { method: string; body: string }) {
        actions.push(resolveAction(path, opts.method, JSON.parse(opts.body)))
        return { ok: false, message: "transport inspected" }
      },
    },
    { timeout: 1000 },
  ) as Record<"openSaveModal" | "openResumeModal" | "openDeleteModal" | "openRemoveModal", (...args: unknown[]) => void>
  dialogs.openSaveModal(channel, id, roster)
  await confirm(new Map())
  dialogs.openRemoveModal(channel, "first", "Lead", id, roster)
  await confirm(new Map())
  dialogs.openDeleteModal(channel, false, id, roster)
  await confirm(new Map())
  dialogs.openResumeModal(channel, "Archive", id)
  await confirm(new Map([["new_name", "restored"]]))
  dialogs.openDeleteModal(channel, true, id)
  await confirm(new Map())
  const active = { name: channel, channel_id: id, expected_roster: roster, expected_lifecycle: "active" }
  const saved = { name: id, channel_id: id, expected_lifecycle: "saved" }
  assert.deepEqual(actions, [
    { command: "session_save", args: { ...active, summary: "" } },
    { command: "member_remove", args: { ...active, target_session_id: "first", confirm: true } },
    { command: "session_delete", args: { ...active, confirm: true } },
    { command: "session_resume", args: { ...saved, new_name: "restored" } },
    { command: "session_delete", args: { ...saved, confirm: true } },
  ])
})

test("saving, name reuse and resumption preserve the selected archive identity", async (t) => {
  const { store, ops, channel, original, guard, history } = await fixture(t)
  data(await ops.messageSend({ ...original, to: "first", content: "original" }))
  data(await ops.sessionSave(original))
  data(await ops.sessionCreate({ name: channel }))
  const current = guard()
  assert.notEqual(current.channel_id, original.channel_id)
  assert.equal((await ops.sessionDelete({ ...original, confirm: true })).ok, false)
  assert.equal(ops.messagesList(original).ok, false)
  const archived = history({ channel: original.channel_id }).messages[0]!
  assert.equal(archived.content, "original")
  assert.equal(archived.reply_member_id, null)
  assert.equal((await ops.sessionResume({ ...current, new_name: "unreviewed" })).ok, false)
  assert.equal(store.load().channels.unreviewed, undefined)
  data(
    await ops.sessionResume({
      channel: original.channel_id,
      channel_id: original.channel_id,
      expected_lifecycle: "saved",
      new_name: "restored",
    }),
  )
  const state = store.load()
  assert.equal(state.channels.work!.id, current.channel_id)
  assert.equal(state.channels.restored!.parent_channel_id, original.channel_id)
  assert.deepEqual(state.channels.restored!.members, [])
})

test("operator replies stay bound to the reviewed peer endpoint even when its member ID is reused", async (t) => {
  const { store, ops, channel, guard, history } = await fixture(t)
  const state = store.load()
  data(sendMessage(state, { channel, to: "second", content: "review me" }, "first"))
  store.save(state)
  const original = history().messages[0]!
  assert.equal(original.reply_member_id, "first")
  assert.equal(original.sender_endpoint, handoverRecipient(state.channels.work!.members[0]!))
  data(await ops.messageSend({ ...guard(), to: "first", reply_to: original.message_id, content: "accepted" }))
  assert.equal(history().messages[1]!.correlation_id, original.correlation_id)
  const next = store.load()
  next.channels.work!.members[0]!.host_session_id = "different-session"
  store.save(next)
  const stale = await ops.messageSend({ ...guard(), to: "first", reply_to: original.message_id, content: "follow-up" })
  assert.equal(stale.ok, false, "a fresh roster cannot transfer a historical reply to a replacement session")
  assert.equal(history().total, 2)
  assert.deepEqual(
    history().messages.map((m) => m.reply_member_id),
    [null, null],
  )
})

test("the timeline resolves only the current join for an unbound operator follow-up and honors the hop limit", async (t) => {
  const { store, ops, guard, history } = await fixture(t)
  const state = store.load()
  state.channels.work!.members[0]!.host_session_id = null
  state.channels.work!.max_hops = 1
  store.save(state)
  data(await ops.messageSend({ ...guard(), to: "first", content: "before first pull" }))
  const first = history().messages[0]!
  assert.equal(first.delivery_recipient, undefined)
  assert.equal(first.reply_member_id, "first")
  data(await ops.messageSend({ ...guard(), to: "first", content: "follow-up", reply_to: first.message_id }))
  assert.equal(history().messages[1]!.reply_member_id, null)
  const bound = store.load()
  bound.channels.work!.members[0]!.host_session_id = "new-binding"
  store.save(bound)
  assert.equal(history().messages[0]!.reply_member_id, null)
  assert.equal(
    (await ops.messageSend({ ...guard(), to: "first", content: "verify new endpoint", reply_to: first.message_id })).ok,
    false,
  )
})

for (const condition of ["unchanged", "replaced", "stale", "role", "missing", "limit", "retired"] as const) {
  test("uncertain timeline mirrors retry eligibility without writing hints for " + condition, async (t) => {
    const { store, ops, guard, history } = await fixture(t)
    data(await ops.messageSend({ ...guard(), to: "first", content: "check original handover" }))
    const state = store.load()
    const [message] = drainQueue(state, "first")
    assert.ok(message)
    markDeliveryUncertain(state, "first", [message.message_id], "interrupted")
    const member = state.channels.work!.members[0]!
    if (condition === "replaced") member.host_session_id = "next-session"
    if (condition === "stale") {
      member.stale = true
      member.stale_at = Date.now()
    }
    if (condition === "role") member.role = "Coordinator"
    if (condition === "missing") delete message.delivery_recipient
    if (condition === "limit") message.attempts = 5
    if (condition === "retired") message.delivery_retired = true
    store.save(state)
    const listed = history().messages[0]!
    const allowed = condition === "unchanged"
    assert.equal(listed.reply_member_id, ["unchanged", "role", "limit"].includes(condition) ? "first" : null)
    if (allowed) assert.equal(listed.retry_blocker, null)
    else assert.ok(listed.retry_blocker)
    const decision = { ...guard(), message_id: listed.message_id, expected_attempts: listed.attempts, confirm: true }
    const result = await ops.deliveryResolve({ ...decision, decision: "retry" })
    assert.equal(result.ok, allowed)
    if (!allowed) {
      assert.equal(result.message, listed.retry_blocker)
      data(await ops.deliveryResolve({ ...decision, decision: "reject" }))
    }
    const persisted = store.load().messages[listed.message_id]!
    assert.equal("reply_member_id" in persisted, false)
    assert.equal("retry_blocker" in persisted, false)
    assert.equal(persisted.delivery_status, allowed ? "pending" : "rejected")
  })
}

for (const stop of ["project", "engine", "managed", "channel", "runtime", "allowance"] as const) {
  test("a reviewed retry cannot queue new work after a change to " + stop, async (t) => {
    const { store, ops, orchestrator, original, history } = await fixture(t)
    data(await ops.messageSend({ ...original, to: "first", content: "Inspect original handover" }))
    const s = store.load()
    const [m] = drainQueue(s, "first")
    assert.ok(m)
    markDeliveryUncertain(s, "first", [m.message_id], "Host outcome unknown")
    store.save(s)
    const proof = { confirm: true, message_id: m.message_id, expected_attempts: m.attempts, decision: "retry" as const }
    assert.equal(history().messages[0]!.retry_blocker, null)
    if (stop === "project") data(await setCoordination(store, orchestrator, false))
    else if (stop === "managed") {
      const journal = orchestrator.load()
      journal.coordination = { stopped: true, emergency_paused_channels: [] }
      orchestrator.save(journal)
    } else {
      await store.update((state) => {
        const channel = state.channels.work!
        if (stop === "engine") state.coordination_stopped = true
        if (stop === "channel") channel.paused = true
        if (stop === "runtime") {
          channel.created_at = Date.now() - 90_000
          channel.budgets.max_runtime_ms = 60_000
        }
        if (stop === "allowance") channel.budgets.max_delivered_messages = channel.delivered_total
      })
    }
    const timeline = history().messages[0]!
    const overview = data<Page>(ops.messagesList({ channel: "@unresolved" })).messages[0]!
    const refused = await ops.deliveryResolve({ ...original, ...proof })
    assert.equal(refused.ok, false, "a stale live review cannot authorise delayed execution")
    assert.match(refused.message, /stopped|resume|pause|budget/i)
    assert.equal(refused.message, timeline.retry_blocker)
    assert.equal(overview.retry_blocker, timeline.retry_blocker)
    assert.equal((await ops.deliveryResolve(proof)).ok, false, "an unscoped operator decision is also guarded")
    const after = store.load()
    assert.equal(after.messages[m.message_id]!.delivery_status, "uncertain")
    assert.equal(after.queues.first?.includes(m.message_id) ?? false, false)
    if (stop !== "managed") assert.equal(resolveUncertainDelivery(after, proof).ok, false)
    data(await ops.deliveryResolve({ ...proof, decision: stop === "engine" ? "reject" : "accepted" }))
    assert.equal(store.load().messages[m.message_id]!.delivery_status, stop === "engine" ? "rejected" : "delivered")
  })
}

test("a previous operator retry decision cannot authorize the next uncertain attempt", async (t) => {
  const { store, ops, original, history } = await fixture(t)
  data(await ops.messageSend({ ...original, to: "first", content: "ambiguous delivery" }))
  const markUnknown = () => {
    const state = store.load()
    const [msg] = drainQueue(state, "first", { now: Date.now() + 60_000 * history().messages[0]!.attempts })
    assert.ok(msg)
    markDeliveryUncertain(state, "first", [msg.message_id], "interrupted local handover")
    store.save(state)
    return msg
  }
  const first = markUnknown()
  const decision = {
    ...original,
    confirm: true,
    message_id: first.message_id,
    expected_attempts: first.attempts,
    decision: "retry",
  }
  assert.equal((await ops.sessionSave(original)).ok, false)
  assert.equal((await ops.sessionDelete({ ...original, confirm: true })).ok, false)
  data(await ops.deliveryResolve(decision))
  const second = markUnknown()
  assert.equal(second.message_id, first.message_id)
  assert.equal(second.attempts, first.attempts + 1)
  assert.equal((await ops.deliveryResolve(decision)).ok, false)
  assert.equal(history().messages[0]!.delivery_status, "uncertain")
  data(await ops.deliveryResolve({ ...decision, expected_attempts: second.attempts, decision: "accepted" }))
  assert.equal(history().messages[0]!.delivery_status, "delivered")
})

async function withConsole(
  { root, dir }: Awaited<ReturnType<typeof fixture>>,
  run: (handle: GuiServerHandle) => Promise<void>,
) {
  const previous = process.env.OPENCOMMS_CONFIG_DIR
  process.env.OPENCOMMS_CONFIG_DIR = join(root, "profile")
  try {
    const handle = await startGuiServer({ projectDir: dir, hostname: "127.0.0.1", port: 0, listen: false })
    try {
      await run(handle)
    } finally {
      await handle.close()
    }
  } finally {
    if (previous === undefined) delete process.env.OPENCOMMS_CONFIG_DIR
    else process.env.OPENCOMMS_CONFIG_DIR = previous
  }
}

test("native dispatch binds workspace epochs before same-name history, send and destructive actions", async (t) => {
  const f = await fixture(t)
  const { store, root, ops, original } = f
  const other = join(root, "other")
  mkdirSync(other)
  await withConsole(f, async (handle) => {
    const deps = handle.bridgeDeps()!
    const call = (cmd: string, args = {}) => dispatchBridgeCommand(deps, { id: "review_" + cmd, cmd, args })
    const epoch = deps.projectEpoch
    assert.ok(epoch)
    const details = data<{ roster_revision: string }>(
      await call("session_detail", { name: "work", channel_id: original.channel_id }),
    )
    assert.equal(details.roster_revision, original.expected_roster)
    data(await ops.messageSend({ ...original, to: "second", content: "project one" }))
    data(await call("workspace_select", { path: other, __workspace_epoch: epoch }))
    const next = handle.bridgeDeps()!.projectEpoch
    assert.ok(next && next !== epoch)
    data(await call("session_create", { name: "work", __workspace_epoch: next }))
    const stale = { channel: "work", __workspace_epoch: epoch }
    for (const cmd of ["messages_list", "message_send", "session_delete"]) {
      const rejected = await call(cmd, { ...stale, confirm: true, to: "second", content: "stale" })
      assert.equal(rejected.ok, false)
      assert.match(rejected.message, /workspace changed/i)
      assert.equal(rejected.code, "temporarily_unavailable")
      assert.deepEqual(rejected.data, { reason: "workspace_changed" })
    }
    const current = data<Page>(await call("messages_list", { channel: "work", __workspace_epoch: next }))
    assert.equal(current.total, 0)
    assert.notEqual(current.channel_id, original.channel_id)
    assert.equal(Object.values(store.load().messages)[0]!.content, "project one")
  })
})

test("concurrent role prompt edits cannot overwrite a newer assignment under an unchanged label", async (t) => {
  const { store, ops, original } = await fixture(t)
  const assignment = { ...original, member_id: "first", role: "Lead" }
  const changed = await Promise.all(
    ["New instructions", "Stale edit"].map((role_prompt) => ops.memberRole({ ...assignment, role_prompt })),
  )
  assert.equal(changed.filter((r) => r.ok).length, 1)
  assert.equal(store.load().channels.work!.members[0]!.role_prompt, changed[0]!.ok ? "New instructions" : "Stale edit")
})

test("ID-scoped live and saved rosters fit the native response limit with full multilingual prompts", async (t) => {
  const f = await fixture(t)
  data(await f.ops.sessionCreate({ name: "busy", max_members: 32 }))
  const state = f.store.load()
  const busy = state.channels.busy!
  for (let i = 0; i < 32; i++) {
    data(
      joinChannel(state, {
        channel: "busy",
        session_id: "reviewer-" + i,
        role: "Reviewer " + i,
        role_prompt: i === 0 ? "検".repeat(4095) + "📦" + "査".repeat(27903) : "調査".repeat(16_000),
        worktree: f.dir,
        project_id: busy.project_id,
        host: "codex",
        surface: "mcp",
        delivery_mode: "pull",
      }),
    )
  }
  f.store.save(state)
  await withConsole(f, async (handle) => {
    const read = async (name: string) => {
      const result = await dispatchBridgeCommand(handle.bridgeDeps()!, {
        id: "read",
        cmd: "session_detail",
        args: { name, channel_id: busy.id },
      })
      const { agents } = data<{ agents: { role_prompt_preview: string; role_prompt_truncated: boolean }[] }>(result)
      assert.equal(agents.length, 32)
      assert.ok(agents.every((a) => a.role_prompt_truncated))
      assert.doesNotMatch(
        agents[0]!.role_prompt_preview,
        /[\uD800-\uDFFF]/u,
        "a cropped emoji must still be valid Unicode",
      )
      // Match the Tauri reader's MAX_LINE_BYTES including the frame and newline.
      return Buffer.byteLength(JSON.stringify({ id: "read", ...result }) + "\n")
    }
    const live = await read("busy")
    data(
      await f.ops.sessionSave({
        channel: "busy",
        channel_id: busy.id,
        expected_lifecycle: "active",
        expected_roster: rosterRevision(busy),
      }),
    )
    const saved = await read(busy.id)
    t.diagnostic("ID-scoped multilingual frames, live " + live + " bytes, saved " + saved + " bytes")
    assert.ok(Math.max(live, saved) <= 4_000_000, "live " + live + " and saved " + saved + " bytes")
  })
})

for (const status of ["deleted", "saved"] as const) {
  test("a retained " + status + " channel cannot authorize a stale live operation or retry", async (t) => {
    const { ops, store, original, history } = await fixture(t)
    data(await ops.messageSend({ ...original, to: "first", content: "original signal" }))
    const s = store.load()
    const [m] = drainQueue(s, "first")
    assert.ok(m)
    markDeliveryUncertain(s, "first", [m.message_id], "transport ended")
    s.channels.work!.lifecycle = status
    store.save(s)
    const item = history().messages[0]!
    assert.equal(item.reply_member_id, null)
    assert.match(item.retry_blocker ?? "", /active|retired|saved|deleted/i)
    const proof = { message_id: m.message_id, expected_attempts: m.attempts, confirm: true }
    const actions = [
      () => ops.setSessionPaused(original, true),
      () => ops.setSessionPaused(original, false),
      () => ops.memberRemove({ ...original, confirm: true, target_session_id: "second" }),
      () => ops.sessionDelete({ ...original, confirm: true }),
      ...["accepted", "reject", "retry"].map(
        (decision) => () => ops.deliveryResolve({ ...original, ...proof, decision }),
      ),
      () => ops.deliveryResolve({ ...proof, decision: "retry" }),
    ]
    for (const invoke of actions) {
      const result = await invoke()
      assert.equal(result.ok, false, result.message)
    }
    const after = store.load()
    assert.equal(after.channels.work!.members.length, 2)
    assert.equal(after.channels.work!.paused, false)
    assert.equal(after.messages[m.message_id]!.delivery_status, "uncertain")
    // The explicit ID still supports recording an inspected host outcome
    // without asserting the old record is active or delivering anything.
    data(await ops.deliveryResolve({ ...proof, decision: "reject" }))
    assert.equal(store.load().messages[m.message_id]!.delivery_status, "rejected")
  })
  test("engine rejects live membership controls on " + status + " records", async (t) => {
    const { store, channel } = await fixture(t)
    const s = store.load()
    s.channels.work!.lifecycle = status
    const current = { channel, session_id: "first" }
    const before = structuredClone(s)
    for (const result of [
      pauseChannel(s, current),
      resumeChannel(s, current),
      updateRole(s, { ...current, role_prompt: "new prompt" }),
      kickChannel(s, { ...current, target_session_id: "second" }),
      disconnectChannel(s, current),
      removeMemberAsOperator(s, { channel, target_session_id: "second" }),
      setSessionPausedAsOperator(s, { channel, paused: true }),
      deleteSession(s, { channel, operator: true, confirm: true }),
    ])
      assert.equal(result.ok, false, result.message)
    assert.deepEqual(s, before)
  })
}

for (const phase of ["in_flight", "uncertain", "pending"] as const) {
  test("last disconnect leaves an operator timeline only for unresolved handovers during " + phase, async (t) => {
    const { channel, ops, store, original, history, guard } = await fixture(t)
    const state = store.load()
    data(sendMessage(state, { channel, content: "delivery record" }, "first"))
    const message = Object.values(state.messages)[0]!
    if (phase !== "pending") {
      assert.equal(drainQueue(state, "second")[0]?.message_id, message.message_id)
      if (phase === "uncertain") markDeliveryUncertain(state, "second", [message.message_id], "no receipt")
    }
    data(disconnectChannel(state, { channel, session_id: "first" }))
    const result = disconnectChannel(state, { channel, session_id: "second" })
    data(result)
    store.save(state)
    if (phase === "pending") {
      assert.equal(store.load().channels[channel], undefined)
      assert.equal(store.load().messages[message.message_id]?.delivery_status, "rejected")
      return
    }
    assert.match(result.message, /outstanding handovers/i)
    assert.equal(history().messages[0]?.delivery_status, phase)
    const live = store.load().channels[channel]!
    assert.equal(live.id, original.channel_id)
    assert.deepEqual(live.members, [])
    assert.equal((await ops.sessionDelete({ ...guard(), confirm: true })).ok, false)
    if (phase === "in_flight") {
      const interrupted = store.load()
      markDeliveryUncertain(interrupted, "second", [message.message_id], "no receipt")
      store.save(interrupted)
    }
    const resolution = { ...guard(), message_id: message.message_id, expected_attempts: 1, confirm: true }
    assert.ok(history().messages[0]?.retry_blocker)
    assert.equal((await ops.deliveryResolve({ ...resolution, decision: "retry" })).ok, false)
    data(await ops.deliveryResolve({ ...resolution, decision: "reject" }))
    data(await ops.sessionDelete({ ...guard(), confirm: true }))
    assert.equal(store.load().channels[channel], undefined)
  })
}
