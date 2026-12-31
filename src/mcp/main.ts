/** Each stdio server serves one environment-pinned member; it opens no network listener. */

import { resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { McpStdioServer, type McpPush } from "./server.js"
import { codexQueue } from "../adapters/codex/queue.js"
import { pushOwner, watchLinkedPush } from "../hosts/linked-push.js"
import { buildMcpToolDefs } from "./opencomms-tools.js"
import { orchestratorTools } from "./orchestrator-tools.js"
import {
  authorizeMember,
  pinnedMember,
  matchesProjectPin,
  hostSessionId,
  invalidSessionEnvironment,
} from "./identity.js"
import { FALLBACK_VERSION } from "../version-constants.js"
import { StateStore } from "../core/store.js"
import { ArchiveStore } from "../core/archive.js"
import { createSpawnDeliveryHook } from "../hosts/spawn-delivery.js"
import type { State, ToolResult } from "../core/types.js"

/** Programmatic entry (used by tests and host launchers). */
export function serve(opts: { projectDir: string; host: string; admin: boolean }): void {
  const store = new StateStore(resolve(opts.projectDir))
  const projectId = process.env["OPENCOMMS_PROJECT_ID"] ?? "local-project"
  const pin = pinnedMember()
  const trusted = () =>
    !!pin &&
    !invalidSessionEnvironment(opts.host) &&
    matchesProjectPin(opts.projectDir, pin.member_id, opts.host, hostSessionId(opts.host))
  const routingAllowed = trusted()
  const admin = opts.admin && routingAllowed && !["claude-desktop", "chatgpt"].includes(opts.host)
  const owner = routingAllowed ? pushOwner(store.projectDir, opts.host, process.env) : null
  const claudeChannel = owner?.host === "claude-code" && process.env.OPENCOMMS_CLAUDE_CHANNEL === "1"
  const queue = owner?.host === "codex" ? codexQueue(store.projectDir, owner.native, process.env) : undefined
  let listening = false
  const push: McpPush | undefined =
    owner && (claudeChannel || queue)
      ? {
          claudeChannel,
          start: (notify) => {
            listening = true
            return watchLinkedPush({
              store,
              owner,
              notify: queue ?? notify,
              onStop: (failed) => {
                listening = false
                if (failed)
                  server.log("Push stopped. Check this session's binding and pending messages before reconnecting.")
              },
            })
          },
        }
      : undefined
  const spawnDelivery =
    !["claude-code", "codex"].includes(opts.host) ||
    process.env.OPENCOMMS_ALLOW_SPAWN !== "1" ||
    process.env.OPENCOMMS_NO_SPAWN === "1"
      ? undefined
      : createSpawnDeliveryHook(store, (message) => {
          void store
            .withLock(() => {
              const state = store.load()
              state.errors.push({ at: Date.now(), message })
              if (state.errors.length > 200) state.errors = state.errors.slice(-200)
              store.save(state)
            })
            .catch(() => {
              /* diagnostics only */
            })
        })
  const tools = [
    ...buildMcpToolDefs(
      store,
      {
        host: opts.host,
        admin,
        projectId,
        worktree: resolve(opts.projectDir),
        pushReady: () =>
          listening && !!owner && pushOwner(store.projectDir, opts.host, process.env)?.revision === owner.revision,
        spawnDelivery,
        archives: new ArchiveStore(resolve(opts.projectDir)),
      },
      {
        mutate: (mutate: (state: State) => ToolResult) =>
          store.withLock(() => {
            const state = store.load()
            const result = mutate(state)
            if (result.ok) store.save(state)
            return result
          }),
        readState: () => store.load(),
      },
    ),
    // Operator tools require --admin; human-present tools remain confirm-token gated.
    ...orchestratorTools(buildOrchestratorApi(resolve(opts.projectDir), store), admin, () => {
      const state = store.load()
      const auth = authorizeMember(state, process.env, opts.host, resolve(opts.projectDir))
      if (!auth.ok || state.recovery_required) return null
      // Pausing suppresses delivery but retains read access. A saved channel
      // or stale membership cannot authorize task or project-context reads.
      const channels = Object.values(state.channels)
        .filter((c) => c.lifecycle === "active" && c.members.some((m) => m.session_id === auth.member_id && !m.stale))
        .map((c) => ({
          name: c.name,
          id: c.id,
          endpoint: handoverRecipient(c.members.find((m) => m.session_id === auth.member_id && !m.stale)!),
        }))
      if (!channels.length) return null
      return {
        session_id: auth.member_id,
        host_session_id: hostSessionId(opts.host),
        channels,
      }
    }).map((tool) => ({
      ...tool,
      execute: async (args: Record<string, unknown>) => {
        if (!trusted())
          return {
            isError: true,
            text: JSON.stringify({
              ok: false,
              code: "permission_denied",
              message: "Repair the project pin and reconnect this integration.",
            }),
          }
        return tool.execute(args)
      },
    })),
  ]
  const server = new McpStdioServer({ name: "opencomms", version: FALLBACK_VERSION, tools, push })
  server.log(
    `ready (member: ${pin ? "configured" : "missing"}, routing checks: ${routingAllowed ? "passed" : "failed"}, native ID: ${invalidSessionEnvironment(opts.host) ? "invalid" : hostSessionId(opts.host) ? "supplied" : "unavailable"}, admin: ${admin ? "yes" : "no"}, spawn opt-in: ${spawnDelivery ? "requested" : "off"}, linked push: ${push ? "configured" : "off"}, provider authentication: unverified)`,
  )
  server.listen()
}

/** CLI entry: node opencomms-mcp.mjs <project-dir> [--host <id>] [--admin] */
function cli(argv: string[]): void {
  let projectDir = process.cwd()
  let host = "mcp"
  let admin = false
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === "--host") host = argv[++i] ?? host
    else if (a === "--admin") admin = true
    else if (a && !a.startsWith("--")) projectDir = a
  }
  serve({ projectDir: resolve(projectDir), host, admin })
}

