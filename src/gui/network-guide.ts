/** Shared presentation rules for the keyboard and graphical clients.
 * The helpers are also embedded in the offline webview. They have no ambient authority. */
import type { AuditEntry, Fields, MethodSpec, OwnerMethod } from "../network/contract.js"

export interface NetworkAgent {
  name: string
  address: string
  capabilities: string[]
  status: "active" | "expired" | "revoked"
  presence: string
  expires: number | null
}
export interface NetworkPeer {
  id: string
  direction: "invited" | "accepted" | null
  invitation_file: string | null
  host: string
  port: number
  status: string
  expires: number
  accept_by: number | null
  last_contact: number | null
  next_attempt: number | null
  failures: number
  clock_delayed: number
}
interface SetupBase {
  version: number
  policy: string
  folder: string
  host: string
  port: number
  clients: Record<string, string>
}
export interface SetupPending extends SetupBase {
  initialized: false
  pending_setup?: boolean
  recovery_id?: string
  name?: string
}
export interface SetupReady extends SetupBase {
  initialized: true
  name: string
  node: string
  owned: boolean
  external: boolean
  listening: boolean
  paused: boolean
  recovery_id: string | null
  routing_issue: boolean
  traffic?: {
    pending: number
    queued: number
    alerts: number
    acknowledgements: number
    clock_delayed: number
    deferred: number
    protected_receipts: number
    expired: number
    retained: number
    capacity: number
  }
  receipts?: { files: number; checked: number; issues: string[] }
  notifications: string
  limits: { rate: number; queue: number; ttl: number }
  tasks?: {
    capacity: number
    max_open_per_master: number
    total: number
    open: number
    alerts: number
    decisions: number
    blocked: number
    channels: Array<{ channel: string; open: number; blocked: number; decisions: number }>
  }
  agents: NetworkAgent[]
  peers: NetworkPeer[]
  staged: { files: string[]; truncated: boolean; unavailable: boolean }
  audit: Array<{ at: number; action: string; detail: string }>
  audit_total: number
  changes?: AuditEntry[]
  changes_retained?: number
  channels: Array<{
    name: string
    limit: number
    master: string | null
    members: Array<{ member: string; access: string; notifications: string; since: number }>
  }>
}
export type NetworkSnapshot = SetupReady | SetupPending
export type NetworkField = {
  key: string
  label: string
  value: string
  help?: string
  example?: string
  options?: [string, string][]
  /** Full peer addresses must belong to a mutually enrolled node. */
  remoteNodes?: string[]
  localNode?: string
  exclude?: string[]
  excludeError?: string
  optional?: boolean
}
export type NetworkGuide = {
  title: string
  description: string
  method: OwnerMethod
  submit: string
  fixed: Fields
  fields: NetworkField[]
  details: string[]
  /** Never include peer text in the trusted description, fixed parameters or form values. */
  evidence?: { label: string; framed: string; at?: number }[]
  caution?: string
  danger?: boolean
  avoid?: { host: string; port: number }
}

