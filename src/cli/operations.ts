/** Scriptable operator actions share the authenticated console and its project checks. */
import { randomUUID } from "node:crypto"
import { readCliText } from "./input.js"
import { parseJsonDocument } from "../core/json-document.js"
import { consoleRequest, exitCodeForStatus } from "./console-client.js"

const routes = {
  "task plan": ["/api/orchestrator/tasks/plan", "record-file request-id"],
  "workflow list": ["/api/orchestrator/workflows", ""],
  "workflow create": ["/api/orchestrator/workflows", "record-file request-id"],
  "scheduler status": ["/api/orchestrator/scheduler", ""],
  "scheduler enable": ["/api/orchestrator/scheduler", "concurrency fallback retry-ms attempts"],
  "scheduler pause": ["/api/orchestrator/scheduler", ""],
  "scheduler resume": ["/api/orchestrator/scheduler", ""],
  "scheduler disable": ["/api/orchestrator/scheduler", ""],
  "scheduler run": ["/api/orchestrator/tasks/schedule", "task agent revision"],
  "workspace changes": ["/api/workspace/changes", ""],
  "message list": ["", "channel search limit before-id"],
  "message send": ["", "channel to broadcast text file reply-to"],
  "message resolve": ["", "id decision confirm attempts"],
} as const

type Command = keyof typeof routes
export const supportsOperation = (argv: string[]) => Object.hasOwn(routes, argv.slice(0, 2).join(" "))
export async function runOperation(argv: string[]) {
  const json = argv.includes("--json")
  const invalid = (message: string) => ({ code: 2, output: json ? JSON.stringify({ ok: false, message }) : message })
  const cmd = argv.slice(0, 2).join(" ") as Command
  if (!supportsOperation(argv)) return invalid("Unsupported console operation.")
  const [route, options] = routes[cmd]
  const allowed = new Set(["project", "json", ...options.split(" ").filter(Boolean)])
  const args: Record<string, string> = Object.create(null)
  for (let i = 2; i < argv.length; i++) {
    const flag = argv[i]!,
      key = flag.slice(2)
    if (!flag.startsWith("--") || !allowed.has(key) || args[key] !== undefined)
      return invalid("Unknown or duplicate option for " + cmd + ".")
    if (["json", "confirm", "broadcast"].includes(key)) args[key] = "yes"
    else {
      const next = argv[++i]
      if (!next?.trim() || next.startsWith("--")) return invalid("Provide a value for --" + key + ".")
      args[key] = next
    }
  }
  let path: string = route
  let body: Record<string, unknown> | undefined
  switch (cmd) {
    case "task plan":
    case "workflow create": {
      if (!args["record-file"]) return invalid("Provide --record-file with a local planning JSON object.")
      try {
        body = parseJsonDocument(readCliText(args["record-file"]), "plan").parsed
      } catch {
        return invalid("Use a single UTF-8 JSON object up to 512 KiB with unique keys.")
      }
      if (args["request-id"] && body.request_id !== undefined && body.request_id !== args["request-id"])
        return invalid("Conflicting request IDs.")
      body.request_id = args["request-id"] ?? body.request_id ?? randomUUID()
      break
    }
    case "scheduler enable": {
      body = { enabled: true, paused: false }
      if (args.concurrency) body.concurrency = Number(args.concurrency)
      if (args["retry-ms"]) body.retry_base_ms = Number(args["retry-ms"])
      if (args.attempts) body.max_attempts = Number(args.attempts)
      if (args.fallback) {
        if (!["on", "off"].includes(args.fallback)) return invalid("Use --fallback on or off.")
        body.fallback = args.fallback === "on"
      }
      break
    }
    case "scheduler pause":
      body = { paused: true }
      break
    case "scheduler resume":
      body = { paused: false }
      break
    case "scheduler disable":
      body = { enabled: false }
      break
    case "scheduler run": {
      if (args.task || args.agent || args.revision) {
        if (!args.task || !args.agent || !args.revision)
          return invalid("An override requires --task, --agent and --revision.")
        body = { task_id: args.task, agent_id: args.agent, expected_revision: Number(args.revision) }
      } else body = {}
      break
    }
    case "message list":
    case "message send": {
      if (!args.channel || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(args.channel))
        return invalid("Provide a valid --channel.")
      path = "/api/sessions/" + encodeURIComponent(args.channel) + "/messages"
      if (cmd === "message list") {
        const query = new URLSearchParams()
        if (args.search) query.set("search", args.search)
        if (args.limit) query.set("limit", args.limit)
        if (args["before-id"]) query.set("before_id", args["before-id"])
        if (query.size) path += "?" + query
      } else {
        if (!!args.to === !!args.broadcast || !!args.text === !!args.file)
          return invalid("Choose --to <member> or --broadcast, and --text or --file.")
        if (args.broadcast && args["reply-to"]) return invalid("Choose a single original recipient for a reply.")
        let content = args.text
        try {
          if (args.file) content = readCliText(args.file)
        } catch {
          return invalid("Provide a local UTF-8 message file.")
        }
        body = { content, to: args.to, broadcast: !!args.broadcast, reply_to: args["reply-to"] }
      }
      break
    }
    case "message resolve": {
      if (
        !args.id ||
        !/^ocm_[a-zA-Z0-9_-]+$/.test(args.id) ||
        !args.confirm ||
        !["accepted", "retry", "reject"].includes(args.decision ?? "")
      )
        return invalid(
          "Verify delivery with the host first. Provide --id <message> --decision accepted|retry|reject --confirm.",
        )
      path = "/api/deliveries/" + args.id + "/resolve"
      if (args.attempts && !/^(0|[1-9][0-9]{0,5})$/.test(args.attempts))
        return invalid("Use the attempt count from message list.")
      body = {
        confirm: true,
        decision: args.decision,
        ...(args.attempts ? { expected_attempts: Number(args.attempts) } : {}),
      }
      break
    }
  }
  const { payload, status } = await consoleRequest(path, body ? { method: "POST", body } : undefined, args.project)
  const output = body?.request_id ? { ...payload, operation_id: body.request_id } : payload
  return {
    code: payload.ok && status === 200 ? 0 : exitCodeForStatus(status),
    output: JSON.stringify(output, null, json ? undefined : 2),
  }
}
