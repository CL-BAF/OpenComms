/** The CLI can prepare project configuration, a pin and an empty channel.
 * Only the actual host sessions may join it and exchange peer messages. */
import { randomBytes } from "node:crypto"
import { resolve } from "node:path"
import { sameWorktree } from "../core/project-path.js"
import { createInterface } from "node:readline/promises"
import { diagnosticVersion, inspectProjectDocuments, logDiagnostic } from "../core/diagnostics.js"
import { createSessionAsOperator, handoverRecipient, normalizeChannelName, normalizeRole } from "../core/engine.js"
import { validNativeSession } from "../core/identity.js"
import { StateStore } from "../core/store.js"
import type { Channel, Member, MessageEnvelope, State } from "../core/types.js"
import { linkedEndpoint } from "../hosts/opencode/delivery.js"
import { linkedPushMember, MAX_NOTICES } from "../hosts/linked-push.js"
import { linkedPushFacts } from "../hosts/member-connection.js"
import { registerProjectMember } from "../integrations/member-registration.js"
import { isMcpProfileHost } from "../integrations/mcp-profiles.js"
import { createDefaultManager } from "../integrations/registry.js"
import { inspectIntegrations } from "../integrations/verification.js"
import { compareVersions } from "../integrations/versioning.js"
import {
  boundNativePin,
  hasNativeMcpIdentity,
  isValidMemberId,
  loadMemberPin,
  loadProjectPin,
  matchesProjectPin,
  type PinnedMember,
} from "../mcp/identity.js"
import { VERSION } from "../version.js"
import { bindingSession, CURRENT_SHELL_HELP } from "./current-shell.js"
import { diagnosticCommand } from "./diagnostic-command.js"
import {
  projectRequest,
  projectFailure,
  refused,
  result,
  type CommandResult,
  type Options,
  type ProjectCommand,
} from "./project-options.js"
import { bindProject } from "./project-binding.js"
import { REVIEW_PROJECT, joinCommandFor } from "./join-command.js"

const pinnable = new Set(["claude-code", "codex", "gemini-cli", "claude-desktop"])

async function discover(projectDir: string) {
  const { hosts, connectors } = await inspectIntegrations(projectDir)
  // Preserve the six installation targets and their scriptable fields. Profiles
  // and managed runtimes have separate trust and verification requirements.
  const providers = hosts.map(({ id, detection, verification }) => ({
    id,
    application: verification.application,
    configuration: detection.status,
    installed_version: diagnosticVersion(detection.installedVersion),
    runtime: "unknown",
    authentication: "unverified",
    model_communication: "unverified",
    stages: verification.stages,
  }))
  return { providers, connectors }
}
type Providers = Awaited<ReturnType<typeof discover>>["providers"]
const providerLines = (providers: Providers) => [
  ...providers.map(
    (p) =>
      p.id +
      "   executable " +
      p.application +
      "   configuration " +
      p.configuration +
      "   validated " +
      (p.stages.configuration_validated === null ? "unknown" : p.stages.configuration_validated ? "yes" : "no"),
  ),
  "These checks inspect local files only. Runtime, authentication, model responses and individual operations remain unverified.",
  "Use opencomms init --status --json for managed runtimes, manual profiles and trust guidance.",
]

/** A retained pair is evidence of two correlated handovers only. Never infer
 * login, model execution, a live connection or operator acceptance. */
