/**
 * The agent catalog on the protected service (OC21-A35 S5): an owner that opted in with --agents next to --secure --registry offers
 * the catalog's operations to the live, rechecked connections of its protected channel, and to nothing else.
 *
 * Authority comes only from the connection the request arrived on (made by the listener after its recheck, never from a request
 * field): the operator's live connection, or a client's grant with exactly the scopes an operation needs. An agent id is never a
 * credential. Reports and discovery are separate scopes: `agent_report` lets the bound endpoint say what it is doing;
 * `agent_discover` PLUS `workspace` PLUS a current registration grant lets a client see the agents of that registration. Neither
 * implies the other, workspace access alone shows no agent, and nothing here launches, dispatches, calls a provider or reads a
 * project. Verified evidence is never written by a client: only the operator's attestation (a wire op) or service code can.
 */
import { ServiceError } from "./protocol.js"
import { AgentCatalog, AgentPrincipal, OPERATOR_ID, type AgentCode, type Failure, type RegistryPort } from "./agents.js"
import type { SecureAuthority } from "./secure-authority.js"
import { isLiveAgentScope, type AgentContext, type AgentPort, type SecureListener } from "./secure-transport.js"
import type { WriteGuard } from "../runtime/ownership.js"
import { clientIdentity } from "./workspace-service.js"

const OPERATOR_OPS: Record<string, string> = {
  "agent.review": "review",
  "agent.release": "release",
  "agent.inventory": "inventory",
  "agent.members": "members",
  "agent.availability": "availability",
  "agent.register": "register",
  "agent.retire": "retire",
  "agent.bind": "bind",
  "agent.rebind": "rebind",
  "agent.unbind": "unbind",
  "agent.grant_member": "grant_member",
  "agent.revoke_member": "revoke_member",
  "agent.attest": "attest",
}

const refuse = (reason: string, message: string, cause?: string): never => {
  throw new ServiceError("principal_refused", message, { reason, ...(cause ? { cause } : {}) })
}

export interface AgentServiceOptions {
  dir: string
  guard: WriteGuard
  registry: RegistryPort
  authority: SecureAuthority
  /** The protected listener, once it exists: its real connection state is what "connected" means. */
  listener: () => SecureListener | null
  /** The service's monotonic clock (tests age presence and decisions with the same one that ages grants). */
  mono?: () => number
}

export class AgentService {
  readonly catalog: AgentCatalog

  constructor(private readonly options: AgentServiceOptions) {
    this.catalog = AgentCatalog.open({
      dir: options.dir,
      guard: options.guard,
      registry: options.registry,
      ...(options.mono ? { mono: options.mono } : {}),
      probe: {
        // Issued: a current principal that may carry an agent. Connected: a real, current connection of that very grant.
        current: (grantId) => options.authority.scopesOf(grantId)?.includes("agent_report") === true,
        connection: (grantId) => options.listener()?.connectionOrder(grantId) ?? null,
      },
    })
  }

  /** The catalog's live state for the one who started this owner: nothing else is shown about it. */
  facts(): { supported: true; state: "held" | "released"; hold: string | null } {
    // Judged now, against the registry and the stored set: never "released" while either is held or no longer current.
    return { supported: true, ...this.catalog.standing() }
  }

  port(): AgentPort {
    return { handle: (context, op, args) => this.handle(context, op, args) }
  }

  private principal(context: AgentContext, needs: readonly string[]): AgentPrincipal {
    const operator = context.role === "operator"
    return AgentPrincipal.fromVerified({
      service_id: context.service_id,
      service_generation: context.generation,
      role: context.role,
      selector: operator ? "operator" : context.selector,
      client_id: operator ? OPERATOR_ID : clientIdentity(context.selector),
      session: context.session,
      order: context.order,
      incarnation: context.incarnation,
      // The same connection, asked again at every boundary: still current, still holding every scope the operation needs.
      live: () =>
        context.stillGood() &&
        (operator ||
          needs.every(
            (scope) =>
              (this.options.authority.scopesOf(context.selector) as readonly string[] | null)?.includes(scope) === true,
          )),
    })
  }

