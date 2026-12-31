/** Native messaging client. This command never infers an identity, profile or channel from a project. */
import { createInterface } from "node:readline"
import { jsonLine } from "../core/json-frames.js"
import { showFormatting } from "../core/display.js"
import { OpenCommsClient, type ClientOptions, type WatchOptions } from "../api.js"
import { OpenCommsOperator } from "../operator.js"
import { NETWORK_CLIENTS } from "../integrations/network-profiles.js"
import {
  AGENT_METHODS,
  API_VERSION,
  METHODS,
  NetworkError,
  OWNER_METHODS,
  isAgentMethod,
  isOwnerMethod,
  requireThat,
  schema,
  type Fields,
  type Method,
  type MethodSpec,
} from "../network/contract.js"

const usage = [
  "OpenComms network • API v1",
  "",
  "  opencomms network status",
  "  opencomms network init --name studio --confirm",
  "  opencomms network serve --confirm",
  "  opencomms network agents.register --agent writer --confirm",
  "  opencomms network profiles.export --agent writer --client stdio",
  "  opencomms network identity.get --credential <absolute-file>",
  "  opencomms network mcp --credential <absolute-file>",
  "  opencomms network watch --credential <absolute-file> [--channel <domain/room>]",
  "  opencomms network help <method>",
  "",
  "Use a separate terminal for the foreground listener. Ctrl+C or a line containing stop closes it.",
  "Use --json for automation. Use --stdin text or --stdin objective for private message input.",
  "An agent needs its own private credential file. Never paste a key on the command line.",
  "",
  "Operator methods",
  ...Object.keys(OWNER_METHODS).map((name) => "  " + name),
  "",
  "Agent methods",
  ...Object.keys(AGENT_METHODS).map((name) => "  " + name),
].join("\n")

const aliases = new Map([
  ["init", "node.init"],
  ["status", "node.status"],
  ["serve", "node.start"],
])
const flag = (key: string) => "--" + key.replaceAll("_", "-")
const explain = (spec: MethodSpec) =>
  Object.entries(spec.fields).map(([key, f]) =>
    [
      flag(key),
      f.type === "boolean" && key === "confirm" ? "" : (f.enum?.join("|") ?? "<" + f.type + ">"),
      f.optional ? "(optional)" : "",
      f.description,
    ]
      .filter(Boolean)
      .join(" "),
  )

function help(key: string | undefined, json: boolean) {
  const method = key ? (aliases.get(key) ?? key) : undefined
  if (!method)
    return json
      ? JSON.stringify({ ok: true, version: API_VERSION, operator: OWNER_METHODS, agent: AGENT_METHODS })
      : usage
  if (method === "mcp")
    return json
      ? JSON.stringify({ ok: true, method, flags: ["credential", "connect-ip", "connect-port", "timeout-ms"] })
      : "opencomms network mcp --credential <absolute-file> [--connect-ip <IP> --connect-port <port>] [--timeout-ms <ms>]\nStart the agent-only MCP server on standard input and output. The client controls its lifetime."
  if (method === "watch")
    return json
      ? JSON.stringify({ ok: true, method, flags: ["credential", "channel", "alerts", "interval-ms", "presence"] })
      : "opencomms network watch --credential <file> [--channel <domain/room>] [--alerts true|false] [--interval-ms <250-60000>] [--presence ready|busy]\nWatch unread messages. Notifications follow channel preferences by default. Acknowledge separately."
  requireThat(isOwnerMethod(method) || isAgentMethod(method), "invalid", "Unknown method. Run opencomms network help.")
  const spec = METHODS[method]
  const agent = isAgentMethod(method)
  if (json)
    return JSON.stringify({
      ok: true,
      version: API_VERSION,
      method,
      role: agent ? "agent" : "operator",
      description: spec.description,
      schema: schema(spec),
    })
  return [
    "opencomms network " + method,
    spec.description,
    ...explain(spec),
    ...(method === "profiles.export" ? ["Clients  " + Object.keys(NETWORK_CLIENTS).join(", ")] : []),
    agent
      ? "--credential <absolute-file>  Agent connection. Optional --connect-ip and --connect-port override the destination."
      : "--policy <revision>  Optional policy from node.status.",
    ...(method === "node.stop" || method === "node.sync"
      ? ["Use stop or sync in the terminal that owns the running listener."]
      : []),
  ].join("\n")
}

