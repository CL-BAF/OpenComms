/** Session-owned foreground receivers and an optional operator-side Codex
 * queue client. Pairing hands over permission to signal one inbox only. */
import { createHash, randomUUID } from "node:crypto"
import { realpathSync } from "node:fs"
import { codexQueue, isQueueThread } from "../adapters/codex/queue.js"
import { projectBinding } from "../core/document.js"
import { handoverRecipient } from "../core/engine.js"
import { matchesLiveWorktree } from "../core/project-path.js"
import { StateStore } from "../core/store.js"
import { writeFrame } from "../core/transport.js"
import type { Channel, Member, MessageEnvelope, State } from "../core/types.js"
import {
  checkOwner,
  MAX_NOTICES,
  pendingHead,
  recordPushAudit,
  watchLinkedPush,
  wakeText,
  type PushOwner,
  type Notify,
  type WatchScope,
} from "../hosts/linked-push.js"
import { boundNativePin, isValidMemberId } from "../mcp/identity.js"

export const QUEUE_WATCH_USAGE = "opencomms codex-watch <channel> --member <member> --pair <code>"

function pairing(row: Channel, member: Member, owner: PushOwner, nonce: string) {
  return createHash("sha256")
    .update(JSON.stringify([row.id, handoverRecipient(member), owner.revision, nonce]))
    .digest("hex")
}

/** Match the engine's stale-event window (engine.ts drain path): only the
 * "window" policy ages a message out; the default mode is "window" and the
 * default window is the channel's stale_event_ms. A "none" policy never ages
 * out, so the window never expires for it. */
function deliveryWindowExpired(row: Channel, member: Member, head: MessageEnvelope): boolean {
  const mode = member.stale_policy?.mode ?? "window"
  if (mode !== "window") return false
  const windowMs = member.stale_policy?.window_ms ?? row.stale_event_ms
  return Date.now() - head.timestamp > windowMs
}

/** A renewed foreground watch takes over the previous receiver. A previously
 * sent notice on the never-attempted pending head would block the fresh wake
 * forever; retire only that obsolete notice. Only the exact "sent" notice on a
 * pristine, undelivered head qualifies: a recorded start (even 0), an error, a
 * delivered_to entry, a lease, a recovered or retired route, a stale member, a
 * paused or non-active channel, or an expired delivery window all hold the old
 * notice. A temporary cooldown does not hold it: the channel remains usable. */
function retireObsoleteWake(state: State, row: Channel, member: Member) {
  const head = pendingHead(state, row.name, member.session_id)
  if (
    head &&
    head.push_notice?.state === "sent" &&
    // The per-head count survives this replacement. At the limit nothing may replace the notice, so it is kept as a
    // visible held record (status shows it blocked). The replaced generation's reference is rejected at pickup and
    // no fifth alert is sent; recovery is the member's own pull, or a deliberate unwatch followed by watch.
    (head.push_issues ?? 1) < MAX_NOTICES &&
    head.attempts === 0 &&
    !member.stale &&
    !head.delivery_recovered &&
    !head.delivery_retired &&
    head.delivered_at === null &&
    head.delivery_method === null &&
    !head.delivery_owner_pid &&
    head.delivery_started_at === undefined &&
    head.delivery_error === undefined &&
    !state.delivered_to[head.message_id]?.length &&
    row.lifecycle === "active" &&
    !row.paused &&
    !state.coordination_stopped &&
    !deliveryWindowExpired(row, member, head)
  ) {
    // A notice from an older store has no count: it was the first one, so it is charged here before it is removed.
    head.push_issues ??= 1
    delete head.push_notice
  }
}

function switchMode(state: State, row: Channel, member: Member, enabled: boolean) {
  const mail = Object.values(state.messages).filter(
    (m) => m.channel_id === row.id && m.recipient_session_id === member.session_id,
  )
  if (mail.some((m) => m.delivery_status === "in_flight" || m.delivery_status === "uncertain")) return false
  // An explicit unwatch is a deliberate, broad reset of this member's notices in this channel: it clears the
  // notices and their per-head count and records each cleared notice once. It is not a repair of one alert.
  if (!enabled)
    for (const m of mail) {
      if (m.push_notice)
        recordPushAudit(state, {
          at: Date.now(),
          channel: row.name,
          member: member.session_id,
          kind: "cleared",
          from: m.push_notice.state,
          issue: m.push_issues ?? 1,
        })
      delete m.push_notice
      delete m.push_issues
      delete m.push_recorded
    }
  delete member.push_pairing
  // An observation belongs to the receiver that made it.
  delete member.push_seen
  // A renewal is only a genuine current foreground push: the member was already
  // watching (push mode with a receiver) before this replacement. Evaluate it
  // before the receiver is replaced.
  const renewed = enabled && member.delivery_mode === "push" && !!member.push_receiver
  if (renewed) retireObsoleteWake(state, row, member)
  if (enabled) member.push_receiver = randomUUID().replaceAll("-", "")
  else delete member.push_receiver
  member.delivery_mode = enabled ? "push" : "pull"
  member.endpoint_capabilities = { ...member.endpoint_capabilities, push: enabled }
  return true
}

const missingQueue =
  "Codex watch requires this thread's UUID and an approved native OPENCOMMS_CODEX_QUEUE_BIN. Check OPENCOMMS_NO_SPAWN and codex queue --help."

