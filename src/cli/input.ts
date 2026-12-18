/** Read a stable, bounded UTF-8 document. Callers report only the format expected. */
import { readFileSync } from "node:fs"
import { documentRevision } from "../core/atomic-file.js"
import { parseJsonDocument } from "../core/json-document.js"
import { safeKey } from "../core/identity.js"

/** Never round a selector or interpret it as hexadecimal or exponent notation. */
export function positiveDecimal(value: string | undefined): number | undefined {
  if (!value || !/^[1-9][0-9]{0,15}$/.test(value)) return
  const n = Number(value)
  return Number.isSafeInteger(n) ? n : undefined
}

export function validAgentRevision(value: string): boolean {
  return /^[a-f0-9]{64}$/.test(value)
}

/** Retain opaque legacy channel IDs as well as current chn_ identifiers. */
export function validChannelIdentity(value: unknown): boolean {
  return safeKey(value) && value.length <= 200 && value === value.trim()
}

/** Accept only a matched channel and roster pair for a guarded write. */
export function channelSelectionIssue(channelId?: string, roster?: string, lifecycle?: string): string | undefined {
  if (channelId !== undefined && !validChannelIdentity(channelId))
    return "Use the exact channel identity for --channel-id."
  if (roster !== undefined && (!channelId || !/^[a-f0-9]{64}$/.test(roster)))
    return "Use --channel-id with the roster_revision from session get --json for --expected-roster."
  if (lifecycle !== undefined && (!channelId || !["active", "saved"].includes(lifecycle)))
    return "Use --lifecycle active or saved together with --channel-id."
  if (roster && lifecycle === "saved") return "A saved archive has no live roster revision."
}

/** The HTTP receipt and the durable task operation must identify the same write.
 * Never interpolate a rejected identifier into an operator diagnostic. */
export function requestIdIssue(...values: unknown[]): string | undefined {
  const supplied = values.filter((value) => value !== undefined)
  for (const id of supplied) {
    if (
      typeof id !== "string" ||
      !/^[A-Za-z0-9_-]{1,128}$/.test(id) ||
      /\b(?:sk-[a-z0-9_-]{8,}|gh[pousr]_[a-z0-9_-]{8,}|github_pat_[a-z0-9_-]+|AKIA[A-Z0-9]{16})/i.test(id)
    )
      return "Use a public request ID of 1–128 letters, digits, underscores or hyphens."
  }
  if (new Set(supplied).size > 1)
    return "Conflicting request IDs. Use the same value for --request-id, request_id and operation_id."
}

export const readCliText = (file: string) => {
  const before = documentRevision(file, 512 * 1024)
  if (!before) throw new Error()
  const result = new TextDecoder("utf-8", { fatal: true }).decode(readFileSync(file))
  if (documentRevision(file, 512 * 1024) !== before) throw new Error()
  return result
}

export function readTaskInput(file: string): unknown {
  const raw = readCliText(file)
  if (!raw.trimStart().startsWith("[")) return parseJsonDocument(raw, "task input").parsed
  // Evidence, artifact and acceptance files may be arrays. Preserve duplicate
  // key rejection within each object and refuse any trailing document.
  const wrapper = parseJsonDocument('{"items":' + raw + "}", "task array").parsed
  if (Object.keys(wrapper).length !== 1 || !Array.isArray(wrapper.items)) throw new Error("Expected a single array.")
  return wrapper.items
}
