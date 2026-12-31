#!/usr/bin/env node
/** Shared CLI entry point. Diagnostics summarize identities and never print secrets. */

import { mkdirSync, appendFileSync, realpathSync } from "node:fs"
import { join, resolve, dirname } from "node:path"
import { spawn } from "node:child_process"
import { isSea } from "node:sea"
import { installClaudeCode, registerProjectMember } from "../adapters/claude-code/install.js"
import { uninstallCodex } from "../integrations/adapters/codex.js"
import { installCodex } from "../adapters/codex/install.js"
import { buildDesktopBundle, packDesktopBundle, DESKTOP_CAPABILITIES } from "../adapters/claude-desktop/package.js"
import { scaffoldChatGptIntegration } from "../adapters/chatgpt/install.js"
import { StateStore } from "../core/store.js"
import { normalizeChannelName, status } from "../core/engine.js"
import { withProjectLockSync } from "../core/project-lock.js"
import { prepareIntegrationMarker } from "../integrations/versioning.js"
import { supportsOperation, runOperation } from "./operations.js"
import { projectArguments, invalidArguments } from "./arguments.js"
import { initialWorkspaceProject, workspaceConfigDir } from "../gui/workspace.js"
import { SCHEMA_VERSION, type ChannelSummary, type StatusReport } from "../core/types.js"
import { hasNativeMcpIdentity } from "../mcp/identity.js"
import { JOIN_HOSTS, joinCommandFor, joinCommandText } from "./join-command.js"
import { launchWindowsWizard } from "./wizard.js"
import { readAdapterResource } from "./adapter-resources.js"
import { VERSION } from "../version.js"
import { consoleLaunchUrl, exposeConsoleKey } from "../gui/access.js"
import { syncDoctor } from "./doctor-read.js"
import { createDefaultManager } from "../integrations/registry.js"
import { uninstallClaudeCode } from "../integrations/adapters/claude-code.js"
import { bindingSession, CURRENT_SHELL_HELP } from "./current-shell.js"
import {
  createMcpProfile,
  isMcpProfileHost,
  MCP_PROFILE_HOSTS,
  PROFILE_BUNDLE_REL,
} from "../integrations/mcp-profiles.js"

// Keep runCli synchronous. Load controllers and async command families only on
// their own path. Literal specifiers let the SEA bundler include them inline.
export const doctorCommand: typeof import("./diagnostic-command.js").doctorCommand = async (...args) =>
  (await import("./diagnostic-command.js")).doctorCommand(...args)

function flagValue(tokens: string[], name: string): string | undefined {
  const idx = tokens.indexOf(name)
  return idx >= 0 ? tokens[idx + 1] : undefined
}

function projectDirFromFlag(tokens: string[], name: string): string | undefined {
  const value = flagValue(tokens, name)
  return value ? resolve(value) : undefined
}

import { opencodeInstallReport } from "./install-opencode.js"

const moduleAnchor: string | null = (() => {
  try {
    const dir = import.meta.dirname
    return dir ?? null
  } catch {
    // CJS SEA bundle: import.meta is unavailable — there IS no repo.
    return null
  }
})()

const seaMode = (): boolean => {
  try {
    return isSea()
  } catch {
    return false
  }
}

interface CliResult {
  code: number
  output: string
}

function ok(output: string): CliResult {
  return { code: 0, output }
}
function fail(output: string): CliResult {
  return { code: 1, output }
}

function channelLabel(channel: ChannelSummary, pausedLabel = "paused") {
  if (channel.lifecycle !== "active") return `${channel.name} [${channel.lifecycle}, read only]`
  return channel.paused ? `${channel.name} [${pausedLabel}]` : channel.name
}

function fmtStatus(projectDir: string): CliResult {
  const store = new StateStore(resolve(projectDir))
  const state = store.load()
  const report = status(state, {})
  const data = report.data as StatusReport
  const lines: string[] = []
  lines.push(`OpenComms v${VERSION} - project ${resolve(projectDir)}`)
  lines.push(`State schema: v${SCHEMA_VERSION} at .opencomms/state.json`)
  if (state.errors.some((e) => e.message.includes("Migrated"))) {
    lines.push("Migrated from v1 legacy dir (see README 'Upgrading from 1.x').")
  }
  lines.push(`Channels: ${data.channels.length}, messages: ${data.total_messages}, pending: ${data.pending_messages}`)
  for (const channel of data.channels) {
    lines.push("")
    lines.push(`  ${channelLabel(channel, "PAUSED")}`)
    for (const member of channel.members) {
      lines.push(`    ${member.role} (${member.host}, delivery: ${member.delivery_mode ?? "push"})`)
    }
  }
  if (data.errors.length > 0) {
    lines.push("")
    lines.push(`Recent errors (${Math.min(data.errors.length, 5)} shown):`)
    for (const e of state.errors.slice(-5)) {
      lines.push(`  ${e.message.slice(0, 140)}`)
    }
  }
  return ok(lines.join("\n"))
}

function fmtChannels(projectDir: string): CliResult {
  const store = new StateStore(resolve(projectDir))
  const data = status(store.load(), {}).data as StatusReport
  if (data.channels.length === 0) return ok("No channels in this project.")
  return ok(data.channels.map((c) => `${channelLabel(c)} (${c.members.length} members)`).join("\n"))
}