function observedExchange(projectDir: string, state: State, channel: Channel, args: Options) {
  const members = new Map(channel.members.map((m) => [m.session_id, m]))
  const challenge = args.get("challenge")
  const queued = new Set<string>()
  for (const queue of Object.values(state.queues)) for (const id of queue) queued.add(id)
  const matched = new Map<string, boolean>()
  const pinned = (member: Member) => {
    if (!matched.has(member.session_id))
      matched.set(
        member.session_id,
        linkedPushMember(member)
          ? !!boundNativePin(projectDir, member.host, member.host_session_id!, member.session_id)
          : matchesProjectPin(projectDir, member.session_id, member.host, member.host_session_id),
      )
    return matched.get(member.session_id)
  }
  // A spawn-enabled MCP member may still consume a pull or hook receipt.
  // A separate process completing a resume does not establish this exchange.
  const matchingRoute = (msg: MessageEnvelope, member: Member) =>
    msg.delivery_method === "push"
      ? linkedEndpoint(member, member.session_id) || (linkedPushMember(member) && pinned(member))
      : msg.delivery_method === "pull" &&
        member.surface === "mcp" &&
        (member.delivery_mode === "pull" || member.delivery_mode === "spawn_push" || linkedPushMember(member)) &&
        pinned(member)
  const received = (msg: MessageEnvelope, member: Member) =>
    msg.channel_id === channel.id &&
    msg.recipient_session_id === member.session_id &&
    !member.stale &&
    !msg.operator_origin &&
    msg.sender_session_id !== "operator" &&
    msg.message_type !== "system" &&
    msg.delivery_status === "delivered" &&
    !msg.delivery_retired &&
    msg.delivery_owner_pid === undefined &&
    msg.delivery_error === undefined &&
    !queued.has(msg.message_id) &&
    matchingRoute(msg, member) &&
    msg.attempts > 0 &&
    msg.delivery_recipient === handoverRecipient(member) &&
    msg.timestamp >= member.joined_at &&
    Number.isSafeInteger(msg.delivered_at) &&
    msg.delivered_at! >= msg.timestamp &&
    (msg.delivery_started_at === undefined ||
      (Number.isSafeInteger(msg.delivery_started_at) &&
        msg.delivery_started_at >= msg.timestamp &&
        msg.delivery_started_at <= msg.delivered_at!)) &&
    msg.delivered_at! <= Date.now() &&
    state.delivered_to[msg.message_id]?.length === 1 &&
    state.delivered_to[msg.message_id]?.[0] === member.session_id
  const replies = Object.values(state.messages)
    .filter((m) => m.channel_id === channel.id && m.reply_to && m.delivery_status === "delivered")
    .sort((a, b) => b.timestamp - a.timestamp)
  for (const reply of replies) {
    const question = state.messages[reply.reply_to!]
    if (
      !question ||
      question.reply_to !== null ||
      question.root_message_id !== null ||
      question.hop_count !== 0 ||
      reply.root_message_id !== question.message_id ||
      reply.correlation_id !== question.correlation_id ||
      reply.hop_count !== 1 ||
      question.sender_session_id === reply.sender_session_id ||
      !question.content.trim() ||
      !reply.content.trim() ||
      !/^ocm_[a-f0-9]{32}$/.test(question.message_id) ||
      !/^ocm_[a-f0-9]{32}$/.test(reply.message_id) ||
      !/^cor_[a-f0-9]{32}$/.test(question.correlation_id)
    )
      continue
    const sender = members.get(question.sender_session_id)
    const responder = members.get(reply.sender_session_id)
    if (
      !sender ||
      !responder ||
      (args.has("host") && args.get("host") !== sender.host) ||
      (args.has("id") && args.get("id") !== sender.session_id) ||
      (args.has("peer") && args.get("peer") !== responder.session_id) ||
      // A reply to a replacement member cannot prove that the endpoint
      // which sent the original question received it. Older messages do not
      // contain this evidence and require a fresh exchange.
      question.sender_endpoint !== handoverRecipient(sender) ||
      reply.sender_endpoint !== handoverRecipient(responder) ||
      !received(question, responder) ||
      !received(reply, sender) ||
      question.timestamp < sender.joined_at ||
      reply.timestamp < question.delivered_at!
    )
      continue
    if (challenge) {
      const match = /^OpenComms reply ([a-f0-9]{24}) ([a-f0-9]{8,64})$/.exec(reply.content)
      if (question.content !== "OpenComms check " + challenge || match?.[1] !== challenge || match[2] === challenge)
        continue
    }
    return {
      request_id: question.message_id,
      reply_id: reply.message_id,
      correlation_id: question.correlation_id,
      request_delivered_at: question.delivered_at,
      reply_delivered_at: reply.delivered_at,
      request_method: question.delivery_method,
      reply_method: reply.delivery_method,
      native_ids_recorded: !!sender.host_session_id && !!responder.host_session_id,
      challenge_matched: !!challenge,
    }
  }
  return null
}

