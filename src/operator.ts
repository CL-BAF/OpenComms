/** Privileged local SDK. Keep this capability in the operator process. Never expose it to an agent host or MCP. */
import { operation, type AuditPage, type Fields, type OwnerMethod, type ParametersFor } from "./network/contract.js"
import { NetworkNode } from "./network/node.js"
import { checkOperatorPage, type ResponseFor } from "./network/responses.js"
import { NETWORK_CLIENTS, networkProfile } from "./integrations/network-profiles.js"

export {
  API_VERSION,
  DEFAULT_PORT,
  NetworkError,
  OWNER_METHODS,
  isOwnerMethod,
  schema,
  type AuditPage,
  type AuditEntry,
  type Fields,
  type OwnerMethod,
  type ParametersFor,
} from "./network/contract.js"

export interface OperatorOptions {
  /** The policy value returned by node.status. Supply it on decisions made from a prior view. */
  policy?: string
}
type Request<M extends OwnerMethod> =
  {} extends ParametersFor<M>
    ? [params?: ParametersFor<M>, options?: OperatorOptions]
    : [params: ParametersFor<M>, options?: OperatorOptions]
export type OperatorReply<M extends OwnerMethod> = M extends "node.history"
  ? ResponseFor<"messages.history">
  : M extends "node.tasks"
    ? ResponseFor<"tasks.list">
    : M extends "node.audit"
      ? AuditPage
      : Fields

/** Owns only the listener started by this instance. The node identity belongs to the user profile. */
export class OpenCommsOperator {
  readonly #node = new NetworkNode()
  call<M extends OwnerMethod>(method: M, ...args: Request<M>): Promise<OperatorReply<M>>
  async call<M extends OwnerMethod>(method: M, ...[params, options = {}]: Request<M>): Promise<Fields> {
    // Host-specific formatting is layered over the native operator view. The node never loads a client harness.
    if (method === "profiles.export") {
      const input = operation("profiles.export", params).params
      return networkProfile(await this.#node.owner("node.status", {}, options.policy), input.agent, input.client)
    }
    const reply = await this.#node.owner(method, params, options.policy)
    if (method === "node.history" || method === "node.tasks") checkOperatorPage(method, params ?? {}, reply)
    return method === "node.status" ? { ...reply, clients: { ...NETWORK_CLIENTS } } : reply
  }
  close(): Promise<void> {
    return this.#node.close()
  }
}
