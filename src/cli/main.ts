#!/usr/bin/env node
/** Shared CLI entry point. Diagnostics summarize identities and never print secrets. */

import { existsSync, mkdirSync, appendFileSync, statSync, realpathSync } from "node:fs"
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
import { buildSessionArchive, commitSessionSave, deleteSession, resumeSession } from "../core/engine.js"
import { ArchiveStore } from "../core/archive.js"
import { startGuiServer } from "../gui/server.js"
import { initialWorkspaceProject, workspaceConfigDir } from "../gui/workspace.js"
import { SCHEMA_VERSION } from "../core/types.js"
import { listMemberPins, loadProjectPin } from "../mcp/identity.js"
import { joinCommandFor } from "./join-command.js"
import { launchWindowsWizard } from "./wizard.js"
import { updateCommand } from "./update.js"
import { runAgentCommand } from "./agent.js"
import {
  taskList,
  taskAssign,
  taskShow,
  taskTransition,
  taskReassign,
  taskContext,
  membersRemove,
  sessionCreate,
} from "./tasks.js"
import { VERSION } from "../version.js"
import { doctorReport } from "./doctor.js"
import { runBridge } from "../orchestrator/bridge.js"
import { createDefaultManager } from "../integrations/registry.js"
import { uninstallClaudeCode } from "../integrations/adapters/claude-code.js"
import { hostSessionId } from "../mcp/identity.js"
import { createMcpProfile, MCP_PROFILE_HOSTS } from "../integrations/mcp-profiles.js"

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

  const store = new StateStore(resolve(projectDir))
  const state = store.load()
  lines.push(`State: .opencomms/state.json (schema v${state.schema_version})`)
  if (!existsSync(join(resolve(projectDir), ".opencomms", "state.json"))) {
    lines.push("  no state yet (fresh project)")
  }
  const migrationError = state.errors.find((e) => e.message.includes("Migrated") || e.message.includes("Legacy"))
  if (migrationError) lines.push(`  ${migrationError.message.slice(0, 120)}`)

  lines.push("")
  lines.push("Hosts:")
  const claudeCode = existsSync(join(resolve(projectDir), ".mcp.json"))
  lines.push(
    `  OpenCode: plugin path ${existsSync(join(resolve(projectDir), ".opencode", "plugins", "plugin.js")) ? "installed" : "not installed"} | delivery: PUSH | role injection: system-prompt`,
  )
  lines.push(
    `  Claude Code: .mcp.json ${claudeCode ? "registered" : "not registered"} | delivery: hook-boundary (PARTIAL) | push: UNSUPPORTED (documented)`,
  )
  const codex = detectCodex()
  lines.push(
    `  Codex CLI: ${codex.detected ? `detected (${codex.version ?? "?"})` : "not detected"} | config.toml MCP: ${existsSync(join(resolve(projectDir), ".codex", "config.toml")) ? "registered" : "not registered"} | delivery: PULL`,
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
    lines.push(`Member pins: ${pins.length} (${pins.map((p) => p.member_id.slice(0, 12) + "...").join(", ")})`)
  } else {
    const legacy = loadProjectPin(resolve(projectDir))
    lines.push(
      legacy
        ? `Member pin: legacy single-member file (${legacy.member_id.slice(0, 12)}...) - re-register members to migrate to per-member pins`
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

export async function doctorCommand(projectDir: string, fix: boolean): Promise<CliResult> {
  const report = await doctorReport(projectDir, { fix })
  const lines: string[] = []
  lines.push(`OpenComms doctor (v${VERSION})${fix ? " --fix" : ""}`)
  for (const check of report.checks) {
    const mark = check.status === "ok" ? "OK  " : check.status === "warn" ? "WARN" : "FAIL"
    lines.push(`  [${mark}] ${check.label}: ${check.detail}`)
  }
  if (report.fixed.length > 0) {
    lines.push("")
    lines.push("Fixed:")
    for (const f of report.fixed) lines.push(`  + ${f}`)
  }
  if (report.unfixable.length > 0) {
    lines.push("")
    lines.push("Needs manual attention:")
    for (const u of report.unfixable) lines.push(`  ! ${u}`)
  }
  lines.push("")
  lines.push(report.ok ? "Doctor: no failures." : "Doctor: failures present (see [FAIL] rows above).")
  return report.ok ? ok(lines.join("\n")) : fail(lines.join("\n"))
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
      const report = installCodex(projectDir)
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
    memberId: flagValue(tokens, "--id") ?? flagValue(tokens, "--name"),
    role: flagValue(tokens, "--role"),
    nativeSessionId: native ?? undefined,
    previousSessionId: flagValue(tokens, "--previous-session"),
    confirm: tokens.includes("--confirm"),
  })
  if (!result.ok) return fail(result.reason)
  const guidance =
    result.config === "other-member"
      ? "Existing MCP registration preserved. This additional member needs its own host configuration."
      : result.config === "absent"
        ? "No matching project MCP entry. Install the integration, then run install-member again with this --id."
        : "Check host trust and reconnect the MCP server before calling create or join."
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

function runSession(tokens: string[], projectDir: string): Promise<CliResult> {
  const sub = (tokens[0] ?? "list").toLowerCase()
  const rest = tokens.slice(1)
  let name: string | undefined
  for (let i = 0; i < rest.length; i++) {
    const t = rest[i]!
    if (t === "--project" || t === "--summary" || t === "--as" || t === "--host") {
      i++
      continue
    }
    if (t.startsWith("--")) continue
    if (name === undefined) name = t
  }
  const store = new StateStore(resolve(projectDir))
  const archives = new ArchiveStore(resolve(projectDir))
  const summary = flagValue(rest, "--summary") ?? null
  const newName = flagValue(rest, "--as") ?? null
  const confirmed = rest.includes("--confirm")

  const run = async (): Promise<CliResult> =>
    store.withLock(() => {
      const state = store.load()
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
        case "save": {
          if (!name) return fail('Usage: opencomms session save <name> [--summary "..."]')
          const built = buildSessionArchive(state, { channel: name, session_id: null, summary })
          if (!built.ok) return fail(built.message)
          const inputs = (built.data as { archive_inputs: Record<string, unknown> }).archive_inputs
          const archive = archives.fromChannel(
            inputs as never,
            inputs["messages"] as never,
            null,
            null,
            (inputs["summary"] as string | null) ?? null,
          )
          if (!archive.summary)
            archive.summary = `Session "${archive.name}" archived. ${archive.description ?? "No description recorded."}`
          archives.save(archive)
          commitSessionSave(state, archive.channel_id)
          store.save(state)
          return ok(
            `Session "${archive.name}" SAVED (${archive.message_count} messages archived). Resume with: opencomms session resume ${archive.name}`,
          )
        }
        case "delete": {
          if (!name) return fail("Usage: opencomms session delete <name> --confirm")
          const decided = deleteSession(state, { channel: name, session_id: null, confirm: confirmed, operator: true })
          if (!decided.ok) return fail(decided.message)
          const { phase, channel_id: channelId } = decided.data as { phase: string; channel_id: string }
          if (phase === "live") {
            // Collect THIS channel's doomed ids BEFORE deleting anything
            // (a post-delete snapshot would contain other channels' ids).
            const doomed = new Set(
              Object.values(state.messages)
                .filter((mm) => mm.channel_id === channelId)
                .map((mm) => mm.message_id),
            )
            for (const id of doomed) {
              delete state.messages[id]
              delete state.delivered_to[id]
            }
            for (const key of Object.keys(state.queues)) {
              const ids = state.queues[key] ?? []
              const filtered = ids.filter((id) => !doomed.has(id))
              if (filtered.length !== ids.length) state.queues[key] = filtered
            }
            for (const key of Object.keys(state.channels)) {
              if (state.channels[key]!.id === channelId) delete state.channels[key]
            }
            store.save(state)
            return ok(`Session ${channelId} DELETED (live state purged).`)
          }
          const byId = archives.get(channelId)
          const removed = archives.delete(channelId)
          return ok(
            removed ? `Archived session "${byId?.name ?? channelId}" DELETED.` : `No archive found for ${channelId}.`,
          )
        }
        case "resume": {
          if (!name) return fail("Usage: opencomms session resume <name> [--as <new-name>]")
          const archive = archives.findByName(name) ?? archives.get(name)
          if (!archive) return fail(`No archived session matches "${name}".`)
          const resumed = resumeSession(state, {
            archive,
            new_name: newName,
            project_id: "cli-local-project",
            worktree: resolve(projectDir),
          })
          if (!resumed.ok) return fail(resumed.message)
          store.save(state)
          const data = resumed.data as { name: string }
          return ok(
            `Resumed "${archive.name}" as NEW active session "${data.name}". Agents join it normally; joiners receive the compact archived context.`,
          )
        }
        default:
          return fail(
            "Usage: opencomms session <list|get|save|delete|resume> [name] [--summary ...] [--as name] [--confirm]",
          )
      }
    })
  return run().catch((error: Error) => fail(`Session command failed: ${error.message}`))
}

