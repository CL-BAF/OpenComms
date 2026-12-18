/** Host-specific join commands shared by the CLI and GUI. */
import { normalizeChannelName } from "../core/engine.js"
import { isMcpProfileHost, MCP_PROFILE_HOSTS } from "../integrations/mcp-profiles.js"

export const JOIN_HOSTS = [
  "opencode",
  "claude-code",
  "codex",
  "gemini-cli",
  "claude-desktop",
  "chatgpt",
  ...MCP_PROFILE_HOSTS,
] as const
export type JoinHost = (typeof JOIN_HOSTS)[number]

export interface JoinCommandResult {
  host: string
  /** Exact command/tool call to run INSIDE the host session. */
  command: string
  /** Where the command runs (UI hint). */
  where: string
}

export function joinCommandFor(sessionName: string, host: string = "opencode"): JoinCommandResult | { error: string } {
  const name = normalizeChannelName(sessionName)
  if (!name) return { error: "Session name is required." }
  if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(name) || name === "constructor" || name === "prototype")
    return { error: "Invalid session name." }
  const hostId = host.toLowerCase()
  if (isMcpProfileHost(hostId))
    return {
      host: hostId,
      where:
        "Inside the intended " +
        hostId +
        " client after importing and approving this project's MCP profile with a distinct member ID. Confirm the tool is available and pull the inbox explicitly.",
      command: `opencomms_join(channel="${name}", role="<role>", role_prompt="...")`,
    }
  switch (hostId) {
    case "opencode":
      return {
        host: hostId,
        where: "Inside an OpenCode session in this project (slash command, or let the agent call the tool)",
        command: `/OpenComms Join Channel=${name} As=<role> RolePrompt="<instructions>"`,
      }
    case "claude-code":
      return {
        host: hostId,
        where: "Inside a Claude Code session (MCP tool call by the agent)",
        command: `opencomms_join(channel="${name}", role="<role>", role_prompt="...")`,
      }
    case "codex":
      return {
        host: hostId,
        where: "Inside a Codex session (MCP tool call by the agent)",
        command: `opencomms_join(channel="${name}", role="<role>", role_prompt="...")`,
      }
    case "claude-desktop":
      return {
        host: hostId,
        where: "Inside a Claude Desktop conversation (MCP tool call; PULL delivery)",
        command: `opencomms_join(channel="${name}", role="<role>", role_prompt="...")`,
      }
    case "gemini-cli":
      return {
        host: hostId,
        where: "Inside the existing Gemini CLI session in this project (MCP tool call; hooks/pull delivery)",
        command: `opencomms_join(channel="${name}", role="<role>", role_prompt="...")`,
      }
    case "chatgpt":
      return {
        host: hostId,
        where:
          "Only after deploying an authenticated, project-scoped HTTPS MCP service and approving its tools in ChatGPT. The scaffold provides no service or conversation control. Its scope helper excludes membership changes.",
        command: `Ask the service operator to provision membership in "${name}". Only if the remote service separately offers and authorises opencomms_join, use that reviewed tool in the intended chat.`,
      }
    default:
      return {
        error: `Unknown host "${host}". Supported hosts include ${JOIN_HOSTS.join(", ")}.`,
      }
  }
}

export const REVIEW_PROJECT =
  "Project state has no root binding. Ask the local operator to review the original checkout with opencomms init --bind-project --project . before using linked commands."