function desktopSteps(providers: Providers, id: string | undefined, pinned: boolean): string[] {
  const local = providers.find((p) => p.id === "claude-desktop")
  const member = id ?? "MEMBER_ID"
  const steps: string[] = []
  if (!pinned)
    steps.push(
      "For a new project pin, choose a unique member ID and run opencomms install-member --host claude-desktop --id " +
        member,
    )
  if (local?.configuration === "absent") {
    steps.push(
      "To build a new extension, prepare local MCPB files in this project with opencomms install claude-desktop.",
    )
  } else if (!local?.stages.configuration_validated) {
    steps.push("Preserve the existing files. Run opencomms doctor and resolve layout issues before packing.")
  } else {
    steps.push(
      "Inspect opencomms-claude-desktop/ for only manifest.json and server/main.mjs. Keep private files and prior archives outside it.",
      "Run opencomms pack claude-desktop to create an unsigned archive in the project root. Preserve older files before repacking.",
      "For independent validation with an approved MCPB CLI, run mcpb validate opencomms-claude-desktop",
      "To pack with that CLI instead, replace NEW_ARCHIVE.mcpb with an unused filename outside that directory. Run mcpb pack opencomms-claude-desktop NEW_ARCHIVE.mcpb",
    )
  }
  steps.push(
    "Import only a reviewed MCPB archive in Claude Desktop. Select the same absolute project directory and member ID " +
      member +
      ". Confirm that extensions are permitted and approve the required tools in the intended conversation.",
  )
  return steps
}

function setupGuidance(
  host: string | undefined,
  channel: string | undefined,
  role: string | undefined,
  challenge: string | undefined,
  canJoin: boolean,
  id: string | undefined,
  shell: boolean,
) {
  const lines: string[] = []
  if (!host)
    lines.push("Choose an integration with --host <id> --install. Add --id <member> to register a linked MCP member.")
  else if (host === "chatgpt") {
    lines.push(
      "The ChatGPT scaffold requires an independently deployed authenticated HTTPS endpoint. No conversation control is available.",
    )
    return lines
  } else if (host === "claude-desktop")
    lines.push(
      "Verify opencomms_inbox and opencomms_pull in one conversation. The extension identifies a member only. Native conversation identity is unavailable.",
    )
  else if (isMcpProfileHost(host)) {
    lines.push(
      "A manual profile identifies an OpenComms member. Check its tools in the intended editor before joining. Native conversation identity is unavailable.",
    )
  } else if (host === "opencode")
    lines.push("Review the project plugin and join from each existing root OpenCode session.")
  else
    lines.push(
      "Review the project configuration and approve MCP in the intended existing host. Check host permissions before using any hooks.",
    )
  if (!channel) lines.push("Choose --channel <name> and add --create-channel to create an empty channel.")
  if (channel && canJoin && !host)
    lines.push("Get the host-specific instructions with opencomms join-command " + channel + " --host <id>.")
  if (host && channel && canJoin) {
    const join = joinCommandFor(channel, host)
    if (!("error" in join))
      lines.push(
        join.where,
        join.command.replace("<role>", role ?? "<role>"),
        "Use your exact role and instructions. Each existing host must join under its own identity.",
      )
  }
  if (shell && channel && (canJoin || challenge)) {
    lines.push(
      "If MCP is unavailable, use the approved shell of this exact bound host at the project root. Keep the current session open.",
    )
    if (canJoin)
      lines.push(
        `opencomms linked join ${channel} --host ${host} --role "${normalizeRole(role ?? "") ?? "YOUR_ROLE"}" --role-prompt "YOUR_INSTRUCTIONS"`,
      )
    lines.push(
      host === "codex"
        ? `For opt-in queue notifications, use opencomms linked pair ${channel} --host codex and run its one-use command in the local Codex terminal.`
        : `For opt-in notifications, run opencomms linked watch ${channel} --host claude-code in Claude Monitor or use a configured MCP channel.`,
    )
  }
  if (channel && challenge) {
    const sender = id ?? "SENDER_ID"
    lines.push(
      "After both members join " +
        channel +
        ", choose a peer using MCP pull, a linked push receiver or native OpenCode push. Avoid legacy spawn delivery.",
      "This fresh challenge requires its own receipts. Previous exchanges cannot verify it.",
      "Use the actual member IDs for PEER_ID and SENDER_ID. The sender uses opencomms_send to target PEER_ID with the exact text OpenComms check " +
        challenge,
      "Have the second host receive the message and use opencomms_send with reply_to set to its message ID. Send OpenComms reply " +
        challenge +
        " <fresh-hex> using a distinct 8–64 character lowercase hex value.",
      "For linked push pass the notification's wake_id to opencomms_pull. A preview cannot confirm delivery.",
    )
    if (shell)
      lines.push(
        "Use either the MCP tools or the bound shell for each action. Send once and wait for the peer's reply before pulling it.",
        `opencomms linked send ${channel} --host ${host} --to PEER_ID --content "OpenComms check ${challenge}"`,
        "If the peer also uses a bound shell, replace PEER_HOST with claude-code or codex in that shell. Pull first. Use the received MESSAGE_ID and replace FRESH_HEX with a new lowercase hex value.",
        `opencomms linked pull ${channel} --host PEER_HOST`,
        `opencomms linked send ${channel} --host PEER_HOST --to ${sender} --reply-to MESSAGE_ID --content "OpenComms reply ${challenge} FRESH_HEX"`,
        "Back in the original sender's shell, receive the reply.",
        `opencomms linked pull ${channel} --host ${host}`,
      )
    lines.push(
      "Check both receipts from the same project with the sender and peer IDs.",
      `opencomms init --verify --channel ${channel}${host ? " --host " + host : ""} --id ${sender} --peer PEER_ID --challenge ${challenge}`,
    )
  }
  return lines
}