function fmtMembers(projectDir: string, channel: string | undefined): CliResult {
  if (!channel) return fail("Usage: opencomms members <channel> --project <dir>")
  const store = new StateStore(resolve(projectDir))
  const data = status(store.load(), { channel }).data as StatusReport
  const name = normalizeChannelName(channel)
  const found = data.channels.find((c) => c.name === name)
  if (!found) return fail(`Channel "${channel}" not found (or you are not a member).`)
  const lines = found.members.map(
    (m) => `${m.role}: host=${m.host} surface=${m.surface} delivery=${m.delivery_mode}${m.stale ? " [STALE]" : ""}`,
  )
  if (found.lifecycle !== "active") lines.unshift(channelLabel(found))
  return ok(lines.join("\n"))
}

function guardedInstall(host: string | undefined, projectDir: string, install: boolean): CliResult {
  if (!host || !createDefaultManager().get(host.toLowerCase()))
    return fail("Choose a supported integration. See opencomms help.")
  try {
    const store = new StateStore(projectDir)
    return withProjectLockSync(store.dir, () =>
      install ? runInstall(host, store.projectDir) : runUninstall(host, store.projectDir),
    )
  } catch (error) {
    return fail((error as Error).message)
  }
}

function runInstall(host: string | undefined, projectDir: string): CliResult {
  switch ((host ?? "").toLowerCase()) {
    case "gemini-cli": {
      return fail("Gemini installation uses the async integration manager (CLI main handles this).")
    }
    case "opencode": {
      const report = opencodeInstallReport({
        targetProject: projectDir,
        sea: seaMode(),
        execPath: process.execPath,
        anchorDir: moduleAnchor,
      })
      if (report.ok) return ok(report.lines.join("\n"))
      return fail(report.lines.join("\n"))
    }
    case "claude-code": {
      const report = installClaudeCode(projectDir)
      const out = [
        `Claude Code: detected=${report.claudeDetected} version=${report.claudeVersion ?? "n/a"}`,
        ...report.filesInstalled.map((f) => `  wrote ${f}`),
        ...report.configPatches.map((p) => `  ${p}`),
        ...report.warnings.map((w) => `  ! ${w}`),
        "  capabilities: " + JSON.stringify(report.capabilities),
      ].join("\n")
      return report.ok ? ok(out) : fail(out)
    }
    case "claude-desktop": {
      const bundle = buildDesktopBundle({ projectDir })
      const out = [
        bundle.ok ? "Bundle laid out:" : "Bundle failed:",
        `  ${bundle.bundleDir ?? "(n/a)"}`,
        ...bundle.warnings.map((w) => `  ${w}`),
        "  capabilities: " + JSON.stringify(DESKTOP_CAPABILITIES),
      ].join("\n")
      return bundle.ok ? ok(out) : fail(out)
    }
    case "codex": {
      const marker = prepareIntegrationMarker(projectDir, "codex", { version: VERSION, host_meta: { via: "install" } })
      const report = installCodex(projectDir, {}, marker.changes)
      const out = [
        `Codex: detected=${report.codexDetected}`,
        ...report.patches.map((p) => `  ${p}`),
        ...report.warnings.map((w) => `  ${w}`),
      ].join("\n")
      return report.ok ? ok(out) : fail(out)
    }
    case "chatgpt": {
      const report = scaffoldChatGptIntegration(projectDir)
      return (report.ok ? ok : fail)(
        [
          "ChatGPT integration scaffold (EXPERIMENTAL):",
          ...report.filesWritten.map((f) => `  wrote ${f.path} (${f.purpose})`),
          ...report.warnings.map((w) => `  ${w}`),
        ].join("\n"),
      )
    }
    default:
      return fail(
        `Unknown host "${host ?? ""}". Supported: opencode, claude-code, claude-desktop, codex, chatgpt, gemini-cli.`,
      )
  }
}

function runUninstall(host: string | undefined, projectDir: string): CliResult {
  switch ((host ?? "").toLowerCase()) {
    case "gemini-cli": {
      return fail("Gemini uninstall uses the async integration manager (CLI main handles this).")
    }
    case "claude-code": {
      const report = uninstallClaudeCode(projectDir)
      return (report.ok ? ok : fail)([...report.actions, ...report.warnings].join("\n"))
    }
    case "codex": {
      const report = uninstallCodex(projectDir)
      return (report.ok ? ok : fail)([...report.actions, ...report.warnings].join("\n"))
    }
    case "claude-desktop":
      return ok(
        "Delete the extension via Claude Desktop > Settings > Extensions (OpenComms). The bundle directory can be removed manually: opencomms-claude-desktop/. Note: state.json is shared project state and is NOT removed.",
      )
    case "chatgpt":
      return ok("Scaffold is inert until deployed; remove the opencomms-chatgpt/ directory to discard it.")
    case "opencode":
      return fail(
        "Use the host's plugin management: remove .opencode/plugins/plugin.js and the 'plugin' entry from opencode.json (see README).",
      )
    default:
      return fail(`Unknown host "${host ?? ""}".`)
  }
}

