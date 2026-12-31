/**
 * Runtime-enforced tool permissions. The tool executor asks this manager before
 * every call. A call without an allowing rule or grant becomes a structured
 * request that waits for an operator decision. No agent tool can reach
 * decide(), revoke() or the rule set: only the operator interface can.
 */
import { createHash, randomBytes } from "node:crypto"
import { appendFileSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { documentRevision, ensurePrivateDirectory, writePrivateFile } from "../core/atomic-file.js"
import { cleanDisplayLine, cleanDisplayText, showFormatting } from "../core/display.js"
import { DISPLACED_MESSAGE, OwnershipError, type WriteGuard } from "./ownership.js"
import { containsRedaction, type Redactor } from "./redaction.js"
import type { ExecutionMode, PermissionProfile } from "./settings.js"
import type { ToolCategory, ToolDescriptor } from "./tools.js"
import { fileRestriction, fileScopeIssue } from "./workspace-policy.js"
import { permissionReviewInput, runtimePermissionReview } from "./permission-review.js"
import {
  encodePermissionStore,
  readPermissionStore,
  MAX_PERMISSION_RECORDS,
  PERMISSION_STORE_LIMIT,
  PermissionStoreError,
  visibleTarget,
  type StoredPermissions,
} from "./permission-store.js"

export type Effect = "allow" | "ask" | "deny"

/** A rule rejected before it has been added to the active or saved policy. */
export class PermissionRefusal extends Error {}

type SaveFailure = "refused" | "active_only" | "session_revoked"

/** A definite outcome of a failed permission write, independent of the OS error. */
export class PermissionSaveError extends Error {
  constructor(
    readonly outcome: SaveFailure,
    readonly policyId?: string,
  ) {
    super(
      outcome === "refused"
        ? "Permission change not applied. Check the project storage and permission audit, then review again."
        : outcome === "active_only"
          ? "The restriction is active here but has not been saved. Access may return after restart. Review and save the active policy."
          : "The session grant was withdrawn. Its record could not be saved. Check the permission audit.",
    )
  }
}

export interface PolicyRule {
  id: string
  /** Agent id, or "*" for every agent. */
  agent: string
  /** Tool name, or "*" for every tool. */
  tool: string
  /** Scope pattern: "*", an exact value, or a prefix ending in "*". */
  scope: string
  effect: Effect
  created_at: number
  note?: string
  /**
   * Where an ALLOW came from. "operator": written by the operator as policy, valid everywhere. "decision": created from
   * an approval, valid only for the destination (provider target and project) it was approved for. An allow with no
   * origin is from before this was recorded: its origin is uncertain, so it is not honoured until it is made again.
   */
  origin?: "operator" | "decision"
  /** The binding generation of the authorized context a decision's allow was approved under. */
  binding?: string
}

export interface Grant {
  id: string
  agent_id: string
  tool: string
  /** Scope pattern; "*" for any scope. */
  scope: string
  kind: "session" | "scope"
  created_at: number
  expires_at: number | null
  request_id: string
  /** The binding generation it was approved under: a grant is honoured only for that authorized context. */
  binding?: string
}

export type DecisionKind = "once" | "session" | "scope" | "persistent" | "deny"

export type RequestStatus = "pending" | "approved" | "denied" | "expired" | "cancelled"

export interface PermissionRequest {
  id: string
  agent_id: string
  agent_name: string
  tool: string
  category: ToolCategory
  operation: string
  resources: string[]
  scope: string
  summary: string
  /** Redacted, truncated JSON of the arguments. */
  arguments: string
  /** Operator surfaces must not mistake a bounded preview for a complete operation. */
  incomplete?: true
  /** A larger file operation has a separate live review. Never persist the body or its review ID. */
  review_required?: true
  /** The observed effect of the actual workspace tool, independent of the agent explanation. */
  file_change?: "create" | "replace" | "edit"
  file_changed?: true
  /** The agent's own explanation, when it gave one. Untrusted. */
  reason: string
  reason_shortened?: true
  consequences: string
  created_at: number
  expires_at: number
  /** The binding generation in force when it was asked; a decision binds any standing allow to it. */
  binding?: string
  status: RequestStatus
  decision?: {
    kind: DecisionKind
    at: number
    scope?: string
    expires_at?: number | null
    by: "operator" | "runtime"
    note?: string
  }
}

export interface Decision {
  allowed: boolean
  kind: DecisionKind | "expired" | "cancelled"
}

export type CheckResult = { effect: "allow" | "deny"; via: string } | { effect: "ask"; via: string; askScope?: string }

const appliesTo = (rule: PolicyRule, agentId: string, tool: string) =>
  (rule.agent === "*" || rule.agent === agentId) && (rule.tool === "*" || rule.tool === tool)

export interface AuditEntry {
  at: number
  type:
    "requested" | "expired" | "cancelled" | "executed" | "refused" | ChangeAction | "change_requested" | "change_failed"
  change_id?: string
  action?: ChangeAction
  outcome?: SaveFailure
  policy_id?: string
  active_only?: PolicyRule[]
  stored_only?: PolicyRule[]
  agent_id?: string
  tool?: string
  scope?: string
  request_id?: string
  expires_at?: number | null
  detail?: string
}

type ChangeAction = "decided" | "revoked" | "rule_added" | "policy_saved"
type AuditChange = Omit<AuditEntry, "at" | "type"> & { type: ChangeAction }

const PROFILE_DEFAULTS: Record<PermissionProfile, Record<ToolCategory, Effect>> = {
  read_only: { read: "allow", write: "deny", execute: "deny", mcp: "deny", communicate: "allow", orchestrate: "allow" },
  standard: { read: "allow", write: "ask", execute: "ask", mcp: "ask", communicate: "allow", orchestrate: "allow" },
  trusted: { read: "allow", write: "allow", execute: "ask", mcp: "ask", communicate: "allow", orchestrate: "allow" },
  supervised: { read: "ask", write: "ask", execute: "ask", mcp: "ask", communicate: "allow", orchestrate: "ask" },
}

const CONSEQUENCES: Record<ToolCategory, string> = {
  read: "Reads files in the agent's workspace. Nothing is changed.",
  write: "Creates or changes files in the agent's workspace. Changes are not undone automatically.",
  execute:
    "Runs a program with your account's access to this computer. It can change or delete files and reach the network.",
  mcp: "Calls a tool on a configured MCP server, which may act outside OpenComms.",
  communicate: "Sends a message to another agent.",
  orchestrate: "Changes the agent network or task plan.",
}

const SHELL_META = /[;&|`<>\r\n]|\$\(/

/** Match a scope pattern. A wildcard grant for a command never covers a
 * command that chains or redirects past the approved prefix. Deny rules match
 * broadly (`broad`), so chaining cannot slip a command past a standing deny. */
export function scopeMatches(pattern: string, value: string, category: ToolCategory, broad = false): boolean {
  if (category === "read" || category === "write") {
    if (broad) return fileRestriction(pattern, value, true)
    if (fileScopeIssue("*", pattern)) return false
  }
  if (broad)
    return pattern === "*" || (pattern.endsWith("*") ? value.includes(pattern.slice(0, -1)) : value.includes(pattern))
  if (pattern === "*") return category !== "execute" || !SHELL_META.test(value)
  if (pattern.endsWith("*")) {
    const prefix = pattern.slice(0, -1)
    if (!value.startsWith(prefix)) return false
    if (category === "execute" && SHELL_META.test(value)) return false
    return true
  }
  return value === pattern
}

export function newId(prefix: string): string {
  return prefix + "_" + randomBytes(10).toString("hex")
}

const SECRETISH = /("?(?:password|token|api[_-]?key|secret|authorization)"?\s*[:=]\s*)("[^"]*"|[^\s,}]+)/gi
const SENSITIVE_FIELD =
  /^(?:pass(?:word|phrase)|token|api[_-]?key|secret|authorization|proxy-authorization|cookie|set-cookie|private[_-]?key|access[_-]?key)$/i

/** Check complete strings before clipping, JSON escaping or separating lines.
 * Keep controls intact for the reviewer to reject, never silently normalize a target. */
function permissionText(value: string): string {
  const checked = cleanDisplayText(value, true)
  return checked !== value && checked.includes("[REDACTED]") ? "[REDACTED]" : value
}

export function previewArguments(args: Record<string, unknown>, secrets: readonly string[] = []): string {
  return argumentPreview(args, secrets).text
}

const OMITTED_FILE_ARGUMENTS = "[File arguments omitted from history]"

/** The operator feed and read-only transcript use the same omission as the
 * permission record. Never change the provider's original conversation. */
export function operatorToolArguments(tool: string, projected: string, limit: number): string {
  if ((tool === "write_file" || tool === "edit_file") && projected.length > 2000) return OMITTED_FILE_ARGUMENTS
  return permissionText(projected).slice(0, limit)
}

function argumentPreview(args: Record<string, unknown>, secrets: readonly string[], complete = false) {
  let shortened = false
  let text = JSON.stringify(args, (key, v: unknown) => {
    if (SENSITIVE_FIELD.test(key)) return "[REDACTED]"
    if (typeof v !== "string") return v
    let safe = permissionText(v)
    for (const secret of secrets) if (secret && secret.length >= 4) safe = safe.split(secret).join("[REDACTED]")
    if (complete || safe.length <= 2000) return safe
    shortened = true
    return safe.slice(0, 2000) + "…"
  })
  for (const secret of secrets) if (secret && secret.length >= 4) text = text.split(secret).join("[REDACTED]")
  text = text.replace(SECRETISH, "$1[REDACTED]")
  if (complete) return { text, shortened: false }
  return { text: text.length > 4000 ? text.slice(0, 4000) + "…" : text, shortened: shortened || text.length > 4000 }
}

const MAX_FILE_REVIEW_BYTES = 96 * 1024
const MAX_PENDING_REVIEW_BYTES = 4 * 1024 * 1024

/** Private file reviews can show specific source constructs that resemble
 * credentials. Escape only punctuation in the reversible JSON representation.
 * Keep history, commands, peer content and the actual file bytes unchanged. */
function evidenceText(args: Record<string, unknown>, raw: string, secrets: readonly string[]): string | undefined {
  if (Buffer.byteLength(raw) > MAX_FILE_REVIEW_BYTES || JSON.stringify(args) !== raw) return
  if (argumentPreview(args, secrets, true).text === raw) return raw
  if (typeof args.path !== "string" || /[\ue000-\ue003]/.test(raw)) return
  const markdown = /\.(?:md|markdown)$/i.test(args.path)
  if (!markdown && !/\.[cm]?[jt]sx?$/i.test(args.path)) return
  const values = Object.values(args)
  if (
    secrets.some(
      (s) => s.length >= 4 && (raw.includes(s) || values.some((v) => typeof v === "string" && v.includes(s))),
    )
  )
    return
  const typed = /\.[cm]?tsx?$/i.test(args.path)
  const projected = { ...args }
  const field = /(?:pass(?:word|phrase)|secret|token|api_?key|credential|access_?key|private_?key)$/i
  for (const key of ["content", "old_text", "new_text"]) {
    const source = args[key]
    if (typeof source !== "string") continue
    if (markdown) {
      // An ordinary heading can start with "Basic usage". A real Basic
      // token encodes a colon separator (RFC 7617 section 2). Leave possible
      // tokens, arbitrary prose and actual headers under the normal filter.
      projected[key] = source.replace(
        /^([ \t]{0,3}#{1,6} Basic) ([a-z]{3,32})(?= |\r?$)/gm,
        (line, prefix: string, word: string) =>
          Buffer.from(word, "base64").includes(0x3a) ? line : prefix + "\ue002" + word,
      )
      continue
    }
    // A credential-like value followed by a matching field is ambiguous.
    // Only allow a short alphabetic receiver on its own property line.
    let visible = source
      .replace(/^([ \t]*\/)\/(@ts-(?:check|nocheck)[ \t]*\r?$)/gm, "$1\ue003$2")
      .replace(
        /^[ \t]*([A-Za-z_$][\w$]*)[ \t]*:(?=[ \t]*[A-Za-z]{1,32}\.\1[ \t]*,?[ \t]*\r?$)/gm,
        (match, name: string) => (field.test(name) ? match.slice(0, -1) + "\ue000" : match),
      )
    if (typed) {
      // Primitive type annotations, never quoted keys, defaults or values.
      visible = visible.replace(
        /(^[ \t]*|[({,;][ \t]*)([A-Za-z_$][\w$]*)[ \t]*:(?=[ \t]*(?:string|boolean|number|unknown)(?:[ \t]*\|[ \t]*(?:null|undefined))*[ \t]*(?:[,;)}]|\r?$)(?!\s*=))/gm,
        (match, _lead, name: string) => (field.test(name) ? match.slice(0, -1) + "\ue000" : match),
      )
    }
    // Only an empty Symbol, an indexed argument or a no-argument getter.
    // Literal arguments and compound expressions remain subject to normal filtering.
    projected[key] = visible.replace(
      /^[ \t]*(?:const|let|var)[ \t]+([A-Za-z_$][\w$]*)[ \t]*=(?=[ \t]*(?:Symbol\(\)|(?:argv|tokens|rest|args)\[i\]!?|(?:read|load|get)([A-Z][\w$]*)\(\))(?:[ \t]*;)?[ \t]*\r?$)/gm,
      (match, name: string, getter?: string) =>
        field.test(name) && (!getter || getter.toLowerCase() === name.toLowerCase())
          ? match.slice(0, -1) + "\ue001"
          : match,
    )
  }
  const checked = argumentPreview(projected, secrets, true).text
  if (checked !== JSON.stringify(projected)) return
  const encoded = checked
    .replaceAll("\ue000", "\\u003a")
    .replaceAll("\ue001", "\\u003d")
    .replaceAll("\ue002", "\\u0020")
    .replaceAll("\ue003", "\\u002f")
  if (JSON.stringify(JSON.parse(encoded)) === raw) return encoded
}

interface FileReview {
  text: string
  bytes: number
  id: string
  nonce: string
}

export interface PermissionEvents {
  onRequest?(request: PermissionRequest): void
  onDecision?(request: PermissionRequest): void
  onRecordFailure?(): void
  onChange?(): void
}

export interface AgentPermissionView {
  id: string
  name: string
  profile: PermissionProfile
  execution_mode: ExecutionMode
  /** The binding generation of the agent's authorized context. Standing allows apply only while it matches. */
  binding?: string
}

export class PermissionManager {
  private rules: PolicyRule[] = []
  // Rules are immutable. Only the active list changes on a failed restriction.
  private savedRules: PolicyRule[] = this.rules
  private fileRevision: string | null | undefined = null
  private auditIssue = false
  private grants: Grant[] = []
  private readonly pending = new Map<
    string,
    {
      request: PermissionRequest
      resolve: (d: Decision) => void
      timer: NodeJS.Timeout
      /**
       * The operation's exact scope, in memory only. The request shows (and the history stores) its projection, which
       * stands for every value; authorization always uses this exact one. `protected` is true when the two differ.
       */
      exact: { scope: string; protected: boolean }
      review?: FileReview
      unchanged?: () => boolean
    }
  >()
  private history: PermissionRequest[] = []
  private recordingIssue = false
  private readonly file: string
  private readonly auditFile: string

  constructor(
    private readonly dir: string,
    private readonly events: PermissionEvents = {},
    private readonly requestTtlMs = 30 * 60_000,
    private readonly now: () => number = Date.now,
    /** When given, every authoritative write waits for proof of ownership. Unbound stores write freely. */
    private readonly guard?: WriteGuard,
    /** Why an agent's request may not be decided now (a stop is in force), or null. "*" asks about any stop. */
    private readonly stopGuard?: (agentId: string) => string | null,
    /** Whether the agent still has this tool right now. A decision for a tool it lost cannot grant anything. */
    private readonly toolGuard?: (agentId: string, tool: string) => boolean,
    /** Projects known credential values out of everything a request shows, stores or audits. */
    private readonly redactor?: Redactor,
    /**
     * Strict: a standing allow (a grant, or a persistent allow made from an approval) applies only to an agent whose view
     * carries a valid binding generation, and only to the one it was approved under. Without it nothing standing is
     * honoured and nothing standing is created. A runtime always is strict; the plain manager keeps its older behaviour.
     */
    private readonly strict = false,
  ) {
    this.file = join(dir, "permissions.json")
    this.auditFile = join(dir, "permission-audit.jsonl")
    this.load()
  }

  private load(): void {
    try {
      this.fileRevision = documentRevision(this.file, PERMISSION_STORE_LIMIT, true)
      if (this.fileRevision === null) return
      const doc = readPermissionStore(readFileSync(this.file))
      if (!this.storageCurrent()) throw new PermissionStoreError()
      this.rules = this.savedRules = doc.rules
      this.history = doc.history
      // A request that was pending when the runtime stopped can never resume its turn.
      const waiting = this.history.filter((request) => request.status === "pending")
      this.history = this.history.filter((request) => request.status !== "pending")
      // Older stores kept request order. Decision timestamps are the best
      // available ordering for those rows only. Never re-sort a newer store.
      if (doc.history_order !== "completion")
        this.history.sort((a, b) => (a.decision?.at ?? a.created_at) - (b.decision?.at ?? b.created_at))
      for (const request of waiting) {
        request.status = "cancelled"
        request.decision = { kind: "deny", at: this.now(), by: "runtime", note: "The runtime restarted." }
        this.history.push(request)
      }
    } catch {
      throw new PermissionStoreError()
    }
  }

  /** An operator may have restored another policy while we still own the
   * runtime lease. Never overwrite that file or act on a superseded allow. */
  private storageCurrent(): boolean {
    try {
      return documentRevision(this.file, PERMISSION_STORE_LIMIT, true) === this.fileRevision
    } catch {
      return false
    }
  }

  private guarded<T>(write: () => T): T {
    return this.guard ? this.guard.fenced(write) : write()
  }

  private unsavedPolicy() {
    if (this.savedRules === this.rules) return undefined
    const active = new Set(this.rules.map((r) => r.id))
    const saved = new Set(this.savedRules.map((r) => r.id))
    return {
      active_only: this.rules.filter((r) => !saved.has(r.id)),
      stored_only: this.savedRules.filter((r) => !active.has(r.id)),
    }
  }

  private save({
    decided = [],
    rules = this.rules,
    changes = [],
    onFailure = "refused",
  }: {
    decided?: PermissionRequest[]
    rules?: PolicyRule[]
    changes?: AuditChange[]
    onFailure?: SaveFailure
  } = {}): void {
    // Order decisions by completion, even if the clock moves backwards. Keep
    // outstanding requests until they finish, including across a crash.
    const completed = new Set(decided)
    let history = decided.length ? [...this.history.filter((item) => !completed.has(item)), ...decided] : this.history
    if (history.length > MAX_PERMISSION_RECORDS) {
      let over = history.length - MAX_PERMISSION_RECORDS
      history = history.filter((item) => {
        if (!over || item.status === "pending" || completed.has(item)) return true
        over--
        return false
      })
      if (over) throw new Error("Too many pending permission requests. Resolve the waiting requests first.")
    }
    const doc: StoredPermissions = { schema_version: 1, rules, history_order: "completion", history }
    // Every normal permission write also checkpoints any earlier restrictions.
    // Record exactly what is being recovered, even if the first audit failed.
    const pending = this.unsavedPolicy()
    if (pending) {
      pending.active_only = pending.active_only.filter((rule) => rules.includes(rule))
      if (pending.active_only.length || pending.stored_only.length)
        changes = [{ type: "policy_saved", ...pending }, ...changes]
    }
    const entries = changes.map(({ type, ...fields }) => ({ action: type, change_id: newId("change"), ...fields }))
    let attempted = 0
    try {
      for (const row of entries) {
        this.audit({ ...row, type: "change_requested" })
        attempted++
      }
      this.guarded(() => {
        ensurePrivateDirectory(this.dir)
        const payload = encodePermissionStore(doc)
        if (!this.storageCurrent()) throw new PermissionStoreError()
        writePrivateFile(this.file, payload)
        // Already published. An unavailable observation blocks further
        // operations, but must not turn this decision into a refusal.
        try {
          this.fileRevision = documentRevision(this.file, PERMISSION_STORE_LIMIT, true) ?? undefined
        } catch {
          this.fileRevision = undefined
        }
      })
    } catch (error) {
      if (attempted !== entries.length) this.auditIssue = true
      for (const row of entries.slice(0, attempted))
        this.auditResult({
          ...row,
          type: "change_failed",
          outcome: row.action === "policy_saved" ? "active_only" : onFailure,
        })
      throw error
    }
    this.savedRules = this.rules = rules
    this.history = history
    for (const { action, ...row } of entries) this.auditResult({ ...row, type: action })
  }

  // Observers run only after the authoritative change is complete. Failure
  // to notify is not a reason to undo a committed decision or report refusal.
  private changed(): void {
    if (this.auditIssue) this.incompleteRecord()
    try {
      this.events.onChange?.()
    } catch {
      this.incompleteRecord()
    }
  }

  private audit(entry: Omit<AuditEntry, "at">): void {
    const safe = this.redactor ? this.redactor.deep(entry) : entry
    this.guarded(() => {
      ensurePrivateDirectory(this.dir)
      const line = JSON.stringify({ at: this.now(), ...safe }) + "\n"
      documentRevision(this.auditFile, 64 * 1024 * 1024 - Buffer.byteLength(line), true)
      appendFileSync(this.auditFile, line, { mode: 0o600, flush: true })
    })
  }

  private auditResult(entry: Omit<AuditEntry, "at">): void {
    try {
      this.audit(entry)
    } catch {
      // Notify only after we have either rolled back or settled the worker.
      this.auditIssue = true
    }
  }

  private refuseLostOwner(error: unknown): void {
    // Only a live owner can claim to have an active restriction. A busy
    // short-lived mutex still leaves authority with this runtime.
    if (error instanceof OwnershipError && error.kind !== "contended")
      throw new PermissionRefusal(
        error.kind === "removed" ? "The runtime directory was removed. Reload the project." : DISPLACED_MESSAGE,
      )
  }

  /**
   * The runtime lost the project to another process. Every waiting request ends
   * as refused, in memory only: nothing is written and no decision is recorded.
   */
  abandon(note: string): void {
    for (const [id, entry] of [...this.pending]) {
      clearTimeout(entry.timer)
      this.pending.delete(id)
      entry.request.status = "cancelled"
      entry.request.decision = { kind: "deny", at: this.now(), by: "runtime", note: note.slice(0, 200) }
      entry.resolve({ allowed: false, kind: "cancelled" })
    }
  }

  private expireGrants(): void {
    const now = this.now()
    this.grants = this.grants.filter((g) => g.expires_at === null || g.expires_at > now)
  }

  /** A denial can be established before inspecting a target. Absence of a
   * denial grants nothing. The full check still uses the canonical descriptor. */
  denial(agentId: string, tool: string, category: ToolCategory, scope: string): string | null {
    if (!this.storageCurrent()) return "permission records changed or unavailable, reload the runtime"
    const deny = this.rules.find(
      (rule) =>
        rule.effect === "deny" && appliesTo(rule, agentId, tool) && scopeMatches(rule.scope, scope, category, true),
    )
    return deny ? `rule ${deny.id}` : null
  }

  /** Decide whether a call may run now. Order: operator deny rules, grants,
   * operator rules, then the agent's profile. */
  check(agent: AgentPermissionView, tool: string, category: ToolCategory, descriptor: ToolDescriptor): CheckResult {
    const refusal = this.denial(agent.id, tool, category, descriptor.scope)
    if (refusal) return { effect: "deny", via: refusal }
    this.expireGrants()
    const applies = (r: PolicyRule) => appliesTo(r, agent.id, tool)
    const ruleMatches = (r: PolicyRule) =>
      applies(r) &&
      !(category === "execute" && r.effect === "allow" && r.scope === "*") &&
      (r.effect === "ask" && (category === "read" || category === "write")
        ? fileRestriction(r.scope, descriptor.scope, false)
        : scopeMatches(r.scope, descriptor.scope, category, r.effect === "deny"))
    // Git can include deleted, staged or renamed files which do not exist on
    // disk. A broad summary cannot be filtered by walking the working tree.
    if (tool === "git_status" || (tool === "git_diff" && !descriptor.singleFile)) {
      const restriction = this.rules.find(
        (r) => applies(r) && (r.effect === "deny" || (r.effect === "ask" && !ruleMatches(r))),
      )
      if (restriction) return { effect: "deny", via: "restricted Git summary, use git_diff for a permitted file" }
    }
    // A standing allow made from an approval applies to the destination it was approved for and no other. An allow whose
    // origin was never recorded is uncertain and is not honoured; operator policy and every deny or ask still are.
    const bound = !this.strict || (typeof agent.binding === "string" && /^[0-9a-f]{32}$/.test(agent.binding))
    const standing = (r: PolicyRule) =>
      r.effect !== "allow" ||
      r.origin === "operator" ||
      (bound && r.origin === "decision" && r.binding === agent.binding) ||
      (!this.strict && r.origin === undefined && agent.binding === undefined)
    const grant = this.grants.find(
      (g) =>
        bound &&
        g.agent_id === agent.id &&
        g.tool === tool &&
        g.binding === agent.binding &&
        scopeMatches(g.scope, descriptor.scope, category),
    )
    if (grant) return { effect: "allow", via: `grant ${grant.id}` }
    const rule = this.rules.find((r) => r.effect !== "deny" && standing(r) && ruleMatches(r))
    if (rule) {
      const via = `rule ${rule.id}`
      return rule.effect === "ask" ? { effect: "ask", via, askScope: rule.scope } : { effect: rule.effect, via }
    }
    const profile = agent.execution_mode === "supervised" ? "supervised" : agent.profile
    const effect = PROFILE_DEFAULTS[profile][category]
    return { effect, via: `profile ${profile}` }
  }

  /** A directory operation cannot approve a separate, narrower request. Check
   * each entry before reading it. The outer authorization still governs the
   * traversal itself, including supervised profiles. */
  includesChild(agent: AgentPermissionView, tool: string, parent: string, child: string): boolean {
    const result = this.check(agent, tool, "read", { operation: tool, scope: child, resources: [child], summary: "" })
    if (result.effect !== "ask") return result.effect === "allow"
    // A profile question is satisfied by the outer approval. For an explicit
    // Ask, an earlier broad question must not mask a second file-specific one.
    if (result.askScope === undefined) return true
    return !this.rules.some(
      (rule) =>
        rule.effect === "ask" &&
        appliesTo(rule, agent.id, tool) &&
        fileRestriction(rule.scope, child, false) &&
        !fileRestriction(rule.scope, parent, false),
    )
  }

  /** Standing allows tied to an agent (counts, for a review): session and scope grants, and allows made from decisions. */
  allowCounts(agentId: string): { grants: number; persistent: number } {
    this.expireGrants()
    return {
      grants: this.grants.filter((g) => g.agent_id === agentId).length,
      persistent: this.rules.filter(
        (r) => r.effect === "allow" && r.origin === "decision" && (r.agent === agentId || r.agent === "*"),
      ).length,
    }
  }

  /** Create a request and wait for its decision. Resolves on decide, expiry or cancellation. */
  request(
    agent: AgentPermissionView,
    tool: string,
    category: ToolCategory,
    descriptor: ToolDescriptor,
    args: Record<string, unknown>,
    reason: string,
    secrets: readonly string[] = [],
    unchanged?: () => boolean,
  ): { request: PermissionRequest; decision: Promise<Decision> } {
    if (this.pending.size >= MAX_PERMISSION_RECORDS)
      throw new Error("Too many pending permission requests. Resolve the waiting requests first.")
    const now = this.now()
    // What the operator sees and what is stored is the projection. The exact scope is kept apart, in memory.
    const view = (text: string) => permissionText(this.redactor ? this.redactor.text(text) : text)
    // Every public field is projected BEFORE it is cut to length, so a value that straddles a cut cannot leave a
    // recognisable part behind.
    // The exact scope is kept whole: it is never cut, so authorization compares the real operation, not a prefix.
    const exactScope = descriptor.scope
    const visibleScope = view(exactScope)
    const isProtected = visibleScope !== exactScope
    const explanation = view(reason)
    const safeArgs = this.redactor ? this.redactor.content(args) : args
    const preview = argumentPreview(safeArgs, secrets)
    const file = category === "write" && (tool === "write_file" || tool === "edit_file")
    const raw = file ? JSON.stringify(args) : ""
    const serialized = file ? evidenceText(safeArgs, raw, secrets) : undefined
    const large =
      file &&
      (preview.shortened ||
        (serialized !== undefined && serialized !== raw) ||
        raw.length > 4000 ||
        Object.values(args).some((v) => typeof v === "string" && v.length > 2000))
    const bytes = large && serialized ? Buffer.byteLength(serialized) : 0
    const request: PermissionRequest = {
      id: newId("perm"),
      agent_id: agent.id,
      agent_name: view(agent.name),
      tool,
      category,
      operation: view(descriptor.operation),
      resources: descriptor.resources.slice(0, 20).map(view),
      scope: visibleScope.slice(0, 2000),
      summary: view(descriptor.summary).slice(0, 500),
      arguments: large ? OMITTED_FILE_ARGUMENTS : preview.text,
      ...(descriptor.fileTarget ? { file_change: descriptor.fileTarget.change } : {}),
      ...(large || preview.shortened || exactScope.length > 2000 || descriptor.resources.length > 20
        ? { incomplete: true as const }
        : {}),
      reason: explanation.slice(0, 1000),
      ...(explanation.length > 1000 ? { reason_shortened: true as const } : {}),
      consequences: CONSEQUENCES[category],
      created_at: now,
      expires_at: now + this.requestTtlMs,
      ...(agent.binding !== undefined ? { binding: agent.binding } : {}),
      status: "pending",
    }
    // Only retain complete, unmodified evidence, and only for the duration
    // of the wait. A regular state poll, audit or event never carries it.
    let review: FileReview | undefined
    if (
      large &&
      serialized &&
      !isProtected &&
      exactScope.length <= 2000 &&
      descriptor.resources.length <= 20 &&
      typeof args.path === "string" &&
      !!args.path &&
      (tool === "write_file"
        ? typeof args.content === "string"
        : typeof args.old_text === "string" && typeof args.new_text === "string") &&
      bytes <= MAX_FILE_REVIEW_BYTES &&
      [...this.pending.values()].reduce((n, e) => n + (e.review?.bytes ?? 0), bytes) <= MAX_PENDING_REVIEW_BYTES &&
      !runtimePermissionReview(
        { ...request, incomplete: undefined, review_required: true, arguments: serialized },
        cleanDisplayLine,
        showFormatting,
        containsRedaction,
      ).issue
    ) {
      const nonce = randomBytes(16).toString("hex")
      const input = permissionReviewInput(request, nonce, serialized)
      const id = "review_" + createHash("sha256").update(input).digest("hex").slice(0, 20)
      review = { text: serialized, bytes, id, nonce }
      request.review_required = true
    }
    this.history.push(request)
    try {
      this.audit({ type: "requested", agent_id: agent.id, tool, scope: request.scope, request_id: request.id })
      this.save()
    } catch (error) {
      this.history.pop() // a refused write leaves no waiting request behind
      if (this.auditIssue) this.incompleteRecord()
      throw error
    }
    const decision = new Promise<Decision>((resolve) => {
      const timer = setTimeout(() => this.finish([request.id], "expired"), this.requestTtlMs)
      timer.unref?.()
      this.pending.set(request.id, {
        request,
        resolve,
        timer,
        exact: { scope: exactScope, protected: isProtected },
        ...(review ? { review } : {}),
        ...(unchanged ? { unchanged } : {}),
      })
    })
    try {
      this.events.onRequest?.(request)
    } catch {
      this.finish([request.id], "cancelled", "The request could not be announced.")
      this.incompleteRecord()
    }
    if (this.pending.has(request.id)) this.changed()
    return { request, decision }
  }

  private incompleteRecord(): void {
    if (this.recordingIssue) return
    this.recordingIssue = true
    try {
      this.events.onRecordFailure?.()
    } catch {
      // A failed observer must not interrupt a stop or escape a timer.
    }
  }

  /** Deny the whole batch before I/O or callbacks. A synchronous observer
   * receiving the first decision cannot approve a later one in the group. */
  private finish(ids: string[], outcome: "expired" | "cancelled", note?: string): number {
    if (!ids.length) return 0
    const at = this.now()
    const done: PermissionRequest[] = []
    for (const id of ids) {
      const entry = this.pending.get(id)
      if (!entry) continue
      clearTimeout(entry.timer)
      this.pending.delete(id)
      entry.request.status = outcome
      entry.request.decision = { kind: "deny", at, by: "runtime", ...(note ? { note: note.slice(0, 200) } : {}) }
      entry.resolve({ allowed: false, kind: outcome })
      done.push(entry.request)
    }
    if (!done.length) return 0
    let displaced = false
    let failure = false
    const record = (write: () => void) => {
      if (displaced) return
      try {
        write()
      } catch (error) {
        failure = true
        if (error instanceof OwnershipError) {
          displaced = true
          this.abandon(DISPLACED_MESSAGE)
        }
      }
    }
    for (const request of done)
      record(() =>
        this.audit({
          type: outcome,
          agent_id: request.agent_id,
          tool: request.tool,
          request_id: request.id,
          detail: request.decision?.note,
        }),
      )
    // Even with a failed audit, save the cancelled history if we still own it.
    record(() => {
      this.save({ decided: done })
      this.changed()
    })
    for (const request of done) {
      try {
        this.events.onDecision?.(request)
      } catch {
        failure = true
      }
    }
    if (failure) this.incompleteRecord()
    return done.length
  }

  /** Cancel the waiting requests that match, for example those for a tool that was just taken away. */
  cancelWhere(matches: (request: PermissionRequest) => boolean, note: string): number {
    const ids = [...this.pending.values()].filter((entry) => matches(entry.request)).map((entry) => entry.request.id)
    return this.finish(ids, "cancelled", note)
  }

  /** Cancel every waiting request, for example on an emergency stop. Returns how many there were. */
  cancelAll(note: string): number {
    return this.finish([...this.pending.keys()], "cancelled", note)
  }

  /** Cancel every pending request of an agent, for example when it is stopped. */
  cancelFor(agentId: string, note: string): void {
    this.cancelWhere((request) => request.agent_id === agentId, note)
  }

  private currentFile(entry: { request: PermissionRequest; unchanged?: () => boolean; review?: FileReview }): boolean {
    if (entry.request.file_changed) return false
    if (!entry.unchanged) return true
    try {
      if (entry.unchanged()) return true
    } catch {
      // A disappeared, linked or inaccessible target is no longer current.
    }
    entry.request.file_changed = true
    entry.request.incomplete = true
    delete entry.review
    delete entry.request.review_required
    return false
  }

  /** Local operator only. Never reopen an expired, answered or restarted request. */
  review(id: string) {
    const entry = this.pending.get(id)
    if (!entry?.review || entry.request.status !== "pending" || this.now() >= entry.request.expires_at) return null
    if (!this.currentFile(entry)) return null
    this.refresh(entry)
    const { text, id: review_id, nonce: review_nonce } = entry.review
    // A credential may have been registered while the operator was reading.
    // Inspect the decoded values too, since a password may need JSON escaping.
    if (
      entry.exact.protected ||
      this.redactor?.holds(text) ||
      this.redactor?.deepHolds(JSON.parse(text)) ||
      runtimePermissionReview(
        { ...entry.request, incomplete: undefined, arguments: text },
        cleanDisplayLine,
        showFormatting,
        containsRedaction,
      ).issue
    ) {
      delete entry.review
      delete entry.request.review_required
      return null
    }
    return { request_id: id, review_id, review_nonce, arguments: text }
  }

  /**
   * Operator decision. An explicit `scope` can extend a scope or persistent
   * grant to a prefix. A default scope must be exact. Returns an error or null.
   * A second decision on the same request is refused, so two interfaces
   * cannot both decide it.
   */
  decide(
    id: string,
    kind: DecisionKind,
    options: { scope?: string; all_agents?: boolean; duration_ms?: number; note?: string; review_id?: string } = {},
  ): string | null {
    if (this.guard && !this.guard.owns()) {
      // A late approval from a superseded runtime must not run its tool or become a rule.
      this.abandon(DISPLACED_MESSAGE)
      return DISPLACED_MESSAGE
    }
    const entry = this.pending.get(id)
    if (!entry || entry.request.status !== "pending") {
      const known = this.history.find((r) => r.id === id)
      return known ? `This request was already ${known.status}.` : "No such permission request."
    }
    // A busy event loop can delay the expiry callback past the advertised deadline.
    if (this.now() >= entry.request.expires_at) {
      this.finish([id], "expired")
      return "This request expired."
    }
    const stopped = this.stopGuard?.(entry.request.agent_id)
    if (stopped) return `${stopped} The request cannot be approved or denied now.`
    // A decision for a tool the agent no longer has grants nothing, whatever its kind.
    if (kind !== "deny" && this.toolGuard && !this.toolGuard(entry.request.agent_id, entry.request.tool))
      return "The agent no longer has this tool, so the approval was not recorded and nothing was granted."
    // A standing grant cannot be minted over a deny rule that now covers this request.
    if (kind !== "once" && kind !== "deny") {
      const denied = this.rules.find(
        (r) =>
          r.effect === "deny" &&
          (r.agent === "*" || r.agent === entry.request.agent_id) &&
          (r.tool === "*" || r.tool === entry.request.tool) &&
          scopeMatches(r.scope, entry.exact.scope, entry.request.category, true),
      )
      if (denied) return `A deny rule (${denied.id}) now covers this request, so it cannot become a standing grant.`
    }
    if (!["once", "session", "scope", "persistent", "deny"].includes(kind)) return "Unknown decision."
    // A standing grant stores a scope or covers the tool. For an operation on a protected value that is either the
    // value itself (a secret in a file) or one placeholder standing for every protected value (two resources in one
    // grant), or a wildcard over the tool. None of that is acceptable, so only a single allow or a deny is possible.
    // Protection is judged now, not only when the request was made: a value registered while the request waited
    // protects it too, and what the request shows is projected from this moment on.
    this.refresh(entry)
    if (entry.exact.protected && kind !== "once" && kind !== "deny")
      return "This request involves a protected value, so it can only be allowed once or denied. A saved grant would have to store the value or one placeholder for every such value."
    // The exact scope is never cut; a standing grant for one too long to be stored whole is not supported.
    if (kind !== "once" && kind !== "deny" && entry.exact.scope.length > 2000)
      return "This operation's scope is too long to review. Deny it and ask for a shorter target."
    const request = entry.request
    if (kind !== "deny" && !this.currentFile(entry))
      return "The file changed or is no longer available. Deny the request and ask for a new review."
    if (kind !== "deny" && request.incomplete) {
      const full = this.review(id)
      if (!full || !options.review_id || full.review_id !== options.review_id)
        return "Review the complete pending request first. If the details are hidden or too large, deny it and request a smaller operation."
    } else if (options.review_id !== undefined) return "This decision does not accept a review ID."
    if (options.scope !== undefined && kind !== "scope" && kind !== "persistent")
      return "Only a scope or persistent decision accepts a scope."
    if (options.duration_ms !== undefined) {
      if (kind !== "scope" && kind !== "session") return "Only a session or scope grant accepts a duration."
      if (!Number.isSafeInteger(options.duration_ms) || options.duration_ms < 1 || options.duration_ms > 7 * 86400000)
        return "Use a whole number of milliseconds from 1 through 604800000."
    }
    const scope = kind === "session" && request.category !== "execute" ? "*" : (options.scope ?? request.scope)
    if (kind !== "once" && kind !== "deny") {
      if (!visibleTarget(request.scope, 2000) || !visibleTarget(scope, 2000))
        return "A saved scope must be fully visible, with no surrounding whitespace or hidden text. Allow once or deny."
      const issue = fileScopeIssue(request.tool, scope)
      if (issue) return issue
      if (
        options.scope === undefined &&
        request.scope.endsWith("*") &&
        (kind !== "session" || request.category === "execute")
      )
        return "The requested scope ends in a wildcard. Review an explicit pattern or decide only this call."
    }
    if (kind !== "once" && kind !== "deny" && this.redactor?.holds(scope))
      return "A saved scope cannot contain a protected value."
    if (
      (kind === "scope" || kind === "persistent") &&
      scope !== request.scope &&
      !scopeMatches(scope, request.scope, request.category)
    )
      return "The scope must cover the requested operation."
    if (request.category === "execute" && scope === "*" && kind !== "deny" && kind !== "once")
      return "A command grant needs a command or command prefix, not a wildcard."
    // The more specific refusals above (a protected value, an oversized or uncovered scope) keep precedence; this one
    // still comes before anything is decided, recorded or stored.
    // A standing approval belongs to one agent in one authorized context. A request made outside one (no valid binding)
    // can only be allowed once or denied: nothing standing is created that could never apply or could apply too widely.
    // An approval for every agent is not one approval of one context, so it is refused too: a policy for all agents is a
    // separate, explicitly reviewed operator rule.
    if (this.strict && kind !== "once" && kind !== "deny") {
      if (!(typeof entry.request.binding === "string" && /^[0-9a-f]{32}$/.test(entry.request.binding)))
        return "This request was not made inside an authorized context, so it can only be allowed once or denied. Nothing was saved."
      if (options.all_agents)
        return "A saved approval applies to this one agent and the context it was approved in, so it cannot be saved for all agents. Allow it for this agent, or add an explicit operator policy rule for all agents and review it separately."
    }
    const now = this.now()
    let grant: Grant | null = null
    let rule: PolicyRule | null = null
    if (kind === "session" || kind === "scope") {
      const duration = options.duration_ms
      grant = {
        id: newId("grant"),
        agent_id: request.agent_id,
        tool: request.tool,
        scope,
        kind,
        created_at: now,
        expires_at: duration ? now + duration : null,
        request_id: id,
        ...(request.binding !== undefined ? { binding: request.binding } : {}),
      }
    } else if (kind === "persistent") {
      rule = {
        id: newId("rule"),
        agent: options.all_agents ? "*" : request.agent_id,
        tool: request.tool,
        scope,
        effect: "allow",
        created_at: now,
        origin: "decision",
        ...(request.binding !== undefined ? { binding: request.binding } : {}),
        ...(options.note ? { note: options.note.slice(0, 200) } : {}),
      }
    }
    // Stage the rule separately. It only becomes visible after publication.
    const before = { status: request.status, decision: request.decision }
    request.status = kind === "deny" ? "denied" : "approved"
    const expiry = grant ? { expires_at: grant.expires_at } : {}
    request.decision = {
      kind,
      at: now,
      by: "operator",
      ...(kind !== "once" && kind !== "deny" ? { scope } : {}),
      ...expiry,
    }
    try {
      const changes: AuditChange[] = []
      if (rule)
        changes.push({
          type: "rule_added",
          agent_id: rule.agent,
          tool: rule.tool,
          scope: rule.scope,
          detail: "allow",
          request_id: id,
          policy_id: rule.id,
        })
      changes.push({
        type: "decided",
        agent_id: request.agent_id,
        tool: request.tool,
        request_id: id,
        ...(rule || grant ? { policy_id: (rule ?? grant)!.id } : {}),
        detail: kind,
        scope,
        ...expiry,
      })
      this.save({ decided: [request], rules: rule ? [...this.rules, rule] : this.rules, changes })
    } catch (error) {
      request.status = before.status
      if (before.decision) request.decision = before.decision
      else delete request.decision
      if (this.auditIssue) this.incompleteRecord()
      if (!(error instanceof OwnershipError)) throw new PermissionSaveError("refused")
      if (error.kind === "displaced") {
        this.abandon(DISPLACED_MESSAGE)
        return DISPLACED_MESSAGE
      }
      // The request stays pending, so the operator can decide again; it never resolves unrecorded.
      return "The decision could not be saved because another writer is busy. The request is still waiting. Try again."
    }
    if (grant) this.grants.push(grant)
    clearTimeout(entry.timer)
    this.pending.delete(id)
    entry.resolve({ allowed: kind !== "deny", kind })
    try {
      this.events.onDecision?.(request)
    } catch {
      this.incompleteRecord()
    }
    this.changed()
    return null
  }

  /**
   * Operator-defined rule, for example a standing deny. An allow rule that
   * could not be saved is withdrawn: a failed write confers no authority. A
   * deny or ask rule only narrows authority, so it stays in force in this process.
   */
  addRule(rule: Omit<PolicyRule, "id" | "created_at">): PolicyRule {
    if (!["allow", "ask", "deny"].includes(rule.effect)) throw new PermissionRefusal("Unknown effect.")
    if (![rule.agent, rule.tool, rule.scope, rule.note ?? ""].every((value) => !this.redactor?.holds(value)))
      throw new PermissionRefusal("A rule cannot contain a protected value.")
    if (
      !visibleTarget(rule.agent, 64) ||
      !visibleTarget(rule.tool, 120) ||
      !visibleTarget(rule.scope, 2000) ||
      (rule.note !== undefined && !visibleTarget(rule.note, 200))
    )
      throw new PermissionRefusal("Use explicit, visible rule fields without surrounding whitespace or hidden text.")
    const issue = fileScopeIssue(rule.tool, rule.scope)
    if (issue) throw new PermissionRefusal(issue)
    const stopped = rule.effect === "allow" ? this.stopGuard?.("*") : null
    if (stopped) throw new PermissionRefusal(`${stopped} A standing allow rule was not added.`)
    const full: PolicyRule = { ...rule, origin: rule.origin ?? "operator", id: newId("rule"), created_at: this.now() }
    const rules = [...this.rules, full]
    const onFailure = full.effect === "allow" ? "refused" : "active_only"
    try {
      this.save({
        rules,
        onFailure,
        changes: [
          {
            type: "rule_added",
            policy_id: full.id,
            agent_id: full.agent,
            tool: full.tool,
            scope: full.scope,
            detail: full.effect,
          },
        ],
      })
    } catch (error) {
      this.refuseLostOwner(error)
      if (onFailure === "active_only") this.rules = rules
      if (onFailure === "active_only" || this.auditIssue) this.changed()
      throw new PermissionSaveError(onFailure, onFailure === "active_only" ? full.id : undefined)
    }
    this.changed()
    return full
  }

  /**
   * Revoke a grant or rule by id. Returns false when nothing matched. Removing a
   * deny or ask rule widens authority, so it is undone if it cannot be saved. Removing
   * an allow rule or a grant narrows authority, so it stays removed in this process.
   */
  revoke(id: string): boolean {
    const rule = this.rules.find((r) => r.id === id)
    const grant = this.grants.find((g) => g.id === id)
    if (!rule && !grant) return false
    const rules = rule ? this.rules.filter((r) => r !== rule) : this.rules
    const onFailure = grant ? "session_revoked" : rule?.effect === "allow" ? "active_only" : "refused"
    const grants = this.grants.filter((g) => g.id !== id)
    try {
      this.save({
        rules,
        onFailure,
        changes: [
          {
            type: "revoked",
            detail: id,
            policy_id: id,
            agent_id: rule?.agent ?? grant?.agent_id,
            tool: rule?.tool ?? grant?.tool,
            scope: rule?.scope ?? grant?.scope,
          },
        ],
      })
    } catch (error) {
      this.refuseLostOwner(error)
      this.grants = grants
      if (onFailure === "active_only") this.rules = rules
      if (onFailure !== "refused" || this.auditIssue) this.changed()
      throw new PermissionSaveError(onFailure, id)
    }
    this.grants = grants
    this.changed()
    return true
  }

  /** Save only the current restrictive difference. Never replay an approval. */
  savePolicy(expected: string): void {
    if (expected !== this.policyRevision())
      throw new PermissionRefusal("Rules or grants changed. Refresh and review the policy again.")
    if (!this.unsavedPolicy()) throw new PermissionRefusal("There are no active restrictions waiting to be saved.")
    try {
      this.save()
    } catch (error) {
      this.refuseLostOwner(error)
      if (this.auditIssue) this.incompleteRecord()
      throw new PermissionSaveError("active_only")
    }
    this.changed()
  }

  /** Grants for an agent end when it is stopped or removed. */
  dropGrantsFor(agentId: string): void {
    this.grants = this.grants.filter((g) => g.agent_id !== agentId)
  }

  recordExecution(agentId: string, tool: string, scope: string, ok: boolean, via: string): void {
    this.audit({ type: ok ? "executed" : "refused", agent_id: agentId, tool, scope: scope.slice(0, 500), detail: via })
  }

  /** Project what a waiting request shows if a value became known after it was made. Authorization is unaffected. */
  private refresh(entry: { request: PermissionRequest; exact: { scope: string; protected: boolean } }): void {
    const redactor = this.redactor
    if (!redactor?.active) return
    if (!entry.exact.protected && redactor.holds(entry.exact.scope)) entry.exact.protected = true
    const request = entry.request
    for (const field of ["operation", "scope", "summary", "arguments", "reason"] as const)
      if (redactor.holds(request[field])) request[field] = redactor.text(request[field])
    if (request.resources.some((resource) => redactor.holds(resource)))
      request.resources = request.resources.map((resource) => redactor.text(resource))
  }

  pendingRequests(): PermissionRequest[] {
    for (const entry of this.pending.values()) this.refresh(entry)
    return [...this.pending.values()].map((e) => e.request)
  }

  /** A review covers both active policy and what will return after restart. */
  policyRevision(): string {
    this.expireGrants()
    return createHash("sha256")
      .update(JSON.stringify([this.rules, this.grants, this.unsavedPolicy() ?? null]))
      .digest("hex")
  }

  view() {
    const unsaved = this.unsavedPolicy()
    return {
      policy_revision: this.policyRevision(),
      ...(!this.storageCurrent() ? { storage_unverified: true as const } : {}),
      ...(unsaved ? { unsaved_policy: unsaved } : {}),
      pending: this.pendingRequests(),
      ...(this.recordingIssue ? { recording_issue: true as const } : {}),
      history_order: "completion" as const,
      history: this.history
        .filter((r) => r.status !== "pending")
        .slice(-200)
        .reverse(),
      grants: [...this.grants],
      rules: [...this.rules],
    }
  }

  auditTail(limit = 200): AuditEntry[] {
    if (documentRevision(this.auditFile, 64 * 1024 * 1024, true) === null) return []
    const lines = readFileSync(this.auditFile, "utf8").trimEnd().split("\n").slice(-limit)
    return lines.flatMap((line) => {
      try {
        return [JSON.parse(line) as AuditEntry]
      } catch {
        return []
      }
    })
  }
}
