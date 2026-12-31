/** Thin local transport. The bridge owns every coordination and integration operation. */
import { randomUUID } from "node:crypto"
import { lstatSync } from "node:fs"
import { dirname } from "node:path"
import { startGuiServer } from "../gui/server.js"
import { ConsoleNetwork, networkCommand } from "../gui/network.js"
import { isUserCommand } from "../gui/contracts.js"
import { RuntimeHost } from "../runtime/host.js"
import { handleRuntimeCommand } from "../runtime/operations.js"
import { isInsideInstallDirectory, normalizeProjectPath } from "../gui/workspace.js"
import { parseProjectJson, projectFile, readProjectFile, writeProjectFile } from "../integrations/owned-files.js"
import { dispatchBridgeCommand, type BridgeCommand } from "../orchestrator/bridge.js"
import type { ApiResult } from "../orchestrator/api.js"
import { clean } from "./text.js"
import { copyConnection, type LocalClipboard } from "./network-clipboard.js"
import { withProjectLockSync } from "../core/project-lock.js"

export type Fields = Record<string, unknown>
export type Call = (cmd: BridgeCommand, args?: Fields) => Promise<ApiResult & { messageNotQueued?: true }>
export interface Coordinator {
  project: string
  networkOnly?: boolean
  copyConnection?: LocalClipboard
  call: Call
  canKeepMessage?(project: string, epoch: string, content: string): boolean
  close(): Promise<void>
}

export function existingProject(input: string): string {
  const project = normalizeProjectPath(input)
  if (!project || isInsideInstallDirectory(project))
    throw new Error("Select an existing project outside the OpenComms installation directory.")
  return project
}

export async function openCoordinator(projectDir: string | null): Promise<Coordinator> {
  if (projectDir === null) {
    // Never bootstrap a remembered project. Use the same user services as
    // the console with no project selected. The terminal never takes a raw key.
    const network = new ConsoleNetwork()
    const user = new RuntimeHost()
    return {
      project: "",
      networkOnly: true,
      copyConnection,
      async call(cmd, args = {}) {
        if (networkCommand(cmd)) return network.request(cmd, args)
        if (isUserCommand(cmd) && (cmd === "runtime_state" || cmd === "runtime_settings" || cmd === "runtime_provider"))
          return handleRuntimeCommand(user, cmd, args)
        return { ok: false, code: "not_configured", message: "Open a project to use this command." }
      },
      async close() {
        await Promise.all([network.close(), user.close()])
      },
    }
  }
  const project = existingProject(projectDir)
  const handle = await startGuiServer({ projectDir: project, listen: false, port: 0, hostname: "127.0.0.1" })
  return {
    project,
    copyConnection,
    canKeepMessage(path, epoch, content) {
      try {
        const deps = handle.bridgeDeps()
        return (
          !!epoch &&
          deps?.projectEpoch === epoch &&
          deps.projectSelected === true &&
          deps.projectDir === path &&
          clean(content) === content &&
          !content.includes("[REDACTED]") &&
          deps.normalizeResult?.({ ok: true, message: content }).message === content
        )
      } catch {
        return false
      }
    },
    async call(cmd, args = {}) {
      const id = "tui_" + randomUUID()
      try {
        const deps = handle.bridgeDeps()
        if (!deps) return { ok: false, message: "The project is unavailable. Check the selected folder." }
        // This TUI uses the local function interface, never the stdio wire protocol.
        const result = await dispatchBridgeCommand(deps, { id, cmd, args }, "tui")
        if (result.ok) return result
        // These operations use the same local user service as projectless Network.
        // A project correlation ID gives no recovery information for a refused change.
        if (networkCommand(cmd)) return { ...result, message: clean(result.message) }
        // The local channel writer saves this send only on success. An
        // exception (including one after a save) never reaches this branch.
        const refused =
          cmd === "message_send" &&
          result.ok === false &&
          (result.data as { queued?: unknown } | undefined)?.queued === false &&
          !!deps.channels &&
          deps.projectSelected === true &&
          args.expected_lifecycle === "active" &&
          typeof args.channel_id === "string" &&
          typeof args.expected_roster === "string" &&
          !!deps.projectEpoch &&
          args.__workspace_epoch === deps.projectEpoch
        return {
          ...result,
          ...(refused ? { messageNotQueued: true as const } : {}),
          message: clean(result.message) + " · " + id,
        }
      } catch (error) {
        if (cmd === "runtime_agent" && args.action === "deploy")
          return {
            ok: false,
            code: "outcome_uncertain",
            message: "Deployment unconfirmed. Check the agent list before trying again. " + id,
          }
        if (cmd === "task_transition")
          return {
            ok: false,
            code: "outcome_uncertain",
            message: "Task update unconfirmed. Inspect the current task before submitting again. " + id,
          }
        return {
          ok: false,
          message: `${clean(error instanceof Error ? error.message : "Operation interrupted.")} Check the outcome before retrying. ${id}`,
        }
      }
    },
    close: () => handle.close(),
  }
}

