/** Loopback API with Host and same-origin write guards. Provider secrets stay in memory. */

import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http"
import { workspaceChanges } from "../orchestrator/changes.js"
import { watchFile, unwatchFile, existsSync, type Stats, type StatWatcher } from "node:fs"
import { execFile, type ChildProcess } from "node:child_process"
import { createHash, randomUUID } from "node:crypto"
import { join, resolve } from "node:path"
import {
  normalizeChannelName,
  effectiveEndpointCapabilities,
  sendMessageAsOperator,
  joinChannel,
} from "../core/engine.js"
import { ArchiveStore, buildArchiveContext } from "../core/archive.js"
import { StateStore, emptyState } from "../core/store.js"
import type { State, MessageEnvelope, DeliveryStatus } from "../core/types.js"
import { GUI_HTML } from "./ui.js"
import { joinCommandFor } from "../cli/join-command.js"
import { memberConnection, publicMember, type MemberConnection } from "../hosts/member-connection.js"
import {
  initialWorkspaceProject,
  normalizeProjectPath,
  isExistingDirectory,
  isInsideInstallDirectory,
  rememberWorkspaceProject,
  workspaceConfigDir,
  workspaceSummary,
} from "./workspace.js"
import { integrationsOverview, integrationsListSync, integrationAction, projectBootstrap } from "./integrations.js"
import { VERSION } from "../version.js"
import { OrchestratorStore } from "../orchestrator/state.js"
import { createOrchestratorFeed } from "../orchestrator/events.js"
import { OrchestratorApi, permissionCapability } from "../orchestrator/api.js"
import { ensureServe, serveClaimState, settleServeClaim } from "../orchestrator/runtimes/opencode.js"
import {
  ACTION_ROUTES,
  isUserCommand,
  resolveAction,
  knownFailureState,
  redactDiagnostic,
  userCommandAt,
  type ActionCapability,
} from "./contracts.js"
import { createManagedDelivery } from "../orchestrator/managed-delivery.js"
import { hasSchedulingWork, isSchedulingHold } from "../orchestrator/scheduling.js"
import type { ApiResult } from "../orchestrator/api.js"
import { dispatchBridgeCommand, type BridgeCoreDeps } from "../orchestrator/bridge.js"
import { ConsoleNetwork, networkCommand, networkFailureState } from "./network.js"
import { RuntimeHost } from "../runtime/host.js"
import { mintOperatorPrincipal } from "../runtime/runtime.js"
import { handleRuntimeCommand } from "../runtime/operations.js"
import { channelOperations, rosterRevision, selectOperatorSession, setCoordination } from "../orchestrator/channels.js"
import { diagnosticExport, logDiagnostic } from "../core/diagnostics.js"
import { consoleProof, newConsoleKey, validateClient, requestObject, type RecordOutcome } from "./access.js"
import { sameWorktree } from "../core/project-path.js"
import { managedAgentIssue, managedRevision } from "../orchestrator/runtime.js"

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1"])

function browseForDirectory(): Promise<string | null> {
  if (process.platform !== "win32") return Promise.resolve(null)
  const root = process.env.SystemRoot
  if (!root || !/^[A-Za-z]:[\\/]/.test(root)) return Promise.resolve(null)
  const system = join(root, "System32")
  const script =
    "[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.Application]::EnableVisualStyles(); $d=New-Object System.Windows.Forms.FolderBrowserDialog; $d.Description='Choose an OpenComms project folder'; if ($d.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) { [Console]::Write($d.SelectedPath) }"
  return new Promise((resolveBrowse) => {
    execFile(
      join(system, "WindowsPowerShell", "v1.0", "powershell.exe"),
      ["-NoProfile", "-NonInteractive", "-STA", "-Command", script],
      { cwd: system, windowsHide: true, timeout: 120_000 },
      (error, stdout) => resolveBrowse(error ? null : stdout.trim() || null),
    )
  })
}

/** Member runtime state as far as OpenComms can honestly observe it. */
export function memberState(member: { stale: boolean }, queueLength: number): "Queued" | "Unknown" | "Offline" {
  if (member.stale) return "Offline"
  return queueLength > 0 ? "Queued" : "Unknown"
}

/** The overview repeats per member and channel, so it leaves the sentence to the channel detail. */
function connectionSummary({ detail: _detail, ...summary }: MemberConnection) {
  return summary
}

/** Roster views only need routing metadata. Never duplicate conversation bodies
 * or host arguments into the overview. */
function latestHandover(message?: MessageEnvelope) {
  if (!message) return null
  return {
    message_id: message.message_id,
    sender_role: message.sender_role,
    recipient_role: message.recipient_role,
    provenance: message.operator_origin ? "operator" : message.message_type === "system" ? "notice" : "untrusted_peer",
    delivery_status: message.delivery_status,
    correlation_id: message.correlation_id,
  }
}

function operatorStatus(command: string, result: ApiResult): number {
  if (result.ok) return 200
  if (networkCommand(command)) {
    if (result.code === "permission_denied") return 403
    if (result.code === "snapshot_changed") return 409
    if (result.code === "temporarily_unavailable") return 503
    return 400
  }
  if ((command === "tasks_list" || command === "task_get") && result.code === "response_unavailable") return 413
  // Board clients map the existing 400 response to CLI exit 2. Keep that
  // contract separate from stale individual detail and approval decisions.
  if (result.code === "snapshot_changed" && ["task_get", "scheduler_configure", "agent_recover"].includes(command))
    return 409
  if (result.code === "invalid_input") return 400
  if (result.message.startsWith("Owner approval")) return 403
  return command === "task_get" ? 404 : 400
}

export interface GuiDeps {
  /** The native shell and terminal use direct named calls without a loopback listener. */
  listen?: boolean
  /** Start in profile-wide settings. Only an explicit project can be opened alongside them. */
  initialView?: "network" | "runtime-settings"
  projectDir?: string
  /** Sidecar bootstrap storage; never exposed as the selected project. */
  bridgeStorageDir?: string
  port: number
  hostname: string
  /**
   * OC21-A22-S: only a console that owns its own process (the browser and background `gui --server`) registers this. Without it the
   * stop route and the capability are absent and the console answers "unsupported": the embedded terminal console, the desktop
   * sidecar and the bridge can never be stopped through this contract.
   */
  lifecycle?: ConsoleLifecycle
}

export interface ConsoleLifecycle {
  /** Called once, after the stop reply has been delivered and the intended server has closed. Ends the owning process. */
  onStopped: (result: { clean: boolean; drained: boolean; record: RecordOutcome | "none" }) => void
  /** Bounds in milliseconds. Defaults are the contract (5 s settle, 8 s per drain step, 2 s for the reply to finish). */
  settleMs?: number
  stepMs?: number
  replyMs?: number
  /** Wraps each REAL drain step; only tests use it, to delay or fail a step while the real one still runs. */
  step?: (name: string, run: () => Promise<void>) => Promise<void>
  /** Wraps each REAL switch-time retirement of the previous project (native or managed); only tests use it, to delay or fail one. */
  retire?: (kind: "native" | "managed", run: () => Promise<unknown>, owner?: string) => Promise<unknown>
  /** Hands a test the console's own native runtime host (to leave a genuinely unsaved change in a real runtime). Test-only. */
  runtimeHost?: (host: RuntimeHost) => void
  /** Replaces the launch of the owned coordinator child (so a test can return an inert, disposable child). Test-only. */
  serve?: typeof ensureServe
  /** Hands a test the console's own serve starter, to start it at a chosen moment. Test-only. */
  serveStarter?: (start: () => Promise<{ ok: boolean; message: string }>) => void
}

export interface GuiServerHandle {
  server: Server
  /** Private loopback bearer capability. Never include in a URL query or logs. */
  token: string
  /** One-use launch ticket. The browser exchanges this fragment for a key. */
  issueTicket(): string
  port: number
  close(): Promise<void>
  /**
   * The same one shutdown as close() (never a second drain), resolving with how it went, so an owner never reports success for a
   * drain that did not complete or a discovery record that could not be retired. Existing close() callers are unchanged.
   */
  shutdown(): Promise<{ clean: boolean; record: RecordOutcome | "none" }>
  /** Current project dependencies shared by HTTP and the stdio bridge. */
  bridgeDeps: () => BridgeCoreDeps | null
  /** Registers how this console retires its OWN discovery record (the exact original), once it exists. */
  attachRecord(retire: () => RecordOutcome): void
}