export function networkGuide(action: string, s: NetworkSnapshot, target = ""): NetworkGuide | null {
  const nameHelp = "Start with a lowercase letter. Use up to 32 lowercase letters, digits, dashes or underscores."
  const port = { key: "port", label: "Port", value: String(s.port), help: "Use an available port from 1 to 65535." }
  const address = (host: string, port: number) => (host.includes(":") ? "[" + host + "]" : host) + ":" + port
  const here = address(s.host, s.port)
  const local = s.host.startsWith("127.") || s.host === "::1"
  const days = {
    key: "days",
    label: "Credential lifetime in days",
    value: "30",
    help: "Choose 1 to 365 days. A new credential keeps the same agent address.",
  }
  const answer = (
    method: OwnerMethod,
    title: string,
    description: string,
    properties: Partial<NetworkGuide> = {},
  ): NetworkGuide => ({
    method,
    title,
    description,
    submit: title,
    fixed: {},
    fields: [],
    details: [],
    ...properties,
  })
  if (!s.initialized) {
    if (s.pending_setup)
      return action === "finish" && s.recovery_id
        ? answer(
            "node.recover",
            "Finish setup",
            "The first save stopped before it finished. Restore this node using the saved setup record. The listener stays off.",
            { fixed: { id: s.recovery_id }, details: ["Node name · " + s.name, "Listen address · " + here, s.folder] },
          )
        : null
    if (action === "create")
      return answer(
        "node.init",
        "Create node",
        "Choose a name for this computer. The node is shared across your projects. You can connect other computers later.",
        {
          fields: [{ key: "name", label: "Node name", value: "", example: "studio", help: nameHelp }, port],
          details: ["This computer only · " + s.host, "The listener stays off until you start it.", s.folder],
        },
      )
    return null
  }
  const identity = [s.name + " · " + here]
  if (action === "start" && !s.owned && !s.external && !s.recovery_id)
    return answer(
      "node.start",
      "Start listener",
      "Registered agents can connect while this console is running. Each channel requires separate access.",
      {
        details: identity,
        caution: local
          ? undefined
          : "This address is reachable from other computers if your firewall permits it. Check network access before starting.",
      },
    )
  if (action === "stop" && s.owned)
    return answer(
      "node.stop",
      "Stop listener",
      "Disconnect this console’s listener. Saved messages, credentials and channel access stay in this profile.",
      { details: identity, danger: true },
    )
  if (action === "recover" && s.recovery_id && !s.owned)
    return answer(
      "node.recover",
      "Check reservation",
      "Check whether the previous listener has exited. Clear the old reservation only if this endpoint is free or the address is no longer present.",
      { fixed: { id: s.recovery_id }, details: identity },
    )
  if (action === "pause" && !s.paused)
    return answer(
      "node.pause",
      "Pause network",
      "Suspend new messages, delivery and task work on this node. This cannot interrupt a running process or stop other nodes.",
      { fixed: { paused: true }, details: identity, danger: true },
    )
  if (action === "resume" && s.paused)
    return answer(
      "node.pause",
      "Resume network",
      "Allow new messages and task work. Pending deliveries can resume when the listener is running.",
      { fixed: { paused: false }, details: identity },
    )
  if (action === "settings") {
    const fixed = !!(s.external || s.owned || s.recovery_id)
    return answer(
      "node.configure",
      "Network settings",
      fixed
        ? "Stop the listener or clear its old reservation to change the address. Delivery settings can change now."
        : "Use 127.0.0.1 for this computer. For other computers, choose a specific IP address assigned to this machine.",
      {
        submit: "Save settings",
        details: ["Current · " + identity[0]],
        fields: [
          ...(fixed
            ? []
            : [
                {
                  key: "host",
                  label: "Listen address",
                  value: s.host,
                  help: "One IPv4 or IPv6 address. Wildcards are disabled.",
                },
                port,
              ]),
          {
            key: "rate",
            label: "Requests per minute",
            value: String(s.limits.rate),
            help: "1 to 3600 for each connected identity.",
          },
          {
            key: "queue",
            label: "Queue size per recipient",
            value: String(s.limits.queue),
            help: "0 to 1000 messages. Setting zero can block new messages.",
          },
          {
            key: "ttl",
            label: "Message lifetime in hours",
            value: String(s.limits.ttl),
            help: "1 to 168 hours for new undelivered messages.",
          },
          {
            key: "notifications",
            label: "Operator alerts",
            value: s.notifications,
            options: [
              ["all", "All messages"],
              ["high", "High and urgent"],
              ["urgent", "Urgent only"],
              ["off", "Off"],
            ],
            help: "Controls the network alert count. Agent subscriptions are separate.",
          },
        ],
        caution: fixed
          ? undefined
          : "After an address or port change, update each client and tell peer administrators the new endpoint.",
      },
    )
  }
  if (action === "register")
    return answer(
      "agents.register",
      "Register agent",
      "Create a private connection file for one agent. A new agent has no channel access.",
      {
        fields: [
          {
            key: "agent",
            label: "Agent name",
            value: "",
            example: "reviewer",
            help: nameHelp,
            exclude: s.agents.map((agent) => agent.name),
            excludeError: "This name is reserved. Select that agent to replace or restore its credential.",
          },
          {
            key: "capabilities",
            label: "Capabilities",
            value: "",
            example: "testing, writing",
            help: "Up to 16 distinct lowercase labels, separated by commas. Labels grant no permissions.",
            optional: true,
          },
          days,
        ],
        details: identity,
      },
    )
  const agent = s.agents.find((a) => a.name === target)
  if (!agent) return null
  const fixed = { agent: agent.name },
    details = [agent.address]
  if (action === "rotate")
    return answer(
      "agents.rotate",
      agent.status === "revoked" ? "Restore agent" : "Replace credential",
      agent.status === "revoked"
        ? "Issue a new connection file for the same address. The old channel grants stay revoked."
        : "Invalidate the previous connection file. Existing channel access stays in place.",
      {
        fixed,
        details,
        fields: [days],
        caution: "Update the connection settings in every client that uses this agent.",
      },
    )
  if (action === "revoke" && agent.status !== "revoked") {
    const grants = s.channels.flatMap((c) => {
      const member = c.members.find((m) => m.member === agent.address)
      return member ? [c.name + " · " + member.access + (c.master === agent.address ? " · coordinator" : "")] : []
    })
    return answer(
      "agents.revoke",
      "Revoke agent",
      "Invalidate the credential and withdraw all memberships. Pending deliveries and unfinished assignments involving this agent will be cancelled.",
      { fixed, details: [...details, "Memberships to remove · " + grants.length, ...grants], danger: true },
    )
  }
  return null
}