export interface Preferences {
  refreshMs: number
  color: boolean
  split: boolean
}
export const defaults: Preferences = { refreshMs: 2500, color: true, split: true }
const prefsPath = ".opencomms/tui.json"

export function validatePreferences(settings: Fields): Preferences {
  if (
    typeof settings.refreshMs !== "number" ||
    !Number.isInteger(settings.refreshMs) ||
    settings.refreshMs < 500 ||
    settings.refreshMs > 60000 ||
    typeof settings.color !== "boolean" ||
    typeof settings.split !== "boolean"
  )
    throw new Error("Use a refresh interval of 500–60000 ms and boolean display preferences.")
  return { refreshMs: settings.refreshMs, color: settings.color, split: settings.split }
}

/** TUI display settings are the only data this view writes directly. Never store drafts, filters or host data. */
export function preferences(project: string) {
  const before = readProjectFile(project, prefsPath)
  const parsed = before === null ? { version: 1, ...defaults } : parseProjectJson(before, prefsPath)
  if (parsed.version !== 1) throw new Error("Unknown TUI preference version. Check .opencomms/tui.json.")
  return {
    settings: validatePreferences(parsed),
    save(next: Preferences) {
      const display = validatePreferences({ ...next })
      withProjectLockSync(dirname(projectFile(project, prefsPath)), () => {
        writeProjectFile(project, prefsPath, JSON.stringify({ ...parsed, ...display }, null, 2) + "\n", before)
      })
    },
  }
}

// Watch by revision so replacing a state file atomically cannot orphan a watcher.
// No channel or provider contents are read here. Recheck through the bridge after a change.
export function revision(project: string, integrations: boolean) {
  const files = [
    prefsPath,
    ".opencomms/state.json",
    ".opencomms/orchestrator.json",
    ".opencomms/integration.json",
    ".opencomms/logs/events.jsonl",
    ".opencomms/archives",
  ]
  if (integrations)
    files.push(
      ".mcp.json",
      ".claude/settings.json",
      ".codex/config.toml",
      ".gemini/settings.json",
      ".opencomms/opencomms-mcp.mjs",
      ".opencomms/profiles/opencomms-mcp.mjs",
      ".opencomms/pins",
      ".opencomms/member-pin.json",
      ".opencomms/owned-files/manual-mcp.json",
      ".opencomms/owned-files/shared-mcp.json",
      ".opencomms/gemini-cli-hooks.mjs",
      ".opencomms/claude-code-hooks.mjs",
      "opencode.json",
      "opencode.jsonc",
      ".opencode/plugins/plugin.js",
      "opencomms-chatgpt/README.md",
      "opencomms-chatgpt/mcp-streamable-server.mjs",
      "opencomms-claude-desktop/manifest.json",
      "opencomms-claude-desktop/server/main.mjs",
    )
  return files
    .map((path) => {
      try {
        const file =
          path === ".opencomms/archives" || path === ".opencomms/pins"
            ? dirname(projectFile(project, path + "/.probe"))
            : projectFile(project, path)
        const stat = lstatSync(file, { bigint: true, throwIfNoEntry: false })
        return stat ? [stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join("/") : "-"
      } catch {
        return "unavailable"
      }
    })
    .join("|")
}
