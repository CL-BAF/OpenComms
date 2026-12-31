import { entries, object, text } from "./data.js"
import { clean, wrap } from "./text.js"

export interface ChatState {
  input: string
  cursor: number
  scroll: number
  sidePanel: boolean
  eventSeq: number
  turnActive: boolean
  pendingText: string
  /** Exact input snapshot of the in-flight runtime_chat call, if any. Blocks a
   * duplicate send and identifies the text a confirmed success may clear. */
  sending?: string
  /** Visible outcome of the last send attempt until the next one starts. */
  sendState?: "sending" | "uncertain"
}

export function defaultChatState(): ChatState {
  return { input: "", cursor: 0, scroll: 0, sidePanel: true, eventSeq: 0, turnActive: false, pendingText: "" }
}

/** Minimal Markdown for the master transcript: headings, bold, inline code, fenced
 *  code blocks (indented), and bullet and numbered lists. */
export function renderMarkdown(text: string, limit: number): string[] {
  const lines: string[] = []
  let inCode = false
  for (const rawLine of text.split("\n")) {
    const line = clean(rawLine)
    const trimmed = line.trim()
    if (trimmed.startsWith("```")) {
      inCode = !inCode
      continue
    }
    if (inCode) {
      lines.push("  " + line.trimEnd())
      continue
    }
    const heading = /^#{1,6}\s+/.exec(trimmed)
    if (heading) {
      lines.push(trimmed.slice(heading[0].length).trim())
      continue
    }
    const bullet = /^[*+-]\s+/.exec(trimmed)
    if (bullet) {
      lines.push("• " + trimmed.slice(bullet[0].length).trim())
      continue
    }
    if (/^\d+\.\s+/.test(trimmed)) {
      lines.push(trimmed)
      continue
    }
    lines.push(trimmed.replace(/\*\*(.+?)\*\*/g, "$1").replace(/`([^`]+)`/g, "$1"))
  }
  return wrap(lines, limit)
}

export function transcriptLabel(kind: string): string {
  if (kind === "user") return "You"
  if (kind === "assistant") return "Master"
  if (kind === "tool_call" || kind === "tool_result") return "Tool"
  return "Event"
}

/** Render the master transcript plus the in-flight streaming bubble into display lines. */
export function chatTranscript(
  items: Array<Record<string, unknown>>,
  width: number,
  turnActive: boolean,
  pendingText: string,
): string[] {
  const lines: string[] = []
  for (const item of items) {
    if (item.kind === "tool_call" || item.kind === "tool_result") {
      // Tool traffic stays on one compact line; the full text lives in the runtime transcript.
      const status = item.kind === "tool_call" ? "called" : item.ok === false ? "failed" : "returned"
      lines.push(...wrap(["  ⚙ " + clean(text(item.tool, "tool")) + " " + status], width))
      continue
    }
    lines.push(transcriptLabel(String(item.kind)) + ":")
    lines.push(...renderMarkdown(String(item.text ?? ""), width))
    lines.push("")
  }
  const matched = [...items].reverse().find((i) => i.kind === "assistant" && String(i.text ?? "") === pendingText)
  if (pendingText && !matched) {
    lines.push("Master:")
    lines.push(...renderMarkdown(pendingText + (turnActive ? "…" : ""), width))
  }
  return lines
}

/** Side panel: agents, open tasks, pending permissions, token usage, latest notification. */
export function chatPanelLines(runtime: Record<string, unknown>, limit: number): string[] {
  const lines: string[] = []
  lines.push("Agents")
  const agents = entries(runtime.agents)
  if (!agents.length) lines.push("  none")
  for (const agent of agents) {
    const status =
      agent.control_pending === "stop"
        ? "Stop pending"
        : agent.control_pending === "restart"
          ? "Restart pending"
          : agent.command_exit_unconfirmed === true
            ? "Paused · Command exit unconfirmed"
            : text(agent.status, "—")
    lines.push("  " + text(agent.name, "") + " · " + text(agent.role, "") + " · " + status)
  }
  lines.push("")
  lines.push("Tasks")
  const tasks = entries(runtime.tasks)
  const active = tasks.filter((t) => t.status === "active").length
  const queued = tasks.filter((t) => t.status === "queued").length
  lines.push("  " + active + " active · " + queued + " queued")
  lines.push("")
  lines.push("Permissions")
  lines.push("  " + entries(object(runtime.permissions).pending).length + " pending")
  lines.push("")
  lines.push("Usage")
  const usage = object(runtime.usage)
  if (usage.input_tokens !== undefined) {
    lines.push("  " + usage.input_tokens + " in / " + (usage.output_tokens ?? 0) + " out")
    lines.push(usage.estimated ? "  (estimated)" : "  (reported)")
    lines.push("  Cost · " + (usage.cost === null ? "unavailable" : String(usage.cost)))
  } else lines.push("  unavailable")
  lines.push("")
  lines.push("Latest")
  // The runtime lists notifications newest first.
  const latest = entries(runtime.notifications)[0]
  lines.push(latest ? "  " + text(latest.title, "—") : "  —")
  return wrap(lines, limit)
}
