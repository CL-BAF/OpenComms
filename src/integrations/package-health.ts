import { readDesktopManifest } from "../adapters/claude-desktop/package.js"
import { INVALID_CHECKSUM_LIST, readAdapterResource } from "../cli/adapter-resources.js"
import { requiredPluginBundle } from "../cli/install-opencode.js"

// Read the same anchored files or embedded assets used by installation. A
// project with no registrations cannot tell us whether these exist. Only
// explicit diagnostics and requested setup actions should pay for these reads.
const assets = [
  { label: "OpenCode plugin", hosts: ["opencode"], read: () => requiredPluginBundle() },
  {
    label: "MCP server",
    hosts: ["codex", "claude-code", "gemini-cli", "claude-desktop"],
    read: () => readAdapterResource("opencomms-mcp"),
  },
  { label: "Claude Code hook", hosts: ["claude-code"], read: () => readAdapterResource("claude-hook") },
  { label: "Gemini hook", hosts: ["gemini-cli"], read: () => readAdapterResource("gemini-hook") },
  { label: "Claude Desktop manifest", hosts: ["claude-desktop"], read: readDesktopManifest },
]

export function adapterPackageIssue(host?: string): string | null {
  const unavailable: string[] = []
  for (const { label, hosts, read } of assets) {
    if (host && !hosts.includes(host)) continue
    try {
      read()
    } catch (error) {
      // Never expose absolute paths, file contents or a parser exception.
      if (error instanceof Error && error.message === INVALID_CHECKSUM_LIST) return INVALID_CHECKSUM_LIST
      unavailable.push(label)
    }
  }
  return unavailable.length
    ? "OpenComms installation files are missing or invalid (" +
        unavailable.join(", ") +
        "). Rebuild or reinstall OpenComms first."
    : null
}
