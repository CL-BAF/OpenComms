/** Scriptable operator actions share the authenticated console and its project checks. */
import { randomUUID } from "node:crypto"
import {
  channelSelectionIssue,
  positiveDecimal,
  readCliText,
  requestIdIssue,
  validAgentRevision,
  validChannelIdentity,
} from "./input.js"
import { parseJsonDocument } from "../core/json-document.js"
import { consoleRequest, exitCodeForStatus } from "./console-client.js"

const routes = {
  "task plan": ["/api/orchestrator/tasks/plan", "record-file request-id"],
  "workflow list": ["/api/orchestrator/workflows", ""],
  "workflow create": ["/api/orchestrator/workflows", "record-file request-id"],
  "scheduler status": ["/api/orchestrator/scheduler", ""],
  "scheduler enable": ["/api/orchestrator/scheduler", "concurrency fallback retry-ms attempts expected-policy"],
  "scheduler pause": ["/api/orchestrator/scheduler", ""],
  "scheduler resume": ["/api/orchestrator/scheduler", "expected-policy"],
  "scheduler disable": ["/api/orchestrator/scheduler", ""],
  "scheduler run": ["/api/orchestrator/tasks/schedule", "task agent revision expected-agent"],
  "workspace changes": ["/api/workspace/changes", ""],
  "message list": ["", "channel search limit before-id channel-id"],
  "message unresolved": ["", "limit before-id"],
  "message send": ["", "channel to broadcast text file reply-to channel-id expected-roster"],
  "message resolve": ["", "id decision confirm attempts channel channel-id expected-roster"],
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
  const channel_id = args["channel-id"],
    expected_roster = args["expected-roster"]
  const selectionError = channelSelectionIssue(channel_id, expected_roster)
  if (selectionError) return invalid(selectionError)
  const guard = channel_id ? { channel_id, expected_roster, expected_lifecycle: "active" } : {}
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
      const issue = requestIdIssue(args["request-id"], body.request_id, body.operation_id)
      if (issue) return invalid(issue)
      if (body.channel_id !== undefined && !validChannelIdentity(body.channel_id))
        return invalid("Use the exact channel identity for channel_id.")
      // The scheduler journals request_id. Collapse the transport alias before
      // deriving the HTTP receipt so retries cannot create another plan.
      body.request_id = args["request-id"] ?? body.request_id ?? body.operation_id ?? randomUUID()
      delete body.operation_id
      break
    }
    case "scheduler enable": {
      body = { enabled: true, paused: false }
      for (const [flag, field] of Object.entries({
        concurrency: "concurrency",
        "retry-ms": "retry_base_ms",
        attempts: "max_attempts",
      })) {
        if (args[flag] === undefined) continue
        const value = positiveDecimal(args[flag])
        if (value === undefined) return invalid("Use a positive decimal integer for --" + flag + ".")
        body[field] = value
      }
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
      const expected = args["expected-agent"]
      if (args.task || args.agent || args.revision || expected) {
        if (!args.task || !args.agent || !args.revision)
          return invalid("An override requires --task, --agent and --revision.")
        const revision = positiveDecimal(args.revision)
        if (revision === undefined) return invalid("Use the current positive decimal task revision for --revision.")
        if (expected !== undefined && !validAgentRevision(expected))
          return invalid("Copy the agent's identity_revision from agent list --json for --expected-agent.")
        body = { task_id: args.task, agent_id: args.agent, expected_revision: revision, expected_agent: expected }
      } else body = {}
      break
    }
    case "message unresolved":
    case "message list":
    case "message send": {
      const recovery = cmd === "message unresolved"
      const channel = recovery ? "@unresolved" : args.channel
      if (!channel || (!recovery && !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(channel)))
        return invalid("Provide a valid --channel.")
      path = "/api/sessions/" + encodeURIComponent(channel) + "/messages"
      if (cmd !== "message send") {
        const query = new URLSearchParams()
        if (args.search) query.set("search", args.search)
        if (channel_id) query.set("channel_id", channel_id)
        if (args.limit) {
          const limit = positiveDecimal(args.limit)
          if (!limit || limit > 500) return invalid("Use a decimal message limit from 1 to 500.")
          query.set("limit", args.limit)
        }
        if (args["before-id"]) {
          if (recovery && !/^(?:ocm|hold)_[a-f0-9]{32}$/.test(args["before-id"]))
            return invalid("Use --before-id with the next_before_id from message unresolved.")
          query.set("before_id", args["before-id"])
        }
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
        body = { ...guard, content, to: args.to, broadcast: !!args.broadcast, reply_to: args["reply-to"] }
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
      if (!!args.channel !== !!channel_id || (args.channel && !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(args.channel)))
        return invalid("Provide both --channel and --channel-id to scope a delivery decision.")
      path = "/api/deliveries/" + args.id + "/resolve"
      const attempts = args.attempts === "0" ? 0 : positiveDecimal(args.attempts)
      if (attempts === undefined)
        return invalid("Provide --attempts with the exact attempt count from message list or message unresolved.")
      body = {
        confirm: true,
        decision: args.decision,
        ...guard,
        channel: args.channel,
        expected_attempts: attempts,
      }
      break
    }
  }
  const expectedPolicy = args["expected-policy"]
  if (expectedPolicy !== undefined && body) {
    if (!/^[a-f0-9]{64}$/.test(expectedPolicy))
      return invalid("Copy --expected-policy from policy_revision in scheduler status.")
    body.expected_policy = expectedPolicy
  }
  const { payload, status } = await consoleRequest(path, body ? { method: "POST", body } : undefined, args.project)
  const output = body?.request_id ? { ...payload, operation_id: payload.request_id ?? body.request_id } : payload
  return {
    code: payload.ok && status === 200 ? 0 : exitCodeForStatus(status),
    output: JSON.stringify(output, null, json ? undefined : 2),
  }
}