function runInstallMember(projectDir: string, tokens: string[]): CliResult {
  const host = flagValue(tokens, "--host") ?? "claude-code"
  const current = tokens.includes("--bind-current")
  const memberId = flagValue(tokens, "--id") ?? flagValue(tokens, "--name")
  const native = current ? bindingSession(projectDir, host, memberId) : flagValue(tokens, "--session")
  if (current && (!native || tokens.includes("--session"))) return fail(CURRENT_SHELL_HELP)
  for (const flag of ["--id", "--host", "--role", "--session", "--previous-session", "--name"]) {
    const value = flagValue(tokens, flag)
    if (tokens.includes(flag) && (!value || value.startsWith("--"))) return fail(flag + " requires a value.")
  }
  const result = registerProjectMember(resolve(projectDir), {
    host,
    withMcp: tokens.includes("--with-mcp"),
    memberId,
    role: flagValue(tokens, "--role"),
    nativeSessionId: native ?? undefined,
    previousSessionId: flagValue(tokens, "--previous-session"),
    confirm: tokens.includes("--confirm"),
  })
  if (!result.ok) return fail(result.reason)
  let guidance = "Check host trust and reconnect the MCP server before calling create or join."
  if (isMcpProfileHost(host)) {
    const server = tokens.includes("--with-mcp")
      ? `Checked ${PROFILE_BUNDLE_REL}. `
      : "Use --with-mcp on install-member to stage a local server, or supply --server on export. "
    guidance =
      server +
      `Review opencomms mcp-profile ${host} --id ${result.memberId} in this project and merge it in the intended client. No host settings changed.`
  } else if (host === "claude-desktop") {
    guidance =
      "Set this project and member ID in the OpenComms desktop extension. Verify a pull in the intended conversation."
  } else if (result.config === "other-member") {
    guidance = "Existing MCP registration preserved. This additional member needs its own host configuration."
  } else if (result.config === "absent") {
    guidance = "No matching project MCP entry. Install the integration, then run install-member again with this --id."
  }
  if (hasNativeMcpIdentity(host) && result.binding === "unbound") {
    guidance +=
      " Review this member and its session binding with opencomms init --status --host " +
      host +
      " --id " +
      result.memberId +
      "."
  }
  if (current && result.binding === "bound") {
    guidance +=
      " For an existing pull channel, this same approved shell can also use opencomms linked --help. Registration alone does not verify delivery."
  }
  return ok(
    "Member registered: " +
      result.memberId +
      " (pin file " +
      result.pinFile.replace(/\\/g, "/") +
      "). " +
      (hasNativeMcpIdentity(host) ? "Native session " + result.binding + ". " : "Member-only MCP identity. ") +
      guidance,
  )
}

function runJoinCommand(sessionName: string | undefined, host: string | undefined): CliResult {
  if (!sessionName) return fail(`Usage: opencomms join-command <session> [--host <${JOIN_HOSTS.join("|")}>]`)
  const result = joinCommandFor(sessionName, host ?? "opencode")
  if ("error" in result) return fail(result.error)
  return ok(joinCommandText(result))
}

/** Loopback-only console; provider credentials never pass through it. */
function appendInstallerLog(message: string): void {
  try {
    const file = join(workspaceConfigDir(), "logs", "installer.log")
    mkdirSync(dirname(file), { recursive: true })
    appendFileSync(file, `[${new Date().toISOString()}] ${message}\n`, "utf8")
  } catch {
    // Logging must never prevent the fallback error path from completing.
  }
}

function openGuiUrl(url: string): void {
  const root = process.env.SystemRoot
  if (process.platform === "win32" && (!root || !/^[A-Za-z]:[\\/]/.test(root))) return
  const command =
    process.platform === "win32"
      ? join(root!, "System32", "rundll32.exe")
      : process.platform === "darwin"
        ? "/usr/bin/open"
        : "/usr/bin/xdg-open"
  const args = process.platform === "win32" ? ["url.dll,FileProtocolHandler", url] : [url]
  try {
    const child = spawn(command, args, { cwd: dirname(command), detached: true, stdio: "ignore", windowsHide: true })
    child.on("error", () => appendInstallerLog("Could not launch the browser. Open the local console URL manually."))
    child.unref()
  } catch {
    appendInstallerLog("Could not launch the browser. Open the local console URL manually.")
  }
}

function startGui(
  projectDir: string | undefined,
  portFlag: string | undefined,
  openBrowser = true,
  initialView?: import("../gui/server.js").GuiDeps["initialView"],
): CliResult {
  const port = portFlag ? Number(portFlag) : 4919
  if (!Number.isInteger(port) || port < 1 || port > 65_535) return fail(`Invalid --port "${portFlag}".`)
  void (async () => {
    const selectedProject = initialWorkspaceProject(projectDir, !initialView)
    if (projectDir && !selectedProject) throw new Error("Choose an existing project outside the install directory.")
    const { startGuiServer } = await import("../gui/server.js")
    // This console owns its process: it alone registers the stop contract and ends the process once it has closed.
    const handle = await startGuiServer({
      projectDir: selectedProject ?? undefined,
      initialView,
      port,
      hostname: "127.0.0.1",
      lifecycle: { onStopped: (result) => process.exit(result.clean ? 0 : 1) },
    })
    const url = `http://127.0.0.1:${handle.port}`
    let key: ReturnType<typeof exposeConsoleKey>
    try {
      key = exposeConsoleKey(handle.port, handle.token)
    } catch (error) {
      await handle.close()
      throw error
    }
    handle.attachRecord(key.retire)
    process.once("exit", key.close)
    process.stdout.write(
      `OpenComms console: ${url}\n${selectedProject ? `Project: ${selectedProject}\n` : "No project selected yet.\n"}Private access key file: ${key.path}\nLoopback only. Ctrl+C to stop.\n`,
    )
    if (openBrowser) openGuiUrl(consoleLaunchUrl(handle.port, handle.issueTicket()))
    const shutdown = (): void => {
      // A signal joins the same teardown as a stop command (one drain, one retirement of the exact record).
      // The exit status says how the shutdown really went: a failed drain or an unretired record is never reported as success.
      void handle.shutdown().then(
        (result) => process.exit(result.clean ? 0 : 1),
        () => process.exit(1),
      )
    }
    process.once("SIGINT", shutdown)
    process.once("SIGTERM", shutdown)
  })().catch((error: Error) => {
    process.exitCode = 1
    process.stderr.write(`GUI failed: ${error.message}\n`)
  })
  return ok("Starting OpenComms console...")
}

