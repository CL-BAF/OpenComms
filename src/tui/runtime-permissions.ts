import { showFormatting } from "../core/display.js"
import { visibleTarget } from "../runtime/permission-store.js"
import { containsRedaction } from "../runtime/redaction.js"
import { permissionEffect, permissionLines, runtimePermissionReview } from "../runtime/permission-review.js"
import type { DecisionKind } from "../runtime/permissions.js"
import type { Fields } from "./backend.js"
import { clean, readablePath, wrap } from "./text.js"

// A complete 96 KiB operation can take thousands of rows at 36 columns.
// Keep only the current width while this immutable review is on screen.
export const permissionRows = 12000
const layouts = new WeakMap<object, { width: number; lines: string[]; incomplete: boolean }>()

/** Check the same source strings that wrap() cleans. A line break inside
 * an identifier must never create a credential match that was not there. */
export function incompleteReview(values: string[], rows: string[]): boolean {
  return (
    values.some((value) => value.includes("[REDACTED]") || clean(value) !== value) ||
    rows.includes("… Display limit reached")
  )
}

export function fileReviewLayout(modal: object, width: number, heading: string[], quotes: string[]) {
  const previous = layouts.get(modal)
  if (previous?.width === width) return previous
  const parts = quotes.flatMap((line) =>
    line.startsWith("Arguments · ") ? permissionLines(line).map((text, i) => (i ? "  " + text : text)) : [line],
  )
  const indices = new Set(parts.map((_, i) => heading.length + i))
  const values = [...heading, ...parts]
  const lines = wrap(values, width, permissionRows, indices, true)
  const incomplete = incompleteReview(values, lines)
  const layout = { width, lines, incomplete }
  layouts.set(modal, layout)
  return layout
}

/** Keep the project in the trusted confirmation heading. Use the same
 * reversible spelling as the request when a glyph hides part of the path. */
export function permissionProject(project: string, limit = 131072): string | undefined {
  if (!visibleTarget(project, limit) || !readablePath(project)) return
  const json = showFormatting(project, true)
  if (json === project) return "Project · " + project
  if (json.length <= limit && readablePath(json) && !containsRedaction(json) && showFormatting(json, "json") === json)
    return "Project (JSON) · " + json
}

/** Only the operator's keys select a decision. Quoted agent data never defines shortcuts. */
export function requestReview(request: Fields, project: string) {
  const { facts, issue } = runtimePermissionReview(request, clean, showFormatting, containsRedaction)
  const projectLine = permissionProject(project)
  const problem = issue || (!projectLine ? "This project path cannot be read safely." : undefined)
  const choices = new Map<string, DecisionKind>()
  if (!problem) {
    choices.set("o", "once")
    if (typeof request.binding === "string" && /^[0-9a-f]{32}$/.test(request.binding)) {
      const wildcard = String(request.scope).endsWith("*")
      if (!wildcard || request.category !== "execute") choices.set("s", "session")
      if (!wildcard) {
        choices.set("c", "scope")
        choices.set("a", "persistent")
      }
    }
  }
  const quotes = facts.map(([key, value]) => key + " · " + value)
  return { choices, problem, quotes, projectLine }
}

export function grantReview(request: Fields, kind: DecisionKind) {
  const lifetime = kind === "session" || kind === "scope" ? ["Ends when the agent stops or the runtime closes."] : []
  return [
    permissionEffect(kind, request.category, String(request.scope)),
    ...lifetime,
    "Untrusted request details follow.",
  ]
}