function positive(value: string) {
  requireThat(
    /^(0|[1-9]\d{0,15})$/.test(value) && Number.isSafeInteger(Number(value)),
    "invalid",
    "Expected a whole number.",
  )
  return Number(value)
}
function boolean(value: string) {
  requireThat(value === "true" || value === "false", "invalid", "Use true or false.")
  return value === "true"
}
async function readText() {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of process.stdin) {
    const b = Buffer.from(chunk)
    size += b.length
    requireThat(size <= 4098, "invalid", "Input exceeds the message limit.")
    chunks.push(b)
  }
  return new TextDecoder("utf8", { fatal: true })
    .decode(Buffer.concat(chunks))
    .replace(/\r\n/g, "\n")
    .replace(/\n$/, "")
}

export async function parseNetwork(method: Method | "watch" | "mcp", args: string[]) {
  const special = method === "watch" || method === "mcp"
  const agent = special || isAgentMethod(method)
  const fields: MethodSpec["fields"] = special ? {} : METHODS[method].fields
  const extras = new Set(agent ? ["credential", "connect_ip", "connect_port", "timeout_ms"] : ["policy"])
  if (method === "watch") for (const key of ["channel", "alerts", "interval_ms", "presence"]) extras.add(key)
  const params: Fields = {},
    controls: Record<string, string> = {}
  let stdin: string | undefined
  const seen = new Set<string>()
  for (let i = 0; i < args.length; i++) {
    const word = args[i]!
    requireThat(/^--[a-z][a-z0-9-]*$/.test(word), "invalid", "Expected a named option. See network help.")
    const key = word.slice(2).replaceAll("-", "_")
    requireThat(!seen.has(key), "invalid", "An option was supplied twice.")
    seen.add(key)
    if (key === "confirm" && Object.hasOwn(fields, key)) {
      params.confirm = true
      continue
    }
    const raw = args[++i]
    requireThat(raw !== undefined && !raw.startsWith("--"), "invalid", "Missing option value. See network help.")
    if (extras.has(key)) {
      controls[key] = raw
      continue
    }
    if (key === "stdin") {
      requireThat(
        (raw === "text" || raw === "objective") && Object.hasOwn(fields, raw),
        "invalid",
        "This method does not accept that input.",
      )
      stdin = raw
      continue
    }
    requireThat(Object.hasOwn(fields, key), "invalid", "Unknown option for this method. See network help.")
    const field = fields[key]!
    params[key] = field.type === "integer" ? positive(raw) : field.type === "boolean" ? boolean(raw) : raw
  }
  if (stdin) {
    requireThat(!seen.has(stdin), "invalid", "Pass either the field or its stdin source.")
    params[stdin] = await readText()
  }
  if (method === "node.status") params.receipt_check ??= "all"
  if (!agent) return { params, policy: controls.policy }
  requireThat(
    controls.credential,
    "invalid",
    "Supply --credential with the absolute path to this agent's private connection file.",
  )
  requireThat(
    (controls.connect_ip === undefined) === (controls.connect_port === undefined),
    "invalid",
    "Set both --connect-ip and --connect-port.",
  )
  const client: ClientOptions = {
    credential: controls.credential,
    ...(controls.connect_ip !== undefined
      ? { endpoint: { host: controls.connect_ip, port: positive(controls.connect_port!) } }
      : {}),
    ...(controls.timeout_ms !== undefined ? { timeoutMs: positive(controls.timeout_ms) } : {}),
  }
  const presence = controls.presence
  requireThat(presence === undefined || presence === "ready" || presence === "busy", "invalid", "Choose ready or busy.")
  const watch: WatchOptions = {
    channel: controls.channel,
    presence,
    ...(controls.alerts !== undefined ? { alerts: boolean(controls.alerts) } : {}),
    ...(controls.interval_ms !== undefined ? { intervalMs: positive(controls.interval_ms) } : {}),
  }
  return { params, client, watch }
}