/** Start the GUI-backed stdio bridge used by the native Tauri shell. */
async function startBridge(projectDir: string, bootstrap = false): Promise<void> {
  const { startGuiServer } = await import("../gui/server.js")
  const { runBridge } = await import("../orchestrator/bridge.js")
  const { writeFrame } = await import("../core/transport.js")
  const handle = await startGuiServer({
    listen: false,
    projectDir: bootstrap ? undefined : projectDir,
    bridgeStorageDir: bootstrap ? projectDir : undefined,
    port: 0,
    hostname: "127.0.0.1",
  })
  try {
    const coreDeps = handle.bridgeDeps()
    if (!coreDeps) throw new Error("OpenComms bridge requires a selected project.")
    await runBridge(
      {
        ...coreDeps,
        getCoreDeps: handle.bridgeDeps,
        write: (line) => writeFrame(process.stdout, line + "\n"),
        error: (message) => process.stderr.write(message + "\n"),
      },
      process.stdin,
    )
  } finally {
    await handle.close()
  }
}

export function runningAsPackagedExe(): boolean {
  return isSea()
}

/** Imports must not dispatch the CLI; SEA launches may omit argv[1] or use the executable path. */
export function isCliEntryPoint(
  invoked: string,
  argv1: string | undefined,
  execPath: string,
  packaged = false,
): boolean {
  return (
    /(^|[\\/])cli[\\/](opencomms|main|cli)\.(js|mjs|ts)$/.test(invoked) ||
    (packaged && (argv1 === undefined || argv1 === execPath || invoked === execPath.replace(/\\/g, "/")))
  )
}

/** Windows double-click launches the installer unless OPENCOMMS_NO_WIZARD=1. */
function shouldLaunchWizard(argv: string[]): boolean {
  return (
    process.platform === "win32" &&
    argv.length === 0 &&
    runningAsPackagedExe() &&
    process.env["OPENCOMMS_NO_WIZARD"] !== "1"
  )
}

const tuiUsage = "opencomms tui [--network | --providers] [--project <dir>] [--refresh-ms <500..60000>] [--no-color]"
const guiUsage = "opencomms gui [--network | --providers] [--project <dir>] [--port <port>] [--server]"

const installationHelp = {
  gui: [
    guiUsage,
    "",
    "  opencomms gui                  Open the local browser console",
    "  opencomms gui --project <dir>  Choose a project",
    "  opencomms gui --network        Set up agents, channels and trusted nodes",
    "  opencomms gui --providers      Configure providers and models",
    "  opencomms gui --server         Start without opening a browser",
    "  opencomms gui --port <port>    Choose a loopback port (default 4919)",
    "",
    "Network and provider setup work without a project.",
    "Keep the access key private. Press Ctrl+C to stop the console.",
    "Use the Windows GUI installer for the desktop app.",
    "Run opencomms tui for the terminal interface.",
  ].join("\n"),
  tui: [
    tuiUsage,
    "",
    "Run opencomms tui in an interactive terminal. Press Ctrl+C to exit.",
    "  opencomms tui                  Open Chat in the current project",
    "  opencomms tui --project <dir>  Choose a project",
    "  opencomms tui --network        Set up agents, channels and trusted nodes",
    "  opencomms tui --providers      Configure providers and models",
    "",
    "Network and provider setup work without a project. The desktop GUI is optional.",
  ].join("\n"),
  pack:
    "opencomms pack claude-desktop [--project <dir>] [--json]\n" +
    "Review the layout from opencomms install claude-desktop first. Create an unsigned .mcpb in the project root without overwriting an existing file.",
  install:
    "opencomms install <opencode|claude-code|claude-desktop|codex|chatgpt|gemini-cli> [--project <dir>]\n" +
    "Configures a project integration. Use opencomms init --status before installation and opencomms doctor afterward.",
  uninstall:
    "opencomms uninstall <host> [--project <dir>]\n" +
    "Remove an integration's owned files. Project history and member pins are retained. For the terminal package, run npm uninstall opencomms locally or npm uninstall -g opencomms for a global install.",
  "install-member":
    "opencomms install-member --host <id> --id <member> [--role <label>] [--bind-current | --session <nativeId>] [--project <dir>]\n" +
    "Use --with-mcp for a manual profile. Changing an existing native binding also requires --previous-session <oldId> --confirm.",
  "install-wizard":
    "opencomms install-wizard\nOpen the legacy standalone Windows wizard. Use the Windows GUI installer for the desktop app. For terminal access, install the npm package and run opencomms tui.",
  "uninstall-self":
    "opencomms uninstall-self --confirm\nRemove only files tracked by the legacy Windows wizard. For Inno Setup and the desktop app, use their own uninstallers.",
  update:
    "opencomms update [--check] [--json]\n" +
    "Use --check to compare with the latest stable GitHub release. Only a standalone Linux x86_64 executable can update in place.",
  repair:
    "Use opencomms doctor [--project <dir>] to inspect first. " +
    "Review the findings, run opencomms doctor --fix for existing integrations, then run doctor again to verify the result.",
}