/** Scoped to exactly one selected channel. No implicit members, even on a single-user node. */
export function networkChannelGuide(action: string, s: SetupReady, name = "", target = ""): NetworkGuide | null {
  if (action === "new-channel")
    return {
      method: "channels.create",
      title: "Create channel",
      submit: "Create channel",
      description: "Choose a domain and a room. Start with no members, then decide who can participate.",
      fixed: {},
      details: ["Node · " + s.name + " (" + s.node + ")"],
      fields: [
        {
          key: "channel",
          label: "Domain / channel",
          value: "",
          example: "studio/dev",
          exclude: s.channels.map((c) => c.name),
          excludeError: "This channel already exists. Choose it from the channel list or enter a new name.",
          help: "Use domain/room. Start both names with a lowercase letter. Each allows 1–32 letters, digits, dashes or underscores.",
        },
        {
          key: "members",
          label: "Member limit",
          value: "8",
          help: "Choose 2 to 32. Count local and remote agents together.",
        },
      ],
    }
  const c = s.channels.find((item) => item.name === name)
  if (!c) return null
  const channel = c.name
  const details = ["Channel · " + channel, "Node · " + s.name + " (" + s.node + ")"]
  const known = c.members.map((m) => m.member)
  const peers = s.peers.filter((p) => p.accept_by === null && p.status !== "expired").map((p) => p.id)
  if (action === "add-local" || action === "add-remote") {
    if (known.length >= c.limit) return null
    const remote = action === "add-remote"
    const choices = s.agents.filter((a) => a.status === "active" && !known.includes(a.address))
    if (remote ? !peers.length : !choices.length) return null
    const member: NetworkField = remote
      ? {
          key: "member",
          label: "Remote agent address",
          value: "",
          example: "name@node",
          help: "Copy the full address from the agent’s home node. Only enrolled nodes are eligible.",
          remoteNodes: peers,
          exclude: known,
        }
      : {
          key: "member",
          label: "Local agent",
          value: "",
          options: [
            ["", "Choose an agent"],
            ...choices.map((a): [string, string] => [a.address, a.name + " · " + a.presence]),
          ],
        }
    return {
      method: "permissions.grant",
      title: remote ? "Add remote agent" : "Add local agent",
      submit: "Grant access",
      description:
        "Members can discover each other and receive messages addressed to them. Sending requires write access.",
      details,
      fixed: { channel },
      fields: [
        member,
        {
          key: "access",
          label: "Channel access",
          value: "read",
          options: [
            ["read", "Read only"],
            ["write", "Read and send"],
          ],
          help: "Neither choice gives access to files, credentials or tools.",
        },
      ],
      ...(remote
        ? {
            caution:
              "Verify the complete address with the other operator. Both nodes must grant the participating addresses access to the same channel.",
          }
        : {}),
    }
  }
  const row = c.members.find((m) => m.member === target)
  if (!row) return null
  const local = s.agents.find((a) => a.address === row.member)
  const fixed = { channel, member: row.member }
  details.push("Member · " + row.member)
  if (c.master === row.member) details.push("This agent is the channel coordinator.")
  if (action === "remove-member")
    return {
      method: "permissions.revoke",
      title: "Remove member",
      submit: "Remove access",
      danger: true,
      description:
        "Withdraw this membership and cancel pending deliveries and unfinished assignments involving this address in this channel.",
      caution:
        "Rejoining creates a new grant. It does not restore earlier messages. Actions already taken outside OpenComms are unaffected.",
      fixed,
      details,
      fields: [],
    }
  if (action === "change-access") {
    const lower = row.access === "write"
    if (!lower && !(local ? local.status === "active" : peers.includes(row.member.split("@")[1] || ""))) return null
    const label = lower ? "Make read-only" : "Allow sending"
    return {
      method: "permissions.grant",
      title: label,
      submit: label,
      fixed: { ...fixed, access: lower ? "read" : "write" },
      details,
      fields: [],
      danger: lower,
      description: lower
        ? "Cancel queued sends and unfinished assignments involving this agent. Clear its coordinator role if set. Messages already in an inbox stay there."
        : "Allow this agent to send direct and group messages here. This does not designate a coordinator or grant tool access.",
    }
  }
  if (action === "member-alerts" && local)
    return {
      method: "permissions.notify",
      title: "Message alerts",
      submit: "Save alerts",
      description:
        "Choose which messages appear as alerts for this agent. All deliveries remain in its inbox. The agent can adjust this choice later.",
      fixed: { channel, agent: local.name, expected: row.notifications },
      details,
      fields: [
        {
          key: "notifications",
          label: "Alert threshold",
          value: row.notifications,
          options: [
            ["all", "All messages"],
            ["high", "High and urgent"],
            ["urgent", "Urgent only"],
            ["off", "Off"],
          ],
        },
      ],
    }
  return null
}

