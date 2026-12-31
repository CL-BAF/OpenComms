/**
 * The passive project view on the protected service (OC21-A36 S1): an owner that opted in with --projects next to --secure --registry
 * --agents offers a bounded DIRECTORY of the registrations a principal may see (project.list) and ONE authorized inspection of the
 * saved state of one of them (project.observe), to the live, rechecked connections of its protected channel and to nothing else.
 *
 * Nothing here starts, wakes, leases, queues, writes or opens anything. No runtime host exists, a slot is not an owner, a selection is
 * not an active owner and the saved state that observe reads is labelled stored. The directory never reads a project's files: only
 * observe does, for one registration, after the exact view that list handed out is presented and every fact is true again. Authority
 * comes from the live connection and the registry's own current facts, never from a path, a label, a role, a capability or a selection
 * alone. The operator cannot lend its identity: a client needs project_observe AND workspace AND a current registration grant, and
 * the registration it observes must be the one it has selected. The operator has no persisted selection, so it names an exact
 * registration, generation and view on the same live connection.
 *
 * The names of later actions are reserved and refused. Their reservation grants nothing.
 */
import { ServiceError } from "./protocol.js"
import {
  PROJECT_ACTIONS,
  RESERVED_PROJECT_ACTIONS,
  mayAttempt,
  pageToken,
  projectActionOf,
  viewToken,
  type ProjectAction,
} from "./project-authority.js"
import { ProjectOwners, notInspected, storedSummary, type SlotFact, type StoredSummary } from "./project-owners.js"
import type { SecureAuthority } from "./secure-authority.js"
import { isLiveProjectScope, type ProjectContext, type ProjectPort } from "./secure-transport.js"
import { Actor, type Failure, type WorkspaceRegistry } from "./workspaces.js"
import { OPERATOR_CLIENT, clientIdentity } from "./workspace-service.js"
import type { Inspection } from "../runtime/passive.js"

/** A directory page holds at most this many rows and this many encoded bytes, far below the channel's frame limit. */
export const DIRECTORY_PAGE = { default: 8, max: 16 } as const
export const DIRECTORY_BYTES = 24 * 1024
/**
 * A registry client identity that can never hold a grant: it has the characters of no legal client identity (those are the operator's
 * fixed name and "c-" followed by 32 hexadecimal digits), so asking as it yields metadata and no root probe.
 */
const NOTHING = "metadata!no-principal"
const ID = /^[A-Za-z0-9_-]{8,64}$/
const HEX32 = /^[0-9a-f]{32}$/

const refuse = (reason: string, message = "The request was refused. Nothing was changed."): never => {
  throw new ServiceError("principal_refused", message, { reason })
}
const whole = (value: unknown): number => {
  if (!Number.isSafeInteger(value) || (value as number) < 0) return refuse("invalid", "A number is not valid.")
  return value as number
}

export interface ProjectServiceOptions {
  registry: WorkspaceRegistry
  authority: SecureAuthority
  /** The agent catalog's own hold: while it is held, nothing about projects is shown. Null means released. */
  catalogHold: () => string | null
  /** The service's own boundary: why nothing may be shown right now (stopping, the election, the folder's access), or null. */
  boundary: () => "stopping" | "lease" | "access" | null
  /** INTERNAL, for isolated tests only: the read of one project's saved state. A normal owner never passes it. */
  inspect?: (root: string) => Inspection
}

export interface ProjectFacts {
  supported: true
  mode: "passive"
  state: "held" | "released"
  hold: string | null
  actions: readonly string[]
}

export class ProjectService {
  readonly owners = new ProjectOwners()

  constructor(private readonly options: ProjectServiceOptions) {}

  /** The live, content free answer the protected status gives: what is offered, and whether it is held right now. */
  facts(): ProjectFacts {
    const hold = this.options.registry.heldReason() ?? this.options.catalogHold()
    return {
      supported: true,
      mode: "passive",
      state: hold === null ? "released" : "held",
      hold,
      actions: PROJECT_ACTIONS,
    }
  }

  port(): ProjectPort {
    return { handle: (context, op, args) => this.handle(context, op, args) }
  }

  /** Nothing is kept, and no slot can be made again. */
  close(): void {
    this.owners.close()
  }