/** Handle help before opening an interface or running an installer, updater or wizard. */
function setupAdvice(tokens: string[]): CliResult | undefined {
  const command = tokens[0]
  if (!command || !Object.hasOwn(installationHelp, command)) return
  const help = tokens.includes("--help") || tokens.includes("-h")
  if (command === "gui" || command === "tui")
    return help && tokens.length === 2 ? ok(installationHelp[command]) : undefined
  if (!help && command !== "repair") return
  const message = installationHelp[command as keyof typeof installationHelp]
  return {
    code: help ? 0 : 2,
    output: tokens.includes("--json") ? JSON.stringify(help ? { usage: message } : { ok: false, message }) : message,
  }
}

function launchWizard(mode: "install" | "uninstall" = "install", args: string[] = []): CliResult {
  if (!runningAsPackagedExe())
    return fail(
      "The legacy setup wizard requires the standalone Windows executable. " +
        (mode === "uninstall"
          ? "For npm, run npm uninstall opencomms locally or npm uninstall -g opencomms for a global install."
          : "Use the Windows GUI installer for the desktop app. Run opencomms tui for the terminal or opencomms init to configure a project."),
    )
  if (process.platform !== "win32")
    return fail(
      "The setup wizard is Windows-only. On Linux use the release's install.sh" +
        (mode === "uninstall" ? " --uninstall with the same --bin-dir." : " or the checkout's scripts/install.sh."),
    )
  return launchWindowsWizard(mode, args, join(workspaceConfigDir(), "logs", "installer.log"))
}

