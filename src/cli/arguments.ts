/** Check command syntax before resolving a project or taking a write lock.
 * A missing value must never turn an explicit target into process.cwd(). */
import { statSync } from "node:fs"

interface Options {
  values?: string
  switches?: string
  arguments?: number
  repeated?: string
  minArguments?: number
}

const sessionOptions: Record<string, Options> = {
  list: {},
  get: { arguments: 1, values: "channel-id" },
  create: { arguments: 1, minArguments: 0, values: "channel name max-members max-hops rate-limit" },
  save: { arguments: 1, values: "summary channel-id expected-roster" },
  delete: { arguments: 1, values: "channel-id expected-roster lifecycle", switches: "confirm" },
  resume: { arguments: 1, values: "as channel-id" },
  pause: { arguments: 1, values: "channel-id expected-roster" },
  unpause: { arguments: 1, values: "channel-id expected-roster" },
  "push-window": { arguments: 1, values: "member minutes expected-window-ms channel-id expected-roster" },
}
const agentOptions: Record<string, Options> = {
  list: {},
  status: { arguments: 1 },
  stop: { arguments: 1, switches: "force" },
  restart: { arguments: 1 },
  recover: { arguments: 1, values: "expected-agent expected-operation", switches: "confirm" },
  create: { values: "name host role prompt model node request-id", switches: "isolated-worktree" },
}
const taskOptions: Record<string, Options> = {
  list: { switches: "board", values: "query offset snapshot" },
  plan: { values: "record-file request-id" },
  show: { arguments: 1, minArguments: 0, values: "id offset snapshot", switches: "detail history" },
  assign: {
    values: "agent title body channel request-id scope expected-agent channel-id",
    repeated: "criterion dependency owns",
  },
  transition: {
    arguments: 1,
    minArguments: 0,
    values: "id state revision blocker evidence-file review-file criteria-file artifacts-file",
  },
  recover: {
    arguments: 1,
    minArguments: 0,
    values: "id revision handoff-request dispatch-id decision",
    switches: "confirm",
  },
  reassign: {
    arguments: 1,
    minArguments: 0,
    values: "id agent revision reason request-id channel expected-agent channel-id",
    switches: "allow-ownership-conflict handoff-confirmed",
  },
  context: {
    arguments: 1,
    minArguments: 0,
    values: "search record-file task id kind status category tag decision-key limit offset",
    switches: "history",
  },
}
const baseOptions: Record<string, Options> = {
  "install-member": { values: "host id name role session previous-session", switches: "bind-current confirm with-mcp" },
  "mcp-profile": { arguments: 1, values: "id server node" },
  install: { arguments: 1 },
  pack: { arguments: 1, switches: "json" },
  uninstall: { arguments: 1 },
  gui: { values: "port", switches: "server no-open network providers" },
  serve: { values: "port", switches: "server no-open" },
  bridge: { switches: "bootstrap" },
}

export function projectArguments(original: string[]): string[] {
  const argv = original.slice()
  const first = argv.indexOf("--project")
  if (
    first >= 0 &&
    // Preserve an adjacent option pair so the command parser still sees a
    // missing value. Moving --project past a positional could mask it.
    (first === 0 || !argv[first - 1]?.startsWith("--")) &&
    first === argv.lastIndexOf("--project") &&
    first + 1 < argv.length &&
    argv[first + 1]?.trim() &&
    !argv[first + 1]!.startsWith("-")
  ) {
    const project = argv.splice(first, 2)
    argv.push(...project)
  }
  return argv
}

const removeOptions = { arguments: 2, switches: "json confirm", values: "channel-id expected-roster" }

const wordSet = (list?: string) => new Set((list ?? "").split(" ").filter(Boolean))
/** Use the same option schema for dispatch as for validation. A value such
 * as a blocker, reason or path can be indistinguishable from a task ID. */
function positionals(options: Options | undefined, tokens: string[]): string[] {
  const values = wordSet("project " + (options?.values ?? "") + " " + (options?.repeated ?? ""))
  const positional: string[] = []
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]!
    if (!token.startsWith("--")) positional.push(token)
    else if (values.has(token.slice(2))) i++
  }
  return positional
}

export function taskPositionals(action: string, tokens: string[]) {
  return positionals(Object.hasOwn(taskOptions, action) ? taskOptions[action] : undefined, tokens)
}

export function sessionPositionals(action: string, tokens: string[]) {
  return positionals(Object.hasOwn(sessionOptions, action) ? sessionOptions[action] : undefined, tokens)
}