  private edge(): void {
    const why = this.options.boundary()
    if (why === "stopping") throw new ServiceError("unavailable", "The service is stopping.")
    if (why === "lease") throw new ServiceError("unavailable", "The service no longer holds its election.")
    if (why === "access")
      throw new ServiceError("unavailable", "The service cannot show that its folder is private right now.")
  }

  private actor(context: ProjectContext): Actor {
    return Actor.fromVerified({
      service_id: context.service_id,
      service_generation: context.generation,
      client_id: context.role === "operator" ? OPERATOR_CLIENT : clientIdentity(context.selector),
      session: context.session,
      connection_order: context.order,
      principal: context.role,
      // Asked again at the final boundary: this very principal is still good and, for a client, still holds BOTH scopes now.
      authorize: () => this.principalGood(context),
    })
  }

  private principalGood(context: ProjectContext): boolean {
    if (!context.stillGood()) return false
    if (context.role === "operator") return true
    const live = this.options.authority.scopesOf(context.selector)
    return !!live && live.includes("project_observe") && live.includes("workspace")
  }

  private failed(out: Failure): never {
    // Held, stale and refused all look the same to a peer except for a typed reason: nothing from the registry's own wording leaves.
    const unknown = out.code === ("unavailable" as Failure["code"]) || out.code === ("displaced" as Failure["code"])
    return refuse(out.code, unknown ? "The request could not be completed. Read again before repeating it." : undefined)
  }

  /**
   * The registry's own facts for every slot at once, never for what one caller looked at. Null: they cannot be read now. It asks as a
   * client that holds nothing, so the registry gives the generation and the history flag and probes no root at all.
   */
  private slotFacts(ids: string[]): Record<string, SlotFact | null> | null {
    const out = this.options.registry.factsMany(ids, NOTHING)
    if (!out.ok) return null
    const facts: Record<string, SlotFact | null> = {}
    for (const id of ids) {
      const fact = out.facts[id]
      facts[id] = fact ? { generation: fact.generation, inactive: fact.inactive } : null
    }
    return facts
  }

  /** Release slots the registry no longer supports. A read that fails ends the request. Only metadata is read, never a root. */
  private reclaim(): void {
    if (!this.owners.reconcile((ids) => this.slotFacts(ids)))
      refuse("unavailable", "The registry could not be read right now. Nothing was shown.")
  }

  /** The registry and the catalog holds. These read from disk, so they are asked BEFORE the final guard, never after it. */
  private holds(): void {
    if (this.options.registry.heldReason() !== null || this.options.catalogHold() !== null)
      refuse("held", "Projects are held until the registry and the catalog are released.")
  }

  /**
   * The final guard: the service's own boundary (stopping, the election, the folder's access proof), then this principal. It is the
   * LAST thing asked before a read or a reply, and nothing is read from disk after it.
   */
  private guard(context: ProjectContext): void {
    this.edge()
    if (!this.principalGood(context)) refuse("principal", "This principal is not allowed to do that now.")
  }

  private handle(context: ProjectContext, op: string, args: Record<string, unknown>): unknown {
    if (!isLiveProjectScope(context)) return refuse("operator", "This request did not come from a live connection.")
    const action = projectActionOf(op)
    if (action === "reserved") return refuse("reserved", "That action is not available in this version.")
    if (action === "unsupported") return refuse("unsupported", "That operation is not available.")
    if (typeof args !== "object" || args === null || Array.isArray(args))
      return refuse("invalid", "The arguments are not valid.")
    const attempt = mayAttempt({ role: context.role, scopes: context.scopes })
    if (!attempt.ok) return refuse("scope", "That grant does not include project observation.")
    // Held, expired, displaced or restricted: no content, even on a guessed identifier.
    this.holds()
    this.guard(context)
    const actor = this.actor(context)
    return action === "list" ? this.list(context, actor, args) : this.observe(context, actor, args)
  }

  private exact(args: Record<string, unknown>, allowed: readonly string[]): void {
    for (const key of Object.keys(args))
      if (!allowed.includes(key)) refuse("invalid", "An argument is not accepted by this operation.")
  }

  private clientId(context: ProjectContext): string {
    return context.role === "operator" ? OPERATOR_CLIENT : clientIdentity(context.selector)
  }

