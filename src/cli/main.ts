#!/usr/bin/env node
/** Shared CLI entry point. Diagnostics summarize identities and never print secrets. */

import { existsSync, mkdirSync, appendFileSync, realpathSync } from "node:fs"
import { join, resolve, dirname } from "node:path"
import { execFileSync, spawn } from "node:child_process"
import { isSea } from "node:sea"
import { installClaudeCode, registerProjectMember } from "../adapters/claude-code/install.js"
import { uninstallCodex } from "../integrations/adapters/codex.js"
import { installCodex, detectCodex } from "../adapters/codex/install.js"
import { buildDesktopBundle, DESKTOP_CAPABILITIES } from "../adapters/claude-desktop/package.js"
import { scaffoldChatGptIntegration, detectChatGptDesktop } from "../adapters/chatgpt/install.js"
import { StateStore } from "../core/store.js"
import { status } from "../core/engine.js"
import { withProjectLockSync } from "../core/project-lock.js"
import { prepareIntegrationMarker } from "../integrations/versioning.js"
import { supportsOperation, runOperation } from "./operations.js"
import { projectArguments, invalidArguments } from "./arguments.js"
import { initialWorkspaceProject, workspaceConfigDir } from "../gui/workspace.js"
import { SCHEMA_VERSION } from "../core/types.js"
import { listMemberPins, loadProjectPin } from "../mcp/identity.js"
import { joinCommandFor } from "./join-command.js"
import { launchWindowsWizard } from "./wizard.js"
import { VERSION } from "../version.js"
import { consoleLaunchUrl, exposeConsoleKey } from "../gui/access.js"
import { inspectProjectDocuments } from "../core/diagnostics.js"
import { createDefaultManager } from "../integrations/registry.js"
import { uninstallClaudeCode } from "../integrations/adapters/claude-code.js"
import { hostSessionId } from "../mcp/identity.js"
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

