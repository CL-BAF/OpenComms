/** Project-only setup. Parse all host files and verify ownership before publishing any bytes. */
import { join, resolve } from "node:path"
import { readAdapterResource } from "../../cli/adapter-resources.js"
import { prepareOwnedFiles } from "../../integrations/owned-files.js"
import { executableOnPath, MEMBER_PLACEHOLDER, prepareMcpBundle } from "../../integrations/shared-artifacts.js"
import { prepareIntegrationMarker } from "../../integrations/versioning.js"
import { hooksConfiguration, serverConfiguration, RUNNER } from "./config.js"
import { VERSION } from "../../version.js"
export { registerProjectMember } from "../../integrations/member-registration.js"

export const CLAUDE_CAPABILITIES = {
  delivery: "SessionStart, UserPromptSubmit and Stop hook boundaries, subject to host trust and limits",
  pullInbox: "MCP tools in an approved project",
  existingSessionLinking: "Explicit pin and verified native session ID where provided",
  pushIntoRunningSession: "Opt-in Claude channel or Monitor wake for the native-bound session. Confirm with a reply.",
  midTurnInjection: "UNSUPPORTED. Claude controls when notifications reach the model.",
}
export interface ClaudeCodeInstallReport {
  ok: boolean
  claudeDetected: boolean
  claudeVersion: string | null
  filesInstalled: string[]
  configPatches: string[]
  warnings: string[]
  capabilities: Record<string, string>
}
export function detectClaudeCode(): { detected: boolean; version: string | null } {
  return { detected: executableOnPath("claude"), version: null }
}

/** A shared MCP server on its own is not evidence of a Claude Code installation. */
export function claudeRegistration(projectDir: string, bundleDir?: string) {
  const dir = resolve(projectDir)
  const hooks = hooksConfiguration(dir)
  const server = serverConfiguration(dir)
  const runner = prepareOwnedFiles(dir, "claude-code", {
    [RUNNER]: () =>
      readAdapterResource(
        "claude-hook",
        bundleDir ? join(bundleDir, "adapters", "claude-code", "hook-cli.js") : undefined,
      ),
  })
  return { hooks, server, runner }
}

export function claudeConfiguration(projectDir: string, bundleDir?: string) {
  const registration = claudeRegistration(projectDir, bundleDir)
  const bundle = prepareMcpBundle(resolve(projectDir), bundleDir ? join(bundleDir, "mcp", "main.js") : undefined)
  return { ...registration, bundle }
}

export function installClaudeCode(
  projectDir: string,
  opts: { bundleDir?: string; version?: string } = {},
): ClaudeCodeInstallReport {
  const detection = detectClaudeCode()
  const report: ClaudeCodeInstallReport = {
    ok: false,
    claudeDetected: detection.detected,
    claudeVersion: null,
    filesInstalled: [],
    configPatches: [],
    warnings: [],
    capabilities: CLAUDE_CAPABILITIES,
  }
  try {
    const { hooks, server, runner, bundle } = claudeConfiguration(projectDir, opts.bundleDir)
    const marker = prepareIntegrationMarker(projectDir, "claude-code", { version: opts.version ?? VERSION })
    const changes = runner.install([
      ...bundle.installChanges(),
      hooks.change(true),
      server.change(true),
      ...marker.changes,
    ])
    report.filesInstalled = changes
    report.configPatches.push(
      changes.length
        ? "Claude project hooks and MCP registration installed."
        : "Project hooks and MCP registration already current (idempotent).",
    )
    if (!detection.detected) report.warnings.push("Claude Code executable was not found on PATH. No host was launched.")
    if (server.member === MEMBER_PLACEHOLDER)
      report.warnings.push(
        "Run opencomms install-member --host claude-code --id <member> before using MCP. Approve the project hooks and MCP server in Claude Code.",
      )
    report.warnings.push(
      "Configuration only. OpenComms has not verified host trust, authentication or a model response.",
    )
    report.ok = true
  } catch (error) {
    report.warnings.push((error as Error).message)
  }
  return report
}