function display(method: string, data: Fields) {
  if (method === "profiles.export")
    return [
      data.destination,
      "",
      data.content,
      "",
      "Keep these settings private. Review and merge only this entry.",
    ].join("\n")
  if (method === "node.start")
    return (
      "Listening on " +
      String(data.host) +
      " port " +
      String(data.port) +
      "\nNode " +
      String(data.node) +
      "\nType status, sync or stop. Ctrl+C also stops the listener."
    )
  if (method === "node.status" || method === "node.init") {
    if (!data.initialized)
      return data.pending_setup
        ? "Setup was interrupted. Check the node ID, then run opencomms network node.recover --id " +
            data.recovery_id +
            " --confirm"
        : "No messaging node in this profile.\nStart with opencomms network init --name studio --confirm"
    const agents = data.agents as Fields[],
      channels = data.channels as Fields[],
      peers = data.peers as Fields[],
      traffic = data.traffic as Fields,
      receipts = data.receipts as { files: number; checked: number; issues: string[] }
    return [
      String(data.name) + "  " + String(data.node),
      String(data.host) +
        " port " +
        data.port +
        "  " +
        (data.paused
          ? "paused"
          : data.listening
            ? "listening"
            : data.external
              ? "owned by another process"
              : "stopped"),
      agents.length +
        " agents • " +
        channels.length +
        " channels • " +
        peers.length +
        " peers • " +
        traffic.pending +
        " pending deliveries",
      ...agents.map((a) => "  " + a.address + "  " + a.status + "  " + a.presence),
      ...channels.map(
        (c) =>
          "  " +
          c.name +
          "  " +
          (c.members as Fields[]).length +
          " members" +
          (c.master ? "  coordinator " + c.master : ""),
      ),
      ...peers.map(
        (p) =>
          "  " +
          p.id +
          "  " +
          p.host +
          " port " +
          p.port +
          "  " +
          p.status +
          (p.invitation_file ? "  Private invitation " + p.invitation_file : ""),
      ),
      ...(((data.staged as Fields)?.files ?? []) as string[]).map((file) => "  Unverified invitation file  " + file),
      ...(traffic.clock_delayed
        ? ["Waiting for clock alignment: " + traffic.clock_delayed + ". Check the clocks on both nodes."]
        : []),
      ...(data.routing_issue ? ["Delivery needs attention. Inspect the node in the console."] : []),
      ...(traffic.deferred ? [String(traffic.deferred) + " deliveries delayed by a receiver storage problem."] : []),
      ...(receipts.files
        ? [
            `Checked ${receipts.checked} of ${receipts.files} receipt files` +
              (receipts.checked < receipts.files ? " (partial). For a full check, run opencomms network status." : "."),
          ]
        : []),
      ...receipts.issues.map((file) => "Check the receipt file " + file),
      "Private folder  " + data.folder,
      ...(!data.listening && !data.external ? ["Start with opencomms network serve --confirm"] : []),
      ...(data.recovery_id
        ? ["If the earlier process is gone, review its record before recovery. Run network status --json."]
        : []),
    ].join("\n")
  }
  if (method === "agents.register" || method === "agents.rotate")
    return (
      "Agent  " +
      data.agent +
      "\nPrivate credential file  " +
      data.file +
      "\nGrant a channel before sending messages. Keep this file private."
    )
  if (method === "agents.discover" && (data.agents as Fields[]).some((a) => typeof a.observed === "boolean")) {
    return [
      "Channel  " + data.channel,
      ...(data.agents as Fields[]).map((a) => {
        const labels = (a.capabilities as string[]).join(", ")
        return (
          String(a.address) +
          "  " +
          (a.observed ? a.presence : "unconfirmed") +
          "  " +
          (a.access === "write" ? "read and send" : "read only") +
          (a.master ? "  coordinator" : "") +
          (labels ? "  " + labels : "")
        )
      }),
    ].join("\n")
  }
  if (method === "messages.alert")
    return (
      String(data.channel) +
      "  " +
      String(data.from) +
      "  " +
      String(data.priority) +
      "  " +
      String(data.id) +
      "\n" +
      showFormatting(String(data.framed))
    )
  const text = JSON.stringify(data, null, 2)
  return /^(?:messages\.|tasks\.|node\.(?:history|tasks)$)/.test(method) ? showFormatting(text) : text
}

