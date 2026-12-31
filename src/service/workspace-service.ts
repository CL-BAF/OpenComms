/**
 * The workspace registry as part of the protected user service (OC21-A13-T1).
 *
 * Opt-in only (`service run|start --secure --registry`; ServiceOptions.registry). The service builds an INTEGRATED registry over
 * its own folder with its own election lease, and hands the secure listener the recovery port for it. Nothing here reads a
 * project, restores a grant, asks for an approval or applies anything at start: a new owner is held ("unconfirmed") on every
 * start, whatever is on disk, and stays held until an operator, on a live protected connection, reviews exactly what is
 * found and explicitly applies a decision (see registry-recovery.ts). Without the option none of this exists: no registry
 * object, no registry file is read or written, and the protected status says nothing about it.
 */
import { realpathSync } from "node:fs"
import { sep } from "node:path"
import type { WriteGuard } from "../runtime/ownership.js"
import { ServiceError } from "./protocol.js"
import { RegistryRecovery } from "./registry-recovery.js"
import type { SecureAuthority } from "./secure-authority.js"
import { isLiveWorkspaceScope, type WorkspaceContext, type WorkspacePort } from "./secure-transport.js"
import { Actor, WorkspaceRegistry, type Failure } from "./workspaces.js"

/** What the protected status says about the registry: content-free facts only, never authority to act. */
export interface RegistryFacts {
  supported: true
  /** "held" until an operator's reviewed approval has been applied for this owner, then "released". */
  state: "held" | "released"
  /** Why it is held (null once released). */
  hold: "unconfirmed" | "changed" | null
  /** Seeing this status confers nothing: acting needs an operator connection and an interactive, informed approval. */
  authority: "none"
}

export const OPERATOR_CLIENT = "operator-console"
/** A client's registry identity: a fixed namespace and the WHOLE unique public selector of its grant, never its display name. */
export const clientIdentity = (selector: string) => "c-" + selector
const SELECTOR = /^[0-9a-f]{32}$/
const IDENTITY = /^c-[0-9a-f]{32}$/
/** Pages of registrations carry paths (an operator) and so stay small; every other view is a row of identifiers. */
const OPERATOR_PAGE = { default: 8, max: 16 }
const CLIENT_PAGE = { default: 32, max: 64 }
const ROW_PAGE = { default: 32, max: 64 }
/** Whatever a page holds, it is cut to stay far below the 64 KB frame limit of the channel. */
const PAGE_BYTES = 40 * 1024
const AUDIT_MAX = 100

const refuse = (reason: string, message = "The request was refused. Nothing was changed."): never => {
  throw new ServiceError("principal_refused", message, { reason })
}
const text = (value: unknown, max = 128): string => {
  if (typeof value !== "string" || value.length === 0 || value.length > max)
    return refuse("invalid", "A required value is missing or not valid.")
  return value
}
const whole = (value: unknown): number => {
  if (!Number.isSafeInteger(value) || (value as number) < 0)
    return refuse("invalid", "A required number is missing or not valid.")
  return value as number
}
const within = (outer: string, inner: string) => {
  const a = process.platform === "win32" ? outer.toLowerCase() : outer
  const b = process.platform === "win32" ? inner.toLowerCase() : inner
  return b === a || b.startsWith(a.endsWith(sep) ? a : a + sep)
}

export class WorkspaceService {
  readonly registry: WorkspaceRegistry
  readonly recovery: RegistryRecovery

  constructor(
    private readonly dir: string,
    serviceId: string,
    incarnation: string,
    guard: WriteGuard,
    private readonly authority: SecureAuthority,
  ) {
    this.registry = WorkspaceRegistry.open({ dir, guard, integrated: true })
    this.recovery = new RegistryRecovery(this.registry, dir, serviceId, incarnation)
  }

  /** A live answer: asked every time, never remembered, never read from a file. */
  facts(): RegistryFacts {
    const hold = this.registry.heldReason()
    return { supported: true, state: hold === null ? "released" : "held", hold, authority: "none" }
  }

  /** The workspace operations the protected listener may offer. Every call carries a context only the listener can make. */
  port(): WorkspacePort {
    return { handle: (context, op, args) => this.handle(context, op, args) }
  }

  /**
   * The profile's own control data is never a registration: nothing that is the service folder, lies inside it, or contains it
   * (the folder's parents, up to the whole drive) is enrolled. Other folders, even beside it, are ordinary projects.
   */
  private profileOverlap(root: string): boolean {
    let real = this.dir
    try {
      real = realpathSync.native(this.dir)
    } catch {
      /* a folder that is not there cannot be overlapped */
    }
    return within(real, root) || within(root, real)
  }

