/**
 * Which tools an agent may use, resolved from what was asked for.
 *
 * Three cases stay distinct from the form that asks to the model: omitted
 * (inherit the template), an explicit empty list (nothing at all) and a subset
 * (exactly those tools, plus the disclosed reporting baseline when the subset
 * names workspace tools only). Anything malformed or unknown is refused, never
 * dropped, and a model can only narrow what its template already grants.
 *
 * Everything here is pure: no state is read or changed, so a review before a
 * deployment and the deployment itself resolve identically.
 */
import { COMMUNICATION_TOOL_NAMES, MASTER_TOOL_NAMES } from "./agent-tools.js"
import { WORKSPACE_TOOLS } from "./tools.js"

export const WORKSPACE_TOOL_NAMES: readonly string[] = WORKSPACE_TOOLS.map((tool) => tool.name)
const workspace = new Set<string>(WORKSPACE_TOOL_NAMES)
const communication = new Set<string>(COMMUNICATION_TOOL_NAMES)
const masterOnly = new Set<string>(MASTER_TOOL_NAMES)
/** Everything a master can be given. */
const everything = new Set<string>([...WORKSPACE_TOOL_NAMES, ...COMMUNICATION_TOOL_NAMES, ...MASTER_TOOL_NAMES])

export class ToolSelectionError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "ToolSelectionError"
  }
}

/**
 * Check a requested tool list. Returns undefined when the selection was omitted
 * (undefined or null), otherwise the validated, de-duplicated names. Names are
 * compared exactly: nothing is trimmed or case-folded into a different tool.
 */
export function parseSelection(value: unknown, field: string, allowed: ReadonlySet<string>): string[] | undefined {
  if (value === undefined) return undefined
  // JSON null is a selection that is not a list, never permission to inherit.
  if (!Array.isArray(value) || !value.every((item) => typeof item === "string"))
    throw new ToolSelectionError(`${field} must be a list of tool names.`)
  const names = [...new Set(value as string[])]
  for (const name of names)
    if (!allowed.has(name))
      throw new ToolSelectionError(
        masterOnly.has(name)
          ? `${field} names "${name}", which only the master can have.`
          : `${field} names "${name.slice(0, 60)}", which is not a tool that can be selected.`,
      )
  return names
}

/** What a worker may be asked for: the workspace tools and the reporting and communication tools. */
export const parseWorkerSelection = (value: unknown, field = "tools") =>
  parseSelection(value, field, new Set([...workspace, ...communication]))

export interface WorkerTools {
  /** The names granted by selection. */
  tools: string[]
  /** True when exactly these tools, with no reporting baseline added. */
  exact: boolean
}

export type WorkerToolsMode = "standard" | "listed"

export const TOOL_NAMES = {
  workspace: WORKSPACE_TOOL_NAMES,
  baseline: COMMUNICATION_TOOL_NAMES,
  master: MASTER_TOOL_NAMES,
}

/** Resolve what will actually be offered. The offline operator page embeds this
 * function and the same catalogue. Name validation and authority checks stay in the runtime. */
export function toolGrant(
  names: typeof TOOL_NAMES,
  input: {
    tools: readonly string[]
    /** A resolved or inherited selection already has an exactness flag. */
    exact?: boolean
    mode?: WorkerToolsMode
    isMaster?: boolean
    communication?: string
  },
) {
  const granted = new Set(input.tools)
  const exact =
    input.exact ??
    (input.mode === "listed" ||
      (input.mode === undefined && (!input.tools.length || names.baseline.some((name) => granted.has(name)))))
  if (!exact) for (const name of names.baseline) granted.add(name)
  if (input.communication === "none") granted.delete("send_message")
  return {
    exact,
    workspace: names.workspace.filter((name) => granted.has(name)),
    baseline: names.baseline.filter((name) => granted.has(name)),
    master: input.isMaster ? names.master.filter((name) => granted.has(name)) : [],
  }
}

/** The optional mode of a worker selection: "listed" is exactly the tools named, "standard" adds the disclosed baseline. */
export function parseWorkerMode(value: unknown, field = "tools_mode"): WorkerToolsMode | undefined {
  if (value === undefined) return undefined
  if (value !== "standard" && value !== "listed")
    throw new ToolSelectionError(`${field} must be "standard" or "listed".`)
  return value
}

/**
 * The tools a new worker gets.
 * - omitted: the template's list, with the usual reporting baseline;
 * - explicit []: nothing at all, exact;
 * - workspace names only: that subset plus the disclosed baseline (what existing callers expect);
 * - any reporting or communication name present: exactly the names listed.
 * A model (not the operator) may only narrow what the template grants. A damaged template is refused at use.
 */