function pinStatus(pin: PinnedMember | null, conflict: boolean) {
  if (!pin) return "absent"
  if (conflict) return "conflict"
  if (pin.host && !hasNativeMcpIdentity(pin.host)) return "member_only"
  return pin.host_session_id ? "bound" : "unbound"
}

async function initialize(projectDir: string, args: Options): Promise<CommandResult> {
  const json = args.has("json")
  const invalid = (detail: string) => refused(json, detail, 2)
  if (args.has("bind-project")) return bindProject(projectDir, args)
  if (args.has("revision") || args.has("confirm"))
    return invalid("Use --revision and --confirm only with --bind-project.")
  const host = args.get("host"),
    id = args.get("id"),
    role = args.get("role"),
    peer = args.get("peer")
  const channel = normalizeChannelName(args.get("channel") ?? "") || undefined
  const verify = args.has("verify"),
    readOnly = verify || args.has("status")
  const install = args.has("install"),
    create = args.has("create-channel"),
    register = !!id && !readOnly
  const manager = createDefaultManager()
  const profile = host && isMcpProfileHost(host) ? host : undefined
  if (profile && !readOnly)
    return invalid(
      "Use --status or --verify with a manual profile. For registration review opencomms install-member --host " +
        profile +
        " --id <member> --with-mcp.",
    )
  if (host && !profile && !manager.get(host)) return invalid("Choose an integration listed by opencomms init --status.")
  if (install && !host) return invalid("Choose --host <id> before installing.")
  if (verify && args.has("status")) return invalid("Choose --status or --verify.")
  if ((id && !isValidMemberId(id)) || (peer && !isValidMemberId(peer)) || (id && id === peer))
    return invalid("Use distinct, non-reserved member identifiers.")
  if (role && !normalizeRole(role)) return invalid("Use a 1–32 character role starting with a letter.")
  if ((verify || create) && !channel) return invalid("Choose --channel <name>.")
  if (channel && "error" in joinCommandFor(channel))
    return invalid("Choose a valid channel name of up to 64 characters.")
  if (register && (!host || !pinnable.has(host)))
    return invalid(
      "Register a pin with --host claude-code, codex, gemini-cli or claude-desktop. Other hosts require their own setup.",
    )
  if (readOnly && (install || create || args.has("bind-current") || args.has("session")))
    return invalid("Use --verify or --status separately from configuration changes.")
  if ((args.has("challenge") || peer) && !verify) return invalid("Use --challenge and --peer with --verify.")
  if (args.has("challenge") && !/^[a-f0-9]{24}$/.test(args.get("challenge")!))
    return invalid("Supply the 24-character lowercase hex challenge printed during setup.")
  if (
    (args.has("bind-current") || args.has("session")) &&
    (!register || (args.has("bind-current") && args.has("session")))
  )
    return invalid("Choose --id <member> and one native identity source.")
  if ((args.has("session") || args.has("bind-current")) && host !== "codex" && host !== "claude-code")
    return refused(json, "This host supplies member-only MCP access. Omit native binding flags.", 2)
  const native = args.has("bind-current") ? bindingSession(projectDir, host!, id) : args.get("session")
  if (args.has("bind-current") && !native) return invalid(CURRENT_SHELL_HELP)
  if ((args.has("bind-current") || args.has("session")) && !validNativeSession(native))
    return invalid(
      "No valid native session ID was provided. Use the intended host environment or --session <native-id>.",
    )
  const docs = inspectProjectDocuments(projectDir)
  if (!docs || ![docs.state.status, docs.orchestration.status].every((s) => s === "absent" || s === "ok"))
    return refused(
      json,
      "Project identity or state integrity could not be verified. Run opencomms doctor before continuing.",
    )
  const ctx = { projectDir, currentVersion: VERSION }
  const completed: string[] = []
  const incomplete = (message: string) => result(json, 1, { ok: false, completed, message }, [...completed, message])
  let registration: { binding: string; configuration: string } | null = null
  const previous = channel ? docs.state.value?.channels[channel] : undefined
  if (previous && !sameWorktree(projectDir, previous.worktree))
    return incomplete("Select the original worktree for this channel before configuring any integration.")
  if (register && id && host) {
    const prior = loadMemberPin(projectDir, id)
    if (prior && (prior.host !== host || (native && prior.host_session_id && prior.host_session_id !== native)))
      return incomplete(
        "The existing member has a different host or native binding. Check the active identity before re-registering.",
      )
  }
  if ((register || install || create) && !diagnosticVersion(VERSION))
    return refused(json, "Invalid build version. Repair OpenComms before making changes.")
  if (install && host) {
    const before = await manager.detect(ctx, host)
    if (
      before.installedVersion &&
      (!diagnosticVersion(before.installedVersion) || compareVersions(before.installedVersion, VERSION) > 0)
    )
      return incomplete("Review the installed version before changing this integration.")
    if (before.status !== "installed") {
      const installed = await manager.install(ctx, host)
      if (!installed.ok)
        return incomplete(
          "Installation failed. Preserve existing files and run opencomms doctor to inspect project configuration.",
        )
      completed.push(
        host === "claude-desktop"
          ? "Prepared the local MCPB layout. Packing and installation in Claude Desktop remain manual."
          : "Configuration installed for " + host + ".",
      )
      logDiagnostic(projectDir, { component: "integration", code: "integration_updated" })
    }
  }
  if (register && host && id) {
    const registered = registerProjectMember(projectDir, {
      host,
      memberId: id,
      role,
      nativeSessionId: native ?? undefined,
    })
    if (!registered.ok)
      return incomplete(
        "Member registration failed. Check existing pins, host and native binding before using install-member. Existing sessions have not been replaced.",
      )
    if (host === "claude-desktop") {
      registration = { binding: "member_only", configuration: "manual" }
      completed.push("Saved the member-only project pin. Configure the extension manually in Claude Desktop.")
    } else {
      const memberOnly = !hasNativeMcpIdentity(host)
      registration = { binding: memberOnly ? "member_only" : registered.binding, configuration: registered.config }
      completed.push(
        memberOnly
          ? "Saved the member-only MCP pin. Gemini hook session correlation is separate."
          : "Member pin saved. Native binding " + registered.binding + ".",
      )
      if (registered.config === "other-member")
        completed.push("An existing default was preserved. This member needs separate host configuration.")
      if (registered.config === "absent")
        completed.push("Install the host integration and register this same ID again to configure MCP.")
    }
  }
  if (create && channel) {
    const store = new StateStore(projectDir)
    const created = await store.withLock(() => {
      const state = store.load()
      if (state.recovery_required) return "unavailable"
      const existing = state.channels[channel]
      if (existing)
        return existing.lifecycle === "active" && sameWorktree(projectDir, existing.worktree)
          ? "existing"
          : "unavailable"
      if (!createSessionAsOperator(state, { channel, project_id: "cli-local-project", worktree: projectDir }).ok)
        return "unavailable"
      store.save(state)
      return "created"
    })
    if (created === "unavailable")
      return incomplete("Check the channel lifecycle, project and worktree before creating it.")
    completed.push(created === "created" ? "Created an empty channel." : "Existing channel preserved.")
  }
  const { providers, connectors } = await discover(projectDir)
  const current = completed.length ? inspectProjectDocuments(projectDir) : docs
  if (!current || ![current.state.status, current.orchestration.status].every((s) => ["absent", "ok"].includes(s)))
    return incomplete("Unable to verify project state after setup. Run opencomms doctor.")
  const state = current.state.value
  const binding = state ? (state.project_binding === current.binding ? "bound" : "review_required") : "absent"
  const selected = channel ? state?.channels[channel] : undefined
  if (selected && !sameWorktree(projectDir, selected.worktree))
    return incomplete("This channel belongs to a different worktree. Keep the original host in its project.")
  const memberOnly = profile ?? (host === "claude-desktop" ? host : undefined)
  const legacy = memberOnly && id ? loadProjectPin(projectDir) : null
  const pin = id
    ? (loadMemberPin(projectDir, id) ?? (legacy?.member_id === id && legacy.host === memberOnly ? legacy : null))
    : null
  const member = selected?.members.find((m) => m.session_id === id)
  // A restore may replace channel state without replacing a newer project
  // pin. Retain both records for operator review. Never suggest joining or
  // sending a challenge through that conflicting route.
  const conflict = !!(
    (host && pin && host !== pin.host) ||
    (host && member && host !== member.host) ||
    (memberOnly && id && !matchesProjectPin(projectDir, id, memberOnly, null)) ||
    (member &&
      (member.surface === "mcp" || pin) &&
      !matchesProjectPin(projectDir, member.session_id, member.host, member.host_session_id))
  )
  const preparation = profile ? connectors.find((row) => row.id === profile && row.mode === "profile") : undefined
  const exchange =
    selected && state && binding === "bound" && !conflict ? observedExchange(projectDir, state, selected, args) : null
  const stopped = !!(state?.coordination_stopped || current.orchestration.value?.coordination?.stopped)
  const active =
    binding === "bound" &&
    !conflict &&
    selected?.lifecycle === "active" &&
    !selected.paused &&
    !stopped &&
    !member?.stale
  const shell =
    !verify && active && state && (host === "codex" || host === "claude-code") && id && pin?.host_session_id
      ? (await import("./linked.js")).supportsLinkedShell(projectDir, state, host, id, pin.host_session_id)
      : false
  // A fully scoped status read can start a fresh check without repeating
  // registration. No nonce or evidence is persisted until the hosts act.
  const scopedStatus = args.has("status") && !!host && !!id && !!member
  const existingRoute =
    !member ||
    (member.surface === "mcp" && member.delivery_mode === "pull") ||
    (linkedPushMember(member) && pin?.host_session_id === member.host_session_id) ||
    linkedEndpoint(member, member.session_id)
  const challenge =
    (!readOnly || scopedStatus) && active && existingRoute && host !== "chatgpt"
      ? randomBytes(12).toString("hex")
      : undefined
  const channelStatus = selected ? (selected.paused ? "paused" : selected.lifecycle) : channel ? "absent" : null
  const guidance = conflict
    ? [
        "The selected host, project pin or stored membership conflicts. Run opencomms doctor and verify the original session before reconnecting or resuming.",
      ]
    : verify
      ? exchange
        ? [
            "Confirm the exchange in the intended sessions. These are local handover receipts. Model authorship, authentication and current reachability remain unverified.",
          ]
        : [
            "Check the reply link, member IDs and challenge. If either session changed or the messages predate endpoint tracking, exchange a fresh challenge in the intended sessions.",
          ]
      : setupGuidance(host, channel, role, challenge, !member && active, id, shell)
  if (verify && !exchange && active && existingRoute && member && id && host && host !== "chatgpt")
    guidance.push(
      `Request a new challenge without changing registration using opencomms init --status --channel ${channel} --host ${host} --id ${id}`,
    )
  if (host === "claude-desktop" && !conflict && !verify) guidance.unshift(...desktopSteps(providers, id, !!pin))
  // Only the selected project and host can supply binding instructions.
  // Absence of a native pin does not prove the current shell is that host.
  if (
    host &&
    hasNativeMcpIdentity(host) &&
    !conflict &&
    !verify &&
    !stopped &&
    binding !== "review_required" &&
    !pin?.host_session_id &&
    !member?.stale &&
    !member?.host_session_id
  ) {
    const link = connectors.find((row) => row.mode === "linked" && row.id === host)
    if (id && !matchesProjectPin(projectDir, id, host, null)) {
      guidance.unshift("Review the original member identity with opencomms doctor before changing the registration.")
    } else if (link?.binding_guidance) {
      if (pin && link.stages.configuration_validated) guidance.unshift(link.binding_guidance)
      else if (id || !link.stages.configuration_validated) {
        guidance.unshift(
          id
            ? "Review the project and member ID before using opencomms install-member --host " + host + " --id " + id
            : link.guidance[0]!,
          link.binding_guidance,
        )
      }
    }
  }
  if (preparation && !conflict && !verify) {
    const memberNote = id
      ? pin
        ? "The requested ID has a member-only project pin."
        : "No project pin was found for the requested ID. Confirm its exact member environment in the approved client."
      : "Choose the exact ID with --id <member> to inspect its project pin."
    const local = preparation.project_preparation
    const steps = [preparation.name + " project files. " + preparation.detail, memberNote]
    if (
      id &&
      local &&
      !["review_required", "repair_required"].includes(local.status) &&
      (local.server === "staged" || local.server === "shared")
    ) {
      steps.push(
        `Review the configuration fragment with opencomms mcp-profile ${host} --id ${id}. Export never changes the editor.`,
      )
    } else if (id && local && local.status !== "review_required") {
      steps.push(`To prepare the local server, review opencomms install-member --host ${host} --id ${id} --with-mcp.`)
    }
    guidance.unshift(...steps)
  }
  if (channelStatus === "absent")
    guidance.unshift("No matching channel. Create it explicitly with --channel " + channel + " --create-channel.")
  if (channelStatus === "paused") guidance.unshift("The channel is paused. Check outstanding work before resuming.")
  if (member?.stale)
    guidance.unshift("The existing membership is stale. Verify the original session before reconnecting.")
  if (install && host && providers.find((p) => p.id === host)?.configuration === "broken")
    guidance.unshift("Configuration needs attention. Run opencomms doctor and check the intended member registration.")
  if (stopped) guidance.unshift("Coordination is stopped. Review the project before resuming.")
  if (binding === "review_required") guidance.unshift(REVIEW_PROJECT)
  const note = exchange
    ? challenge
      ? "Earlier records show a delivered message and a correlated reply. This new challenge is unverified."
      : "Local records confirm a delivered message and a correlated reply."
    : "No matching two-way delivery recorded."
  const now = Date.now()
  const facts = state && selected && member && !conflict ? linkedPushFacts(state, selected, member, now) : undefined
  const { head, health, receiver } = facts ?? {}
  const notice = head?.push_notice
  // Only what was observed, never what is configured: a receiver that scanned while mail waited, and when. The
  // observation is dropped when the receiver changes. Nothing here says a receiver is online.
  const observation = receiver
    ? facts?.seen !== undefined
      ? { status: "last_observed" as const, at: facts.seen, age_ms: Math.max(0, now - facts.seen) }
      : { status: "unverified" as const }
    : undefined
  const pairing = facts?.pairing ? true : undefined
  if (pairing) guidance.push("Codex pairing is pending. Run the one-use command in the intended local profile.")
  if (receiver)
    guidance.push("Configured push receiver " + receiver + ". Confirm it is running with a new challenge and a reply.")
  if (head && health && health !== "none")
    guidance.push(
      health === "in_progress"
        ? "A push notification is being handed to the receiver. The original mail is still pending."
        : health === "sent"
          ? "The push notification was sent. The original mail is still pending. Verify the receiver before any retry."
          : health === "due"
            ? "The push notification is past its renewal time. A running receiver renews it once; the original mail is still pending."
            : (health === "uncertain"
                ? "The notification outcome is uncertain, so it is not sent again automatically."
                : `Automatic notices stopped (limit ${MAX_NOTICES} per message, or the message already has delivery evidence).`) +
              " The original mail is still pending. Check the original session, then retrieve it there with its own linked pull, or deliberately reset this member's notices in this channel with linked unwatch followed by linked watch. That reset is broad, not a repair of one alert, and it refuses while delivery is in flight or uncertain.",
    )
  if (receiver && observation?.status === "unverified")
    guidance.push("No receiver has been observed yet. Configuration alone does not show that anything is listening.")
  const ok = !conflict && (!verify || !!exchange)
  return result(
    json,
    ok ? 0 : 1,
    {
      ok,
      completed,
      providers,
      connectors,
      registration,
      project_binding: binding,
      membership:
        id && channel ? (!member ? "absent" : conflict ? "conflict" : member.stale ? "stale" : "joined") : null,
      pin: id ? pinStatus(pin, conflict) : null,
      delivery_mode: !conflict ? member?.delivery_mode : undefined,
      configured_receiver: receiver,
      pairing_pending: pairing,
      pending_notice:
        head && health && health !== "none"
          ? {
              ...(notice ? { state: notice.state, at: notice.at } : {}),
              ...(notice?.expires_at !== undefined ? { expires_at: notice.expires_at } : {}),
              ...(head.push_issues !== undefined ? { issues: head.push_issues } : {}),
              health,
              pending_age_ms: Math.max(0, now - head.timestamp),
            }
          : undefined,
      receiver_observation: observation,
      channel: channel ? { name: channel, status: channelStatus, members: selected?.members.length ?? 0 } : null,
      coordination_stopped: stopped,
      exchange,
      challenge,
      guidance,
    },
    [
      ...completed,
      ...providerLines(providers),
      ...(channel ? ["Channel " + channel + "   " + channelStatus, note] : []),
      "Host authentication, model execution and current reachability remain unverified.",
      ...guidance,
    ],
  )
}

