/** Pure presentation shared with the offline script and TUI. A partial, opaque
 * or redacted preview can be denied. It must never present an allow control. */
export function permissionView(
  request: unknown,
  cleanLine: (s: string) => string,
): { lines: string[]; allow: boolean } {
  type Item = Record<string, unknown>
  const row = (v: unknown): v is Item => !!v && typeof v === "object" && !Array.isArray(v)
  const str = (v: unknown): v is string => typeof v === "string" && !!v.trim()
  const data = row(request) ? request : {}
  const lines: string[] = []
  let allow = false
  if (data.type === "commandExecution" && str(data.command) && str(data.cwd) && data.scope === "once") {
    lines.push("Command · " + data.command, "Folder · " + data.cwd + " · Scope · once")
    allow = !/[\r\n\t]/.test(data.command + data.cwd)
  } else if (data.type === "fileChange" && Array.isArray(data.changes) && data.scope === "once") {
    lines.push("File changes · Scope · once")
    allow = data.changes.length > 0 && data.changes.length <= 8
    for (const entry of data.changes.slice(0, 8)) {
      if (!row(entry) || !str(entry.path) || !str(entry.change) || !str(entry.diff)) {
        lines.push("Change details unavailable.")
        allow = false
        continue
      }
      lines.push(entry.change + " · " + entry.path, ...entry.diff.slice(0, 16000).split(/\r?\n/))
      if (entry.diff.length > 16000 || /[\r\n]/.test(entry.path + entry.change)) allow = false
    }
  } else {
    const once = Array.isArray(data.options) && data.options.some((o) => row(o) && o.kind === "allow_once")
    const acp = row(data.toolCall) && str(data.toolCall.title) && once
    const opencode =
      str(data.permission) && Array.isArray(data.patterns) && data.patterns.length > 0 && data.patterns.every(str)
    allow = acp || opencode
    lines.push("Host request · " + (allow ? "one decision" : "incomplete details"))
    if (Object.keys(data).length) lines.push(...JSON.stringify(data, null, 2).slice(0, 16001).split("\n"))
  }
  let hidden = false
  let remaining = 16000
  const visible: string[] = []
  for (const line of lines) {
    if ((remaining -= line.length + 1) < 0 || visible.length >= 512) {
      visible.push("Preview limit reached.")
      allow = false
      break
    }
    const safe = cleanLine(line)
    if (safe !== line || /\[redacted\]|-----BEGIN .*PRIVATE KEY-----/i.test(line)) {
      allow = false
      hidden = true
    }
    visible.push(safe)
  }
  // A secret may continue across lines of a diff or a serialized tool input.
  // Never expose the surrounding lines of a redacted permission request.
  if (hidden) visible.splice(0, visible.length, "Sensitive or hidden request details withheld.")
  if (!allow) visible.push("Cannot approve incomplete or hidden details. Deny the request or inspect the host.")
  return { lines: visible, allow }
}
