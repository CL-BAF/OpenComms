/** The CLI can prepare project configuration, a pin and an empty channel.
 * Only the actual host sessions may join it and exchange peer messages. */
import { randomBytes } from "node:crypto"
import { relative, resolve } from "node:path"
import { createInterface } from "node:readline/promises"
import { diagnosticVersion, inspectProjectDocuments, logDiagnostic } from "../core/diagnostics.js"
import { createSessionAsOperator, handoverRecipient, normalizeChannelName, normalizeRole } from "../core/engine.js"
import { validNativeSession } from "../core/identity.js"
import { StateStore } from "../core/store.js"
import type { Channel, Member, MessageEnvelope, State } from "../core/types.js"
import { registerProjectMember } from "../integrations/member-registration.js"
import { createDefaultManager } from "../integrations/registry.js"
import { inspectIntegrations } from "../integrations/verification.js"
import { compareVersions } from "../integrations/versioning.js"
import { hostSessionId, isValidMemberId, loadMemberPin, matchesProjectPin } from "../mcp/identity.js"
import { VERSION } from "../version.js"
import {
  diagnosticCommand,
  refused,
  result,
  type CommandResult,
  type Options,
  type ProjectCommand,
} from "./diagnostic-command.js"
import { bindProject } from "./project-binding.js"
import { REVIEW_PROJECT, joinCommandFor } from "./join-command.js"

const usage: Record<ProjectCommand, string> = {
  init: "init [--non-interactive] [--host <id>] [--install] [--id <member>] [--role <role>] [--session <native> | --bind-current] [--channel <name>] [--create-channel] [--status | --verify [--peer <member>] [--challenge <hex>]]",
  doctor: "doctor [--fix] [--port <number>]",
  diagnostics: "diagnostics [--limit <1-500>]",
  backup: "backup [--store state|orchestrator|both]",
  restore: "restore --store state|orchestrator --file <backup-name> --confirm",
}
const options: Record<ProjectCommand, { flags: string[]; values: string[] }> = {
  init: {
    flags: [
      "install",
      "bind-current",
      "bind-project",
      "confirm",
      "create-channel",
      "status",
      "verify",
      "non-interactive",
    ],
    values: ["host", "id", "role", "session", "channel", "peer", "challenge", "revision"],
  },
  doctor: { flags: ["fix"], values: ["port"] },
  diagnostics: { flags: [], values: ["limit"] },
  backup: { flags: [], values: ["store"] },
  restore: { flags: ["confirm"], values: ["store", "file"] },
}
const pinnable = new Set(["claude-code", "codex", "gemini-cli"])

/** Reject invalid switches and duplicate arguments before performing any action. */
function parse(command: ProjectCommand, argv: string[], projectDir: string): Map<string, string> | null {
  const args = new Map<string, string>()
  const { flags, values } = options[command]
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]!
    if (!token.startsWith("--")) return null
    const name = token.slice(2)
    if (args.has(name)) return null
    if (["help", "json", ...flags].includes(name)) args.set(name, "1")
    else if (name === "project" || values.includes(name)) {
      const value = argv[++i]
      if (!value?.trim() || value.startsWith("--") || /[\x00-\x1f\x7f]/.test(value)) return null
      if (name === "project" && relative(projectDir, resolve(value)) !== "") return null
      args.set(name, value)
    } else return null
  }
  return args
}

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
  const matched = new Map<string, boolean>()
  const pinned = (member: Member) => {
    if (!matched.has(member.session_id))
      matched.set(
        member.session_id,
        matchesProjectPin(projectDir, member.session_id, member.host, member.host_session_id),
      )
    return matched.get(member.session_id)
  }
  const received = (msg: MessageEnvelope, member: Member) =>
    msg.channel_id === channel.id &&
    msg.recipient_session_id === member.session_id &&
    !member.stale &&
    ["cli", "mcp"].includes(member.surface) &&
    (member.surface !== "mcp" || pinned(member)) &&
    !msg.operator_origin &&
    msg.sender_session_id !== "operator" &&
    msg.message_type !== "system" &&
    msg.delivery_status === "delivered" &&
    (msg.delivery_method === "pull" || msg.delivery_method === "push") &&
    msg.attempts > 0 &&
    msg.delivery_recipient === handoverRecipient(member) &&
    msg.timestamp >= member.joined_at &&
    Number.isSafeInteger(msg.delivered_at) &&
    msg.delivered_at! >= msg.timestamp &&
    msg.delivered_at! <= Date.now() &&
    state.delivered_to[msg.message_id]?.includes(member.session_id)
  const replies = Object.values(state.messages)
    .filter((m) => m.channel_id === channel.id && m.reply_to && m.delivery_status === "delivered")
    .sort((a, b) => b.timestamp - a.timestamp)
  for (const reply of replies) {
    const question = state.messages[reply.reply_to!]
    if (
      !question ||
      question.reply_to ||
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
      native_ids_recorded: !!sender.host_session_id && !!responder.host_session_id,
      challenge_matched: !!challenge,
    }
  }
  return null
}