/** Session commands hit the async state lock and are awaited by main()/tests directly. */
export function runCli(argv: string[]): CliResult {
  // Find the subcommand's positional arguments and --project wherever they
  // appear ("opencomms members <ch> --project <dir>" AND
  // "opencomms --project <dir> members <ch>" both work).
  const tokens = projectArguments(argv)
  const advice = setupAdvice(tokens)
  if (advice) return advice
  const invalid = invalidArguments(tokens)
  if (invalid) return fail(invalid)
  const cmd = tokens[0]
  const explicitProjectDir = projectDirFromFlag(tokens, "--project")
  const projectDir = explicitProjectDir ?? process.cwd()
  let positional: string | undefined
  for (let i = 1; i < tokens.length; i++) {
    const t = tokens[i]!
    if (t === "--project" || (cmd === "mcp-profile" && ["--id", "--node", "--server"].includes(t))) {
      i++
      continue
    }
    if (positional === undefined) positional = t
  }
  switch (cmd) {
    case "status":
      return fmtStatus(projectDir)
    case "channels":
      return fmtChannels(projectDir)
    case "members":
      return fmtMembers(projectDir, positional)
    case "doctor":
      return syncDoctor(tokens.slice(1), projectDir)
    case "license":
      try {
        return ok(readAdapterResource("opencomms-license").trimEnd())
      } catch {
        return fail("The MIT licence is missing from this installation. Reinstall OpenComms.")
      }
    case "--version":
    case "-v":
    case "version":
      return ok(`opencomms ${VERSION} (state schema v${SCHEMA_VERSION})`)
    case "update":
      return fail("Update commands are async: await updateCommand(...) (CLI main handles this).")
    case "install":
      return guardedInstall(positional, projectDir, true)
    case "pack": {
      const result = packDesktopBundle(projectDir)
      const output = tokens.includes("--json")
        ? JSON.stringify(result)
        : result.ok
          ? result.message + "\n" + result.file + "  SHA-256 " + result.sha256
          : result.message
      return { code: result.ok ? 0 : 1, output }
    }
    case "mcp-profile": {
      const memberId = flagValue(tokens, "--id")
      if (!memberId)
        return fail("MCP profile requires --id <OpenComms-member-id>; native conversation identity is unknown.")
      try {
        return ok(
          createMcpProfile({
            host: positional ?? "",
            projectDir,
            memberId,
            serverPath: flagValue(tokens, "--server"),
            nodeCommand: flagValue(tokens, "--node"),
          }).content.trimEnd(),
        )
      } catch (error) {
        return fail(error instanceof Error ? error.message : "MCP profile could not be generated.")
      }
    }
    case "gui":
      if (
        ["--project", "--port"].some(
          (name) =>
            tokens.includes(name) &&
            (!flagValue(tokens, name) ||
              flagValue(tokens, name)?.startsWith("--") ||
              tokens.indexOf(name) !== tokens.lastIndexOf(name)),
        )
      )
        return fail("Provide one value per --project and --port option.")
      return startGui(
        explicitProjectDir,
        flagValue(tokens, "--port"),
        !tokens.includes("--server") && !tokens.includes("--no-open"),
        tokens.includes("--network") ? "network" : tokens.includes("--providers") ? "runtime-settings" : undefined,
      )
    case "bridge":
      return fail("Bridge command is async: the CLI entry handles it directly.")
    case "install-wizard":
      return tokens.length === 1 ? launchWizard() : fail(installationHelp["install-wizard"])
    case "uninstall-self":
      return launchWizard("uninstall", tokens.slice(1))
    case "session":
      return fail('Session commands are async: await runSession(["save", "<name>"]) (CLI main handles this).')
    case "agent":
      return fail("Agent commands are async: await runAgentCommand(...) (CLI main handles this).")
    case "task":
    case "serve":
      return fail("Task/member/serve commands are async: see the async dispatch in the CLI entry (main handles this).")
    case "join-command":
    case "join":
      return runJoinCommand(positional, flagValue(tokens, "--host"))
    case "install-member":
      return runInstallMember(projectDir, tokens)
    case "uninstall":
      return guardedInstall(positional, projectDir, false)
    case "--help":
    case "-h":
    case "help":
    case undefined:
      return ok(
        [
          "opencomms - cross-agent communication channels",
          "",
          "  opencomms help                        # also --help or -h",
          "  opencomms version                     # also --version or -v",
          "  opencomms license                     # show the OpenComms MIT licence",
          "  opencomms status [--project <dir>]",
          "  opencomms channels [--project <dir>]",
          "  opencomms members <channel> [--project <dir>]",
          "  opencomms init [--project <dir>] [--host <host>] [--status|--install] [--json]  # init --help for registration and verification",
          "  opencomms init --status --channel <name> --host <host> --id <member> [--json]  # fresh challenge for an active linked member",
          "  opencomms init --verify --channel <name> --host <host> --id <sender> --peer <recipient> --challenge <hex>  # local receipts only",
          "  opencomms init --bind-project --project <original-root> [--revision <reviewed-value> --confirm]",
          "  " + tuiUsage,
          "    Run opencomms tui --help for terminal options. The desktop app is optional.",
          "    --network opens shared agent setup without selecting a project unless --project is also given.",
          "    --providers opens user model settings without selecting a project unless --project is also given.",
          "  " + guiUsage,
          "    Run opencomms gui --help for browser options. Use the Windows GUI installer for the desktop app.",
          "    Open Network or provider settings without restoring a project. Add --project to select one.",
          "  opencomms runtime <start|stop|status|chat|agents|permissions|tasks|providers|credential|master|settings>  # native agents; runtime --help for details",
          "  opencomms doctor [--project <dir>] [--fix] [--port <number>] [--json]",
          "    Inspect the selected project and adapter files. Only --port tests a loopback port.",
          "    Review before --fix. Rerun doctor after repairs to verify current status.",
          "  opencomms diagnostics [--project <dir>] [--limit <count>] [--json]",
          "  opencomms capacity [--project <dir>] [--json] [--extend --confirm]",
          "    Inspect journal usage. Extension backs up the project documents and retains more history.",
          "  opencomms backup [--store state|orchestrator|both] [--project <dir>] [--json]",
          "  opencomms restore --store state|orchestrator --file <backup-name> --confirm [--project <dir>] [--json]",
          "  opencomms install <opencode|claude-code|claude-desktop|codex|chatgpt|gemini-cli> [--project <dir>]",
          "  opencomms pack claude-desktop [--project <dir>] [--json]",
          "  opencomms install-member [--host <id>] [--id <memberId>] [--role <label>] [--bind-current | --session <nativeId>] [--project <dir>]",
          "  opencomms install-member --host <manual-profile> --id <member> --with-mcp [--project <dir>]  # stage local server and pin",
          `  opencomms mcp-profile <${MCP_PROFILE_HOSTS.join("|")}> --id <member> [--project <dir>] [--server <bundle>] [--node <executable>]  # read-only config export`,
          "  opencomms session create <name> [--max-members <n>] [--rate-limit <n>] [--max-hops <n>] [--project <dir>]",
          "  opencomms session <list|get|save|delete|resume|pause|unpause> [name] [--summary ...] [--as name] [--confirm] [--json]",
          "  opencomms session push-window <name> --member <OpenCode-id> --minutes <5..1440> --expected-window-ms <ms> --channel-id <id> --expected-roster <revision> [--json]",
          "    Review session get <name> --json before a change. Pin live writes with --channel-id <id> --expected-roster <roster_revision>.",
          "    Use the archive ID for saved sessions. Pin deletion with --channel-id <id> --lifecycle active|saved.",
          "  opencomms linked <join|inbox|pull|send|watch|unwatch|pair> <channel> --host <claude-code|codex> [...]  # exact bound host shell, linked --help",
          "  opencomms codex-watch <channel> --member <member> --pair <code>  # local queue client after linked pair",
          "  opencomms service <run|start|status|stop> [--json]  # opt-in per-user service; status never starts one",
          "  opencomms network <status|init|serve|watch|mcp|help|method> [--json]  # private cross-project messaging",
          "  opencomms task <list|show|assign|transition|reassign|recover|context> [...] [--project <dir>] [--json]",
          "  opencomms task list --board [--query <text>] [--offset <positive> --snapshot <hex>] [--project <dir>] [--json]",
          "    Read one page. Search marks matches in JSON. Continue with the same query until next_offset is null.",
          "  opencomms task show <task_id> [--detail] [--project <dir>] [--json]",
          "    Use --detail for the public task record, evidence, recovery options and recent message excerpts.",
          "  opencomms task show <task_id> --detail --history [--offset <positive> --snapshot <hex>] [--project <dir>] [--json]",
          "    Read the newest retained transitions first. Use each next_offset with its snapshot to review older pages.",
          "  opencomms task recover <task_id> --dispatch-id <id> --revision <n> --decision <cancel_unpublished|confirm_queued> --confirm",
          "  opencomms task recover <task_id> --handoff-request <id> --revision <n> --decision <restore_previous|confirm_queued> --confirm",
          "  opencomms task plan --record-file <plan.json> [--request-id <id>]",
          "  opencomms workflow list | workflow create --record-file <workflow.json>",
          "  opencomms scheduler <status|enable|pause|resume|disable|run> [--json]",
          "    For enable or resume, use --expected-policy <policy_revision> to guard a reviewed setting.",
          "  opencomms workspace changes [--project <dir>] [--json]",
          "  opencomms message list --channel <name> [--channel-id <id>] [--search <text>] [--limit <n>] [--before-id <message>]",
          "  opencomms message unresolved [--limit <1-500>] [--before-id <cursor>] [--project <dir>] [--json]",
          "    Operator metadata only, including handovers with no surviving channel. Verify outcomes on the original host.",
          "  opencomms message send --channel <name> (--to <member> | --broadcast) (--text <message> | --file <file>) [--reply-to <message>]",
          "  opencomms message resolve --id <message> --decision accepted|retry|reject --confirm --attempts <count> [--channel <name> --channel-id <id>]",
          "    Unresolved and resolve check --project or the current directory against the authenticated console.",
          "    For send, resolve or members remove, add --channel-id <id> --expected-roster <roster_revision> from the reviewed channel.",
          "  opencomms members remove <channel> <member> --confirm [--project <dir>] [--json]",
          "  opencomms bridge [--project <dir>]  # native GUI stdio sidecar",
          "  opencomms install-wizard             # legacy Windows standalone wizard",
          "  opencomms uninstall-self --confirm   # remove only files tracked by the legacy wizard",
          `  opencomms join-command <session> [--host <${JOIN_HOSTS.join("|")}>]`,
          "  opencomms update [--check] [--json]  # GitHub release check, in-place update for Linux x86_64 standalone only",
          "  opencomms agent <list|create|stop|restart|status|recover> [...]  # orchestrator CLI (console must be running)",
          "  opencomms agent recover <agent_id> --expected-agent <identity_revision> --expected-operation <revision> --confirm [--project <dir>] [--json]",
          "    Inspect the original host and agent status first. Recovery marks the agent failed locally and never contacts the host or replays work.",
          "  opencomms uninstall <host> [--project <dir>]",
        ].join("\n"),
      )
    default:
      return fail(`Unknown command "${cmd}". Run \`opencomms help\`.`)
  }
}