  private actor(context: WorkspaceContext): Actor {
    return Actor.fromVerified({
      service_id: context.service_id,
      service_generation: context.generation,
      client_id: context.role === "operator" ? OPERATOR_CLIENT : clientIdentity(context.selector),
      session: context.session,
      connection_order: context.order,
      principal: context.role,
      // Asked again at the final boundary of every effect and before any stored receipt is honoured: this very principal must
      // still be good (unexpired, unrevoked, the current connection) and, for a client, still hold the workspace scope.
      authorize: () =>
        context.stillGood() &&
        (context.role === "operator" || this.authority.scopesOf(context.selector)?.includes("workspace") === true),
    })
  }

  /** A failure is worded by what is known: only a refusal before any write says that nothing changed. */
  private answer<T>(out: ({ ok: true } & T) | Failure): T {
    if (out.ok === false) {
      if (out.code === "uncertain")
        throw new ServiceError(
          "unavailable",
          "The write may or may not have taken effect. Read the registry to learn the outcome; repeating the same operation id is safe.",
          { reason: "uncertain", outcome: "unknown" },
        )
      const unknown = out.code === "unavailable" || out.code === "displaced"
      return refuse(
        out.code,
        unknown
          ? `The request could not be completed (${out.code}). Read the registry before repeating it.`
          : `The request was refused (${out.code}). Nothing was changed.`,
      )
    }
    return out
  }

  /** One bounded page of already-ordered rows: by offset at one revision, cut so its encoded size stays small. */
  private page<R>(rows: R[], args: Record<string, unknown>, spec: { default: number; max: number }) {
    const revision = this.registry.revision()
    const offset = args["offset"] === undefined ? 0 : whole(args["offset"])
    const limit = args["limit"] === undefined ? spec.default : whole(args["limit"])
    if (limit < 1 || limit > spec.max) return refuse("invalid", "The page size is not valid.")
    // A continuation belongs to the revision it was taken at: a changed registry is a refusal, never a page of a different one.
    if (offset > 0 && args["revision"] !== revision)
      return refuse("stale_revision", "The registry changed since the first page.")
    if (offset > rows.length) return refuse("invalid", "That page does not exist.")
    let slice = rows.slice(offset, offset + limit)
    while (slice.length > 1 && Buffer.byteLength(JSON.stringify(slice)) > PAGE_BYTES)
      slice = slice.slice(0, slice.length - 1)
    return {
      revision,
      total: rows.length,
      offset,
      ...(offset + slice.length < rows.length ? { next: offset + slice.length } : {}),
      rows: slice,
    }
  }

