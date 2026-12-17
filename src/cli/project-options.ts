/** Shared, side-effect-free argument handling for project commands. */
import { relative, resolve } from "node:path"

export interface CommandResult {
  code: number
  output: string
}
export type ProjectCommand = "init" | "doctor" | "diagnostics" | "capacity" | "backup" | "restore"
export type Options = ReadonlyMap<string, string>
export const result = (json: boolean, code: number, data: unknown, lines: string[]): CommandResult => ({
  code,
  output: json ? JSON.stringify(data, null, 2) : lines.join("\n"),
})
export const refused = (json: boolean, message: string, code = 1): CommandResult =>
  result(json, code, { ok: false, message }, [message])

const usage: Record<ProjectCommand, string> = {
  init: "init [--non-interactive] [--host <id>] [--install] [--id <member>] [--role <role>] [--session <native> | --bind-current] [--channel <name>] [--create-channel] [--status | --verify [--peer <member>] [--challenge <hex>]]",
  doctor: "doctor [--fix] [--port <number>]",
  diagnostics: "diagnostics [--limit <1-500>]",
  capacity: "capacity [--extend --confirm]",
  backup: "backup [--store state|orchestrator|both]",
  restore: "restore --store state|orchestrator --file <backup-name> --confirm",
}
const options: Record<ProjectCommand, { flags: string[]; values: string[] }> = {
  init: {
    flags: [
      "install",
      "bind-current",
      "bind-project",
      "confirm",
      "create-channel",
      "status",
      "verify",
      "non-interactive",
    ],
    values: ["host", "id", "role", "session", "channel", "peer", "challenge", "revision"],
  },
  doctor: { flags: ["fix"], values: ["port"] },
  diagnostics: { flags: [], values: ["limit"] },
  capacity: { flags: ["extend", "confirm"], values: [] },
  backup: { flags: [], values: ["store"] },
  restore: { flags: ["confirm"], values: ["store", "file"] },
}

/** Reject invalid switches and duplicate arguments before performing any action. */
function parse(command: ProjectCommand, argv: string[], projectDir: string): Map<string, string> | null {
  const args = new Map<string, string>()
  const { flags, values } = options[command]
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]!
    if (!token.startsWith("--")) return null
    const name = token.slice(2)
    if (args.has(name)) return null
    if (["help", "json", ...flags].includes(name)) args.set(name, "1")
    else if (name === "project" || values.includes(name)) {
      const value = argv[++i]
      if (!value?.trim() || value.startsWith("--") || /[\x00-\x1f\x7f]/.test(value)) return null
      if (name === "project" && relative(projectDir, resolve(value)) !== "") return null
      args.set(name, value)
    } else return null
  }
  return args
}

function validProjectArgument(value: unknown): value is string {
  return typeof value === "string" && !!value.trim() && !/[\x00-\x1f\x7f]/.test(value)
}

export function projectRequest(
  command: ProjectCommand,
  argv: string[],
  projectDir: string,
): CommandResult | { args: Options; target: string; json: boolean } {
  const json = argv.includes("--json")
  if (!Object.hasOwn(usage, command)) return refused(json, "Unknown project command.", 2)
  if (!validProjectArgument(projectDir)) return refused(json, "Select an existing project directory.", 2)
  let help = "opencomms " + usage[command] + " [--project <dir>] [--json]"
  if (command === "init")
    help += "\nopencomms init --bind-project --project <original-root> [--revision <reviewed-value> --confirm] [--json]"
  if (command === "doctor")
    help +=
      "\nUse the CLI or async doctorCommand for adapter checks, --fix and --port. The synchronous runCli API performs local checks only."
  const args = parse(command, argv, projectDir)
  if (!args) return refused(json, help, 2)
  if (args.has("help")) return result(json, 0, { usage: help }, [help])
  return { args, target: resolve(projectDir), json }
}

export function doctorPort(value: string | undefined): number | undefined {
  return value === undefined ? undefined : /^\d{1,5}$/.test(value) ? Number(value) : NaN
}

/** Also validate calls from plain JavaScript, where typed flags may be arbitrary values. */
export function doctorArgumentIssue(
  projectDir: string,
  fix: boolean,
  json: boolean,
  port?: number,
): { id: string; label: string; detail: string } | undefined {
  if (!validProjectArgument(projectDir))
    return { id: "project", label: "Project root", detail: "Select an existing project directory." }
  if (typeof fix !== "boolean" || typeof json !== "boolean")
    return {
      id: "arguments",
      label: "Doctor options",
      detail: "Pass boolean values for fix and json to doctorCommand.",
    }
  if (port !== undefined && (!Number.isInteger(port) || port < 1 || port > 65535))
    return { id: "port", label: "Loopback port", detail: "Use a TCP port from 1 to 65535." }
}

export function projectFailure(json: boolean): CommandResult {
  return refused(
    json,
    "Operation interrupted. Inspect the selected project, permissions and existing changes before retrying.",
  )
}