export type NetworkReview = { params: Fields; lines: string[] } | { error: string; key: string }

/** Match the record the operator reviewed. Unknown receipts never confirm a change. */
export function networkReceipt(method: string, data: Fields | null | undefined, s: NetworkSnapshot, params: Fields) {
  if (!data || typeof data !== "object" || Array.isArray(data) || data.error != null || data.outcome != null)
    return false
  if (method === "node.init" || (method === "node.recover" && !s.initialized)) {
    return (
      !s.initialized &&
      data.initialized === true &&
      data.host === s.host &&
      typeof data.node === "string" &&
      /^[a-f0-9]{32}$/.test(data.node) &&
      (method === "node.init"
        ? !s.pending_setup && data.name === params.name && data.port === params.port
        : s.pending_setup === true && data.node === s.recovery_id && data.name === s.name && data.port === s.port)
    )
  }
  if (!s.initialized) return false
  const changed =
    data.changed === true &&
    typeof data.policy === "string" &&
    data.policy.startsWith(s.node + "-") &&
    data.policy !== s.policy
  switch (method) {
    case "node.start":
      return data.listening === true && data.node === s.node && data.host === s.host && data.port === s.port
    case "node.stop":
      return data.listening === false
    case "node.recover":
      return data.recovered === true && data.listening === false
    case "node.sync":
      return data.synchronized === true
    case "node.pause":
      return changed && data.paused === params.paused
    case "node.configure":
    case "agents.revoke":
      return changed
    case "agents.register":
    case "agents.rotate":
      return changed && data.agent === params.agent + "@" + s.node && Number.isSafeInteger(data.expires)
    case "channels.create":
      return changed && data.channel === params.channel
    case "permissions.grant":
      return (
        changed && data.channel === params.channel && data.member === params.member && data.access === params.access
      )
    case "permissions.revoke":
      return changed && data.channel === params.channel && data.member === params.member
    case "permissions.notify":
      return (
        changed &&
        data.channel === params.channel &&
        data.member === params.agent + "@" + s.node &&
        data.notifications === params.notifications
      )
    default:
      return false
  }
}
/** Present the exact normalized inputs in both clients. The service performs final validation. */
export function networkReview(guide: NetworkGuide, raw: Fields, spec: MethodSpec): NetworkReview {
  const params = { ...guide.fixed }
  const lines = [...guide.details]
  for (const field of guide.fields) {
    const key = field.key
    const input = typeof raw[key] === "string" ? raw[key].trim() : ""
    const rule = spec.fields[key]
    const invalid = (hint: string) => ({ key, error: field.label + " — " + hint })
    if (!rule) return invalid("Update the console and try again.")
    if (!input && field.optional) continue
    if (!input) return invalid("Enter a value.")
    if (field.remoteNodes && !field.remoteNodes.includes(input.split("@")[1] || ""))
      return invalid("Use a full address from an enrolled remote node.")
    if (field.localNode === input) return invalid("Enter a different node ID. This ID belongs to this computer.")
    if (field.exclude?.includes(input))
      return invalid(
        field.excludeError || "This address already has access. Use its membership controls to make changes.",
      )
    if (key === "capabilities") {
      const labels = input.split(",").map((v) => v.trim())
      if (labels.length !== new Set(labels).size) return invalid("List each capability only once.")
    }
    const choice = field.options?.find(([value]) => value === input)
    if (field.options && !choice) return invalid("Choose a listed value.")
    const value = rule.type === "integer" ? Number(input) : input
    if (typeof value === "number") {
      if (
        !/^[0-9]+$/.test(input) ||
        !Number.isSafeInteger(value) ||
        value < (rule.minimum ?? 0) ||
        value > (rule.maximum ?? Infinity)
      )
        return invalid("Use a whole number from " + rule.minimum + " to " + rule.maximum + ".")
    } else if (
      (rule.pattern && !new RegExp(rule.pattern).test(input)) ||
      input.length > (rule.maxLength ?? Infinity) ||
      /[\x00-\x1f\x7f-\x9f\u2028\u2029\u202a-\u202e\u2066-\u2069]/.test(input)
    )
      return invalid(field.help || rule.description)
    params[key] = value
    const label = choice ? choice[1] : value
    lines.push(
      field.label + " · " + label + (choice && input.includes("@") && label !== input ? " (" + input + ")" : ""),
    )
  }
  if (typeof params.host === "string") {
    const canonical = (ip: string) => new URL("http://" + (ip.includes(":") ? "[" + ip + "]" : ip) + "/").hostname
    try {
      const input = params.host
      if (
        !/^[a-fA-F0-9.:]{2,45}$/.test(input) ||
        (!input.includes(":") && (!/^\d+\.\d+\.\d+\.\d+$/.test(input) || canonical(input) !== input))
      )
        throw new Error()
      const literal = canonical(input)
      // Match the service's unicast policy before asking the operator for confirmation.
      if (
        literal.startsWith("[")
          ? literal !== "[::1]" && /^\[(?:::|ff[0-9a-f]{2}:)/.test(literal)
          : Number(literal.split(".")[0]) === 0 || Number(literal.split(".")[0]) >= 224
      )
        throw new Error()
      if (guide.avoid && guide.avoid.port === params.port && canonical(guide.avoid.host) === literal)
        return { key: "port", error: "Choose the other node’s address and port. This endpoint belongs to this node." }
    } catch {
      return { key: "host", error: "Use a specific IPv4 or IPv6 address without a scheme, port or brackets." }
    }
  }
  return { params, lines }
}

/** Short descriptions for the operator's local audit records. Leave unknown action names intact. */
export function networkAuditTitle(action: string) {
  const names: Record<string, string> = {
    "node.init": "Node created",
    "node.configure": "Settings updated",
    "node.pause": "Pause setting changed",
    "node.start": "Listener started",
    "node.stop": "Listener stopped",
    "node.recover": "Node recovered",
    "agents.register": "Agent registered",
    "agents.rotate": "Credential replaced",
    "agents.revoke": "Agent revoked",
    "channels.create": "Channel created",
    "channels.master": "Coordinator changed",
    "permissions.grant": "Channel access set",
    "permissions.revoke": "Member removed",
    "permissions.notify": "Message alerts updated",
    "peers.invite": "Node invited",
    "peers.accept": "Invitation accepted",
    "peers.confirm": "Node verified",
    "peers.configure": "Node address changed",
    "peers.revoke": "Node access withdrawn",
    "tasks.decide": "Operator decision",
    "tasks.cancel": "Task cancelled",
    "tasks.withdraw": "Assignment withdrawn",
  }
  return Object.hasOwn(names, action) ? names[action]! : action
}

/** A reservation in another process is not proof of a working listener. */
export function networkListener(s: SetupReady) {
  if (s.owned)
    return {
      label: s.listening ? "Listening" : "Listener error",
      level: s.listening ? "good" : "warn",
      action: "stop",
      button: "Stop listener",
    }
  if (s.external) return { label: "Owned by another process", level: "info", action: "", button: "" }
  if (s.recovery_id)
    return { label: "Check previous listener", level: "warn", action: "recover", button: "Check reservation" }
  return { label: "Stopped", level: "dim", action: "start", button: "Start listener" }
}