function runJoinCommand(sessionName: string | undefined, host: string | undefined): CliResult {
  if (!sessionName) return fail("Usage: opencomms join-command <session> [--host <opencode|claude-code|codex>]")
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
  const command = process.platform === "win32" ? "rundll32.exe" : process.platform === "darwin" ? "open" : "xdg-open"
  const args = process.platform === "win32" ? ["url.dll,FileProtocolHandler", url] : [url]
  try {
    const child = spawn(command, args, { detached: true, stdio: "ignore", windowsHide: true })
    child.on("error", (error) => appendInstallerLog(`Could not open GUI URL ${url}: ${error.message}`))
    child.unref()
  } catch (error) {
    appendInstallerLog(`Could not open GUI URL ${url}: ${(error as Error).message}`)
  }
}

function startGui(projectDir: string | undefined, portFlag: string | undefined, openBrowser = true): CliResult {
  const port = portFlag ? Number(portFlag) : 4919
  if (!Number.isFinite(port) || port < 1 || port > 65_535) return fail(`Invalid --port "${portFlag}".`)
  void (async () => {
    const selectedProject = initialWorkspaceProject(projectDir)
    const handle = await startGuiServer({ projectDir: selectedProject ?? undefined, port, hostname: "127.0.0.1" })
    const url = `http://127.0.0.1:${handle.port}`
    process.stdout.write(
      `OpenComms console: ${url}\n${selectedProject ? `Project: ${selectedProject}\n` : "No project selected yet.\n"}Loopback-only (no network exposure). Ctrl+C to stop.\n`,
    )
    if (openBrowser) openGuiUrl(url)
    const shutdown = (): void => {
      void handle.close().then(() => process.exit(0))
    }
    process.on("SIGINT", shutdown)
    process.on("SIGTERM", shutdown)
    // Keep the event loop alive for the server + SSE timers.
    setInterval(() => {}, 60_000).unref?.()
  })().catch((error: Error) => process.stderr.write(`GUI failed: ${error.message}\n`))
  return ok("Starting OpenComms console...")
}