export function resolveWorkerTools(
  templateTools: readonly string[],
  requested: string[] | undefined,
  operator: boolean,
  templateId: string,
  mode?: WorkerToolsMode,
): WorkerTools {
  for (const name of templateTools)
    if (!workspace.has(name))
      throw new ToolSelectionError(`Template ${templateId} lists "${name.slice(0, 60)}", which is not a known tool.`)
  const own = [...new Set(templateTools)]
  if (requested === undefined) {
    if (mode !== undefined) throw new ToolSelectionError(`tools_mode "${mode}" needs a tools list.`)
    return { tools: own, exact: false }
  }
  // A model may only narrow: recognised tools outside the template are dropped, as before, and never added.
  const granted = operator ? requested : requested.filter((name) => communication.has(name) || own.includes(name))
  if (mode === "standard" && requested.length === 0)
    throw new ToolSelectionError('tools_mode "standard" adds the reporting baseline, which an empty list does not.')
  const { exact } = toolGrant(TOOL_NAMES, { tools: requested, ...(mode ? { mode } : {}) })
  return { tools: granted, exact }
}

export type ToolsMode = "all" | "listed"

export interface MasterToolSettings {
  tools: string[]
  tools_mode?: ToolsMode | undefined
}

export interface MasterTools {
  tools: string[]
  /** True when exactly these tools, with no baseline added. */
  exact: boolean
  /** An unmarked file read as before: empty means all, and a list keeps the baseline. */
  legacy: boolean
}

/** The master's tools. Unmarked settings keep their old reading and are never rewritten by a read. */
export function resolveMasterTools(master: MasterToolSettings): MasterTools {
  const all = [...MASTER_TOOL_NAMES, ...COMMUNICATION_TOOL_NAMES, ...WORKSPACE_TOOL_NAMES]
  if (master.tools_mode === "all") return { tools: all, exact: false, legacy: false }
  if (master.tools_mode === "listed")
    return { tools: master.tools.filter((name) => everything.has(name)), exact: true, legacy: false }
  return master.tools.length
    ? { tools: master.tools, exact: false, legacy: true }
    : { tools: all, exact: false, legacy: true }
}

/** Check a master tool list: only names that exist, nothing else. */
export const parseMasterSelection = (value: unknown, field = "master.tools") => parseSelection(value, field, everything)

export const MAX_ADDED_INSTRUCTIONS = 8000
/** Operator inputs, in UTF-16 code units. The instruction editor is for additions
 * only. Existing API clients can send a longer composed template to the normalizer. */
export const WORKER_TEXT_LIMITS = {
  instructions: MAX_ADDED_INSTRUCTIONS,
  name: 48,
  model: 200,
  role: 80,
  objective: 4000,
} as const

/**
 * The instructions a new agent gets: the template's text once, plus whatever was added.
 * Text that equals the template exactly, or that starts with the template followed by the
 * blank line this function itself puts between template and additions, is not repeated.
 * Distinct content is kept exactly as written and never trimmed.
 */
export function composeInstructions(template: string, requested: string | undefined): string {
  const separator = "\n\n"
  let added = requested ?? ""
  if (template && added === template) added = ""
  else if (template && added.startsWith(template + separator)) added = added.slice(template.length + separator.length)
  if (added.trim() === "") added = ""
  // Over the limit is refused, never cut: a truncated instruction can change what the agent was told to do.
  if (added.length > MAX_ADDED_INSTRUCTIONS)
    throw new ToolSelectionError(
      `Additional instructions are ${added.length} characters; the limit is ${MAX_ADDED_INSTRUCTIONS}. Shorten them.`,
    )
  return added ? `${template}${separator}${added}` : template
}

/** What an agent can call, in the order tools are advertised. The one function behind advertising, execution and review. */
export function effectiveNames(input: {
  tools: readonly string[]
  /** No reporting baseline is added to an exact list. */
  exact: boolean
  isMaster: boolean
  communication?: string
}): string[] {
  const grant = toolGrant(TOOL_NAMES, input)
  return [...grant.workspace, ...grant.baseline, ...grant.master]
}

export interface GroupedTools {
  workspace: string[]
  baseline: string[]
  master: string[]
  /** What a reviewer needs to know that the list alone does not say. */
  notes: string[]
}

export function groupTools(names: readonly string[], notes: string[] = []): GroupedTools {
  return {
    workspace: names.filter((name) => workspace.has(name)),
    baseline: names.filter((name) => communication.has(name)),
    master: names.filter((name) => masterOnly.has(name)),
    notes,
  }
}

/** The workspace tools a template may list. */
export const parseTemplateSelection = (value: unknown, field = "template.tools") =>
  parseSelection(value, field, workspace)