  /**
   * The registrations this principal may see, in one stable order, with the selection. The registry checks the attachment and the
   * grant here, before anything else is read, so an unattached or restricted principal reaches no root and no other slot.
   */
  private visible(context: ProjectContext, actor: Actor) {
    const listed = this.options.registry.list(actor)
    if (!listed.ok) return this.failed(listed)
    const rows = [...listed.workspaces].sort((a, b) => (a.id < b.id ? -1 : 1))
    const revision = this.options.registry.revision()
    let selected: { workspace_id: string; generation: number } | null = null
    if (context.role === "client") {
      const chosen = this.options.registry.selection(actor)
      if (!chosen.ok) return this.failed(chosen)
      selected = chosen.selected
        ? { workspace_id: chosen.selected.workspace_id, generation: chosen.selected.generation }
        : null
    }
    return { rows, revision, selected }
  }

  private factsFor(context: ProjectContext, ids: string[]) {
    const out = this.options.registry.factsMany(ids, context.role === "client" ? this.clientId(context) : undefined)
    if (!out.ok) return this.failed(out)
    return out.facts
  }

  private viewOf(
    context: ProjectContext,
    revision: number,
    row: { id: string; status: string },
    fact: { generation: number; grant_generation: number | null },
    selected: boolean,
    epoch: string,
  ): string {
    return viewToken({
      client_id: this.clientId(context),
      incarnation: context.incarnation,
      session: context.session,
      order: context.order,
      revision,
      workspace_id: row.id,
      generation: fact.generation,
      grant_generation: fact.grant_generation,
      selected,
      root_status: row.status,
      slot_epoch: epoch,
    })
  }

  private list(context: ProjectContext, actor: Actor, args: Record<string, unknown>): unknown {
    this.exact(args, ["offset", "limit", "page", "revision"])
    const { rows, revision, selected } = this.visible(context, actor)
    // Authorization and attachment passed. Only now is the slot table brought up to date, from metadata only.
    this.reclaim()
    const offset = args["offset"] === undefined ? 0 : whole(args["offset"])
    const limit = args["limit"] === undefined ? DIRECTORY_PAGE.default : whole(args["limit"])
    if (limit < 1 || limit > DIRECTORY_PAGE.max) return refuse("invalid", "The page size is not valid.")
    const page = pageToken({
      client_id: this.clientId(context),
      incarnation: context.incarnation,
      session: context.session,
      order: context.order,
      revision,
    })
    // A page belongs to the revision, the principal, the session and the incarnation its first page was read at: a changed
    // selection, grant, registration or connection in the middle of a sequence is a refusal, never a page that omits, repeats or
    // mixes rows. Root statuses are observed live and are as of the read of each page.
    if (offset > 0 && (args["page"] !== page || args["revision"] !== revision))
      return refuse("stale_view", "The directory changed since its first page. Read it again from the start.")
    if (offset > rows.length) return refuse("invalid", "That page does not exist.")
    let slice = rows.slice(offset, offset + limit)
    const facts = this.factsFor(
      context,
      slice.map((row) => row.id),
    )
    const build = (row: (typeof rows)[number]) => {
      const fact = facts[row.id]
      // The listing and the facts come from one registry. A row the facts do not confirm means it changed between the two reads, and
      // the page is refused: a row is never dropped silently while the next offset moves on.
      if (!fact || (context.role === "client" && !fact.granted))
        return refuse("stale_view", "The directory changed while it was read. Read it again.")
      // A registration kept only as history has no slot and no view to inspect.
      const slot = fact.inactive ? null : this.owners.ensure(row.id, fact.generation)
      if (!fact.inactive && !slot) return refuse("unavailable", "No view can be made right now. Nothing was omitted.")
      const isSelected = !!selected && selected.workspace_id === row.id && selected.generation === fact.generation
      return {
        workspace_id: row.id,
        name: row.name,
        generation: fact.generation,
        history_only: fact.inactive,
        root_status: row.status,
        selected: isSelected,
        // A slot and a selection are views of a registration. Neither is an owner, and nothing is active in this version.
        owner: { slot: slot ? "passive" : "none", active: false },
        view: this.viewOf(context, revision, row, fact, isSelected, slot ? slot.epoch : "history"),
      }
    }
    let shown = slice.map(build)
    while (shown.length > 1 && Buffer.byteLength(JSON.stringify(shown)) > DIRECTORY_BYTES) {
      slice = slice.slice(0, slice.length - 1)
      shown = shown.slice(0, shown.length - 1)
    }
    // After every read, once more, just before the page leaves: the revision and the holds first, and the final guard LAST, with no
    // read from disk after it.
    if (this.options.registry.revision() !== revision)
      return refuse("stale_view", "The directory changed while it was read. Read it again.")
    this.holds()
    this.guard(context)
    return {
      source: "directory",
      registry_revision: revision,
      page,
      total: rows.length,
      offset,
      ...(offset + shown.length < rows.length ? { next: offset + shown.length } : {}),
      projects: shown,
    }
  }