const invoked = process.argv[1]?.replace(/\\/g, "/") ?? ""

/** Construct the orchestrator API over the same project state as channel tools. */
import { OrchestratorApi } from "../orchestrator/api.js"
import { OrchestratorStore } from "../orchestrator/state.js"
import { logDiagnostic } from "../core/diagnostics.js"
import { createOrchestratorFeed } from "../orchestrator/events.js"

export function buildOrchestratorApi(projectDir: string, store: StateStore): OrchestratorApi {
  const orchStore = new OrchestratorStore(resolve(projectDir), store)
  const feed = createOrchestratorFeed(
    (fn) =>
      orchStore.withLock(() => {
        const s = orchStore.load()
        const seq = fn(s)
        orchStore.save(s)
        return seq
      }),
    () => {
      logDiagnostic(store.projectDir, { component: "storage", level: "error", code: "storage_failed" })
    },
  )
  return new OrchestratorApi({
    projectDir: resolve(projectDir),
    servePassword: () => process.env["OPENCOMMS_ORCH_SERVE_PASSWORD"] ?? "",
    serveModel: () => process.env["OPENCOMMS_ORCH_SERVE_MODEL"],
    servePort: () => 0,
    withLock: (fn) => store.withLock(fn),
    loadOrchestrator: () => orchStore.load(),
    saveOrchestrator: (s) => orchStore.save(s),
    loadChannelEngineState: () => store.load(),
    channelRecoveryRequired: () => store.requiresRecovery(),
    engineSend: (state, input, senderSessionId) => channelSend(state, input, senderSessionId),
    saveChannelEngineState: (state) => store.save(state as State),
    feed,
    projectId: () => process.env["OPENCOMMS_PROJECT_ID"] ?? null,
  })
}

import { sendMessageAsOperator, handoverRecipient } from "../core/engine.js"
function channelSend(
  state: unknown,
  input: { channel: string; content: string; message_type: "review_request"; to?: string },
  senderSessionId: string,
): { ok: boolean; message: string } {
  void senderSessionId
  const result = sendMessageAsOperator(state as State, {
    channel: input.channel,
    content: input.content,
    type: input.message_type,
    to: input.to,
  })
  return { ok: result.ok, message: result.message }
}
if (
  (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) ||
  /mcp[\\/]main\.(js|mjs|ts)$/.test(invoked) ||
  /opencomms-mcp\.mjs$/.test(invoked) ||
  /[\\/]server[\\/]main\.(mjs|js)$/.test(invoked)
) {
  cli(process.argv.slice(2))
}