  /** A refusal never carries more than a fixed sentence and a typed reason; a client never gets the catalog's own wording. */
  private unwrap<T>(out: T | Failure, client: boolean): T {
    const failure = out as Failure
    if (failure === null || typeof failure !== "object" || failure.ok !== false) return out as T
    if (failure.code === ("uncertain" as AgentCode))
      throw new ServiceError(
        "unavailable",
        "The write may or may not have taken effect. Read the catalog to learn the outcome; repeating the same operation id is safe.",
        { reason: "uncertain", outcome: "unknown" },
      )
    return refuse(failure.code, client ? "The request was refused." : `${failure.message}`, failure.reason)
  }

  private handle(context: AgentContext, op: string, args: Record<string, unknown>): unknown {
    if (!isLiveAgentScope(context)) return refuse("operator", "This request did not come from a live connection.")
    if (typeof args !== "object" || args === null || Array.isArray(args))
      return refuse("invalid", "The arguments are not valid.")
    const operator = context.role === "operator"
    const exact = (allowed: readonly string[]) => {
      for (const key of Object.keys(args))
        if (!allowed.includes(key)) return refuse("invalid", "An argument is not accepted by this operation.")
    }
    if (op === "agent.report") {
      if (operator) return refuse("role", "That operation is not available to this principal.")
      if (!context.scopes.includes("agent_report"))
        return refuse("scope", "That grant does not include agent reporting.")
      const principal = this.principal(context, ["agent_report"])
      return this.unwrap(this.catalog.report(principal, args as Parameters<AgentCatalog["report"]>[1]), true)
    }
    if (op === "agent.discover") {
      // A distinct discovery scope AND workspace access AND (checked by the catalog, every time) a current registration grant.
      if (!operator && !(context.scopes.includes("agent_discover") && context.scopes.includes("workspace")))
        return refuse("scope", "That grant does not include agent discovery.")
      const principal = this.principal(context, ["agent_discover", "workspace"])
      return this.unwrap(this.catalog.discover(principal, args), !operator)
    }
    const name = OPERATOR_OPS[op]
    if (!name) return refuse("unsupported", "That operation is not available.")
    if (!operator) return refuse("role", "That operation is not available to this principal.")
    const principal = this.principal(context, [])
    const call = <T>(out: T | Failure) => this.unwrap(out, false)
    const c = this.catalog
    switch (name) {
      case "review":
        exact([])
        return call(c.review(principal))
      case "release":
        return call(c.apply(principal, args as Parameters<AgentCatalog["apply"]>[1]))
      case "inventory":
        return call(c.inventory(principal, args))
      case "members":
        return call(c.members(principal, args))
      case "availability":
        exact(["agent_id", "workspace_id", "capability"])
        return call(c.availabilityOf(principal, args as Parameters<AgentCatalog["availabilityOf"]>[1]))
      case "register":
        return call(c.register(principal, args as Parameters<AgentCatalog["register"]>[1]))
      case "retire":
        return call(c.retire(principal, args as Parameters<AgentCatalog["retire"]>[1]))
      case "bind":
        return call(c.bind(principal, args as Parameters<AgentCatalog["bind"]>[1]))
      case "rebind":
        return call(c.rebind(principal, args as Parameters<AgentCatalog["rebind"]>[1]))
      case "unbind":
        return call(c.unbind(principal, args as Parameters<AgentCatalog["unbind"]>[1]))
      case "grant_member":
        return call(c.grantMember(principal, args as Parameters<AgentCatalog["grantMember"]>[1]))
      case "revoke_member":
        return call(c.revokeMember(principal, args as Parameters<AgentCatalog["revokeMember"]>[1]))
      case "attest":
        exact([
          "agent_id",
          "capability",
          "scope",
          "binding_generation",
          "ttl_ms",
          "expected_connection",
          "expected_membership_generation",
        ])
        // On the wire an observation is always a DELIBERATE one: its scope is named (global is a choice, not a default), and it names
        // the connection that was reviewed and, for a registration, the membership that was reviewed.
        if (typeof args["scope"] !== "string" || typeof args["expected_connection"] !== "number")
          return refuse("invalid", "Name the scope (global or a registration) and the reviewed connection.")
        if ((args["scope"] === "global") !== (args["expected_membership_generation"] === undefined))
          return refuse("invalid", "A registration scope names its membership generation; global names none.")
        return call(c.attest(principal, args as Parameters<AgentCatalog["attest"]>[1]))
      default:
        return refuse("unsupported", "That operation is not available.")
    }
  }
}
