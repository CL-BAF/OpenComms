/** A single user-scoped operator for the lifetime of a console. Never create it from a project path. */
import { OpenCommsOperator, NetworkError, isOwnerMethod, type OwnerMethod, type Fields } from "../operator.js"
import { record, requireThat } from "../network/contract.js"
import type { ApiResult } from "../orchestrator/api.js"

const reads = {
  network_status: "node.status",
  network_profile: "profiles.export",
  network_history: "node.history",
  network_tasks: "node.tasks",
} as const
// Extend intentionally. A new SDK operation must not become writable through an old console by accident.
const changes = new Set<OwnerMethod>([
  "node.init",
  "node.start",
  "node.stop",
  "node.configure",
  "node.pause",
  "node.sync",
  "node.recover",
  "agents.register",
  "agents.rotate",
  "agents.revoke",
  "channels.create",
  "channels.master",
  "permissions.grant",
  "permissions.revoke",
  "permissions.notify",
  "peers.invite",
  "peers.accept",
  "peers.check",
  "peers.configure",
  "peers.revoke",
  "tasks.decide",
])
export const networkCommand = (command: string) => command === "network_action" || Object.hasOwn(reads, command)

/** These failures never mean that a project selection is required. */
export function networkFailureState(data: unknown) {
  return record(data) && typeof data.network_code === "string"
    ? data.network_code === "conflict"
      ? "temporarily_unavailable"
      : "execution_failed"
    : null
}

function failure(error: unknown): ApiResult {
  const issue =
    error instanceof NetworkError
      ? error
      : new NetworkError("uncertain", "The operation could not be confirmed. Refresh the node before retrying.")
  const code =
    issue.code === "denied"
      ? "permission_denied"
      : issue.code === "conflict"
        ? "snapshot_changed"
        : issue.code === "invalid"
          ? "invalid_input"
          : issue.code === "uncertain"
            ? "outcome_uncertain"
            : issue.code === "unavailable" || issue.code === "limited"
              ? "temporarily_unavailable"
              : "execution_failed"
  return { ok: false, code, message: issue.message, data: { network_code: issue.code } }
}

export class ConsoleNetwork {
  private operator?: OpenCommsOperator
  private readonly work = new Set<Promise<ApiResult>>()
  private stopped = false

  async request(command: string, args: Fields): Promise<ApiResult> {
    if (this.stopped) return failure(new NetworkError("unavailable", "The console is closing."))
    const running = this.execute(command, args).catch(failure)
    this.work.add(running)
    try {
      return await running
    } finally {
      this.work.delete(running)
    }
  }
  private async execute(command: string, args: Fields): Promise<ApiResult> {
    requireThat(networkCommand(command) && record(args), "denied", "Unknown network operation.")
    // The desktop transport stamps both reads and writes. Keep these correlation IDs outside
    // the operator parameters. A matching ID on a second call never authorizes a repeat.
    const { request_id, operation_id, policy, ...input } = args
    const identifier = (value: unknown) =>
      value === undefined || (typeof value === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(value))
    requireThat(
      identifier(request_id) &&
        identifier(operation_id) &&
        (request_id === undefined || operation_id === undefined || request_id === operation_id),
      "invalid",
      "Invalid request identifier.",
    )
    requireThat(
      command === "network_status"
        ? policy === undefined
        : typeof policy === "string" && !!policy && policy.length <= 64,
      "conflict",
      "Refresh the network view before continuing.",
    )
    let method: OwnerMethod, params: Fields
    if (command === "network_action") {
      requireThat(
        Object.keys(input).length === 2 &&
          typeof input.method === "string" &&
          isOwnerMethod(input.method) &&
          changes.has(input.method) &&
          record(input.params),
        "invalid",
        "Choose a supported network action and its parameters.",
      )
      requireThat(input.params.confirm === true, "denied", "Review and confirm this change first.")
      method = input.method
      params = input.params
    } else {
      method = reads[command as keyof typeof reads]
      params = input
    }
    this.operator ??= new OpenCommsOperator()
    const data: Fields = await this.operator.call(method, params, {
      policy: typeof policy === "string" ? policy : undefined,
    })
    if (method === "node.status" && Array.isArray(data.agents)) {
      // One private connection path is returned only on a targeted export. Avoid repeating long
      // home paths, or displaying capabilities of retired identities, in every status refresh.
      data.agents = data.agents.map(({ file, ...agent }) =>
        agent.status === "revoked" ? { ...agent, capabilities: [] } : agent,
      )
    }
    return { ok: true, message: "Network operation completed.", data }
  }
  async close() {
    this.stopped = true
    // In particular, never let a listener that was still starting escape the shutdown.
    await Promise.allSettled([...this.work])
    await this.operator?.close()
  }
}