export function startGuiServer(deps: GuiDeps): Promise<GuiServerHandle> {
  if (!LOOPBACK_HOSTS.has(deps.hostname)) {
    return Promise.reject(
      new Error(`OpenComms GUI binds loopback only (requested "${deps.hostname}"). No network exposure, ever.`),
    )
  }
  const { initialView } = deps
  if (initialView !== undefined && initialView !== "network" && initialView !== "runtime-settings")
    return Promise.reject(new Error("Unknown console setup view."))
  const html = initialView ? GUI_HTML.replace("<body>", '<body data-initial-view="' + initialView + '">') : GUI_HTML
  let projectDir = initialWorkspaceProject(deps.projectDir, !initialView)
  const network = new ConsoleNetwork()
  const storageProjectDir = projectDir ?? (deps.bridgeStorageDir ? resolve(deps.bridgeStorageDir) : null)
  let store = storageProjectDir ? new StateStore(storageProjectDir) : null
  let archives = storageProjectDir ? new ArchiveStore(storageProjectDir) : null
  let orchestratorStore: OrchestratorStore | null = null
  if (storageProjectDir && store) {
    orchestratorStore = new OrchestratorStore(storageProjectDir, store)
  }
  // Credentials must not be persisted, returned or logged.
  const servePassword = (): string => {
    const env = process.env["OPENCOMMS_ORCH_SERVE_PASSWORD"]
    return env?.trim() ? env : ""
  }
  const serveModel = (): string | undefined => {
    const env = process.env["OPENCOMMS_ORCH_SERVE_MODEL"]
    return env?.trim() ? env.trim() : undefined
  }
  let servePort = 0
  // One lazily started serve child per project; authentication stays in memory.
  let serveChild: import("node:child_process").ChildProcess | null = null
  let serveAuthHeader: string | null = null
  const instanceId = randomUUID()
  let activeMutations = 0
  let deliveryController: ReturnType<typeof createManagedDelivery> | null = null
  const isStopped = () =>
    Boolean(orchestratorStore?.inspect()?.coordination?.stopped || store?.load().coordination_stopped)
  // Native agents live in this coordinator process, and a console started for them keeps them running after every
  // interface has closed. Opening a console, or selecting a project in it, only SELECTS the project: nothing is
  // opened, started or resumed until an operator asks (runtime start, or Start in the console). Stored work waits.
  const runtimeHost = new RuntimeHost({ isEmergencyStopped: () => isStopped() })
  deps.lifecycle?.runtimeHost?.(runtimeHost)
  void runtimeHost.select(projectDir)
  let epoch = randomUUID()
  let switched = false
  const token = deps.listen === false ? "" : newConsoleKey()
  let launchTicket: { value: string; until: number } | undefined
  let serveStartup: Promise<{ ok: boolean; message: string }> | null = null
  let closing = false
  // OC21-A22-S. `stopping` is the admission fence: once up it never comes down in this server lifetime. `closing` is final teardown.
  let stopping = false
  const fenced = (): boolean => closing || stopping
  let recordRetire: (() => RecordOutcome) | null = null
  const resolvedServePassword = (): string =>
    serveAuthHeader?.startsWith("Basic ")
      ? Buffer.from(serveAuthHeader.slice(6), "base64").toString("utf8").split(":").slice(1).join(":")
      : servePassword()
  const displaySecrets = (...ownerTokens: string[]) => [
    token,
    servePassword(),
    serveAuthHeader ?? "",
    ...ownerTokens,
    resolvedServePassword(),
  ]
  // Owned children that were told to end and not yet SEEN to: a launch that finished too late, or one that failed. Each is kept
  // until its exit or close is observed, from the moment it is registered, whichever event comes first.
  const lateChildren = new Set<ChildProcess>()
  // Evidence of an end is a real exit code or signal. An undefined or null field (a running child, an older fake) is not.
  const exited = (child: ChildProcess): boolean =>
    typeof child.exitCode === "number" || typeof child.signalCode === "string"
  const endedSeen = new WeakSet<ChildProcess>()
  /** How many times this console asked a child to end (a launch's own request counts). Asked at most twice in all. */
  const asks = new WeakMap<ChildProcess, number>()
  const ended = (child: ChildProcess): boolean => exited(child) || endedSeen.has(child)
  /** Whether this console is still responsible for a child of its own that was asked to end and has not been seen to. */
  const endingUnconfirmed = (): boolean => [...lateChildren].some((child) => !ended(child))
  /** Resolves when an exit OR a close of the child is seen (or already was). Its listeners are gone as soon as it resolves. */
  const waitEnded = (child: ChildProcess): Promise<void> =>
    ended(child)
      ? Promise.resolve()
      : new Promise<void>((done) => {
          const finish = (): void => {
            child.off("exit", finish)
            child.off("close", finish)
            endedSeen.add(child)
            done()
          }
          child.once("exit", finish)
          child.once("close", finish)
        })
  /**
   * Take over a child that a failed launch handed back (already asked to end by that launch, which waited for it). It is only
   * tracked: no second signal and no second wait here. Its observed exit or close, either one, takes it off the books, and until
   * then the drain, the clean decision and the launch and project-switch guards all see it.
   */
  const trackRetiring = (child: ChildProcess): void => {
    if (ended(child) || lateChildren.has(child)) return
    lateChildren.add(child)
    asks.set(child, 1)
    void waitEnded(child).then(() => lateChildren.delete(child))
  }
  const endLateChild = async (child: ChildProcess): Promise<void> => {
    if (ended(child)) return
    lateChildren.add(child)
    // However late it happens, an observed end takes it off the books: later stops and shutdowns see the evidence it gave.
    const gone = waitEnded(child)
    void gone.then(() => lateChildren.delete(child))
    asks.set(child, 1)
    child.kill("SIGTERM")
    await within(gone, stepMs)
  }
  /** What this console still owes for the serve claim of the selected project (a release in flight, to retry, or an unknown record to review). */
  const claimBlocks = (): string | null => {
    const state = projectDir ? serveClaimState(projectDir) : "none"
    if (state === "none") return null
    return state === "review"
      ? "The coordinator ownership record could not be confirmed as this console's. It was preserved. An operator must review it. Nothing new was started."
      : "The coordinator ownership release has not been confirmed. Nothing new was started."
  }
  const ensureServeRunning = async (): Promise<{ ok: boolean; message: string }> => {
    if (!projectDir) return { ok: false, message: "Select a project before spawning agents." }
    if (fenced()) return { ok: false, message: "The console is stopping. No new work is started." }
    // A launch that failed may have left a child that was not seen to end: nothing new starts until it is gone or the owner decides.
    if (endingUnconfirmed())
      return {
        ok: false,
        message: "A previous coordinator start-up has not been confirmed ended. Nothing new was started.",
      }
    const owed = claimBlocks()
    if (owed) return { ok: false, message: owed }
    if (serveStartup) return serveStartup
    const startupProject = projectDir
    const startupStore = orchestratorStore
    serveStartup = (async () => {
      const result = await (deps.lifecycle?.serve ?? ensureServe)({
        projectDir: startupProject,
        preferredPort: servePort || 4923,
        existing: serveChild,
        existingPort: servePort || undefined,
      })
      if (!result.ok) {
        // The launch failed, but its own child may still be running: it is kept, never forgotten (and never reported anywhere).
        if (result.retiring) trackRetiring(result.retiring)
        return { ok: false, message: result.detail }
      }
      if (fenced() || projectDir !== startupProject || isStopped()) {
        // The launch finished after the decision not to have it. Nothing is deployed from it, and it is not forgotten: the child is
        // retained, told to end, and waited for (bounded). Until it is seen to exit, no shutdown can be called clean.
        if (result.child) await endLateChild(result.child)
        return { ok: false, message: "The coordinator closed during startup." }
      }
      serveChild = result.child
      servePort = result.port
      if (result.authHeader) serveAuthHeader = result.authHeader
      if (startupStore) {
        const activeStore = startupStore
        await activeStore
          .withLock(() => {
            const oState = activeStore.load()
            const local = oState.nodes.find((n) => n.id === oState.local_node_id)
            if (local) {
              oState.serve = { port: result.port, password_redacted: true }
              if (!("serve_started_at" in (local as unknown as Record<string, unknown>))) {
                ;(local as unknown as Record<string, unknown>)["serve_started_at"] = Date.now()
              }
            }
            activeStore.save(oState)
            return 0
          })
          .catch(() => {})
      }
      return { ok: true, message: result.detail }
    })()
    try {
      return await serveStartup
    } finally {
      serveStartup = null
    }
  }
  deps.lifecycle?.serveStarter?.(ensureServeRunning)
  const load = (): State => store?.load() ?? emptyState()

  // Capture immutable project dependencies. Never let an old completion use
  // the new workspace's stores, feed or runtime after a project switch.
  function projectApi(local: StateStore, orch: OrchestratorStore): OrchestratorApi {
    const feed = createOrchestratorFeed(
      (fn) =>
        orch.withLock(() => {
          const state = orch.load()
          const seq = fn(state)
          orch.save(state)
          if (store === local) onStatChange()
          return seq
        }),
      () => {
        logDiagnostic(local.projectDir, { component: "storage", level: "error", code: "storage_failed" })
      },
    )
    return new OrchestratorApi({
      projectDir: local.projectDir,
      schedulerController: {
        active: () => !closing && store === local && orchestratorStore === orch,
        availability: (agent, engine) => {
          if (agent.runtime === "opencode" && !ownedServe()) return "unavailable"
          return deliveryController?.availability(agent, engine as State) ?? "unknown"
        },
      },
      displayTaskText: (ownerToken) => {
        // Use precisely the same masks when restoring protected fields as
        // when showing them, including a previous value after rotation.
        const secrets = displaySecrets(ownerToken, ...orch.ownerTokensForRedaction())
        return (value) => redactDiagnostic(value, secrets)
      },
      servePassword: resolvedServePassword,
      serveModel,
      servePort: () => servePort,
      ensureOpenCode: async () =>
        store !== local || closing || isStopped()
          ? { ok: false, message: "Confirm the active project and resume coordination before starting OpenCode." }
          : ensureServeRunning(),
      withLock: (fn) => local.withLock(fn),
      loadOrchestrator: () => orch.load(),
      saveOrchestrator: (s) => orch.save(s),
      feed,
      projectId: () => null,
      loadChannelEngineState: () => local.load(),
      channelRecoveryRequired: () => local.requiresRecovery(),
      engineSend: (s, input) =>
        sendMessageAsOperator(s as State, {
          channel: input.channel,
          content: input.content,
          type: input.message_type,
          to: input.to,
        }),
      saveChannelEngineState: (s) => local.save(s as State),
    })
  }
  let orchestratorApi = orchestratorStore && store ? projectApi(store, orchestratorStore) : null

  const recordError = (_reason: string): void => {
    if (projectDir) logDiagnostic(projectDir, { component: "gui", level: "error", code: "request_failed" })
  }

  const sseClients = new Set<ServerResponse>()

  const broadcast = (event: string, data: unknown): void => {
    const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`
    for (const res of sseClients) {
      try {
        if (!res.write(payload)) res.destroy()
      } catch {
        sseClients.delete(res)
      }
    }
  }
  let statWatcher: StatWatcher | null = null
  let statWatcherFile: string | null = null
  let refreshTimer: NodeJS.Timeout | null = null
  const onStatChange = (): void => {
    if (refreshTimer) return
    refreshTimer = setTimeout(() => {
      refreshTimer = null
      broadcast("refresh", { at: Date.now() })
    }, 200)
    refreshTimer.unref?.()
  }
  const changed = (curr: Stats, prev: Stats) => {
    if (curr.mtimeMs !== prev.mtimeMs || curr.size !== prev.size || curr.ino !== prev.ino) onStatChange()
  }
  let orchestrationFile: string | undefined
  const ensureStatWatcher = (): void => {
    if (statWatcher || !store) return
    statWatcherFile = store.file
    statWatcher = watchFile(store.file, { interval: 750, persistent: false }, changed)
    if (orchestratorStore) {
      orchestrationFile = orchestratorStore.file
      watchFile(orchestrationFile, { interval: 750, persistent: false }, changed)
    }
  }
  ensureStatWatcher()
  // Other processes can change archives without touching state.json.
  let statWatcherArchives: StatWatcher | null = null
  let statWatcherArchivesDir: string | null = null
  const ensureArchivesWatcher = (): void => {
    if (statWatcherArchives || !archives) return
    statWatcherArchivesDir = archives.dir
    statWatcherArchives = watchFile(archives.dir, { interval: 750, persistent: false }, changed)
  }
  ensureArchivesWatcher()

  const stopWatchers = (): void => {
    if (statWatcherFile) {
      try {
        unwatchFile(statWatcherFile, changed)
        if (orchestrationFile) unwatchFile(orchestrationFile, changed)
        orchestrationFile = undefined
      } catch {
        /* already gone */
      }
    }
    if (statWatcherArchivesDir) {
      try {
        unwatchFile(statWatcherArchivesDir, changed)
      } catch {
        /* already gone */
      }
    }
    statWatcher = null
    statWatcherFile = null
    statWatcherArchives = null
    statWatcherArchivesDir = null
  }

  // OC21-A22-S: a project switch retires the PREVIOUS project's runtimes in the background. Its outcome is tracked here and never
  // dropped: a stop waits for it, a transient failure stays retryable by the stop, and a terminal loss stays visible (generic
  // counts only, never another project's contents) in every later stop receipt and in the runtime status.
  const retirements = new Set<Promise<void>>()
  const ownerIds = new WeakMap<object, string>()
  let ownerCount = 0
  const ownerId = (owner: object): string => {
    let id = ownerIds.get(owner)
    if (!id) ownerIds.set(owner, (id = "owner-" + ++ownerCount))
    return id
  }
  const retireVia = (kind: "native" | "managed", run: () => Promise<unknown>, owner?: object): Promise<unknown> =>
    deps.lifecycle?.retire ? deps.lifecycle.retire(kind, run, owner ? ownerId(owner) : undefined) : run()
  let lostOnSwitch = 0
  // Previous managed owners whose shutdown outcome is UNKNOWN because too many failed to keep a handle on. This is not evidence of
  // lost native state: it is reported on its own, and nothing about the native runtime is claimed from it.
  let managedUnknown = 0
  const failedManaged = new Set<{ shutdownRuntimes: () => Promise<unknown> }>()
  const retryableFailure = (error: unknown): boolean =>
    (error as { detail?: { retryable?: unknown } } | null)?.detail?.retryable === true
  const trackRetirement = (work: Promise<unknown>, onFail: (error: unknown) => void): void => {
    const mine: Promise<void> = work.then(
      () => undefined,
      (error: unknown) => onFail(error),
    )
    retirements.add(mine)
    void mine.finally(() => retirements.delete(mine))
  }
  const selectProject = (candidate: string): string => {
    if (!isExistingDirectory(candidate)) throw new Error("Project directory does not exist or is not a directory.")
    const normalized = normalizeProjectPath(candidate)
    if (!normalized) throw new Error("Choose a valid project directory.")
    if (fenced()) throw new Error("The console is stopping. No project can be selected now.")
    if (endingUnconfirmed() || claimBlocks() !== null)
      throw new Error(
        "A coordinator start-up for this project has not been confirmed ended or released. Wait for it, then select the other project.",
      )
    if (activeMutations > 1 || scheduling || deliveryController?.busy || serveStartup)
      throw new Error("A project operation is still pending. Wait for its outcome before switching projects.")
    if (serveChild && !serveChild.killed && serveChild.exitCode === null && normalized !== projectDir)
      throw new Error(
        "Managed agents are attached to this project's coordinator. Stop the coordinator before switching projects, then select the other project. Linked sessions are unaffected.",
      )
    if (
      normalized !== projectDir &&
      orchestratorStore
        ?.inspect()
        ?.agents.some(
          (a) =>
            ["acp", "codex"].includes(a.runtime) &&
            (a.lifecycle_operation || ["running", "idle", "starting"].includes(a.status)),
        )
    )
      throw new Error(
        "Stop managed ACP and Codex agents before switching projects. Inspect interrupted operations in Agents before retrying.",
      )
    if (isInsideInstallDirectory(normalized))
      throw new Error("Choose a coding project outside the OpenComms installation folder.")
    if (normalized === projectDir) return normalized
    const nextStore = new StateStore(normalized)
    const nextOrchestration = new OrchestratorStore(normalized, nextStore)
    // Verify the next project's paths before releasing the active project.
    nextStore.load()
    nextOrchestration.inspect()
    rememberWorkspaceProject(normalized)
    deliveryController?.close()
    deliveryController = null
    const previous = orchestratorApi
    stopWatchers()
    projectDir = normalized
    epoch = randomUUID()
    switched = true
    // The new project's stores are bound BEFORE its native runtime is selected and opened. The runtime asks
    // isStopped() on its very first wake, and that answer must come from this project's own stop state, never from
    // the previous project's. (Everything below that can fail was verified above, so the old worktree is unchanged
    // on a failed selection.)
    store = nextStore
    archives = new ArchiveStore(normalized)
    orchestratorStore = nextOrchestration
    servePort = 0
    serveChild = null
    serveAuthHeader = null
    orchestratorApi = projectApi(nextStore, nextOrchestration)
    trackRetirement(
      Promise.resolve().then(() => retireVia("native", () => runtimeHost.select(normalized))),
      (error) => {
        // A transient failure leaves the runtime in the host's retiring set, where the stop retries it. Anything else is a loss
        // that nothing can repair: it is counted, so no later close can look clean.
        if (!retryableFailure(error)) lostOnSwitch++
        recordError("The previous native runtime did not close cleanly.")
      },
    )
    if (previous)
      trackRetirement(
        Promise.resolve().then(() => retireVia("managed", () => previous.shutdownRuntimes(), previous)),
        () => {
          // Kept so the stop shuts it down again; past a small bound its outcome is unknown (and said to be, nothing more).
          if (failedManaged.size < 16) failedManaged.add(previous)
          else managedUnknown++
          recordError("Runtime shutdown failed.")
        },
      )
    ensureStatWatcher()
    ensureArchivesWatcher()
    onStatChange()
    return normalized
  }

  const json = (res: ServerResponse, code: number, payload: unknown): void => {
    const secrets = displaySecrets(...(orchestratorStore?.ownerTokensForRedaction() ?? []))
    let envelope = payload as Record<string, unknown>
    if (envelope && envelope["ok"] === false) {
      const message = String(envelope["message"] ?? "Request failed")
      const state =
        knownFailureState(envelope["code"]) ??
        networkFailureState(envelope["data"]) ??
        (code === 403
          ? "permission_denied"
          : code === 401
            ? "authentication_required"
            : code === 404 && (message.startsWith("No GUI route") || message.startsWith("No orchestrator route"))
              ? "unsupported"
              : code === 409 && !projectDir
                ? "not_configured"
                : code === 503
                  ? "temporarily_unavailable"
                  : "execution_failed")
      envelope = {
        ...envelope,
        message,
        error: {
          state,
          recovery:
            code >= 500
              ? "Inspect Diagnostics using the request ID before retrying mutations."
              : "Correct the request or check the host configuration.",
        },
      }
    }
    envelope = { ...envelope, request_id: res.getHeader("X-OpenComms-Request-Id") ?? randomUUID() }
    res.setHeader("X-OpenComms-Project", epoch)
    res.writeHead(code, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" })
    res.end(
      JSON.stringify(envelope, (_key, value: unknown) =>
        typeof value === "string" ? redactDiagnostic(value, secrets) : value,
      ),
    )
  }

  /** Host validation blocks DNS rebinding; browser writes require same-origin signals to prevent CSRF. */
  const MUTATING = new Set(["POST", "PUT", "DELETE", "PATCH"])
  const sessionsPayload = () => {
    const state = load()
    if (state.recovery_required)
      return { ok: false, message: "Restore a verified project backup before inspecting channels or delivery counts." }
    const currentArchives = archives
    const projectDelivery: Partial<Record<DeliveryStatus, number>> = {}
    const recent = new Map<string, MessageEnvelope>(),
      delivery = new Map<string, Partial<Record<DeliveryStatus, number>>>(),
      queued = new Map<string, Map<string, number>>()
    for (const m of Object.values(state.messages)) {
      if ((recent.get(m.channel_id)?.timestamp ?? -1) <= m.timestamp) recent.set(m.channel_id, m)
      projectDelivery[m.delivery_status] = (projectDelivery[m.delivery_status] ?? 0) + 1
      const counts = delivery.get(m.channel_id) ?? {}
      counts[m.delivery_status] = (counts[m.delivery_status] ?? 0) + 1
      delivery.set(m.channel_id, counts)
    }
    for (const [id, q] of Object.entries(state.queues)) {
      const counts = new Map<string, number>()
      for (const key of q) {
        const channel = state.messages[key]?.channel_id
        if (channel) counts.set(channel, (counts.get(channel) ?? 0) + 1)
      }
      queued.set(id, counts)
    }
    const live = Object.values(state.channels)
      .filter((c) => c.lifecycle === "active")
      .map((c) => ({
        id: c.id,
        channel_id: c.id,
        roster_revision: rosterRevision(c),
        name: c.name,
        worktree: c.worktree,
        rate_limit: c.rate_limit,
        max_hops: c.max_hops,
        budgets: c.budgets,
        delivered_total: c.delivered_total,
        lifecycle: c.lifecycle,
        parent_channel_id: c.parent_channel_id,
        description: c.description ?? "No description yet",
        max_members: c.max_members,
        paused: c.paused,
        agents: c.members.map((m) => ({
          session_id: m.session_id,
          role: m.role,
          joined_at: m.joined_at,
          stale_at: m.stale_at,
          host: m.host,
          delivery_mode: m.delivery_mode,
          surface: m.surface,
          stale: m.stale,
          host_session_id: m.host_session_id,
          operating_mode: m.surface === "api" ? "managed" : "linked",
          endpoint_capabilities: effectiveEndpointCapabilities(m),
          queued_messages: queued.get(m.session_id)?.get(c.id) ?? 0,
          state: memberState(m, queued.get(m.session_id)?.get(c.id) ?? 0),
          connection: connectionSummary(memberConnection(state, c, m)),
        })),
        last_activity: recent.get(c.id)?.timestamp ?? null,
        delivery: delivery.get(c.id) ?? {},
        latest: latestHandover(recent.get(c.id)),
      }))
    return {
      ok: true,
      message: "ok",
      data: {
        project: projectDir,
        live,
        project_delivery: projectDelivery,
        archived: currentArchives?.list() ?? [],
      },
    }
  }

  const findLive = (name: string) => {
    const key = normalizeChannelName(name)
    const state = load()
    return Object.hasOwn(state.channels, key) ? state.channels[key] : null
  }

  const capabilityPayload = (): ApiResult => {
    const actions: Record<string, ActionCapability> = {}
    const coordinationStopped = isStopped()
    for (const route of ACTION_ROUTES) {
      actions[route.command] =
        projectDir ||
        networkCommand(route.command) ||
        isUserCommand(route.command) ||
        ["workspace_state", "workspace_select", "diagnostics", "capabilities"].includes(route.command)
          ? { state: "supported" }
          : { state: "not_configured", reason: "No project selected.", recovery: "Choose an existing coding project." }
    }
    if (coordinationStopped) {
      for (const command of [
        "agent_create",
        "agent_restart",
        "agent_link",
        "message_send",
        "task_assign",
        "task_reassign",
        "task_schedule",
      ])
        actions[command] = {
          state: "temporarily_unavailable",
          reason: "Coordination delivery is stopped.",
          recovery: "Resume coordination explicitly.",
        }
    }
    if (projectDir)
      for (const command of ["node_approve", "node_revoke", "audit_log"])
        actions[command] = {
          state: "authentication_required",
          reason: "An owner confirmation token is required for this action.",
          recovery:
            "The local owner can read trust.owner_confirm_token in the selected project's .opencomms/orchestrator.json and enter it in this form.",
        }
    const orchestration = orchestratorStore?.inspect()
    const agents = orchestration?.agents ?? []
    const agentCapabilities = Object.fromEntries(
      agents.map((agent) => [
        agent.id,
        {
          operating_mode: "managed",
          identity: agent.host_session_id ? "reported" : "unknown",
          model: agent.model ?? "unknown",
          usage: "unknown",
          permissions: permissionCapability(agent, orchestration!.local_node_id).state,
          permissions_detail: permissionCapability(agent, orchestration!.local_node_id).reason ?? null,
          status: agent.status,
          detail: agent.status_detail ?? null,
          worktree: agent.worktree,
          isolation: agent.worktree === projectDir ? "shared_source_tree" : "recorded_separate_worktree",
        },
      ]),
    )
    if (
      projectDir &&
      !coordinationStopped &&
      !agents.some(
        (agent) =>
          agent.node_id === orchestration?.local_node_id &&
          ["idle", "running"].includes(agent.status) &&
          agent.channel_ids.length,
      )
    )
      actions["task_assign"] = {
        state: "not_configured",
        reason: "No running or idle worker is linked to a session.",
        recovery: "Create or resume a managed worker and link its existing host identity to a matching session.",
      }
    return {
      ok: true,
      message: "ok",
      data: {
        version: VERSION,
        contract_version: 1,
        instance_id: instanceId,
        project_epoch: epoch,
        // Present only on a console that owns its process; an embedded or older console has no such field and is "unsupported".
        ...(deps.lifecycle
          ? { lifecycle: { stop: "supported", phase: closing ? "closing" : stopping ? "stopping" : "running" } }
          : {}),
        actions,
        agents: agentCapabilities,
        managed_runtimes: [
          "opencode",
          ...(process.env["OPENCOMMS_ACP_COMMAND"] ? ["acp"] : []),
          ...(process.env.OPENCOMMS_CODEX_APP_SERVER_BIN ? ["codex"] : []),
        ],
        visibility: "Host model usage and cost remain unknown unless reported by the host.",
        coordination_stopped: coordinationStopped,
        folder_browse: process.platform === "win32" ? "supported" : "unsupported",
        updates: { state: "unsupported", recovery: "Run opencomms update from the CLI after reviewing its target." },
        isolated_worktrees: {
          state: projectDir && existsSync(join(projectDir, ".git")) ? "supported" : "not_configured",
          recovery:
            "Opt in during managed creation in a Git repository root. The new worktree requires a matching channel; ownership in shared workspaces remains advisory.",
        },
        remote_runtime_control: {
          state: "unsupported",
          recovery:
            "Use the authenticated node daemon and CLI; this coordinator does not dispatch remote managed sessions.",
        },
      },
    }
  }

  const sessionDetailPayload = (name: string, channelId?: string): ApiResult => {
    const state = load()
    const { live, saved: archive } = selectOperatorSession(state, archives, name, channelId)
    if (live && live.lifecycle !== "active")
      return {
        ok: false,
        message:
          "This retained channel is inactive. Review the saved archive by ID or inspect the local session record.",
      }
    if (live && channelId && live.id !== channelId)
      return { ok: false, message: "Channel identity changed. Review the current roster before continuing." }
    // Identity-scoped calls use the compact roster. The full record (including
    // role instructions) remains available via the unscoped local read.
    // Neither form carries the stored push receiver or pairing references.
    const present = <T extends { role_prompt: string }>(member: T) => {
      const shown = publicMember(member)
      if (!channelId) return shown
      const { role_prompt = "", ...fields } = shown
      return {
        ...fields,
        role_prompt_preview: role_prompt
          .slice(0, 4096)
          .replace(/[\uD800-\uDBFF]$/, "")
          .replace(/[\uD800-\uDFFF]/gu, "\uFFFD"),
        role_prompt_truncated: role_prompt.length > 4096,
      }
    }
    const parent = live?.parent_channel_id ? archives?.get(live.parent_channel_id) : null
    if (live)
      return {
        ok: true,
        message: "ok",
        data: {
          ...(channelId
            ? {
                id: live.id,
                channel_id: live.id,
                name: live.name,
                lifecycle: live.lifecycle,
                worktree: live.worktree,
                description: live.description,
                parent_channel_id: live.parent_channel_id,
                created_at: live.created_at,
                max_members: live.max_members,
                paused: live.paused,
                paused_at: live.paused_at,
                max_hops: live.max_hops,
                rate_limit: live.rate_limit,
                budgets: live.budgets,
                delivered_total: live.delivered_total,
              }
            : { ...live, members: live.members.map(publicMember) }),
          roster_revision: rosterRevision(live),
          compact_context: parent ? buildArchiveContext(parent, live.name) : undefined,
          agents: live.members.map((member) => ({
            ...present(member),
            operating_mode: member.surface === "api" ? "managed" : "linked",
            endpoint_capabilities: effectiveEndpointCapabilities(member),
            queued_messages: (state.queues[member.session_id] ?? []).filter(
              (id) => state.messages[id]?.channel_id === live.id,
            ).length,
            state: memberState(
              member,
              (state.queues[member.session_id] ?? []).filter((id) => state.messages[id]?.channel_id === live.id).length,
            ),
            connection: memberConnection(state, live, member),
          })),
        },
      }
    if (archive && (!channelId || archive.channel_id === channelId)) {
      // Scoped callers page history separately, keeping the roster within the native frame limit.
      const { messages, members, ...summary } = archive
      return {
        ok: true,
        message: "ok",
        data: {
          ...summary,
          ...(!channelId ? { messages, members: members.map(publicMember) } : {}),
          lifecycle: "saved",
          compact_context: buildArchiveContext(archive, archive.name),
          agents: archive.members.map((member) => ({
            ...present(member),
            endpoint_capabilities: effectiveEndpointCapabilities(member),
            state: "Offline",
          })),
        },
      }
    }
    return { ok: false, message: `No live or archived session matches "${name}".` }
  }

  const joinPayload = (name: string, host: string, role?: string): ApiResult => {
    if (!findLive(name)) return { ok: false, message: "Choose an active session before retrieving its join command." }
    const result = joinCommandFor(name, host, role)
    return "error" in result ? { ok: false, message: result.error } : { ok: true, message: "ok", data: result }
  }

  const linkManagedAgent = async (body: Record<string, unknown>): Promise<ApiResult> => {
    if (!projectDir || !store || !orchestratorStore) return { ok: false, message: "Select a project first." }
    const activeStore = store,
      activeOrchestrator = orchestratorStore
    return activeStore.withLock(() => {
      const state = activeStore.load(),
        managed = activeOrchestrator.load()
      const agent = managed.agents.find((a) => a.id === body["agent_id"])
      if (!agent?.host_session_id) return { ok: false, message: "Choose a managed agent with a verified host session." }
      if (body.expected_agent !== undefined && body.expected_agent !== managedRevision(agent))
        return { ok: false, message: "Managed session changed. Review the agent before linking." }
      const issue = managedAgentIssue(managed, agent, activeStore.projectDir)
      if (issue) return { ok: false, message: issue, code: "unsupported" }
      if (agent.node_id !== managed.local_node_id)
        return { ok: false, message: "Remote managed linking is unsupported on this coordinator." }
      const channelName = String(body["channel"] ?? "")
      const normalized = normalizeChannelName(channelName)
      const channel = Object.hasOwn(state.channels, normalized) ? state.channels[normalized] : undefined
      if (!channel) return { ok: false, message: "Create the OpenComms session before linking this managed agent." }
      if (body.channel_id !== undefined && body.channel_id !== channel.id)
        return { ok: false, message: "Channel identity changed. Refresh before linking." }
      if (body.expected_roster !== undefined && body.expected_roster !== rosterRevision(channel))
        return { ok: false, message: "The roster changed. Review the channel members before linking." }
      if (agent.worktree !== channel.worktree)
        return {
          ok: false,
          message:
            "The agent and session must use the same worktree. Create a session scoped to this managed worktree before linking.",
        }
      if (
        state.coordination_stopped ||
        managed.coordination?.stopped ||
        agent.lifecycle_operation ||
        !["idle", "running"].includes(agent.status)
      )
        return {
          ok: false,
          message: "Resume coordination and verify that the managed agent is running before linking.",
        }
      // Preserve exact links made before member IDs were separated from native IDs.
      const legacy =
        !agent.member_id &&
        Object.values(state.channels).some(
          (ch) =>
            agent.channel_ids.includes(ch.name) &&
            ch.worktree === agent.worktree &&
            ch.members.some(
              (m) =>
                m.session_id === agent.host_session_id &&
                m.host_session_id === agent.host_session_id &&
                m.host === agent.host &&
                m.surface === "api" &&
                m.delivery_mode === "pull",
            ),
        )
      const endpoint = agent.member_id ?? (legacy ? agent.host_session_id : `managed_${agent.id}`)
      const existing = channel.members.find((m) => m.session_id === endpoint)
      if (
        existing &&
        (existing.stale ||
          existing.host !== agent.host ||
          existing.surface !== "api" ||
          existing.delivery_mode !== "pull" ||
          existing.host_session_id !== agent.host_session_id)
      )
        return { ok: false, message: "Member identity conflict. Verify the existing link before proceeding." }
      if (!existing) {
        const result = joinChannel(state, {
          channel: channelName,
          role: agent.role,
          role_prompt: agent.role_prompt,
          session_id: endpoint,
          project_id: channel.project_id,
          worktree: agent.worktree,
          host: agent.host,
          surface: "api",
          delivery_mode: "pull",
          host_session_id: agent.host_session_id,
          stale_policy: { mode: "none", window_ms: null },
        })
        if (!result.ok) return result
        const member = channel.members.find((m) => m.session_id === endpoint)!
        member.endpoint_capabilities = {
          push: true,
          pull: false,
          resume: agent.runtime !== "acp",
          queue_while_busy: false,
          interrupt: true,
        }
      }
      if (!legacy) agent.member_id = endpoint
      if (!agent.channel_ids.includes(channel.name)) agent.channel_ids.push(channel.name)
      activeStore.save(state)
      activeOrchestrator.save(managed)
      broadcast("refresh", { reason: "managed_agent_linked" })
      return {
        ok: true,
        message: `Managed agent ${agent.name} linked to ${channel.name}. Its host identity is unchanged.`,
      }
    })
  }

  const createManagedAgent = async (body: Record<string, unknown>): Promise<ApiResult> => {
    if (!projectDir || !orchestratorApi || isStopped())
      return { ok: false, message: "Select a project and resume coordination before creating managed agents." }
    return orchestratorApi.createAgent(body)
  }
  const emergencyStop = async (body: Record<string, unknown>): Promise<ApiResult> => {
    if (!store || !orchestratorStore || !orchestratorApi)
      return { ok: false, message: "Select a project before changing coordination." }
    if (
      (body.resume !== undefined && typeof body.resume !== "boolean") ||
      (body.interrupt_managed !== undefined && typeof body.interrupt_managed !== "boolean") ||
      (body.resume && body.interrupt_managed)
    )
      return { ok: false, message: "Choose resume or stop with optional managed interruption." }
    const api = orchestratorApi
    const managed = orchestratorStore
    const resume = body.resume === true
    // The native fence goes up before anything is awaited or committed, scoped to this root. It cancels waiting
    // approvals and in-flight calls of an already-open runtime, never starts one, and survives a failed commit.
    // Everything after an await belongs to the project and controller chosen now, even if another is selected meanwhile.
    const target = projectDir
    const controller = deliveryController
    const native = resume ? null : runtimeHost.stopProject(target)
    // Invalidate pre-stop observations, but retain journal-only retries and
    // late receipts. A pause must never forget an in-flight handover.
    if (!resume) controller?.setPaused(true)
    let result: ApiResult
    try {
      result = await setCoordination(store, managed, resume)
    } catch (error) {
      // A commit that throws (a busy or unwritable store) is a failed commit: the fence stays and the reply says so.
      const reason = error instanceof Error ? error.message : "the project state could not be written"
      result = { ok: false, message: reason }
    }
    if (resume && result.ok) {
      controller?.setPaused(false)
      runtimeHost.resumeProject(target) // only that project, and only after its resume was committed
    }
    broadcast("refresh", { reason: resume ? "coordination_resumed" : "coordination_stopped" })
    if (!result.ok && !resume)
      return {
        ...result,
        message: `The stop is in force in this process but could not be saved. ${result.message}`,
        data: { native },
      }
    if (!result.ok || resume) return result
    const outcomes: Array<{ agent_id: string; ok: boolean; message: string }> = []
    if (body.interrupt_managed === true) {
      const state = managed.load()
      for (const a of state.agents) {
        if (a.node_id !== state.local_node_id || !a.host_session_id || a.status === "stopped") continue
        const outcome = await api
          .stopAgent({ agent_id: a.id, force: true })
          .catch(() => ({ ok: false, message: "Interruption failed. Inspect the managed host." }))
        outcomes.push({ agent_id: a.id, ok: outcome.ok, message: outcome.message })
      }
    }
    return {
      ok: outcomes.every((o) => o.ok),
      message:
        "Delivery stopped. Linked sessions stay open." +
        (native?.command_exit_pending ? " Waiting for command exit. Check Agents before resuming." : "") +
        (outcomes.some((o) => !o.ok) ? " Review managed interruption failures." : ""),
      data: { outcomes, native },
    }
  }

  let scheduling: Promise<void> | null = null
  const ownedServe = () => servePort > 0 && !!serveChild && !serveChild.killed && serveChild.exitCode === null
  const pollManaged = async () => {
    if (!projectDir || !store || !orchestratorStore || !orchestratorApi || fenced()) return
    const active = orchestratorStore
    const api = orchestratorApi
    const snapshot = active.inspect()
    if (!snapshot || snapshot.coordination?.stopped || snapshot.recovery_required) return deliveryController?.flush()
    const poll = snapshot.agents.some(
      (a) =>
        a.host_session_id &&
        !a.lifecycle_operation &&
        ["idle", "stale", "running"].includes(a.status) &&
        (a.runtime !== "opencode" || ownedServe()),
    )
    if (!poll) return deliveryController?.flush()
    const engine = store.load()
    if (engine.coordination_stopped || engine.recovery_required) return deliveryController?.flush()
    // Coalesce idle replies in this turn, without waiting for a slow sibling
    // or assigning from saved heartbeats before the first observation.
    const scheduleIdle = () => {
      if (scheduling || fenced() || active !== orchestratorStore) return
      scheduling = new Promise<void>((resolve) => setImmediate(resolve))
        .then(async () => {
          if (fenced() || active !== orchestratorStore) return
          const result = await api.scheduler.schedule()
          if (!result.ok && !isSchedulingHold(result)) recordError("Automatic scheduling failed.")
        })
        .catch(() => recordError("Scheduler tick failed."))
        .finally(() => {
          scheduling = null
        })
    }
    deliveryController ??= createManagedDelivery({
      store,
      orchestrator: active,
      canObserve: (agent) => agent.runtime !== "opencode" || ownedServe(),
      observationSource: (agent) => (agent.runtime === "opencode" ? serveChild : undefined),
      runtime: (agent) => api.runtimeForAgent(agent),
      changed: () => {
        if (!fenced() && active === orchestratorStore) broadcast("refresh", { reason: "managed_delivery" })
      },
      redact: (detail) =>
        redactDiagnostic(detail, [servePassword(), resolvedServePassword(), serveAuthHeader ?? "", token]),
    })
    if (!activeMutations) deliveryController.setPaused(false)
    await deliveryController.tick(
      hasSchedulingWork(snapshot, engine, Date.now(), store.projectDir) ? scheduleIdle : undefined,
    )
  }
  // Polls overlap exactly as they always did (a long acknowledgement must not hold up the next tick); they are only TRACKED, so a
  // stop can wait for every one that is still running.
  const polls = new Set<Promise<void>>()
  const managedTimer = setInterval(() => {
    // Overlap is bounded: a flush or acknowledgement that stalls cannot make polls pile up without limit.
    if (polls.size >= 8) return
    const mine: Promise<void> = pollManaged()
      .catch(() => recordError("Managed poll failed."))
      .finally(() => {
        polls.delete(mine)
      })
    polls.add(mine)
  }, 1500)
  managedTimer.unref()

  const diagnostics = (): ApiResult => {
    const state = load()
    return {
      ok: true,
      message: "Local diagnostics.",
      data: {
        version: VERSION,
        project: projectDir,
        state_file: store?.file ?? null,
        state_exists: !!store && existsSync(store.file),
        state_schema: state.schema_version,
        archive_directory: archives?.dir ?? null,
        archive_exists: !!archives && existsSync(archives.dir),
        backend:
          state.recovery_required || orchestratorStore?.inspect()?.recovery_required
            ? "recovery_required"
            : projectDir
              ? "healthy"
              : "no_project",
        port: deps.listen === false ? null : instance.port,
        app_config: workspaceConfigDir(),
        errors: projectDir ? diagnosticExport(projectDir, { limit: 20 }).errors : [],
      },
    }
  }
  const workspaceSelect = async (body: Record<string, unknown>): Promise<ApiResult> => {
    try {
      if (typeof body.path !== "string" || !body.path.trim())
        return { ok: false, message: "Choose an existing project directory." }
      const selected = selectProject(body.path)
      return { ok: true, message: "Project selected.", data: { ...workspaceSummary(selected), project_epoch: epoch } }
    } catch (error) {
      return { ok: false, message: (error as Error).message }
    }
  }
  const sharedBridgeDeps = (): BridgeCoreDeps | null => {
    if (!orchestratorApi || !orchestratorStore || !archives || !store) return null
    const api = orchestratorApi
    const boundStore = store
    const boundOrchestration = orchestratorStore
    const agentObservations = () => {
      const snapshot = boundOrchestration.inspect()
      return snapshot && !snapshot.recovery_required
        ? (api.projectAgents(snapshot).data as { agents?: unknown } | undefined)?.agents
        : undefined
    }
    const channels = channelOperations(boundStore, archives, boundOrchestration)
    return {
      api,
      channels,
      projectEpoch: epoch,
      workspaceChanges: () => {
        const snapshot = boundOrchestration.inspect()
        return workspaceChanges(boundStore.projectDir, snapshot?.recovery_required ? null : (snapshot?.tasks ?? []))
      },
      projectDir: projectDir ?? undefined,
      projectSelected: !!projectDir,
      runtime: (cmd, args) => handleRuntimeCommand(runtimeHost, cmd, args),
      network: (cmd, args) => network.request(cmd, args),
      getCoreDeps: sharedBridgeDeps,
      withMutation: async (fn) => {
        if (store !== boundStore || closing) throw new Error("Workspace changed. Reload before retrying.")
        activeMutations++
        try {
          return await fn()
        } finally {
          activeMutations--
        }
      },
      normalizeResult: (result) => {
        const secrets = displaySecrets(...boundOrchestration.ownerTokensForRedaction())
        const envelope = result as ApiResult & { error?: { state: string }; code?: string }
        const normalized =
          result.ok || envelope.error
            ? result
            : {
                ...result,
                error: {
                  state:
                    knownFailureState(envelope.code) ??
                    networkFailureState(envelope.data) ??
                    (!projectDir
                      ? "not_configured"
                      : result.message.startsWith("Owner approval")
                        ? "permission_denied"
                        : "execution_failed"),
                  recovery:
                    "Inspect host configuration and Diagnostics; use the operation ID before retrying a mutation.",
                },
              }
        return JSON.parse(
          JSON.stringify(normalized, (_key, value: unknown) =>
            typeof value === "string" ? redactDiagnostic(value, secrets) : value,
          ),
        ) as ApiResult
      },
      guiReads: {
        workspaceState: () => ({
          ok: true,
          message: "Workspace selection.",
          data: { ...workspaceSummary(projectDir), project_epoch: epoch },
        }),
        integrationsList: () => ({ ok: true, message: "Integration state.", data: integrationsListSync(projectDir) }),
        diagnostics,
        sessions: sessionsPayload,
        sessionMembers: sessionDetailPayload,
        sessionDetail: sessionDetailPayload,
        sessionJoinCommand: joinPayload,
        capabilities: capabilityPayload,
        integrationsOverview: async () =>
          projectDir
            ? { ok: true, message: "ok", data: await integrationsOverview(projectDir, agentObservations()) }
            : { ok: false, message: "Select a project first." },
        integrationBootstrap: async () =>
          projectDir
            ? { ok: true, message: "ok", data: await projectBootstrap(projectDir, agentObservations()) }
            : { ok: false, message: "Select a project first." },
      },
      guiWrites: {
        ...channels,
        workspaceSelect,
        sessionCreate: async (body) => {
          const result = await channels.sessionCreate(body)
          if (result.ok) broadcast("refresh", { reason: "session_created" })
          return result
        },
        agentCreate: createManagedAgent,
        agentLink: linkManagedAgent,
        emergencyStop,
        integrationAction: async (body) => {
          if (!projectDir) return { ok: false, message: "Select a project first." }
          const report = await integrationAction(
            projectDir,
            String(body["id"] ?? ""),
            String(body["action"] ?? ""),
            body["expected"],
          )
          return {
            ...report,
            message:
              [...report.actions, ...report.warnings].join("; ") ||
              (report.ok ? "Integration action completed." : "Integration action failed."),
          }
        },
      },
    }
  }

  // ---------------------------------------------------------------------------------------------------------------
  // Console stop (OC21-A22-S): admission fence, settlement, a tracked drain, reply completion, then final teardown.
  // ---------------------------------------------------------------------------------------------------------------
  type StepName = "delivery" | "managed_runtimes" | "native_runtime" | "serve_child"
  type StepState = "idle" | "running" | "ok" | "failed"
  const settleMs = deps.lifecycle?.settleMs ?? 5000
  const stepMs = deps.lifecycle?.stepMs ?? 8000
  const replyMs = deps.lifecycle?.replyMs ?? 2000
  const sleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms))
  /** Waits for `work` for at most `ms`, and never leaves its timer behind. */
  const within = async (work: Promise<void>, ms: number): Promise<boolean> => {
    let timer: NodeJS.Timeout | undefined
    try {
      return await Promise.race([
        work.then(() => true),
        new Promise<boolean>((done) => (timer = setTimeout(() => done(false), ms))),
      ])
    } finally {
      if (timer) clearTimeout(timer)
    }
  }
  const steps: Record<StepName, { state: StepState; promise: Promise<void> | null }> = {
    delivery: { state: "idle", promise: null },
    managed_runtimes: { state: "idle", promise: null },
    native_runtime: { state: "idle", promise: null },
    serve_child: { state: "idle", promise: null },
  }
  // A native runtime whose close failed in a way no retry can repair (displaced or removed, with unsaved work) is a LOSS: counted
  // once, sticky for the console's lifetime. The close may still be asked again, because other runtimes can remain to close
  // (a transient failure elsewhere), but its outcome can never be clean and it is never reported as retryable again.
  class KnownLoss extends Error {}
  const stepWork: Record<StepName, () => Promise<void>> = {
    delivery: async () => {
      const outcomes = await Promise.allSettled([network.close(), deliveryController?.shutdown()])
      for (const outcome of outcomes) if (outcome.status === "rejected") throw outcome.reason
    },
    managed_runtimes: async () => {
      // The current project's managed runtimes AND any earlier project's that failed to shut down at a switch. A switch retirement
      // that is still undecided is awaited first (never raced, never run twice at once), and one that fails while this runs is
      // taken up in the next round, so no list is stale when the step ends.
      let current = true
      for (let round = 0; round < 4; round++) {
        await Promise.all([...retirements])
        const owners = [...(current ? [orchestratorApi] : []), ...failedManaged].filter(
          (api) => api !== null && api !== undefined,
        )
        current = false
        const results = await Promise.allSettled(
          owners.map((api) => retireVia("managed", () => api!.shutdownRuntimes(), api!)),
        )
        owners.forEach((api, index) => {
          if (results[index]!.status === "fulfilled") failedManaged.delete(api as never)
        })
        if (results.some((result) => result.status === "rejected"))
          throw new Error("A managed runtime did not shut down.")
        if (retirements.size === 0 && failedManaged.size === 0) break
      }
      if (retirements.size > 0 || failedManaged.size > 0 || managedUnknown > 0)
        throw new Error("A previous managed shutdown is unconfirmed.")
    },
    native_runtime: async () => {
      await Promise.all([...retirements]) // a switch's outcome is final before it is judged
      await runtimeHost.close()
      // A previous project's runtime that already closed with unsaved changes lost is not forgotten because a later close finds
      // nothing left to close: the stop cannot be clean, and repeating it cannot repair it (no retry mark).
      if (lostOnSwitch > 0) throw new KnownLoss("A runtime closed with unsaved changes lost.")
    },
    serve_child: async () => {
      // `killed` only means a signal was sent. A child has ended only when it has an exit code or a terminating signal, or an exit
      // or a close of it was seen. The coordinator's child AND every child still owed (late or failed) must be SEEN to end, by
      // either event, and each is asked at most twice in all, so a repeated stop does not repeat the request for the same wait.
      // A timeout keeps this step uncertain, never "ok".
      const children = [serveChild, ...lateChildren].filter((child): child is ChildProcess => !!child && !ended(child))
      await Promise.all(
        children.map(async (child) => {
          const wait = waitEnded(child)
          if ((asks.get(child) ?? 0) < 2) {
            asks.set(child, (asks.get(child) ?? 0) + 1)
            try {
              child.kill("SIGTERM")
            } catch {
              /* refused: its end is still waited for and stays unconfirmed */
            }
          }
          await wait
          lateChildren.delete(child)
        }),
      )
      // The claim file of the launch is the last thing: a release in flight is waited for and a failed one tried again once.
      if (projectDir && (await settleServeClaim(projectDir)) !== "none")
        throw new Error("The coordinator ownership release is unconfirmed.")
    },
  }
  /**
   * Starts a step unless it is already done or still running. A step that timed out is NOT cancelled and is never started a second
   * time while it runs: it keeps its promise, and a late completion updates its state. A failed step is started again only by a
   * later, explicit retry.
   */
  const startStep = (name: StepName): void => {
    const step = steps[name]
    if (step.state === "ok" || step.state === "running") return
    step.state = "running"
    const run = deps.lifecycle?.step ?? ((_name: string, work: () => Promise<void>) => work())
    const mine: Promise<void> = run(name, stepWork[name]).then(
      () => {
        if (step.promise === mine) step.state = "ok"
      },
      (error: unknown) => {
        if (step.promise === mine) {
          step.state = "failed"
          if (name === "native_runtime" && !(error instanceof KnownLoss) && !retryableFailure(error)) lostOnSwitch++
          recordError("A shutdown step failed: " + name + ".")
        }
      },
    )
    step.promise = mine
  }
  const stepReport = (): Array<{
    name: StepName
    state: "ok" | "failed" | "timeout" | "idle"
    retry?: "possible" | "not_possible"
  }> =>
    (Object.keys(steps) as StepName[]).map((name) => ({
      name,
      state: steps[name].state === "running" ? "timeout" : steps[name].state,
      ...(steps[name].state === "failed"
        ? {
            retry:
              (name === "native_runtime" && lostOnSwitch > 0) ||
              (name === "managed_runtimes" && managedUnknown > 0) ||
              // An unknown record was preserved and needs an operator: repeating the stop cannot repair it.
              (name === "serve_child" && projectDir !== null && serveClaimState(projectDir) === "review")
                ? ("not_possible" as const)
                : ("possible" as const),
          }
        : {}),
    }))
  let draining: Promise<void> | null = null
  /** One drain at a time: concurrent callers (a second stop, a signal) join it instead of repeating any step. */
  const drain = (): Promise<void> =>
    (draining ??= (async () => {
      try {
        const names = Object.keys(steps) as StepName[]
        for (const name of names) startStep(name)
        await Promise.all(
          names.map(async (name) => {
            const step = steps[name]
            if (step.promise) await within(step.promise, stepMs)
          }),
        )
      } finally {
        draining = null
      }
    })())
  const drainedAll = (): boolean => (Object.keys(steps) as StepName[]).every((name) => steps[name].state === "ok")
  const pendingWork = () => ({
    mutations: activeMutations,
    scheduling: Boolean(scheduling),
    delivery: Boolean(deliveryController?.busy),
    serve_startup: Boolean(serveStartup),
    polling: polls.size > 0,
    retirements: retirements.size,
  })
  // Queued delivery receipts are NOT waited for: the fence stops polling, so only the delivery step (shutdown, which saves them
  // without dispatching anything) can write them. Running deliveries are awaited by that same step.
  const anyPending = (withRequests = true): boolean => {
    const p = pendingWork()
    return (withRequests && p.mutations > 0) || p.scheduling || p.serve_startup || p.polling || p.retirements > 0
  }
  const waitQuiet = async (ms: number, withRequests = true): Promise<boolean> => {
    const until = Date.now() + ms
    while (Date.now() < until) {
      if (!anyPending(withRequests)) return true
      await sleep(25)
    }
    return !anyPending(withRequests)
  }
  const settle = (): Promise<boolean> => waitQuiet(settleMs)
  interface StopCore {
    outcome: "drained" | "unsettled" | "drain_failed"
    pending: ReturnType<typeof pendingWork>
    steps: ReturnType<typeof stepReport>
  }
  let stopRun: Promise<StopCore> | null = null
  /** The one stop attempt in flight. The fence goes up synchronously, before anything is awaited. */
  const runStop = (): Promise<StopCore> =>
    (stopRun ??= (async (): Promise<StopCore> => {
      try {
        stopping = true
        // The controller stops submitting NOW: a tick that is still awaiting a host observation fails its generation check before
        // it can dispatch. Work already handed to a host keeps running to its acknowledgement; its receipt is saved by shutdown().
        deliveryController?.close()
        if (!(await settle())) return { outcome: "unsettled", pending: pendingWork(), steps: stepReport() }
        await drain()
        return { outcome: drainedAll() ? "drained" : "drain_failed", pending: pendingWork(), steps: stepReport() }
      } finally {
        stopRun = null
      }
    })())
  interface StopReceipt extends StopCore {
    operation_id: string
    instance_id: string
    project_epoch: string
    project: string
    retry: "safe" | "not_needed" | "not_possible"
    teardown: "after_reply" | "none"
  }
  /** Operation ledger: a known id replays its stored receipt for the same intent, bounded in memory. */
  const stopOps = new Map<
    string,
    { digest: string; settled: StopReceipt | null; pending: Promise<StopReceipt> | null }
  >()
  const stopReplies = new Set<Promise<void>>()
  let lastStop: { operation_id: string; outcome: StopCore["outcome"]; retry: StopReceipt["retry"] } | null = null
  /** Generic counts only: never a path, a project name or any content of another project. */
  const runtimeLoss = () => ({
    unsaved_lost: lostOnSwitch,
    managed_shutdown_failed: failedManaged.size,
    managed_unknown: managedUnknown,
  })
  /** What the status path says about a fenced console: the fence, the live steps and pending work, and the last stop outcome. */
  const stopStatus = () => ({
    phase: closing ? "closing" : "stopping",
    last: lastStop,
    steps: stepReport(),
    pending: pendingWork(),
  })
  let teardownScheduled = false
  const STOP_ROUTE = "/api/console/stop"
  /** ONE predicate decides both admission (the listener) and dispatch (the handler): the exact path, no query, no alias. */
  const isStopRoute = (req: IncomingMessage): boolean => req.method === "POST" && req.url === STOP_ROUTE
  let teardownPromise: Promise<{ clean: boolean; record: RecordOutcome | "none" }> | undefined
  /** Final teardown, shared by the stop route and every other close caller. It never repeats a drain step. */
  const teardown = (): Promise<{ clean: boolean; record: RecordOutcome | "none" }> =>
    (teardownPromise ??= (async () => {
      // Admission closes FIRST, whoever started the shutdown (the owner's signal, a failed start, a test or the stop route): from
      // here no new request, tick or delivery starts. A host observation still pending cannot dispatch, because the controller's
      // generation moved; work already handed to a host keeps running to its acknowledgement.
      stopping = true
      deliveryController?.close()
      // A signal or close that arrives while a stop is admitted must not preempt its decision or its reply: let that stop reach
      // its receipt, then let every reply that is being written finish (each bounded), before anything is torn down.
      if (stopRun) await stopRun.catch(() => undefined)
      await new Promise<void>((done) => setImmediate(done))
      await Promise.all([...stopReplies])
      closing = true
      if (refreshTimer) clearTimeout(refreshTimer)
      clearInterval(managedTimer)
      stopWatchers()
      for (const res of sseClients) res.end()
      sseClients.clear()
      // Work that is still running is waited for, but only for a bound: a poll stuck in a long acknowledgement must not hold the
      // shutdown forever, and if it has not ended the shutdown says so (it is not clean).
      // That covers every kind of effect the console can still have in flight: requests, the scheduler, polls, an owned serve
      // startup and a project switch's retirements.
      // Requests are not waited for (a hung one must not hold the owner's signal), but they are counted in the decision below.
      await waitQuiet(stepMs, false)
      await drain().catch(() => undefined)
      if (steps.serve_child.state === "ok") serveChild = null
      const record = recordRetire ? recordRetire() : "none"
      // Clean means the drain completed, nothing is left in flight, no owned child is still alive, AND the console's own record is
      // gone: any of those left unaccounted for is not success.
      const childAlive = Boolean((serveChild && !ended(serveChild)) || [...lateChildren].some((child) => !ended(child)))
      const claimOwed = projectDir !== null && serveClaimState(projectDir) !== "none"
      const clean =
        drainedAll() &&
        !anyPending() &&
        !childAlive &&
        !claimOwed &&
        (record === "removed" || record === "gone" || record === "none")
      await (server.listening
        ? new Promise<void>((done) => {
            const deadline = setTimeout(() => server.closeAllConnections(), 2500)
            deadline.unref()
            server.close(() => {
              clearTimeout(deadline)
              done()
            })
            server.closeIdleConnections()
          })
        : Promise.resolve())
      return { clean, record }
    })())
  const consoleStop = async (req: IncomingMessage, res: ServerResponse, requestId: string): Promise<void> => {
    const refuse = (status: number, code: string, message: string) =>
      json(res, status, { ok: false, request_id: requestId, code, message })
    if (!deps.lifecycle)
      return refuse(
        501,
        "unsupported",
        "This console cannot be stopped with this command. Stop it from its own terminal.",
      )
    const startedEpoch = epoch
    const body = await requestObject(req, token) // a slow body is bounded by the reader; everything is judged again after it
    // The request id, the operation header and the body's operation id are ONE identifier.
    if (typeof body.operation_id === "string" && body.operation_id !== requestId)
      return refuse(
        400,
        "invalid_input",
        "The operation id in the body must be the one in the X-OpenComms-Operation-Id header.",
      )
    const allowed = ["confirm", "expected_instance", "expected_epoch", "expected_project", "operation_id"]
    if (
      !Object.keys(body).every((key) => allowed.includes(key)) ||
      body.confirm !== "stop-console" ||
      typeof body.expected_instance !== "string" ||
      typeof body.expected_epoch !== "string" ||
      typeof body.expected_project !== "string" ||
      typeof body.operation_id !== "string" ||
      !/^[A-Za-z0-9_-]{1,128}$/.test(body.operation_id)
    )
      return refuse(
        400,
        "invalid_input",
        "Submit exactly confirm, expected_instance, expected_epoch, expected_project and operation_id.",
      )
    // Admission, judged again immediately before any effect and after the body arrived.
    if (closing) return refuse(503, "closing", "The console is closing.")
    const operation = body.operation_id
    const digest = createHash("sha256")
      .update(JSON.stringify([body.expected_instance, body.expected_epoch, body.expected_project]))
      .digest("hex")
    const prior = stopOps.get(operation)
    let receipt: StopReceipt
    let replayed = false
    if (prior) {
      if (prior.digest !== digest)
        return refuse(409, "conflict", "This operation id was already used for a different request.")
      replayed = true
      receipt = prior.settled ?? (await (prior.pending as Promise<StopReceipt>))
    } else {
      // Bounded retention: at most eight operations may be undecided at once (more connections than that are refused, never queued).
      // Settled operations are kept up to the same bound and the oldest go first, so a replay is guaranteed only inside that
      // horizon. Nothing here is the record of a terminal loss: that lives in the live step state and is reported by every receipt.
      let undecided = 0
      for (const entry of stopOps.values()) if (!entry.settled) undecided++
      if (undecided >= 8) return refuse(503, "busy", "Too many stop requests are undecided. Wait for one to finish.")
      if (body.expected_instance !== instanceId)
        return refuse(409, "instance_changed", "A different console instance is answering. Nothing was changed.")
      if (
        body.expected_epoch !== epoch ||
        startedEpoch !== epoch ||
        !projectDir ||
        !sameWorktree(body.expected_project, projectDir)
      )
        return refuse(409, "project_changed", "The selected project changed. Nothing was changed.")
      const attempt = runStop().then((core): StopReceipt => ({
        ...core,
        operation_id: operation,
        instance_id: instanceId,
        project_epoch: startedEpoch,
        project: body.expected_project as string,
        retry:
          core.outcome === "drained"
            ? "not_needed"
            : core.steps.some((step) => step.retry === "not_possible")
              ? "not_possible"
              : "safe",
        teardown: core.outcome === "drained" ? "after_reply" : "none",
      }))
      void attempt.then((done) => {
        lastStop = { operation_id: done.operation_id, outcome: done.outcome, retry: done.retry }
      })
      stopOps.set(operation, { digest, settled: null, pending: attempt })
      // Bounded memory: the oldest SETTLED operations go first; one still running is never dropped.
      for (const [id, entry] of stopOps) {
        if (stopOps.size <= 8) break
        if (entry.settled && id !== operation) stopOps.delete(id)
      }
      receipt = await attempt
      const entry = stopOps.get(operation)
      if (entry) entry.settled = receipt
    }
    const drained = receipt.outcome === "drained"
    const finished = new Promise<void>((done) => {
      const timer = setTimeout(done, replyMs)
      timer.unref?.()
      const over = () => {
        clearTimeout(timer)
        done()
      }
      res.once("finish", over)
      res.once("close", over)
    })
    stopReplies.add(finished)
    void finished.finally(() => stopReplies.delete(finished))
    json(res, drained ? 200 : 409, {
      ok: drained,
      request_id: requestId,
      code: drained ? undefined : receipt.outcome,
      message: drained
        ? "The console drained and will now close. Check that it has gone."
        : (receipt.outcome === "unsettled"
            ? "The console did not settle in time."
            : "A shutdown step did not finish.") +
          " It stays up with new work refused. " +
          (receipt.retry === "not_possible"
            ? "A failure cannot be repaired by repeating the stop" +
              (receipt.steps.some((step) => step.name === "native_runtime" && step.retry === "not_possible")
                ? " and unsaved native state may be lost"
                : "") +
              "; do not retry."
            : "Stopping again is safe: a step that is still running is never started twice."),
      data: { ...receipt, replayed },
    })
    // Several successful stops may reply together: teardown and the owner's callback happen exactly once.
    if (drained && !teardownScheduled) {
      teardownScheduled = true
      void (async () => {
        await Promise.all([...stopReplies]) // every reply that is still being written, each bounded
        const result = await teardown().catch(() => ({ clean: false, record: "none" as const }))
        deps.lifecycle?.onStopped({ clean: result.clean, drained: true, record: result.record })
      })()
    }
  }

  const server: Server = createServer({ requestTimeout: 15000, headersTimeout: 10000 }, (req, res) => {
    const header = req.headers["x-opencomms-operation-id"]
    const requestId =
      typeof header === "string" && !header.includes(token) && /^[A-Za-z0-9_-]{1,128}$/.test(header)
        ? header
        : randomUUID()
    res.setHeader("X-OpenComms-Request-Id", requestId)
    res.setHeader("X-Content-Type-Options", "nosniff")
    res.setHeader("Referrer-Policy", "no-referrer")
    res.setHeader("Cross-Origin-Resource-Policy", "same-origin")
    res.setHeader("X-Frame-Options", "DENY")
    res.setHeader("Cache-Control", "no-store")
    const exchange = req.method === "POST" && req.url === "/api/unlock"
    const secret = exchange ? (launchTicket && Date.now() < launchTicket.until ? launchTicket.value : "") : token
    const rejected = validateClient(req, instance.port, secret)
    if (rejected || closing) {
      // Never consult the project or echo request input on a denied connection.
      res.writeHead(rejected?.status ?? 503, { "Content-Type": "application/json" })
      res.end(
        JSON.stringify({
          ok: false,
          request_id: requestId,
          message: rejected?.message ?? "Coordinator is shutting down.",
        }),
      )
      return
    }
    const isStop = isStopRoute(req)
    if (stopping && !isStop && (MUTATING.has(req.method ?? "GET") || (req.url ?? "").startsWith("/api/events"))) {
      json(res, 503, {
        ok: false,
        request_id: requestId,
        code: "stopping",
        message: "The console is stopping. No new work is accepted.",
      })
      return
    }
    if (exchange) {
      launchTicket = undefined
      res.writeHead(200, { "Content-Type": "application/json" })
      res.end(JSON.stringify({ key: token }))
      return
    }
    const mutation = MUTATING.has(req.method ?? "GET")
    const requestedEpoch = req.headers["x-opencomms-project"]
    if (((mutation && switched) || requestedEpoch !== undefined) && requestedEpoch !== epoch) {
      json(res, 409, {
        ok: false,
        code: "temporarily_unavailable",
        message: "Project changed. Reload the workspace and inspect the intended target.",
      })
      return
    }
    if (mutation && !isStop) activeMutations++
    void handle(req, res, requestId)
      .catch((error) => {
        const status = [413, 400, 503].includes(Number(error.status)) ? Number(error.status) : 500
        const message = status === 500 ? "Operation failed. Inspect local project diagnostics." : error.message
        recordError(message)
        if (!res.headersSent && !res.destroyed) {
          res.writeHead(status, { "Content-Type": "application/json" })
          res.end(JSON.stringify({ ok: false, request_id: requestId, message }))
        }
      })
      .finally(() => {
        if (mutation && !isStop) activeMutations--
      })
  })
  server.maxConnections = 64
  /**
   * Every mutation reads its body through here. The fence is checked AGAIN after a slow body, so a request that was admitted before a
   * stop but delivers its body after the fence went up cannot start work, switch a project or release anything.
   */
  const readBody = async (req: IncomingMessage): Promise<Record<string, unknown>> => {
    const body = await requestObject(req, token)
    if (fenced()) throw Object.assign(new Error("The console is stopping."), { status: 503 })
    return body
  }
  const handle = async (req: IncomingMessage, res: ServerResponse, requestId: string): Promise<void> => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1")
    const path = url.pathname.replace(/\/+$/, "") || "/"
    const method = req.method ?? "GET"
    if (method === "GET" && path === "/") {
      const challenge = req.headers["x-opencomms-challenge"]
      if (typeof challenge === "string" && /^[a-f0-9]{64}$/.test(challenge)) {
        res.writeHead(204, { "X-OpenComms-Proof": consoleProof(token, challenge) })
        res.end()
        return
      }
      const nonce = randomUUID()
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Content-Security-Policy":
          "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; object-src 'none'; form-action 'none'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'nonce-" +
          nonce +
          "'; connect-src 'self'",
      })
      res.end(html.replaceAll("<script>", '<script nonce="' + nonce + '">'))
      return
    }
    if (method === "GET" && path === "/api/events") {
      if (sseClients.size >= 16) {
        json(res, 429, { ok: false, message: "Too many event streams." })
        return
      }
      res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-store", Connection: "keep-alive" })
      res.write("event: hello\ndata: {}\n\n")
      sseClients.add(res)
      const ping = setInterval(() => {
        if (!res.write(": ping\n\n")) res.destroy()
      }, 15000)
      ping.unref?.()
      res.on("close", () => {
        clearInterval(ping)
        sseClients.delete(res)
      })
      return
    }
    if (method === "POST" && path === "/api/workspace/browse") {
      const dir = await browseForDirectory()
      const result = dir
        ? await workspaceSelect({ path: dir })
        : { ok: false, message: "No directory selected. Native browsing is available on Windows." }
      json(res, result.ok ? 200 : 400, result)
      return
    }
    if (isStopRoute(req)) {
      await consoleStop(req, res, requestId)
      return
    }
    if (method === "GET" && path === "/api/workspace") {
      json(res, 200, { ok: true, data: { ...workspaceSummary(projectDir), project_epoch: epoch } })
      return
    }
    if (method === "POST" && path === "/api/workspace") {
      const result = await workspaceSelect(await readBody(req))
      json(res, result.ok ? 200 : 400, result)
      return
    }
    if (method === "GET" && path === "/api/capabilities") {
      json(res, 200, capabilityPayload())
      return
    }
    if (method === "GET" && path === "/api/diagnostics") {
      json(res, 200, diagnostics())
      return
    }
    if (method === "GET" && path === "/api/sessions") {
      json(res, 200, sessionsPayload())
      return
    }
    if (path === "/api/network" || path.startsWith("/api/network/")) {
      const body = MUTATING.has(method) ? await readBody(req) : {}
      const route = resolveAction(path + url.search, method, body)
      if (!route || !networkCommand(route.command)) {
        json(res, 400, { ok: false, code: "invalid_input", message: "Unknown network request." })
        return
      }
      const result = await network.request(route.command, route.args)
      json(res, operatorStatus(route.command, result), result)
      return
    }
    const core = sharedBridgeDeps()
    if (!projectDir || !core) {
      const command = projectDir ? null : userCommandAt(method, path)
      if (!command) {
        json(res, 409, { ok: false, code: "not_configured", message: "Select a project first." })
        return
      }
      // The user's own settings, with no project and none of its stores. No project can be selected while a write is running.
      const selection = epoch
      const body = MUTATING.has(method) ? await readBody(req) : {}
      const args = { request_id: requestId, operation_id: body["request_id"] ?? requestId, ...body }
      const result = await handleRuntimeCommand(runtimeHost, command, args)
      if (epoch !== selection) {
        json(res, 409, {
          ok: false,
          code: "temporarily_unavailable",
          message: "Workspace changed during the operation. Refresh the current workspace.",
        })
        return
      }
      if (result.ok && MUTATING.has(method)) broadcast("refresh", { reason: command })
      json(res, operatorStatus(command, result), result)
      return
    }
    // Preserve the HTTP-only local endpoints. Never expose arbitrary route
    // forwarding to the native webview.
    const agent = path.match(/^\/api\/orchestrator\/agents\/([A-Za-z0-9_-]+)$/)
    if (method === "GET" && agent) {
      const found = core.api.getAgent(agent[1]!)
      json(res, found.ok ? 200 : 404, found)
      return
    }
    if (
      method === "POST" &&
      ["/api/orchestrator/nodes/pairing-code", "/api/orchestrator/nodes/claim-pairing"].includes(path)
    ) {
      const body = await readBody(req)
      const result = path.endsWith("pairing-code")
        ? await core.api.createPairingCode(body)
        : await core.api.claimPairingCode(body)
      json(res, result.ok ? 200 : 400, result)
      return
    }
    const body = MUTATING.has(method) ? await readBody(req) : {}
    let route
    try {
      route = resolveAction(path + url.search, method, body)
    } catch {
      json(res, 400, { ok: false, message: "Invalid route encoding." })
      return
    }
    if (!route) {
      json(res, 404, { ok: false, message: "No GUI route for this operation.", code: "unsupported" })
      return
    }
    const snapshotEpoch = epoch
    const snapshotProject = projectDir
    // The one place a decision about an unknown attempt gets its authority: this authenticated local request, after the client was
    // validated, the body was read and the stop fence was checked. The principal lives only in this closure, for this request, and is
    // never put on shared deps, a result or the arguments, so the TUI, the desktop bridge and delegated work reach the same operations
    // with none. It is live only while this console, this selection, this project and this open runtime are all still the ones the
    // request began with, and it is asked again at the moment the decision is written.
    const owner = runtimeHost.open
    const attemptAction =
      route.command === "runtime_agent" &&
      method === "POST" &&
      (route.args["action"] === "review_attempt" || route.args["action"] === "reconcile")
    // Both actions need the actual matching selection header, even in the first epoch, where other requests may omit it. A stale one was
    // already refused above, so only an omitted one is left, and it is refused with nothing disclosed and nothing written.
    if (attemptAction && req.headers["x-opencomms-project"] !== snapshotEpoch) {
      json(res, 409, {
        ok: false,
        code: "temporarily_unavailable",
        message: "Name the selected project (X-OpenComms-Project) to review or decide an attempt.",
      })
      return
    }
    const principal = attemptAction
      ? mintOperatorPrincipal(
          { server: instanceId, epoch: snapshotEpoch, project: resolve(snapshotProject) },
          () =>
            !fenced() &&
            epoch === snapshotEpoch &&
            projectDir === snapshotProject &&
            owner !== null &&
            runtimeHost.open === owner,
        )
      : undefined
    const result = await dispatchBridgeCommand(
      {
        ...core,
        ...(principal
          ? {
              runtime: (cmd: string, args: Record<string, unknown>) =>
                handleRuntimeCommand(runtimeHost, cmd, args, principal),
            }
          : {}),
        withMutation: undefined,
        getCoreDeps: undefined,
      },
      { id: requestId, cmd: route.command, args: route.args },
      "gui",
    )
    if (result.ok && MUTATING.has(method)) broadcast("refresh", { reason: route.command })
    if (epoch !== snapshotEpoch) {
      json(res, 409, {
        ok: false,
        code: "temporarily_unavailable",
        message: "Workspace changed during the operation. Refresh the current workspace.",
      })
      return
    }
    // The runtime status of a fenced console says so: never ready, never eligible for activation, with the live steps and the last
    // stop outcome (so a lost reply is recoverable). It stays a passive read: nothing here opens, activates or resumes anything.
    if (route.command === "runtime_state" && result.ok && result.data && typeof result.data === "object") {
      const loss =
        lostOnSwitch > 0 || failedManaged.size > 0 || managedUnknown > 0 ? { runtime_loss: runtimeLoss() } : {}
      if (fenced()) {
        json(res, 200, { ...result, data: { ...result.data, ...loss, ready: false, console_stop: stopStatus() } })
        return
      }
      if ("runtime_loss" in loss) {
        json(res, 200, { ...result, data: { ...result.data, ...loss } })
        return
      }
    }
    json(res, operatorStatus(route.command, result), result)
  }

  let closePromise: Promise<{ clean: boolean; record: RecordOutcome | "none" }> | undefined
  const instance: GuiServerHandle = {
    server,
    token,
    issueTicket() {
      if (!token || closing) throw new Error("No browser console is running.")
      launchTicket = { value: newConsoleKey(), until: Date.now() + 60_000 }
      return launchTicket.value
    },
    port: 0,
    bridgeDeps: sharedBridgeDeps,
    attachRecord(retire: () => RecordOutcome) {
      recordRetire = retire
    },
    close() {
      // Every close caller (a signal, a failed start, a test, the stop route) shares ONE teardown and so one drain.
      return (closePromise ??= teardown()).then(() => undefined)
    },
    shutdown() {
      return (closePromise ??= teardown())
    },
  }
  if (deps.listen === false) return Promise.resolve(instance)
  return new Promise((ready, reject) => {
    const failed = (err: Error) => {
      void instance.close().then(
        () => reject(err),
        () => reject(err),
      )
    }
    server.once("error", failed)
    server.listen(deps.port, deps.hostname, () => {
      server.off("error", failed)
      instance.port = (server.address() as { port: number }).port
      ready(instance)
    })
  })
}
