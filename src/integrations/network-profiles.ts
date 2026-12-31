/** Local launch settings only. No host configuration is read, changed or executed. */
import { createHash } from "node:crypto"
import { existsSync } from "node:fs"
import { isAbsolute, join } from "node:path"
import { isSea } from "node:sea"
import { record, requireThat, type Fields } from "../network/contract.js"
import { readAgentFile } from "../network/private.js"

export const NETWORK_CLIENTS = {
  api: "OpenComms API",
  stdio: "Generic MCP",
  codex: "Codex",
  "claude-code": "Claude Code",
  "claude-desktop": "Claude Desktop",
  opencode: "OpenCode",
  "gemini-cli": "Gemini CLI",
  cursor: "Cursor",
  cline: "Cline",
  roo: "Roo Code",
  aider: "Aider (manual handoff)",
} as const

/** The only executable candidates are this SEA and the sibling CLI of the loaded package. */
function launcher() {
  const command = process.execPath
  if (isSea()) return { command, args: [] as string[] }
  const moduleDir = import.meta.dirname
  requireThat(moduleDir, "unavailable", "Open the installed CLI or desktop app to export connection settings.")
  const cli = join(moduleDir, "..", "cli", "main.js")
  requireThat(
    isAbsolute(cli) && existsSync(cli),
    "unavailable",
    "Rebuild or reinstall the CLI before exporting settings.",
  )
  return { command, args: [cli] }
}

/** Test host syntax separately from local OS path rules, including POSIX-only path characters. */
export function literalArgument(client: string, value: string) {
  if (/[\p{Cf}\x00-\x1f\x7f-\x9f\u2028\u2029]|\$\{|\{\{|%[A-Za-z_][A-Za-z0-9_]*%|\$\(/u.test(value)) return false
  if (client === "gemini-cli" && /\$[A-Za-z_]/.test(value)) return false
  if (client === "opencode" && /\{(?:env|file):/i.test(value)) return false
  return true
}

export function networkProfile(status: Fields, agent: string, client: string): Fields {
  requireThat(Object.hasOwn(NETWORK_CLIENTS, client), "invalid", "Choose a supported client or use stdio.")
  const member = Array.isArray(status.agents) ? status.agents.find((a) => record(a) && a.name === agent) : undefined
  requireThat(
    record(member) && member.status === "active" && typeof member.file === "string",
    "denied",
    "Choose an active agent. Rotate an expired credential first.",
  )
  const credential = readAgentFile(member.file)
  requireThat(
    credential.node === status.node &&
      credential.agent === member.address &&
      credential.expires === member.expires &&
      credential.expires > Date.now() &&
      member.file.endsWith("agent-" + credential.selector + ".json"),
    "conflict",
    "The agent connection changed. Refresh and check the credential.",
  )
  if (client === "api") {
    requireThat(
      literalArgument(client, member.file),
      "invalid",
      "Use a literal path without control characters or variable references.",
    )
    return {
      client,
      agent: credential.agent,
      format: "json",
      destination: "Pass these local options to new OpenCommsClient(options) in your application.",
      content: JSON.stringify({ credential: member.file, endpoint: { host: status.host, port: status.port } }, null, 2),
    }
  }
  const { command, args } = launcher()
  args.push(
    "network",
    client === "aider" ? "messages.inbox" : "mcp",
    "--credential",
    member.file,
    "--connect-ip",
    String(status.host),
    "--connect-port",
    String(status.port),
  )
  // Do not let a client expand variables into another path. Arguments always stay separate in MCP.
  for (const arg of [command, ...args])
    requireThat(
      literalArgument(client, arg),
      "invalid",
      "Use literal paths without control characters or variable references.",
    )
  const name =
    "oc_" + agent.slice(0, 12) + "_" + createHash("sha256").update(credential.agent).digest("hex").slice(0, 8)
  const base = { agent: credential.agent, client, command, args }
  const json = (destination: string, value: unknown) => ({
    ...base,
    destination,
    format: "json",
    content: JSON.stringify(value, null, 2),
  })
  if (client === "aider") {
    // Aider has a user-driven paste path. Do not install a hook, send data to a model or run a shell for it.
    args.push("--limit", "1", "--json")
    const windows = process.platform === "win32"
    const words = [command, ...args].map((word) => {
      requireThat(
        /^[\p{L}\p{N}\p{M}_.\\/:+() -]+$/u.test(word),
        "invalid",
        "This path needs manual quoting. Use the native API or a generic MCP client.",
      )
      return "'" + word + "'"
    })
    return {
      ...base,
      format: windows ? "powershell" : "sh",
      destination:
        "Run in a separate terminal. Review the first message, then use /paste in Aider only for content you approve. Acknowledge separately.",
      content: (windows ? "& " : "") + words.join(" "),
    }
  }
  if (client === "codex")
    return {
      ...base,
      format: "toml",
      destination: "Merge into your Codex config.toml",
      content: [
        "[mcp_servers." + name + "]",
        "command = " + JSON.stringify(command),
        "args = " + JSON.stringify(args),
      ].join("\n"),
    }
  if (client === "opencode")
    return json("Merge into your OpenCode configuration", {
      mcp: { [name]: { type: "local", command: [command, ...args], enabled: true } },
    })
  const server: Fields = { command, args }
  if (client === "stdio") return json("Use this local stdio server entry in your MCP client", server)
  if (client === "cline") Object.assign(server, { disabled: false, autoApprove: [] })
  if (client === "roo") Object.assign(server, { disabled: false, alwaysAllow: [] })
  if (client === "gemini-cli") server.trust = false
  if (client === "cursor" || client === "claude-code") server.type = "stdio"
  return json("Merge into " + NETWORK_CLIENTS[client as keyof typeof NETWORK_CLIENTS] + " MCP settings", {
    mcpServers: { [name]: server },
  })
}