function watchScope(row: Channel, member: Member): WatchScope {
  if (!member.push_receiver) throw new Error("Missing foreground receiver.")
  return { channel: row.name, endpoint: handoverRecipient(member), receiver: member.push_receiver }
}

function listen(store: StateStore, owner: PushOwner, scope: WatchScope, notify: Notify) {
  // Claude Monitor consumes stdout as events. Send readiness to stderr only.
  process.stderr.write("[opencomms] Listening for this session. Use linked unwatch to return to pull.\n")
  return new Promise<number>((resolve) => {
    const close = watchLinkedPush({
      store,
      owner,
      scope,
      notify,
      onStop: (failed) => {
        process.off("SIGINT", close)
        process.off("SIGTERM", close)
        if (failed)
          process.stderr.write("[opencomms] Push stopped. Check the original host and pending inbox before retrying.\n")
        resolve(failed ? 6 : 0)
      },
    })
    process.once("SIGINT", close)
    process.once("SIGTERM", close)
  })
}

export async function changeDelivery(
  store: StateStore,
  action: "watch" | "unwatch" | "pair",
  owner: PushOwner,
  channel: string,
  checked: () => State,
  output: NodeJS.WritableStream,
) {
  const { host } = owner
  const notify: Notify | undefined =
    action !== "watch"
      ? undefined
      : host === "codex"
        ? codexQueue(store.projectDir, owner.native, process.env)
        : (notice) => writeFrame(output, JSON.stringify({ ...notice, content: wakeText(notice, host) }) + "\n")
  const refusal = async (message: string) => {
    await writeFrame(output, JSON.stringify({ ok: false, code: "push_unavailable", message }) + "\n")
    return 3
  }
  if (action === "watch" && !notify) return refusal(missingQueue)
  if (action === "pair" && (host !== "codex" || !isQueueThread(owner.native)))
    return refusal("Pairing requires the current Codex session's native thread UUID.")
  const nonce = action === "pair" ? randomUUID().replaceAll("-", "") : undefined
  const status = await store.withLock(() => {
    const state = checked()
    const row = state.channels[channel]!
    const member = row.members.find((m) => m.session_id === owner.id)!
    if (!member.membership_id) return
    if (nonce) member.push_pairing = pairing(row, member, owner, nonce)
    else if (!switchMode(state, row, member, !!notify)) return
    store.save(state)
    return { scope: notify ? watchScope(row, member) : undefined, mode: member.delivery_mode }
  })
  if (!status)
    return refusal("Verify the current membership and resolve outstanding handovers before changing delivery.")
  if (notify && status.scope) return listen(store, owner, status.scope, notify)
  const command = nonce ? `opencomms codex-watch ${channel} --member ${owner.id} --pair ${nonce}` : undefined
  await writeFrame(
    output,
    JSON.stringify({ ok: true, channel, member_id: owner.id, delivery_mode: status.mode, command }) + "\n",
  )
  return 0
}

/** This separate operator command has no tool invocation or mail delivery
 * authority. It cannot use an arbitrary thread ID or change a host pin. */
export async function runCodexWatch(args: string[]): Promise<number> {
  const [channel, memberKey, id, pairKey, nonce] = args
  if (
    args.length !== 5 ||
    !channel ||
    !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(channel) ||
    memberKey !== "--member" ||
    !id ||
    !isValidMemberId(id) ||
    pairKey !== "--pair" ||
    !nonce ||
    !/^[a-f0-9]{32}$/.test(nonce)
  ) {
    process.stderr.write(QUEUE_WATCH_USAGE + "\n")
    return 2
  }
  const store = new StateStore(realpathSync.native(process.cwd()))
  try {
    const ready = await store.withLock(() => {
      const state = store.load()
      const row = state.channels[channel]
      const member = row?.members?.find((m) => m.session_id === id)
      if (
        state.recovery_required ||
        state.coordination_stopped ||
        state.project_binding !== projectBinding(store.projectDir) ||
        !row ||
        row.lifecycle !== "active" ||
        row.paused ||
        !matchesLiveWorktree(store.projectDir, row.worktree) ||
        !member?.membership_id ||
        member.stale ||
        !member.host_session_id ||
        member.host !== "codex" ||
        member.surface !== "mcp" ||
        !["pull", "push"].includes(member.delivery_mode)
      )
        return
      const pin = boundNativePin(store.projectDir, "codex", member.host_session_id, id)
      if (!pin) return
      const owner: PushOwner = { ...pin, host: "codex" }
      if (member.push_pairing !== pairing(row, member, owner, nonce) || !checkOwner(store, state, owner)) return
      const notify = codexQueue(store.projectDir, owner.native, process.env)
      if (!notify) return { error: missingQueue }
      if (!switchMode(state, row, member, true)) return
      store.save(state)
      return { owner, notify, scope: watchScope(row, member) }
    })
    if (!ready || "error" in ready) {
      process.stderr.write(
        (ready?.error ??
          "No matching pending pairing. Review the channel and pair once from the original Codex thread.") + "\n",
      )
      return 3
    }
    return await listen(store, ready.owner, ready.scope, ready.notify)
  } catch {
    process.stderr.write("Could not verify the receiver. Check the original project, pin and inbox before retrying.\n")
    return 6
  }
}