export function removalPositionals(tokens: string[]) {
  return positionals(removeOptions, tokens)
}

export function invalidArguments(argv: string[]): string | undefined {
  const [command = "", sub = ""] = argv
  // These commands have their own validated argument schemas and JSON errors.
  if (["init", "backup", "restore", "diagnostics", "capacity", "doctor"].includes(command)) return
  const index = argv.indexOf("--project")
  if (index !== -1) {
    const target = argv[index + 1]
    if (index !== argv.lastIndexOf("--project") || !target?.trim() || target.startsWith("-"))
      return "Specify --project exactly once with an existing directory."
    try {
      if (!statSync(target).isDirectory()) return "Choose an existing project directory."
    } catch {
      return "Choose an existing project directory."
    }
  }
  let offset = 1
  let options: Options | undefined = Object.hasOwn(baseOptions, command) ? baseOptions[command] : undefined
  if (command === "session" || command === "task" || command === "agent") {
    const table = command === "session" ? sessionOptions : command === "task" ? taskOptions : agentOptions
    const action = command === "session" && (!sub || sub === "--project" || sub === "--json") ? "list" : sub
    if (!Object.hasOwn(table, action)) return "Choose a supported " + command + " operation. See opencomms help."
    offset = sub === action ? 2 : 1
    options = table[action]!
    options = { ...options, switches: "json " + (options.switches ?? "") }
    if (
      command === "session" &&
      action === "create" &&
      argv.some((t) => ["--as", "--prompt", "--role-prompt"].includes(t))
    )
      return "Channel creation is operator-only. Use install-member and then join from your existing host session."
  }
  if (command === "members" && sub === "remove") {
    offset = 2
    options = removeOptions
  }
  if (!options) return
  const switches = wordSet(options.switches),
    values = wordSet(options.values),
    repeats = wordSet(options.repeated)
  values.add("project")
  const seen = new Set<string>()
  const positional: string[] = []
  for (let i = offset; i < argv.length; i++) {
    const token = argv[i]!
    if (!token.startsWith("-")) {
      if (!token.trim()) return "Blank command argument."
      positional.push(token)
      continue
    }
    const key = token.slice(2)
    if (!token.startsWith("--") || !(values.has(key) || switches.has(key) || repeats.has(key)))
      return "Unknown option. See opencomms help for the supported flags."
    if (seen.has(key) && !repeats.has(key)) return "Only one --" + key + " is allowed."
    seen.add(key)
    if (!switches.has(key)) {
      const value = argv[++i]
      if (!value?.trim() || value.startsWith("--")) return "--" + key + " requires a value."
    }
  }
  const max = options.arguments ?? 0
  if (positional.length > max || positional.length < (options.minArguments ?? max))
    return "Unexpected or missing argument for " + command + ". See opencomms help."
  if (command === "gui" && seen.has("network") && seen.has("providers"))
    return "Choose either --network or --providers."
  if (command === "pack" && positional[0] !== "claude-desktop") return "Use opencomms pack claude-desktop."
  if (command === "install-member") {
    if (seen.has("id") && seen.has("name")) return "Choose either --id or --name."
    if (seen.has("session") && seen.has("bind-current")) return "Choose either --session or --bind-current."
    if (seen.has("previous-session") !== seen.has("confirm"))
      return "A rebind requires --previous-session and --confirm together."
  }
  if (command === "task" && sub === "list") {
    if (!seen.has("board") && (seen.has("query") || seen.has("offset") || seen.has("snapshot")))
      return "Use --board with --query or a task board cursor."
    if (seen.has("offset") !== seen.has("snapshot"))
      return "Use --offset and --snapshot together, copied from the preceding board page."
  }
  if (command === "task" && sub === "show") {
    if (seen.has("history") && !seen.has("detail")) return "Use --history with --detail."
    if (!seen.has("history") && (seen.has("offset") || seen.has("snapshot")))
      return "Use --detail --history with a retained history cursor."
    if (seen.has("offset") !== seen.has("snapshot"))
      return "Use --offset and --snapshot together, copied from the preceding history page."
  }
  if (
    command === "session" &&
    sub === "create" &&
    positional.length + Number(seen.has("channel")) + Number(seen.has("name")) !== 1
  )
    return "Choose one channel name. Use opencomms session create <name>."
  if (
    command === "task" &&
    ["show", "transition", "reassign", "recover"].includes(sub) &&
    positional.length + Number(seen.has("id")) !== 1
  )
    return "Specify one task ID."
  return
}