// POSIX npm bins are symlinks. Resolve argv without throwing when imported
// by a process with no on-disk entry point (e.g. node --input-type=module).
const invoked = (() => {
  if (!process.argv[1]) return ""
  try {
    return realpathSync(process.argv[1]).replace(/\\/g, "/")
  } catch {
    return ""
  }
})()
async function dispatchEntry(): Promise<void> {
  const emit = (result: { code: number; output: string }): void => {
    if (result.output) process.stdout.write(result.output + "\n")
    process.exitCode = result.code
  }
  // Only the current host shell can act through a linked pin. The command
  // must see every argument, including any forbidden project override.
  if (process.argv[2] === "linked") {
    const { runLinked } = await import("./linked.js")
    process.exitCode = await runLinked(process.argv.slice(3))
    return
  }
  if (process.argv[2] === "network") {
    const { runNetwork } = await import("./network.js")
    process.exitCode = await runNetwork(process.argv.slice(3))
    return
  }
  if (process.argv[2] === "service") {
    const { runService } = await import("./service.js")
    process.exitCode = await runService(process.argv.slice(3))
    return
  }
  if (process.argv[2] === "codex-watch") {
    const { runCodexWatch } = await import("./linked-watch.js")
    process.exitCode = await runCodexWatch(process.argv.slice(3))
    return
  }
  const argv = projectArguments(process.argv.slice(2))
  const advice = setupAdvice(argv)
  if (advice) return emit(advice)
  const invalid = invalidArguments(argv)
  if (invalid)
    emit({ code: 2, output: argv.includes("--json") ? JSON.stringify({ ok: false, message: invalid }) : invalid })
  else if (shouldLaunchWizard(argv)) {
    emit(launchWizard())
  } else if (argv[0] === "install" || argv[0] === "uninstall") {
    const manager = createDefaultManager()
    const context = {
      projectDir: resolve(projectDirFromFlag(argv, "--project") ?? process.cwd()),
      currentVersion: VERSION,
    }
    const operation = argv[0] === "install" ? manager.install(context, argv[1]!) : manager.uninstall(context, argv[1]!)
    await operation
      .then((report) =>
        emit({
          code: report.ok ? 0 : 1,
          output: [...report.actions, ...report.warnings.map((warning) => `! ${warning}`)].join("\n"),
        }),
      )
      .catch((error: Error) => emit({ code: 1, output: `Integration operation failed: ${error.message}` }))
  } else if (argv[0] === "gui") {
    emit(runCli(argv))
  } else if (argv[0] === "tui") {
    const refresh = flagValue(argv, "--refresh-ms")
    const network = argv.includes("--network")
    const providers = argv.includes("--providers")
    const valid = () => {
      if (network && providers) return false
      const seen = new Set<string>()
      for (let i = 1; i < argv.length; i++) {
        const flag = argv[i]!
        if (seen.has(flag)) return false
        seen.add(flag)
        if (flag === "--no-color" || flag === "--network" || flag === "--providers") continue
        if (!["--refresh-ms", "--project"].includes(flag) || !argv[++i]?.trim() || argv[i]!.startsWith("--"))
          return false
      }
      return refresh === undefined || (/^\d+$/.test(refresh) && Number(refresh) >= 500 && Number(refresh) <= 60000)
    }
    if (!valid()) emit({ code: 2, output: tuiUsage })
    else {
      const { runTui } = await import("../tui/index.js")
      await runTui({
        projectDir: projectDirFromFlag(argv, "--project") ?? (network || providers ? null : process.cwd()),
        ...(network ? { view: "Network" } : providers ? { view: "Providers" } : {}),
        ...(refresh ? { refreshMs: Number(refresh) } : {}),
        ...(argv.includes("--no-color") ? { color: false } : {}),
      })
        .then((code) => {
          process.exitCode = code
        })
        .catch(() => emit(fail("TUI startup failed. Inspect opencomms doctor --json.")))
    }
  } else if (argv[0] === "bridge") {
    await startBridge(projectDirFromFlag(argv, "--project") ?? process.cwd(), argv.includes("--bootstrap")).catch(
      (error: unknown) => {
        process.stderr.write(`Bridge failed: ${(error as Error).message}\n`)
        process.exitCode = 1
      },
    )
  } else if (
    argv[0] === "doctor" ||
    argv[0] === "diagnostics" ||
    argv[0] === "init" ||
    argv[0] === "capacity" ||
    argv[0] === "backup" ||
    argv[0] === "restore"
  ) {
    const { onboardingCommand } = await import("./onboarding.js")
    await onboardingCommand(argv[0], argv.slice(1), projectDirFromFlag(argv, "--project") ?? process.cwd())
      .then(emit)
      .catch(() => emit(fail("Project operation failed. Check the selected project and permissions.")))
  } else if (argv[0] === "session") {
    const { runSession } = await import("./sessions.js")
    emit(await runSession(argv.slice(1), projectDirFromFlag(argv, "--project") ?? process.cwd()))
  } else if (argv[0] === "update") {
    const { updateCommand } = await import("./update.js")
    await updateCommand(argv.slice(1), {
      currentVersion: VERSION,
      execPath: process.execPath,
      packaged: runningAsPackagedExe(),
    }).then(emit)
  } else if (argv[0] === "runtime") {
    const { runRuntimeCommand } = await import("./runtime-cli.js")
    emit(await runRuntimeCommand(argv.slice(1), projectDirFromFlag(argv, "--project")))
  } else if (supportsOperation(argv)) {
    await runOperation(argv)
      .then(emit)
      .catch(() => emit(fail("Console command failed. Inspect the operation before retrying.")))
  } else if (argv[0] === "agent") {
    const { runAgentCommand } = await import("./agent.js")
    emit(await runAgentCommand(argv.slice(1), projectDirFromFlag(argv, "--project")))
  } else if (argv[0] === "task") {
    const { taskList, taskAssign, taskShow, taskTransition, taskReassign, taskRecover, taskContext } =
      await import("./tasks.js")
    const sub = (argv[1] ?? "").toLowerCase()
    if (sub === "list") {
      emit(await taskList(argv.slice(2)))
    } else if (sub === "assign") {
      emit(await taskAssign(argv.slice(2)))
    } else if (sub === "show") {
      emit(await taskShow(argv.slice(2)))
    } else if (sub === "transition") {
      emit(await taskTransition(argv.slice(2)))
    } else if (sub === "recover") {
      emit(await taskRecover(argv.slice(2)))
    } else if (sub === "reassign") {
      emit(await taskReassign(argv.slice(2)))
    } else if (sub === "context") {
      emit(await taskContext(argv.slice(2)))
    } else {
      emit({
        code: 2,
        output: "Usage: opencomms task <list|assign|show|transition|reassign|recover|context> [--json] [...]",
      })
    }
  } else if (argv[0] === "members" && argv[1] === "remove") {
    const { membersRemove } = await import("./tasks.js")
    emit(await membersRemove(argv.slice(2)))
  } else if (argv[0] === "serve") {
    argv[0] = "gui"
    emit(runCli(argv))
  } else {
    emit(runCli(argv))
  }
}

if (isCliEntryPoint(invoked, process.argv[1], process.execPath, runningAsPackagedExe())) {
  void dispatchEntry().catch(() => {
    process.exitCode = 1
    const message = "OpenComms command failed. Check this installation and inspect the project before retrying."
    if (process.argv.slice(2).includes("--json")) process.stdout.write(JSON.stringify({ ok: false, message }) + "\n")
    else process.stderr.write(message + "\n")
  })
}