function fmtStatus(projectDir: string): CliResult {
  const store = new StateStore(resolve(projectDir))
  const state = store.load()
  const report = status(state, {})
  const data = report.data as {
    channels: Array<{
      name: string
      paused: boolean
      members: Array<{ role: string; host: string; delivery_mode?: string }>
    }>
    total_messages: number
    pending_messages: number
    errors: unknown[]
  }
  const lines: string[] = []
  lines.push(`OpenComms v${VERSION} - project ${resolve(projectDir)}`)
  lines.push(`State schema: v${SCHEMA_VERSION} at .opencomms/state.json`)
  if (state.errors.some((e) => e.message.includes("Migrated"))) {
    lines.push("Migrated from v1 legacy dir (see README 'Upgrading from 1.x').")
  }
  lines.push(`Channels: ${data.channels.length}, messages: ${data.total_messages}, pending: ${data.pending_messages}`)
  for (const channel of data.channels) {
    lines.push("")
    lines.push(`  ${channel.name}${channel.paused ? " [PAUSED]" : ""}`)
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
  const data = status(store.load(), {}).data as {
    channels: Array<{ name: string; paused: boolean; members: unknown[]; delivery_modes?: unknown }>
  }
  if (data.channels.length === 0) return ok("No channels in this project.")
  return ok(
    data.channels
      .map((c) => `${c.name}${c.paused ? " [paused]" : ""} (${(c.members as unknown[]).length} members)`)
      .join("\n"),
  )
}

function fmtMembers(projectDir: string, channel: string | undefined): CliResult {
  if (!channel) return fail("Usage: opencomms members <channel> --project <dir>")
  const store = new StateStore(resolve(projectDir))
  const data = status(store.load(), { channel }).data as {
    channels: Array<{
      name: string
      members: Array<{
        role: string
        host: string
        surface: string
        delivery_mode: string
        host_session_id: string | null
        stale: boolean
      }>
    }>
  }
  const found = data.channels.find((c) => c.name === channel.toLowerCase())
  if (!found) return fail(`Channel "${channel}" not found (or you are not a member).`)
  const lines = found.members.map(
    (m) => `${m.role}: host=${m.host} surface=${m.surface} delivery=${m.delivery_mode}${m.stale ? " [STALE]" : ""}`,
  )
  return ok(lines.join("\n"))
}

function fmtDoctor(projectDir: string): CliResult {
  const lines: string[] = []
  lines.push(`OpenComms doctor (v${VERSION})`)
  lines.push("")

  const docs = inspectProjectDocuments(projectDir)
  const state = docs?.state.value
  lines.push(`State: .opencomms/state.json (schema v${state?.schema_version ?? SCHEMA_VERSION})`)
  if (!state)
    lines.push(
      existsSync(join(resolve(projectDir), ".opencomms", "state.json"))
        ? "  unavailable, run opencomms doctor --json for details"
        : "  no state yet (fresh project)",
    )
  lines.push("")
  lines.push("Hosts:")
  const claudeCode = existsSync(join(resolve(projectDir), ".mcp.json"))
  lines.push(
    `  OpenCode: plugin path ${existsSync(join(resolve(projectDir), ".opencode", "plugins", "plugin.js")) ? "installed" : "not installed"} | delivery: PUSH | role injection: system-prompt`,
  )
  lines.push(
    `  Claude Code: .mcp.json ${claudeCode ? "present, registration unverified" : "absent"} | delivery: hook-boundary (PARTIAL) | push: UNSUPPORTED (documented)`,
  )
  const codex = detectCodex()
  lines.push(
    `  Codex CLI: ${codex.detected ? `detected (${codex.version ?? "?"})` : "not detected"} | config.toml MCP: ${existsSync(join(resolve(projectDir), ".codex", "config.toml")) ? "present, registration unverified" : "absent"} | delivery: PULL`,
  )
  lines.push(
    `  Claude Desktop: extension bundle ${existsSync(join(resolve(projectDir), "opencomms-claude-desktop")) ? "built" : "not built"} | delivery: PULL ONLY | push: UNSUPPORTED`,
  )
  const gpt = detectChatGptDesktop()
  lines.push(
    `  ChatGPT Desktop: not directly detectable (${gpt.detected ? "?" : "by design; no documented API"}) | remote MCP scaffold: ${existsSync(join(resolve(projectDir), "opencomms-chatgpt")) ? "scaffolded" : "not scaffolded"}`,
  )

  lines.push("")
  const pins = listMemberPins(resolve(projectDir))
  if (pins.length > 0) {
    lines.push(`Member pins: ${pins.length}`)
  } else {
    const legacy = loadProjectPin(resolve(projectDir))
    lines.push(
      legacy
        ? `Member pin: legacy single-member file - re-register members to migrate to per-member pins`
        : "Member pins: none - run install-member inside a host session",
    )
  }

  lines.push("")
  lines.push("Node readiness (M3 remote-node daemon):")
  const nodeBinary = resolveDaemonRuntimeNode()
  lines.push(
    `  Node runtime: ${nodeBinary.found ? `found (${nodeBinary.source})` : "not found"}${
      nodeBinary.warning ? ` | ${nodeBinary.warning}` : ""
    }`,
  )
  const wslPresence = detectWsl()
  lines.push(
    `  WSL: ${wslPresence.available ? `available (${wslPresence.detail})` : "not available"} — a Linux environment for remote-node testing`,
  )
  lines.push(
    `  Node identity: ${
      existsSync(join(resolve(projectDir), ".opencomms", "node-identity", "node-keypair.json"))
        ? "keypair present (enrolled or enrollable)"
        : "no keypair. Remote daemon enrollment is unavailable in this build."
    }`,
  )
  lines.push(
    `  Daemon mode: systemd user unit ${existsSync(join(workspaceConfigDir(), "systemd", "user", "opencomms.service")) ? "installed" : "not installed"} (Type=notify + watchdog available on systemd >= 249; Debian 11 = v247 runs Type=simple)`,
  )
  return ok(lines.join("\n"))
}

/** Flag version-manager shims that will not appear on a systemd unit's PATH. */
function resolveDaemonRuntimeNode(): { found: boolean; source: string; warning?: string } {
  const isWindows = process.platform === "win32"
  const envPath = process.env["PATH"] ?? ""
  for (const dir of envPath.split(isWindows ? ";" : ":")) {
    if (!dir) continue
    for (const name of isWindows ? ["node.exe"] : ["node"]) {
      const candidate = join(dir, name)
      try {
        if (existsSync(candidate)) {
          const normalized = dir.replaceAll("\\", "/")
          if (normalized.includes("/.nvm/") || normalized.includes("/fnm_multishells/")) {
            return {
              found: true,
              source: candidate,
              warning:
                "nvm/fnm-managed node — NOT on a systemd service's PATH by default; use a pinned install for the daemon",
            }
          }
          return { found: true, source: candidate }
        }
      } catch {
        /* skip unreadable PATH entries */
      }
    }
  }
  return { found: false, source: "not found on PATH" }
}

/** WSL presence probe (Windows hosts only; informative, never fatal). */
function detectWsl(): { available: boolean; detail: string } {
  if (process.platform !== "win32") {
    return { available: process.platform === "linux", detail: process.platform === "linux" ? "native Linux" : "n/a" }
  }
  try {
    execFileSync("wsl.exe", ["--status"], { encoding: "utf8", timeout: 10_000, stdio: ["ignore", "pipe", "ignore"] })
    return { available: true, detail: "WSL2 installed" }
  } catch {
    return { available: false, detail: "not installed (wsl --install Ubuntu)" }
  }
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
  const native = current ? hostSessionId(host) : flagValue(tokens, "--session")
  if (current && (!native || tokens.includes("--session")))
    return fail(
      "Run --bind-current inside the intended host session with its native ID available, or supply --session separately.",
    )
  for (const flag of ["--id", "--host", "--role", "--session", "--previous-session", "--name"]) {
    const value = flagValue(tokens, flag)
    if (tokens.includes(flag) && (!value || value.startsWith("--"))) return fail(flag + " requires a value.")
  }
  const result = registerProjectMember(resolve(projectDir), {
    host,
    withMcp: tokens.includes("--with-mcp"),
    memberId: flagValue(tokens, "--id") ?? flagValue(tokens, "--name"),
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
  return ok(
    "Member registered: " +
      result.memberId +
      " (pin file " +
      result.pinFile.replace(/\\/g, "/") +
      "). Native session " +
      result.binding +
      ". " +
      guidance,
  )
}

async function runSession(tokens: string[], projectDir: string): Promise<CliResult> {
  const sub = tokens[0] && tokens[0] !== "--project" ? tokens[0] : "list"
  const rest = tokens.slice(1)
  const options = new Set([
    "--project",
    "--summary",
    "--as",
    "--channel",
    "--name",
    "--max-members",
    "--rate-limit",
    "--max-hops",
  ])
  const name =
    flagValue(rest, "--channel") ??
    flagValue(rest, "--name") ??
    rest.find((t, i) => !t.startsWith("--") && !options.has(rest[i - 1] ?? ""))
  try {
    const { ArchiveStore } = await import("../core/archive.js")
    const store = new StateStore(resolve(projectDir))
    const archives = new ArchiveStore(store.projectDir)
    if (sub !== "list" && sub !== "get") {
      if (!name) return fail("Choose a session name.")
      const { channelOperations } = await import("../orchestrator/channels.js")
      const { OrchestratorStore } = await import("../orchestrator/state.js")
      const channels = channelOperations(store, archives, new OrchestratorStore(store.projectDir, store))
      const numeric = (key: string) => (rest.includes(key) ? Number(flagValue(rest, key)) : undefined)
      const result =
        sub === "create"
          ? await channels.sessionCreate({
              name,
              max_members: numeric("--max-members"),
              max_hops: numeric("--max-hops"),
              rate_limit: numeric("--rate-limit"),
            })
          : sub === "save"
            ? await channels.sessionSave({ name, summary: flagValue(rest, "--summary") })
            : sub === "resume"
              ? await channels.sessionResume({ name, new_name: flagValue(rest, "--as") })
              : sub === "delete"
                ? await channels.sessionDelete({ name, confirm: rest.includes("--confirm") })
                : sub === "pause" || sub === "unpause"
                  ? await channels.setSessionPaused({ name }, sub === "pause")
                  : { ok: false, message: "Choose a valid session command." }
      return (result.ok ? ok : fail)(rest.includes("--json") ? JSON.stringify(result) : result.message)
    }
    return await store.withLock(() => {
      const state = store.load()
      if (state.recovery_required) return fail("Repair project state before inspecting channels.")
      switch (sub) {
        case "list": {
          const live = Object.values(state.channels).map((c) => ({
            name: c.name,
            lifecycle: c.lifecycle,
            members: `${c.members.length}/${c.max_members}`,
            description: c.description ?? "No description yet",
            parent: c.parent_channel_id ?? "-",
          }))
          const saved = archives.list()
          const lines = [
            "Live sessions:",
            ...(live.length > 0
              ? live.map((s) => `  ${s.name} [${s.lifecycle}] ${s.members} agents — ${s.description}`)
              : ["  (none)"]),
            "",
            "Archived sessions:",
            ...(saved.length > 0
              ? saved.map(
                  (a) =>
                    `  ${a.name} [saved ${new Date(a.saved_at).toISOString().slice(0, 10)}] ${a.message_count} messages — ${a.description ?? "No description yet"}`,
                )
              : ["  (none)"]),
          ]
          return ok(lines.join("\n"))
        }
        case "get": {
          if (!name) return fail("Usage: opencomms session get <name>")
          const ch = Object.values(state.channels).find((c) => c.name === name.toLowerCase())
          if (ch) {
            return ok(
              [
                `Session: ${ch.name} [${ch.lifecycle}]`,
                `Description: ${ch.description ?? "No description yet"}`,
                `Members (${ch.members.length}/${ch.max_members}):`,
                ...ch.members.map(
                  (m) => `  ${m.session_id} | ${m.role} | ${m.host} | ${m.delivery_mode}${m.stale ? " | STALE" : ""}`,
                ),
              ].join("\n"),
            )
          }
          const archive = archives.findByName(name) ?? archives.get(name)
          if (!archive) return fail(`No live or archived session matches "${name}".`)
          return ok(
            [
              `Archived session: ${archive.name} (saved ${new Date(archive.saved_at).toISOString()})`,
              `Description: ${archive.description ?? "No description yet"}`,
              `Summary: ${archive.summary || "(none recorded)"}`,
              `Messages archived: ${archive.message_count} | Roster: ${archive.members.map((m) => `${m.role}(${m.host})`).join(", ")}`,
            ].join("\n"),
          )
        }
      }
    })
  } catch (error) {
    return fail("Session command failed. " + (error as Error).message)
  }
}

function runJoinCommand(sessionName: string | undefined, host: string | undefined): CliResult {
  if (!sessionName)
    return fail(
      "Usage: opencomms join-command <session> [--host <opencode|claude-code|codex|gemini-cli|claude-desktop|chatgpt>]",
    )
  const result = joinCommandFor(sessionName, host ?? "opencode")
  if ("error" in result) return fail(result.error)
  return ok(`Run ${result.where}:\n  ${result.command}`)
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

function startGui(projectDir: string | undefined, portFlag: string | undefined, openBrowser = true): CliResult {
  const port = portFlag ? Number(portFlag) : 4919
  if (!Number.isInteger(port) || port < 1 || port > 65_535) return fail(`Invalid --port "${portFlag}".`)
  void (async () => {
    const selectedProject = initialWorkspaceProject(projectDir)
    if (projectDir && !selectedProject) throw new Error("Choose an existing project outside the install directory.")
    const { startGuiServer } = await import("../gui/server.js")
    const handle = await startGuiServer({ projectDir: selectedProject ?? undefined, port, hostname: "127.0.0.1" })
    const url = `http://127.0.0.1:${handle.port}`
    let key: ReturnType<typeof exposeConsoleKey>
    try {
      key = exposeConsoleKey(handle.port, handle.token)
    } catch (error) {
      await handle.close()
      throw error
    }
    process.once("exit", key.close)
    process.stdout.write(
      `OpenComms console: ${url}\n${selectedProject ? `Project: ${selectedProject}\n` : "No project selected yet.\n"}Private access key file: ${key.path}\nLoopback only. Ctrl+C to stop.\n`,
    )
    if (openBrowser) openGuiUrl(consoleLaunchUrl(handle.port, handle.issueTicket()))
    const shutdown = (): void => {
      key.close()
      void handle.close().then(
        () => process.exit(0),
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

const installationHelp = {
  install:
    "opencomms install <opencode|claude-code|claude-desktop|codex|chatgpt|gemini-cli> [--project <dir>]\n" +
    "Configures a project integration. Use opencomms init --status before installation and opencomms doctor afterward.",
  uninstall:
    "opencomms uninstall <host> [--project <dir>]\n" +
    "Remove an integration's owned files. Project history and member pins are retained. Use the original installer to remove the CLI.",
  "install-member":
    "opencomms install-member --host <id> --id <member> [--role <label>] [--bind-current | --session <nativeId>] [--project <dir>]\n" +
    "Use --with-mcp for a manual profile. Changing an existing native binding also requires --previous-session <oldId> --confirm.",
  "install-wizard":
    "opencomms install-wizard\nOpen setup from the standalone Windows executable. Use the same installer for upgrades.",
  "uninstall-self":
    "opencomms uninstall-self --confirm\nRemove only files tracked by the Windows wizard. For Inno Setup use its uninstaller.",
  update:
    "opencomms update [--check] [--json]\n" +
    "Use --check to compare with the latest stable GitHub release. Only a standalone Linux x86_64 executable can update in place.",
  repair:
    "Use opencomms doctor [--project <dir>] to inspect first. " +
    "Review the findings, run opencomms doctor --fix for existing integrations, then run doctor again to verify the result.",
}

/** Handle setup help before the installer, updater or wizard can do any work. */
function setupAdvice(tokens: string[]): CliResult | undefined {
  const command = tokens[0]
  if (!command || !Object.hasOwn(installationHelp, command)) return
  const help = tokens.includes("--help") || tokens.includes("-h")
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
      "The setup wizard requires the standalone Windows executable. " +
        (mode === "uninstall"
          ? "For npm, run npm uninstall opencomms locally or npm uninstall -g opencomms for a global install."
          : "For npm or source builds, run opencomms init to configure a project."),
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
      // doctor --fix needs the async state lock; plain doctor is read-only.
      if (tokens.includes("--fix")) {
        return fail("Doctor --fix is async: await doctorCommand(...) (CLI main handles this).")
      }
      return fmtDoctor(projectDir)
    case "--version":
    case "-v":
    case "version":
      return ok(`opencomms ${VERSION} (state schema v${SCHEMA_VERSION})`)
    case "update":
      return fail("Update commands are async: await updateCommand(...) (CLI main handles this).")
    case "install":
      return guardedInstall(positional, projectDir, true)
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
          "  opencomms status [--project <dir>]",
          "  opencomms channels [--project <dir>]",
          "  opencomms members <channel> [--project <dir>]",
          "  opencomms init [--project <dir>] [--host <host>] [--status|--install] [--json]  # init --help for registration and verification",
          "  opencomms tui [--project <dir>] [--refresh-ms <500..60000>] [--no-color]",
          "  opencomms doctor [--project <dir>] [--fix] [--port <number>] [--json]",
          "    Inspect before --fix. Rerun doctor after repairs to verify current status.",
          "  opencomms diagnostics [--project <dir>] [--limit <count>] [--json]",
          "  opencomms backup [--store state|orchestrator|both] [--project <dir>] [--json]",
          "  opencomms restore --store state|orchestrator --file <backup-name> --confirm [--project <dir>] [--json]",
          "  opencomms install <opencode|claude-code|claude-desktop|codex|chatgpt|gemini-cli> [--project <dir>]",
          "  opencomms install-member [--host <id>] [--id <memberId>] [--role <label>] [--bind-current | --session <nativeId>] [--project <dir>]",
          "  opencomms install-member --host <manual-profile> --id <member> --with-mcp [--project <dir>]  # stage local server and pin",
          `  opencomms mcp-profile <${MCP_PROFILE_HOSTS.join("|")}> --id <member> [--project <dir>] [--server <bundle>] [--node <executable>]  # read-only config export`,
          "  opencomms session create <name> [--max-members <n>] [--rate-limit <n>] [--max-hops <n>] [--project <dir>]",
          "  opencomms session <list|get|save|delete|resume|pause|unpause> [name] [--summary ...] [--as name] [--confirm]",
          "  opencomms linked <join|inbox|pull|send> <channel> --host <claude-code|codex> [...]  # exact bound host shell, linked --help",
          "  opencomms task <list|show|assign|transition|reassign|recover|context> [...] [--project <dir>] [--json]",
          "  opencomms task recover <task_id> --handoff-request <id> --revision <n> --decision <restore_previous|confirm_queued> --confirm",
          "  opencomms task plan --record-file <plan.json> [--request-id <id>]",
          "  opencomms workflow list | workflow create --record-file <workflow.json>",
          "  opencomms scheduler <status|enable|pause|resume|disable|run> [--json]",
          "  opencomms workspace changes [--project <dir>] [--json]",
          "  opencomms message list --channel <name> [--search <text>] [--limit <n>]",
          "  opencomms message send --channel <name> (--to <member> | --broadcast) (--text <message> | --file <file>)",
          "  opencomms message resolve --id <message> --decision accepted|retry|reject --confirm [--attempts <count>]",
          "  opencomms members remove <channel> <member> --confirm [--project <dir>] [--json]",
          "  opencomms gui [--project <dir>] [--port <port>] [--server]  # embedded HTML console",
          "  opencomms bridge [--project <dir>]  # native GUI stdio sidecar",
          "  opencomms install-wizard             # Windows setup wizard (also launched by double-clicking the exe)",
          "  opencomms uninstall-self --confirm   # remove only files tracked by the Windows wizard",
          "  opencomms join-command <session> [--host <opencode|claude-code|codex|gemini-cli|claude-desktop|chatgpt>]",
          "  opencomms update [--check] [--json]  # GitHub release check, in-place update for Linux x86_64 standalone only",
          "  opencomms agent <list|create|stop|restart|status> [...]  # orchestrator CLI (console must be running)",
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
    const valid = () => {
      const seen = new Set<string>()
      for (let i = 1; i < argv.length; i++) {
        const flag = argv[i]!
        if (seen.has(flag)) return false
        seen.add(flag)
        if (flag === "--no-color") continue
        if (!["--refresh-ms", "--project"].includes(flag) || !argv[++i]?.trim() || argv[i]!.startsWith("--"))
          return false
      }
      return refresh === undefined || (/^\d+$/.test(refresh) && Number(refresh) >= 500 && Number(refresh) <= 60000)
    }
    if (!valid()) emit({ code: 2, output: "opencomms tui [--project <dir>] [--refresh-ms <500..60000>] [--no-color]" })
    else {
      const { runTui } = await import("../tui/index.js")
      await runTui({
        projectDir: projectDirFromFlag(argv, "--project") ?? process.cwd(),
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
    argv[0] === "backup" ||
    argv[0] === "restore"
  ) {
    const { onboardingCommand } = await import("./onboarding.js")
    await onboardingCommand(argv[0], argv.slice(1), projectDirFromFlag(argv, "--project") ?? process.cwd())
      .then(emit)
      .catch(() => emit(fail("Project operation failed. Check the selected project and permissions.")))
  } else if (argv[0] === "session") {
    emit(await runSession(argv.slice(1), projectDirFromFlag(argv, "--project") ?? process.cwd()))
  } else if (argv[0] === "update") {
    const { updateCommand } = await import("./update.js")
    await updateCommand(argv.slice(1), {
      currentVersion: VERSION,
      execPath: process.execPath,
      packaged: runningAsPackagedExe(),
    }).then(emit)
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