/** Start the GUI-backed stdio bridge used by the native Tauri shell. */
async function startBridge(projectDir: string, bootstrap = false): Promise<void> {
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
        write: (line) => process.stdout.write(line + "\n"),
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

function launchWizard(mode: "install" | "uninstall" = "install", args: string[] = []): CliResult {
  if (process.platform !== "win32") return fail("The setup wizard is Windows-only. On Linux use scripts/install.sh.")
  if (!runningAsPackagedExe())
    return fail(
      "The setup wizard requires a packaged Windows executable. For npm installations use npm uninstall opencomms.",
    )
  return launchWindowsWizard(mode, args, join(workspaceConfigDir(), "logs", "installer.log"))
}

/** Session commands hit the async state lock and are awaited by main()/tests directly. */
export function runCli(argv: string[]): CliResult {
  // Find the subcommand's positional arguments and --project wherever they
  // appear ("opencomms members <ch> --project <dir>" AND
  // "opencomms --project <dir> members <ch>" both work).
  const tokens = argv.filter(Boolean) as string[]
  const cmd = tokens[0]
  const explicitProjectDir = projectDirFromFlag(tokens, "--project")
  const projectDir = explicitProjectDir ?? process.cwd()
  let positional: string | undefined
  for (let i = 1; i < tokens.length; i++) {
    const t = tokens[i]!
    if (t === "--project") {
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
    case "version":
      return ok(`opencomms ${VERSION} (state schema v${SCHEMA_VERSION})`)
    case "update":
      return fail("Update commands are async: await updateCommand(...) (CLI main handles this).")
    case "install":
      return runInstall(positional, projectDir)
    case "mcp-profile": {
      const memberId = flagValue(tokens, "--id")
      if (!memberId)
        return fail("MCP profile requires --id <OpenComms-member-id>; native conversation identity is unknown.")
      const serverPath = resolve(flagValue(tokens, "--server") ?? join(projectDir, ".opencomms/opencomms-mcp.mjs"))
      if (!existsSync(serverPath) || !statSync(serverPath).isFile())
        return fail(
          "Standalone MCP bundle is missing. Pass --server <installed bundle or npm dist/mcp/main.js>; no configuration was changed.",
        )
      try {
        return ok(
          createMcpProfile({
            host: positional ?? "",
            projectDir,
            memberId,
            serverPath,
            nodeCommand: flagValue(tokens, "--node"),
          }).content.trimEnd(),
        )
      } catch (error) {
        return fail(error instanceof Error ? error.message : "MCP profile could not be generated.")
      }
    }
    case "gui":
      return startGui(
        explicitProjectDir,
        flagValue(tokens, "--port"),
        !tokens.includes("--server") && !tokens.includes("--no-open"),
      )
    case "bridge":
      return fail("Bridge command is async: the CLI entry handles it directly.")
    case "install-wizard":
      return launchWizard()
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
      return runUninstall(positional, projectDir)
    case "help":
    case undefined:
      return ok(
        [
          "opencomms - cross-agent communication channels",
          "",
          "  opencomms status [--project <dir>]",
          "  opencomms channels [--project <dir>]",
          "  opencomms members <channel> [--project <dir>]",
          "  opencomms doctor [--project <dir>] [--fix]   # --fix repairs safe, understood problems",
          "  opencomms install <opencode|claude-code|claude-desktop|codex|chatgpt|gemini-cli> [--project <dir>]",
          "  opencomms install-member [--host <id>] [--id <memberId>] [--role <label>] [--bind-current | --session <nativeId>] [--project <dir>]",
          `  opencomms mcp-profile <${MCP_PROFILE_HOSTS.join("|")}> --id <member> [--project <dir>] [--server <bundle>] [--node <executable>]  # read-only config export`,
          "  opencomms session <list|get|save|delete|resume> [name] [--summary ...] [--as name] [--confirm]",
          "  opencomms gui [--project <dir>] [--port <port>] [--server]  # embedded HTML console",
          "  opencomms bridge [--project <dir>]  # native GUI stdio sidecar",
          "  opencomms install-wizard             # Windows setup wizard (also launched by double-clicking the exe)",
          "  opencomms uninstall-self --confirm   # remove only files tracked by the Windows wizard",
          "  opencomms join-command <session> [--host <opencode|claude-code|codex|claude-desktop|chatgpt>]",
          "  opencomms update [--check] [--json]  # self-update (Linux; Windows prints the installer pointer)",
          "  opencomms agent <list|create|stop|restart|status> [...]  # orchestrator CLI (console must be running)",
          "  opencomms uninstall <host> [--project <dir>]",
          "  opencomms version",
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
const isCliEntry = isCliEntryPoint(invoked, process.argv[1], process.execPath, runningAsPackagedExe())
if (isCliEntry) {
  const emit = (result: { code: number; output: string }): void => {
    if (result.output) process.stdout.write(result.output + "\n")
    process.exitCode = result.code
  }
  const argv = process.argv.slice(2)
  if (shouldLaunchWizard(argv)) {
    emit(launchWizard())
  } else if ((argv[0] === "install" || argv[0] === "uninstall") && argv[1] === "gemini-cli") {
    const manager = createDefaultManager()
    const context = {
      projectDir: resolve(projectDirFromFlag(argv, "--project") ?? process.cwd()),
      currentVersion: VERSION,
    }
    const operation =
      argv[0] === "install" ? manager.install(context, "gemini-cli") : manager.uninstall(context, "gemini-cli")
    void operation
      .then((report) =>
        emit({
          code: report.ok ? 0 : 1,
          output: [...report.actions, ...report.warnings.map((warning) => `! ${warning}`)].join("\n"),
        }),
      )
      .catch((error: Error) => emit({ code: 1, output: `Gemini integration failed: ${error.message}` }))
  } else if (argv[0] === "gui") {
    // The GUI server blocks; never take the sync exit path.
    const guiResult = runCli(argv)
    if (guiResult.output) process.stdout.write(guiResult.output + "\n")
  } else if (argv[0] === "bridge") {
    void startBridge(projectDirFromFlag(argv, "--project") ?? process.cwd(), argv.includes("--bootstrap")).catch(
      (error: unknown) => {
        process.stderr.write(`Bridge failed: ${(error as Error).message}\n`)
        process.exitCode = 1
      },
    )
  } else if (argv[0] === "doctor") {
    void doctorCommand(projectDirFromFlag(argv, "--project") ?? process.cwd(), argv.includes("--fix")).then(emit)
  } else if (argv[0] === "session") {
    void runSession(argv.slice(1), projectDirFromFlag(argv, "--project") ?? process.cwd()).then(emit)
  } else if (argv[0] === "update") {
    void updateCommand(argv.slice(1), {
      currentVersion: VERSION,
      execPath: process.execPath,
      packaged: runningAsPackagedExe(),
    }).then(emit)
  } else if (argv[0] === "agent") {
    void runAgentCommand(argv.slice(1), projectDirFromFlag(argv, "--project")).then(emit)
  } else if (argv[0] === "task") {
    const sub = (argv[1] ?? "").toLowerCase()
    if (sub === "list") {
      void taskList(argv.slice(2)).then(emit)
    } else if (sub === "assign") {
      void taskAssign(argv.slice(2)).then(emit)
    } else if (sub === "show") {
      void taskShow(argv.slice(2)).then(emit)
    } else if (sub === "transition") {
      void taskTransition(argv.slice(2)).then(emit)
    } else if (sub === "reassign") {
      void taskReassign(argv.slice(2)).then(emit)
    } else if (sub === "context") {
      void taskContext(argv.slice(2)).then(emit)
    } else {
      emit({ code: 2, output: "Usage: opencomms task <list|assign|show|transition|reassign|context> [--json] [...]" })
    }
  } else if (argv[0] === "members" && argv[1] === "remove") {
    void membersRemove(argv.slice(2)).then(emit)
  } else if (argv[0] === "session" && argv[1] === "create") {
    void sessionCreate(argv.slice(2)).then(emit)
  } else if (argv[0] === "serve") {
    argv[0] = "gui"
    const guiResult = runCli(argv)
    if (guiResult.output) process.stdout.write(guiResult.output + "\n")
  } else {
    emit(runCli(argv))
  }
}