type Emit = (method: string, data: Fields) => void
async function foreground(owner: OpenCommsOperator, emit: Emit) {
  const input = createInterface({ input: process.stdin, terminal: false })
  const done = new AbortController()
  const stop = () => done.abort()
  process.once("SIGINT", stop)
  process.once("SIGTERM", stop)
  let active = false
  input.on("line", (line) => {
    const verb = line.trim()
    if (verb === "stop") {
      stop()
      return
    }
    if (active || done.signal.aborted || (verb !== "status" && verb !== "sync")) return
    active = true
    const cmd = verb === "status" ? "node.status" : "node.sync"
    void owner
      .call(cmd, verb === "status" ? {} : { confirm: true })
      .then((data) => emit(cmd, data))
      .catch(() => emit("notice", { message: "Could not complete this check." }))
      .finally(() => {
        active = false
      })
  })
  try {
    await new Promise<void>((resolve) => done.signal.addEventListener("abort", () => resolve(), { once: true }))
  } finally {
    process.off("SIGINT", stop)
    process.off("SIGTERM", stop)
    input.close()
    process.stdin.pause()
  }
  emit("node.stop", await owner.call("node.stop", { confirm: true }))
}

export async function runNetwork(argv: string[]): Promise<number> {
  const json = argv.includes("--json")
  const [verb, ...args] = argv.filter((x) => x !== "--json")
  const emit: Emit = (method, data) =>
    process.stdout.write(
      (json ? jsonLine({ ok: true, version: API_VERSION, method, data }) : display(method, data)) + "\n",
    )
  try {
    requireThat(argv.filter((x) => x === "--json").length <= 1, "invalid", "Use --json only once.")
    if (!verb || verb === "help" || verb === "--help" || args[0] === "--help") {
      requireThat(args.length <= 1, "invalid", "Specify one method for help.")
      process.stdout.write(help(args[0] === "--help" ? verb : args[0], json) + "\n")
      return 0
    }
    const method = aliases.get(verb) ?? verb
    requireThat(
      isOwnerMethod(method) || isAgentMethod(method) || method === "watch" || method === "mcp",
      "invalid",
      "Unknown method. Run opencomms network help.",
    )
    const request = await parseNetwork(method, args)
    if (isOwnerMethod(method)) {
      if (method === "node.stop" || method === "node.sync")
        throw new NetworkError("conflict", "Type " + method.slice(5) + " in the listener's own terminal.")
      const owner = new OpenCommsOperator()
      try {
        const result = await owner.call(method, request.params, { policy: request.policy })
        emit(method, result)
        if (method === "node.start") await foreground(owner, emit)
      } finally {
        await owner.close()
      }
    } else {
      const client = new OpenCommsClient(request.client!)
      const stop = () => client.close()
      try {
        if (method === "mcp") {
          const { networkServer } = await import("../mcp/network.js")
          await networkServer(client).serve(process.stdin, process.stdout)
        } else if (method === "watch") {
          process.once("SIGINT", stop)
          process.once("SIGTERM", stop)
          for await (const row of client.watch({ ...request.watch, connection: (event) => emit("connection", event) }))
            emit("messages.alert", row)
        } else emit(method, await client.call(method, request.params))
      } finally {
        process.off("SIGINT", stop)
        process.off("SIGTERM", stop)
        client.close()
      }
    }
    return 0
  } catch (e) {
    const error =
      e instanceof NetworkError
        ? e
        : new NetworkError("unavailable", "The network operation did not complete. Check status before retrying.")
    if (json && verb !== "mcp")
      process.stdout.write(
        jsonLine({ ok: false, version: API_VERSION, code: error.code, message: error.message }) + "\n",
      )
    else process.stderr.write(error.message + "\n")
    return error.code === "invalid" ? 2 : 1
  }
}