  private handle(context: WorkspaceContext, op: string, args: Record<string, unknown>): unknown {
    if (!isLiveWorkspaceScope(context)) return refuse("operator", "This request did not come from a live connection.")
    if (this.registry.heldReason() !== null)
      return refuse("held", "The registry is held until an operator approves its recovery.")
    const operator = context.role === "operator"
    // A client needs the explicit workspace scope; a status-only grant has exactly status and nothing else.
    if (!operator && !context.scopes.includes("workspace"))
      return refuse("scope", "That grant does not include workspace access.")
    const actor = this.actor(context)
    const effect = (allowed: readonly string[]) => {
      for (const key of Object.keys(args))
        if (!allowed.includes(key)) refuse("invalid", "An argument is not accepted by this operation.")
    }
    const receipt = (out: { ok: true; receipt: unknown; data: unknown } | Failure) => {
      const done = this.answer(out as { ok: true; receipt: unknown; data: unknown })
      return { receipt: done.receipt, data: done.data, revision: this.registry.revision() }
    }
    const common = () => ({
      operation_id: text(args["operation_id"]),
      expected_revision: whole(args["expected_revision"]),
    })
    const only = (who: "operator" | "client") => {
      if ((who === "operator") !== operator) refuse("role", "That operation is not available to this principal.")
    }
    const activeScoped = () =>
      new Map(
        this.authority
          .list()
          .filter((grant) => grant.scope.includes("workspace"))
          .map((grant) => [clientIdentity(grant.grant_id), grant] as const),
      )

    switch (op) {
      case "workspace.revision":
        effect([])
        return { revision: this.registry.revision() }
      case "workspace.list": {
        effect(["offset", "limit", "revision"])
        const listed = this.answer(this.registry.list(actor)) as {
          workspaces: Array<{ id: string; name: string; root: string; generation: number; status: string }>
        }
        const sorted = [...listed.workspaces].sort((x, y) => (x.id < y.id ? -1 : 1))
        const page = this.page(sorted, args, operator ? OPERATOR_PAGE : CLIENT_PAGE)
        const { rows, ...frame } = page
        return {
          ...frame,
          // A client never receives a path: only the identifier, the name, the generation and whether the root is usable.
          workspaces: rows.map((ws) =>
            operator
              ? { id: ws.id, name: ws.name, root: ws.root, generation: ws.generation, status: ws.status }
              : { id: ws.id, name: ws.name, generation: ws.generation, status: ws.status },
          ),
        }
      }
      case "workspace.selection": {
        only("client")
        effect([])
        const chosen = this.answer(this.registry.selection(actor)) as {
          selected: { workspace_id: string; generation: number } | null
          reason?: string
        }
        return {
          revision: this.registry.revision(),
          selected: chosen.selected
            ? { workspace_id: chosen.selected.workspace_id, generation: chosen.selected.generation }
            : null,
          ...(chosen.reason ? { reason: chosen.reason } : {}),
        }
      }
      case "workspace.attach": {
        only("client")
        effect(["operation_id", "expected_revision"])
        return receipt(this.registry.attach(actor, common()))
      }
      case "workspace.select": {
        only("client")
        effect(["operation_id", "expected_revision", "workspace_id", "expected_generation"])
        return receipt(
          this.registry.select(actor, {
            ...common(),
            workspace_id: text(args["workspace_id"], 64),
            expected_generation: whole(args["expected_generation"]),
          }),
        )
      }
      case "workspace.deselect": {
        only("client")
        effect(["operation_id", "expected_revision"])
        return receipt(this.registry.deselect(actor, common()))
      }
      case "workspace.audit": {
        only("operator")
        effect(["limit"])
        const limit = args["limit"] === undefined ? 50 : whole(args["limit"])
        if (limit < 1 || limit > AUDIT_MAX) return refuse("invalid", "The page size is not valid.")
        const out = this.answer(this.registry.audit(actor, limit)) as { entries: unknown[] }
        let entries = out.entries
        while (entries.length > 1 && Buffer.byteLength(JSON.stringify(entries)) > PAGE_BYTES) entries = entries.slice(1)
        return { revision: this.registry.revision(), entries }
      }
      case "workspace.clients": {
        only("operator")
        effect(["offset", "limit", "revision"])
        const out = this.answer(this.registry.clients(actor)) as {
          clients: Array<{ client_id: string; session: boolean; grants: number; selected: boolean }>
        }
        const active = activeScoped()
        const { rows, ...frame } = this.page(
          out.clients.map(({ session, ...client }) => ({
            ...client,
            saved_attachment: session,
            principal_current: active.has(client.client_id),
          })),
          args,
          ROW_PAGE,
        )
        return { ...frame, clients: rows }
      }
      case "workspace.targets": {
        // Who could be granted access right now: current principals that hold the workspace scope, whether or not they ever attached.
        only("operator")
        effect(["offset", "limit", "revision"])
        const sessions = new Set(
          (
            this.answer(this.registry.clients(actor)) as { clients: Array<{ client_id: string; session: boolean }> }
          ).clients
            .filter((client) => client.session)
            .map((client) => client.client_id),
        )
        const rows = [...activeScoped().entries()]
          .sort((x, y) => (x[0] < y[0] ? -1 : 1))
          .map(([registry_id, grant]) => ({
            grant_id: grant.grant_id,
            registry_id,
            name: grant.client_id,
            expires_in_ms: grant.expires_in_ms,
            // A stored attachment record, NOT a live connection: it stays after a disconnect and is absent for a newer connection that
            // has not attached yet. Nothing here says that anyone is connected or ready.
            saved_attachment: sessions.has(registry_id),
          }))
        const { rows: slice, ...frame } = this.page(rows, args, ROW_PAGE)
        return { ...frame, targets: slice }
      }
      case "workspace.assignments": {
        // Every stored assignment by full public identity, registration, registration generation and grant generation, with
        // whether its principal is still a current workspace principal (an expired or retired one is shown, and can be withdrawn).
        only("operator")
        effect(["offset", "limit", "revision"])
        const out = this.answer(this.registry.assignments(actor)) as {
          assignments: Array<{
            client_id: string
            workspace_id: string
            generation: number
            grant_generation: number
            current: boolean
          }>
        }
        const active = activeScoped()
        const { rows, ...frame } = this.page(
          out.assignments.map((row) => ({ ...row, principal_current: active.has(row.client_id) })),
          args,
          ROW_PAGE,
        )
        return { ...frame, assignments: rows }
      }
      case "workspace.resolve": {
        only("operator")
        effect(["root"])
        const out = this.answer(this.registry.resolve(actor, text(args["root"], 1024))) as {
          root: string
          identity: string
        }
        if (this.profileOverlap(out.root))
          return refuse("profile", "That folder holds this profile's own control data.")
        return { root: out.root, identity: out.identity, revision: this.registry.revision() }
      }
      case "workspace.enroll": {
        only("operator")
        effect(["operation_id", "expected_revision", "root", "name", "expected_identity"])
        const root = text(args["root"], 1024)
        const found = this.answer(this.registry.resolve(actor, root)) as { root: string; identity: string }
        // The reviewed directory: the exact canonical path AND the physical identity that were shown to the operator.
        if (found.root !== root)
          return refuse("not_canonical", "Enroll the canonical root that 'workspace resolve' printed.")
        if (this.profileOverlap(found.root))
          return refuse("profile", "That folder holds this profile's own control data.")
        return receipt(
          this.registry.enroll(actor, {
            ...common(),
            root,
            expected_identity: text(args["expected_identity"], 128),
            ...(args["name"] === undefined ? {} : { name: text(args["name"], 80) }),
          }),
        )
      }
      case "workspace.reconcile": {
        only("operator")
        effect([
          "operation_id",
          "expected_revision",
          "workspace_id",
          "mode",
          "root",
          "expected_generation",
          "expected_identity",
        ])
        const mode = args["mode"]
        if (mode !== "moved" && mode !== "rebind") return refuse("invalid", "mode must be moved or rebind.")
        let root: string | undefined
        if (args["root"] !== undefined) {
          root = text(args["root"], 1024)
          const found = this.answer(this.registry.resolve(actor, root)) as { root: string }
          if (found.root !== root)
            return refuse("not_canonical", "Use the canonical root that 'workspace resolve' printed.")
          if (this.profileOverlap(found.root))
            return refuse("profile", "That folder holds this profile's own control data.")
        }
        return receipt(
          this.registry.reconcile(actor, {
            ...common(),
            workspace_id: text(args["workspace_id"], 64),
            mode,
            ...(root === undefined ? {} : { root }),
            expected_generation: whole(args["expected_generation"]),
            expected_identity: text(args["expected_identity"], 128),
          }),
        )
      }
      case "workspace.remove": {
        only("operator")
        effect(["operation_id", "expected_revision", "workspace_id", "expected_generation"])
        return receipt(
          this.registry.remove(actor, {
            ...common(),
            workspace_id: text(args["workspace_id"], 64),
            expected_generation: whole(args["expected_generation"]),
          }),
        )
      }
      case "workspace.grant": {
        only("operator")
        effect(["operation_id", "expected_revision", "grant_id", "workspace_id", "expected_generation"])
        const target = text(args["grant_id"], 32)
        if (!SELECTOR.test(target)) return refuse("invalid", "A required value is missing or not valid.")
        const good = () => this.authority.scopesOf(target)?.includes("workspace") === true
        // The target must be a CURRENT principal with workspace scope: judged here, at the final boundary right before the write,
        // and before any stored receipt is honoured, so a replay is never a stale success.
        if (!good()) return refuse("target", "That principal is not a current grant with workspace scope.")
        return receipt(
          this.registry.grant(
            actor,
            {
              ...common(),
              client_id: clientIdentity(target),
              workspace_id: text(args["workspace_id"], 64),
              expected_generation: whole(args["expected_generation"]),
            },
            good,
          ),
        )
      }
      case "workspace.revoke": {
        only("operator")
        effect([
          "operation_id",
          "expected_revision",
          "client_id",
          "workspace_id",
          "expected_generation",
          "expected_grant_generation",
        ])
        const id = text(args["client_id"], 64)
        if (!IDENTITY.test(id))
          return refuse("invalid", "Name the exact registry identity shown by 'workspace assignments'.")
        return receipt(
          this.registry.revoke(actor, {
            ...common(),
            client_id: id,
            workspace_id: text(args["workspace_id"], 64),
            expected_generation: whole(args["expected_generation"]),
            expected_grant_generation: whole(args["expected_grant_generation"]),
          }),
        )
      }
      case "workspace.retire": {
        only("operator")
        effect(["operation_id", "expected_revision", "client_ids"])
        const ids = args["client_ids"]
        if (
          !Array.isArray(ids) ||
          ids.length === 0 ||
          ids.length > 64 ||
          !ids.every((id) => typeof id === "string" && IDENTITY.test(id))
        )
          return refuse("invalid", "Name each exact registry identity to withdraw (at most 64).")
        return receipt(this.registry.retire(actor, { ...common(), client_ids: ids as string[] }))
      }
      default:
        return refuse("unsupported", "That operation is not available.")
    }
  }
}