/** All answers are collected before the first mutation. Blank input declines an action. */
export async function guidedInit(
  initialProject: string,
  question: (prompt: string) => Promise<string>,
  projectSelected = false,
): Promise<CommandResult> {
  const ask = async (prompt: string) => (await question(prompt)).trim()
  const answer = projectSelected ? "" : await ask("Project directory [" + JSON.stringify(initialProject) + "] ")
  const projectDir = resolve(answer || initialProject)
  if (!inspectProjectDocuments(projectDir)) return refused(false, "Choose an existing project directory.")
  const { providers } = await discover(projectDir)
  const host = await ask(
    ["Project " + JSON.stringify(projectDir), ...providerLines(providers), "Integration ID (blank to skip) "].join(
      "\n",
    ),
  )
  if (host && !providers.some((p) => p.id === host)) return refused(false, "Choose an integration from the list.", 2)
  const args = new Map<string, string>()
  if (host) {
    args.set("host", host)
    const prompt =
      host === "claude-desktop"
        ? "Prepare local MCPB files for Claude Desktop? Packing and import remain manual. [y/N] "
        : "Install the project configuration for " + host + "? [y/N] "
    if (/^y(es)?$/i.test(await ask(prompt))) args.set("install", "1")
    if (pinnable.has(host)) {
      const member = await ask("Member ID to register (blank to skip) ")
      if (member) {
        args.set("id", member)
        const role = await ask("Role label (blank to choose at join) ")
        if (role) args.set("role", role)
        if (
          hasNativeMcpIdentity(host) &&
          bindingSession(projectDir, host, member) &&
          /^y(es)?$/i.test(await ask("Bind to the native session in this host environment? [y/N] "))
        )
          args.set("bind-current", "1")
      }
    }
  }
  const channel = await ask("Channel name (blank to skip) ")
  if (channel) {
    args.set("channel", channel)
    if (/^y(es)?$/i.test(await ask("Create this channel if missing? [y/N] "))) args.set("create-channel", "1")
  }
  const actions = [
    args.has("install") ? (host === "claude-desktop" ? "prepare local MCPB files" : "install configuration") : "",
    args.has("id") ? "register member" : "",
    args.has("create-channel") ? "create channel" : "",
  ].filter(Boolean)
  if (
    actions.length &&
    !/^y(es)?$/i.test(await ask("Apply to " + JSON.stringify(projectDir) + " (" + actions.join(", ") + ")? [y/N] "))
  )
    return refused(false, "Setup cancelled before making changes.")
  return initialize(projectDir, args)
}

async function interactive(projectDir: string, explicit: boolean) {
  const terminal = createInterface({ input: process.stdin, output: process.stdout })
  const abort = new AbortController()
  terminal.once("SIGINT", () => abort.abort())
  terminal.once("close", () => abort.abort())
  try {
    return await guidedInit(projectDir, (prompt) => terminal.question(prompt, { signal: abort.signal }), explicit)
  } finally {
    terminal.close()
  }
}

export async function onboardingCommand(
  command: ProjectCommand,
  argv: string[],
  projectDir: string,
): Promise<CommandResult> {
  const request = projectRequest(command, argv, projectDir)
  if ("code" in request) return request
  const { args, target, json } = request
  try {
    if (command !== "init") return await diagnosticCommand(command, args, target)
    if (process.stdin.isTTY && process.stdout.isTTY && [...args.keys()].every((key) => key === "project"))
      return await interactive(target, args.has("project"))
    return await initialize(target, args)
  } catch {
    return projectFailure(json)
  }
}