  private observe(context: ProjectContext, actor: Actor, args: Record<string, unknown>): unknown {
    this.exact(args, ["workspace_id", "expected_generation", "view"])
    const id = args["workspace_id"]
    const view = args["view"]
    if (typeof id !== "string" || !ID.test(id) || typeof view !== "string" || !HEX32.test(view))
      return refuse("invalid", "A registration and the view that list returned are required.")
    const expected = whole(args["expected_generation"])
    const { rows, revision, selected } = this.visible(context, actor)
    this.reclaim()
    // Not a registration, or not one this principal may see: the same answer, so nothing is learned about either.
    const row = rows.find((candidate) => candidate.id === id)
    if (!row) return refuse("not_visible", "That project is not available to this principal.")
    const fact = this.factsFor(context, [id])[id]
    if (!fact || (context.role === "client" && !fact.granted))
      return refuse("not_visible", "That project is not available to this principal.")
    if (fact.inactive) return refuse("history_only", "That registration is kept only as history.")
    if (fact.generation !== expected) return refuse("stale_generation", "The registration changed.")
    const isSelected = !!selected && selected.workspace_id === id && selected.generation === fact.generation
    // A client observes the registration it has selected. An operator has no persisted selection, and names the target instead.
    if (context.role === "client" && !isSelected) return refuse("not_selected", "Select this project first.")
    if (row.status !== "ready" || fact.status !== "ready")
      return refuse("root_not_ready", "The project's root is not ready.")
    const slot = this.owners.ensure(id, fact.generation)
    if (!slot) return refuse("unavailable", "No view can be made right now.")
    if (this.viewOf(context, revision, row, fact, isSelected, slot.epoch) !== view)
      return refuse("stale_view", "That view is no longer current. List the projects again.")
    // The holds and then the final guard BEFORE the one expensive read: the guard is the last thing asked and nothing else is read.
    this.holds()
    this.guard(context)
    let stored: StoredSummary
    try {
      stored = storedSummary(row.root, this.options.inspect)
    } catch {
      stored = notInspected("storage")
    }
    // The same principal and the same approved, selected and ready registration, true again at the end, or nothing leaves.
    const again = this.visible(context, actor)
    const rowAgain = again.rows.find((candidate) => candidate.id === id)
    const factAgain = this.factsFor(context, [id])[id]
    const selectedAgain =
      !!again.selected && again.selected.workspace_id === id && again.selected.generation === fact.generation
    if (
      again.revision !== revision ||
      !rowAgain ||
      rowAgain.status !== "ready" ||
      !factAgain ||
      factAgain.status !== "ready" ||
      factAgain.inactive ||
      factAgain.generation !== fact.generation ||
      factAgain.grant_generation !== fact.grant_generation ||
      (context.role === "client" && (!factAgain.granted || !selectedAgain))
    )
      return refuse("changed", "The project changed while it was inspected. List the projects again.")
    // The holds, then the final guard LAST. Nothing is read from disk after this point.
    this.holds()
    this.guard(context)
    return {
      workspace_id: id,
      name: row.name,
      generation: fact.generation,
      root_status: row.status,
      selected: isSelected,
      owner: { slot: "passive", active: false },
      registry_revision: revision,
      view,
      stored,
    }
  }
}

export type { ProjectAction }
export { RESERVED_PROJECT_ACTIONS }