function setupGuidance(
  host: string | undefined,
  channel: string | undefined,
  role: string | undefined,
  challenge: string | undefined,
  canJoin: boolean,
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
      "Import the extension in Claude Desktop and approve its MCP tools. Native conversation identity is unavailable.",
    )
  else if (host === "opencode")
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
  if (channel && challenge) {
    lines.push(
      "Ask the two hosts separately to exchange the following test on channel " + channel + ".",
      "Have the first host use opencomms_send to target the second member with the exact text OpenComms check " +
        challenge,
      "Have the second host receive the message and use opencomms_send with reply_to set to its message ID. Send OpenComms reply " +
        challenge +
        " <fresh-hex> using a distinct 8–64 character lowercase hex value.",
      "Use opencomms_pull in each MCP host as needed. A preview cannot confirm delivery.",
      "From the same project run opencomms init --verify --channel " + channel + " --challenge " + challenge,
    )
  }
  return lines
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
  if (host && !manager.get(host)) return invalid("Choose an integration listed by opencomms init --status.")
  if (install && !host) return invalid("Choose --host <id> before installing.")
  if (verify && args.has("status")) return invalid("Choose --status or --verify.")
  if ((id && !isValidMemberId(id)) || (peer && !isValidMemberId(peer)) || (id && id === peer))
    return invalid("Use distinct, non-reserved member identifiers.")
  if (role && !normalizeRole(role)) return invalid("Use a 1–32 character role starting with a letter.")
  if ((verify || create) && !channel) return invalid("Choose --channel <name>.")
  if (channel && "error" in joinCommandFor(channel))
    return invalid("Choose a valid channel name of up to 64 characters.")
  if (register && (!host || !pinnable.has(host)))
    return invalid("Register a pin with --host claude-code, codex or gemini-cli. Other hosts require their own setup.")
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
  const native = args.has("bind-current") ? hostSessionId(host!) : args.get("session")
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
  if (previous && relative(previous.worktree, projectDir) !== "")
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
      completed.push("Configuration installed for " + host + ".")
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
    registration = { binding: registered.binding, configuration: registered.config }
    completed.push("Member pin saved. Native binding " + registered.binding + ".")
    if (registered.config === "other-member")
      completed.push("An existing default was preserved. This member needs separate host configuration.")
    if (registered.config === "absent")
      completed.push("Install the host integration and register this same ID again to configure MCP.")
  }
  if (create && channel) {
    const store = new StateStore(projectDir)
    const created = await store.withLock(() => {
      const state = store.load()
      if (state.recovery_required) return "unavailable"
      const existing = state.channels[channel]
      if (existing)
        return existing.lifecycle === "active" && relative(existing.worktree, projectDir) === ""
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
  if (selected && relative(selected.worktree, projectDir) !== "")
    return incomplete("This channel belongs to a different worktree. Keep the original host in its project.")
  const pin = id ? loadMemberPin(projectDir, id) : null
  const member = selected?.members.find((m) => m.session_id === id)
  // A restore may replace channel state without replacing a newer project
  // pin. Retain both records for operator review. Never suggest joining or
  // sending a challenge through that conflicting route.
  const conflict = !!(
    (host && pin && host !== pin.host) ||
    (host && member && host !== member.host) ||
    (member &&
      (member.surface === "mcp" || pin) &&
      !matchesProjectPin(projectDir, member.session_id, member.host, member.host_session_id))
  )
  const exchange = selected && state && !conflict ? observedExchange(projectDir, state, selected, args) : null
  const stopped = !!(state?.coordination_stopped || current.orchestration.value?.coordination?.stopped)
  const challenge =
    !readOnly && !conflict && host !== "chatgpt" && selected?.lifecycle === "active" && !selected.paused && !stopped
      ? randomBytes(12).toString("hex")
      : undefined
  const channelStatus = selected ? (selected.paused ? "paused" : selected.lifecycle) : channel ? "absent" : null
  const guidance = conflict
    ? [
        "The selected host, project pin or stored membership conflicts. Run opencomms doctor and verify the original session before reconnecting or resuming.",
      ]
    : verify
      ? exchange
        ? ["Confirm the exchange in the intended host sessions."]
        : [
            "Check the reply link, member IDs and challenge. If either session changed or the messages predate endpoint tracking, exchange a fresh challenge in the intended sessions.",
          ]
      : setupGuidance(host, channel, role, challenge, !member && !stopped && channelStatus === "active")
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
    ? "Local records confirm a delivered message and a correlated reply."
    : "No matching two-way delivery recorded."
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
      pin: id ? (!pin ? "absent" : conflict ? "conflict" : pin.host_session_id ? "bound" : "unbound") : null,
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
    if (/^y(es)?$/i.test(await ask("Install the project configuration for " + host + "? [y/N] ")))
      args.set("install", "1")
    if (pinnable.has(host)) {
      const member = await ask("Member ID to register (blank to skip) ")
      if (member) {
        args.set("id", member)
        const role = await ask("Role label (blank to choose at join) ")
        if (role) args.set("role", role)
        if (
          hostSessionId(host) &&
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
    args.has("install") ? "install configuration" : "",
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
  const json = argv.includes("--json")
  if (!Object.hasOwn(usage, command)) return refused(json, "Unknown project command.", 2)
  const help =
    "opencomms " +
    usage[command] +
    " [--project <dir>] [--json]" +
    (command === "init"
      ? "\nopencomms init --bind-project --project <original-root> [--revision <reviewed-value> --confirm] [--json]"
      : "")
  const args = parse(command, argv, projectDir)
  if (!args) return refused(json, help, 2)
  if (args.has("help")) return result(json, 0, { usage: help }, [help])
  if (!projectDir.trim()) return refused(json, "Select an existing project directory.", 2)
  const target = resolve(projectDir)
  try {
    if (command !== "init") return await diagnosticCommand(command, args, target)
    if (process.stdin.isTTY && process.stdout.isTTY && [...args.keys()].every((key) => key === "project"))
      return await interactive(target, args.has("project"))
    return await initialize(target, args)
  } catch {
    return refused(
      json,
      "Operation interrupted. Inspect the selected project, permissions and existing changes before retrying.",
    )
  }
}
