/**
 * Who may look at which project through the protected service, per action and per project (OC21-A36 S1).
 *
 * This stage is PASSIVE. Two actions exist (a directory of authorized registrations and one authorized inspection) and nothing here
 * starts, wakes, leases, queues or writes anything. The names an operator would expect next are reserved now and refused, so a later
 * stage cannot be reached by a spelling that this stage happened to ignore.
 *
 * Authority comes only from the live connection the request arrived on (made by the listener after its recheck) plus the registry's
 * own current facts. It never comes from a path, a label, a role name sent by the peer, a selection alone or a capability. A client
 * needs the project_observe scope AND the workspace scope AND a current registration grant at the registration's current generation.
 * The operator is the shared registry identity, cannot lend it, and has no persisted selection, so an operator names its target.
 */
import { createHash } from "node:crypto"

/** The actions this stage performs. */
export const PROJECT_ACTIONS = ["list", "observe"] as const
export type ProjectAction = (typeof PROJECT_ACTIONS)[number]

/** Future actions. They are refused with a typed reason and nothing about them is evaluated. */
export const RESERVED_PROJECT_ACTIONS = ["activate", "detach", "task", "stop", "drain", "receipts", "resume"] as const

export const PROJECT_OPS = Object.freeze({
  list: "project.list",
  observe: "project.observe",
})

export const projectActionOf = (op: string): ProjectAction | "reserved" | "unsupported" => {
  if (!op.startsWith("project.")) return "unsupported"
  const name = op.slice("project.".length)
  if ((PROJECT_ACTIONS as readonly string[]).includes(name)) return name as ProjectAction
  if ((RESERVED_PROJECT_ACTIONS as readonly string[]).includes(name)) return "reserved"
  return "unsupported"
}

/** The part of a live connection the policy looks at. */
export interface Caller {
  readonly role: "operator" | "client"
  readonly scopes: readonly string[]
}

/** The scopes a client must hold for any project action. Both, together: neither alone shows a project. */
export const CLIENT_SCOPES = Object.freeze(["project_observe", "workspace"] as const)

/** Whether the connection may attempt the action at all. A refusal is a typed reason and never carries project facts. */
export function mayAttempt(caller: Caller): { ok: true } | { ok: false; reason: "scope" } {
  if (caller.role === "operator") return { ok: true }
  return CLIENT_SCOPES.every((scope) => caller.scopes.includes(scope)) ? { ok: true } : { ok: false, reason: "scope" }
}

/** What identifies one view of one registration to one live connection. Nothing in it is a privilege. */
export interface ViewParts {
  client_id: string
  /** The service incarnation and the live session: a view never survives a restart or a reconnect, even if the order repeats. */
  incarnation: string
  session: string
  /** The connection order: a newer connection of the same principal supersedes the older and ends its views. */
  order: number
  /** The registry revision the facts were read at. Any registry change (a selection, a grant, a withdrawal) ends the view. */
  revision: number
  workspace_id: string
  generation: number
  grant_generation: number | null
  selected: boolean
  root_status: string
  /** A random value that lives as long as the slot does: a released and re-created slot is a different view. */
  slot_epoch: string
}

const digest = (kind: string, parts: unknown): string =>
  createHash("sha256")
    .update(kind + "\n" + JSON.stringify(parts))
    .digest("hex")
    .slice(0, 32)

export const viewToken = (parts: ViewParts): string =>
  digest("view", [
    parts.client_id,
    parts.incarnation,
    parts.session,
    parts.order,
    parts.revision,
    parts.workspace_id,
    parts.generation,
    parts.grant_generation,
    parts.selected,
    parts.root_status,
    parts.slot_epoch,
  ])

/** Ties the pages of one directory to the principal, the connection and the revision it began at, so a page never mixes two worlds. */
export const pageToken = (parts: {
  client_id: string
  incarnation: string
  session: string
  order: number
  revision: number
}): string => digest("page", [parts.client_id, parts.incarnation, parts.session, parts.order, parts.revision])
