/** Schema 1 permission records. A malformed restriction must stop activation.
 * Never "repair" a damaged file by silently dropping a rule or changing order. */
import { cleanDisplayLine, showFormatting } from "../core/display.js"
import type { PermissionRequest, PolicyRule } from "./permissions.js"
import { containsRedaction } from "./redaction.js"

export const PERMISSION_STORE_LIMIT = 16 * 1024 * 1024
export const MAX_PERMISSION_RECORDS = 500
export class PermissionStoreError extends Error {
  constructor() {
    super(
      "The permission records could not be verified. Inspect .opencomms/runtime/permissions.json before continuing.",
    )
  }
}

export interface StoredPermissions {
  schema_version: 1
  history_order?: "completion"
  rules: PolicyRule[]
  history: PermissionRequest[]
}

export function visibleTarget(value: unknown, limit: number): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= limit &&
    value.trim() === value &&
    !containsRedaction(value) &&
    cleanDisplayLine(value) === value &&
    showFormatting(value) === value &&
    !/[\p{Cs}]/u.test(value)
  )
}

function invalid(): never {
  throw new Error("Invalid permission record.")
}

/** JSON.parse accepts repeated names and keeps the last value. Check names
 * before trusting the parsed object, including escaped spellings. Unlike the
 * config editor, keep no token offsets for potentially large histories. */
function checkNames(text: string): void {
  const keys: Set<string>[] = []
  let depth = 0
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (ch === "{" || ch === "[") {
      if (++depth > 6) invalid()
      if (ch === "{") keys.push(new Set())
    } else if (ch === "}" || ch === "]") {
      depth--
      if (ch === "}") keys.pop()
    } else if (ch === '"') {
      const start = i
      while (++i < text.length && text[i] !== '"') {
        if (text[i] === "\\") i++
      }
      let next = i + 1
      while (next < text.length && /\s/.test(text[next]!)) next++
      if (text[next] !== ":") continue
      const names = keys.at(-1)
      const name: string = JSON.parse(text.slice(start, i + 1))
      if (!names || names.has(name)) invalid()
      names.add(name)
    }
  }
}

type Row = Record<string, unknown>
function fields(value: unknown, keys: ReadonlySet<string>): value is Row {
  return !!value && typeof value === "object" && !Array.isArray(value) && Object.keys(value).every((k) => keys.has(k))
}
const documentKeys = new Set(["schema_version", "history_order", "rules", "history"])
const ruleKeys = new Set(["id", "agent", "tool", "scope", "effect", "created_at", "note", "origin", "binding"])
const decisionKeys = new Set(["kind", "at", "scope", "expires_at", "by", "note"])
const requestKeys = new Set([
  "id",
  "agent_id",
  "agent_name",
  "tool",
  "category",
  "operation",
  "resources",
  "scope",
  "summary",
  "arguments",
  "incomplete",
  "review_required",
  "file_change",
  "file_changed",
  "reason",
  "reason_shortened",
  "consequences",
  "created_at",
  "expires_at",
  "binding",
  "status",
  "decision",
])
const categories = new Set<unknown>(["read", "write", "execute", "communicate", "mcp", "orchestrate"])
const timestamp = (value: unknown) => typeof value === "number" && Number.isSafeInteger(value) && value >= 0
const optionalText = (value: unknown) => value === undefined || typeof value === "string"
const binding = (value: unknown) => value === undefined || (typeof value === "string" && /^[0-9a-f]{32}$/.test(value))
const uniqueId = (value: unknown, prefix: string, seen: Set<string>) => {
  if (typeof value !== "string" || !value.startsWith(prefix) || !/^[a-zA-Z0-9_-]{6,64}$/.test(value) || seen.has(value))
    return false
  seen.add(value)
  return true
}

function validRule(r: unknown, seen: Set<string>): r is PolicyRule {
  return (
    fields(r, ruleKeys) &&
    uniqueId(r.id, "rule_", seen) &&
    visibleTarget(r.agent, 64) &&
    visibleTarget(r.tool, 120) &&
    visibleTarget(r.scope, 2000) &&
    (r.effect === "allow" || r.effect === "ask" || r.effect === "deny") &&
    timestamp(r.created_at) &&
    optionalText(r.note) &&
    (r.origin === undefined || r.origin === "decision" || r.origin === "operator") &&
    binding(r.binding) &&
    (r.binding === undefined || (r.origin === "decision" && r.effect === "allow" && r.agent !== "*"))
  )
}

function validRequest(r: unknown, seen: Set<string>): r is PermissionRequest {
  if (
    !fields(r, requestKeys) ||
    !uniqueId(r.id, "perm_", seen) ||
    !categories.has(r.category) ||
    !["agent_id", "agent_name", "tool", "operation", "scope", "summary", "arguments", "reason", "consequences"].every(
      (name) => typeof r[name] === "string",
    ) ||
    !Array.isArray(r.resources) ||
    r.resources.length > 20 ||
    !r.resources.every((value) => typeof value === "string") ||
    !timestamp(r.created_at) ||
    !timestamp(r.expires_at) ||
    !binding(r.binding) ||
    !["incomplete", "review_required", "file_changed", "reason_shortened"].every(
      (name) => r[name] === undefined || r[name] === true,
    ) ||
    (r.file_change !== undefined &&
      r.file_change !== "edit" &&
      r.file_change !== "create" &&
      r.file_change !== "replace")
  )
    return false
  const d = r.decision
  if (r.status === "pending") return d === undefined
  if (!fields(d, decisionKeys) || !timestamp(d.at) || !optionalText(d.note) || !optionalText(d.scope)) return false
  if (r.status === "cancelled" || r.status === "expired")
    return d.by === "runtime" && d.kind === "deny" && d.scope === undefined && d.expires_at === undefined
  if (d.by !== "operator") return false
  if (r.status === "denied") return d.kind === "deny" && d.scope === undefined && d.expires_at === undefined
  if (r.status !== "approved") return false
  if (d.kind === "once") return d.scope === undefined && d.expires_at === undefined
  if (typeof d.scope !== "string") return false
  if (d.kind === "persistent") return d.expires_at === undefined
  return (
    (d.kind === "scope" || d.kind === "session") &&
    (d.expires_at === undefined || d.expires_at === null || timestamp(d.expires_at))
  )
}

function validate(doc: unknown): StoredPermissions {
  const seen = new Set<string>()
  if (
    !fields(doc, documentKeys) ||
    doc.schema_version !== 1 ||
    (doc.history_order !== undefined && doc.history_order !== "completion") ||
    !Array.isArray(doc.rules) ||
    !doc.rules.every((rule) => validRule(rule, seen))
  )
    invalid()
  // Early v1 stores may contain rules alone.
  const history = doc.history === undefined ? [] : doc.history
  if (
    !Array.isArray(history) ||
    history.length > MAX_PERMISSION_RECORDS ||
    !history.every((row) => validRequest(row, seen))
  )
    invalid()
  return { schema_version: 1, history_order: doc.history_order, rules: doc.rules, history }
}

export function readPermissionStore(bytes: Uint8Array): StoredPermissions {
  if (bytes.byteLength > PERMISSION_STORE_LIMIT) invalid()
  const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes)
  checkNames(text)
  return validate(JSON.parse(text))
}

export function encodePermissionStore(doc: StoredPermissions): string {
  validate(doc)
  const text = JSON.stringify(doc, null, 2) + "\n"
  if (Buffer.byteLength(text) > PERMISSION_STORE_LIMIT)
    throw new Error("Permission records would exceed the 16 MiB read limit. The saved policy is unchanged.")
  return text
}
