/**
 * `opencomms service projects list | observe` and the `--projects` start option (OC21-A36 S1B): the operator's passive view of the
 * registrations on a protected owner started with --secure --registry --agents --projects.
 *
 * This is a CLIENT of the passive directory and nothing more. It starts no runtime, activates nothing, takes no lease, wakes or
 * queues no work, writes no project, enrolls and releases nothing and has no local or hidden fallback. One fresh protected operator
 * connection per invocation, always closed, bound to the exact service, generation and incarnation the profile announces, with every
 * reply checked field by field and reprojected: a peer's sentence, nested object, view token, path or selector is never printed.
 *
 * One finite ELAPSED budget (a monotonic clock, asked again after every costly await, so a reply that arrives after the budget is
 * spent is still a timeout) covers connecting, every page and the observation. That budget is the CLIENT's. It does not bound the
 * synchronous Windows private access verification that `service start` performs before anything is spawned, and it does not bound
 * the service's own synchronous parse of one project's saved state: those are the service's and are reported as such.
 */
import { performance } from "node:perf_hooks"
import { ServiceError, type FailureCode } from "./protocol.js"
import { SecureClient } from "./secure-transport.js"
import { readDiscovery, serviceDir } from "./state.js"
import { bad, registryOf, type Deps, type Facts, type Output, type ServiceIo } from "./workspace-service-cli.js"

/** What the service WILL NOT execute for this view, said wherever its support is shown. */
export const WILL_NOT = Object.freeze([
  "activate or open a project runtime",
  "start, wake, queue or dispatch any work",
  "write to a project or change a selection",
  "take a lease or call a provider",
])

export const NO_PROJECTS =
  "This owner does not state the passive project view. It was left as it is; stop it and start it with --secure --registry --agents --projects."

export const PROJECTS_USAGE = [
  "opencomms service run|start|status --secure --registry --agents --projects   # the passive project view; it confers no authority (--json)",
  "opencomms service projects list [--timeout <ms>] [--json]   # the registrations as the operator may see them: ids, generations, status",
  "opencomms service projects observe --workspace <id> --generation <n> --expected-revision <n> [--timeout <ms>] [--json]   # ONE stored, read only look",
  "  --json is accepted first or after the whole command, never between an option and its value.",
  "  --projects supports observation only. The service will not activate or open a runtime, start, wake, queue or dispatch work,",
  "  write a project, change a selection, take a lease or call a provider. Run list first: observe needs a ready, current id,",
  "  generation and registry revision, and a history, offline or replaced registration cannot be observed.",
].join("\n")

/** The registry's own contract: a registration id is 32 lowercase hexadecimal digits, a generation starts at 1. */
const WS_ID = /^[0-9a-f]{32}$/
const HEX32 = /^[0-9a-f]{32}$/
/** Canonical numbers only: a registry revision is a non-negative safe integer and a workspace generation a positive one. */
const REVISION = /^(0|[1-9]\d{0,15})$/
const GENERATION = /^[1-9]\d{0,15}$/
const TIMEOUT = /^\d{1,6}$/
const MAX_NAME = 80

// ---------------------------------------------------------------------------------------------------------------------------
// The option and the commands, validated as a whole before anything is touched

const refuse = (message: string): Output => bad(message + " Nothing was started or changed.")
const INVALID = refuse("That projects command is not valid. See 'opencomms service help'.")

/** `--projects`: exactly this spelling, at most once, never with a value. */
export function projectsFlag(tokens: string[]): { requested: boolean; refusal?: Output } {
  let count = 0
  for (const token of tokens) {
    if (token === "--projects") count++
    else if (token.startsWith("--project"))
      return { requested: false, refusal: refuse("--projects takes no value and has no variants.") }
  }
  if (count > 1) return { requested: false, refusal: refuse("--projects was given more than once.") }
  return { requested: count === 1 }
}

/**
 * Walks the tokens after a command word. `--json` is allowed once, at an option boundary (never between an option and its value),
 * every other token is a known option, once, and a valued option takes exactly the next token, which may not look like an option.
 * Returns the options without --json, or null.
 */
function scan(tokens: string[], valued: readonly string[], flags: readonly string[]): string[] | null {
  const out: string[] = []
  const seen = new Set<string>()
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]!
    if (token === "--json") {
      if (seen.has(token)) return null
      seen.add(token)
      continue
    }
    if (seen.has(token)) return null
    if (valued.includes(token)) {
      const value = tokens[++i]
      if (value === undefined || value.startsWith("--")) return null
      seen.add(token)
      out.push(token, value)
    } else if (flags.includes(token)) {
      seen.add(token)
      out.push(token)
    } else return null
  }
  return out
}

interface Parsed {
  action: "list" | "observe"
  workspace?: string
  generation?: number
  expected?: number
  timeoutMs: number
}

function parse(tokens: string[]): Parsed | Output {
  const [action, ...rest] = tokens
  if (action !== "list" && action !== "observe") return INVALID
  const valued = action === "list" ? ["--timeout"] : ["--workspace", "--generation", "--expected-revision", "--timeout"]
  const need = action === "list" ? [] : ["--workspace", "--generation", "--expected-revision"]
  const clean = scan(rest, valued, [])
  if (!clean) return INVALID
  const out: Parsed = { action, timeoutMs: 10_000 }
  const seen = new Set<string>()
  for (let i = 0; i < clean.length; i += 2) {
    const token = clean[i]!
    const value = clean[i + 1]!
    seen.add(token)
    if (token === "--workspace") {
      if (!WS_ID.test(value)) return INVALID
      out.workspace = value
    } else if (token === "--timeout") {
      if (!TIMEOUT.test(value)) return INVALID
      out.timeoutMs = Math.min(Math.max(Number(value), 500), 60_000)
    } else {
      if (token === "--generation") {
        // A generation starts at 1 in the registry and is any positive safe integer: zero was never one, and the registry's
        // revision cap does not apply to it.
        if (!GENERATION.test(value) || !Number.isSafeInteger(Number(value))) return INVALID
        out.generation = Number(value)
      } else {
        if (!REVISION.test(value) || !Number.isSafeInteger(Number(value))) return INVALID
        out.expected = Number(value)
      }
    }
  }
  return need.every((name) => seen.has(name)) ? out : INVALID
}

/**
 * Projects-related invocations only (the command `projects`, or any token that begins --project) are judged as a whole, before any
 * flag is stripped or anything is opened. A refusal never repeats a token. Everything else is left to the existing parsing, unchanged.
 */
export function validateProjectsInvocation(all: string[]): Output | null {
  const bare = all.filter((token) => token !== "--json")
  const related = bare[0] === "projects" || bare.some((token) => token.startsWith("--project"))
  if (!related) return null
  if (all.length - bare.length > 1) return INVALID
  // The command word is first, or second after one leading --json. Nothing may stand between them.
  const at = all[0] === "--json" ? 1 : 0
  if (bare[0] === "projects") {
    if (all[at] !== "projects") return INVALID
    const action = all[at + 1]
    if (action !== "list" && action !== "observe") return INVALID
    const valued =
      action === "list" ? ["--timeout"] : ["--workspace", "--generation", "--expected-revision", "--timeout"]
    const clean = scan(all.slice(at + 2), valued, [])
    if (!clean) return INVALID
    const parsed = parse([action, ...clean])
    return "ok" in parsed ? parsed : null
  }
  // --projects on a start-like command: only run, start and status, only the exact options, and only with the other three.
  const sub = all[at]
  if (sub !== "run" && sub !== "start" && sub !== "status")
    return refuse("--projects is only valid on service run, start and status.")
  const clean = scan(all.slice(at + 1), sub === "run" ? [] : ["--timeout"], [
    "--secure",
    "--registry",
    "--agents",
    "--projects",
  ])
  if (!clean) return INVALID
  const timeout = clean.indexOf("--timeout")
  if (timeout >= 0 && !TIMEOUT.test(clean[timeout + 1]!)) return INVALID
  if (!clean.includes("--projects")) return INVALID
  if (!(clean.includes("--secure") && clean.includes("--registry") && clean.includes("--agents")))
    return {
      ok: false,
      code: "secure_unavailable",
      message: "--projects needs --secure, --registry and --agents. Nothing was started or changed.",
    }
  return null
}

// ---------------------------------------------------------------------------------------------------------------------------
// What a reply may say: closed sets, and a fixed unknown marker

export const UNKNOWN = "unknown"
const HOLDS = new Set(["unconfirmed", "changed", "unavailable", "corrupt", "damaged", "store_untrusted", "displaced"])
const REASONS = new Set([
  "invalid",
  "held",
  "scope",
  "role",
  "principal",
  "operator",
  "reserved",
  "unsupported",
  "not_visible",
  "stale_view",
  "stale_generation",
  "stale_revision",
  "stale_session",
  "not_selected",
  "root_not_ready",
  "history_only",
  "changed",
  "unavailable",
  "unauthorized",
  "not_found",
  "conflict",
  "limit",
  "corrupt",
  "displaced",
  "uncertain",
  "store_untrusted",
  "target",
  "replay",
])
const ROOT = new Set(["ready", "offline", "replaced", "unverified"])
const ACTIVATION = new Set(["inactive", "owned_elsewhere", "unreadable", "not_inspected"])
const STORAGE = new Set(["absent", "read", "unreadable", "unknown", "not_inspected"])
const HOLDER = new Set(["none_seen", "lease_present_unproven", "unknown"])
const LEDGER = new Set(["none", "ok", "unreadable", "unknown"])
const UNKNOWNS = new Set(["storage", "state", "agents", "work_waiting", "stop_recorded", "ledger", "runtime_holder"])

export interface ProjectFactsOut {
  supported: true
  mode: "passive"
  state: "held" | "released"
  hold: string | null
  actions: ["list", "observe"]
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)
const exact = (value: Record<string, unknown>, keys: readonly string[]) =>
  Object.keys(value).length === keys.length && keys.every((key) => key in value)
const whole = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0
const closedHold = (hold: unknown): string => (typeof hold === "string" && HOLDS.has(hold) ? hold : UNKNOWN)

/** The projects facts of a protected status answer, or null when the owner does not state them in exactly this shape. */
export function projectsOf(status: Record<string, unknown>): ProjectFactsOut | null {
  const value = status["projects"]
  if (!isObject(value) || !exact(value, ["supported", "mode", "state", "hold", "actions"])) return null
  const actions = value["actions"]
  if (
    value["supported"] !== true ||
    value["mode"] !== "passive" ||
    (value["state"] !== "held" && value["state"] !== "released") ||
    !Array.isArray(actions) ||
    actions.length !== 2 ||
    actions[0] !== "list" ||
    actions[1] !== "observe" ||
    (value["state"] === "held") !== (value["hold"] !== null) ||
    (value["hold"] !== null && typeof value["hold"] !== "string")
  )
    return null
  // Only the public facts are built, with the hold from a closed set; whatever else the answer carried is never repeated.
  return {
    supported: true,
    mode: "passive",
    state: value["state"],
    hold: value["hold"] === null ? null : closedHold(value["hold"]),
    actions: ["list", "observe"],
  }
}

export interface AgentFactsOut {
  supported: true
  state: "held" | "released"
  hold: string | null
}

/** The agent catalog's facts, field by field. Anything else about it is never repeated. */
export function agentsOf(status: Record<string, unknown>): AgentFactsOut | null {
  const value = status["agents"]
  if (!isObject(value) || !exact(value, ["supported", "state", "hold"])) return null
  if (
    value["supported"] !== true ||
    (value["state"] !== "held" && value["state"] !== "released") ||
    (value["state"] === "held") !== (value["hold"] !== null) ||
    (value["hold"] !== null && typeof value["hold"] !== "string")
  )
    return null
  return {
    supported: true,
    state: value["state"],
    hold: value["hold"] === null ? null : closedHold(value["hold"]),
  }
}

export interface Proof {
  registry: Facts
  agents: AgentFactsOut
  projects: ProjectFactsOut
}

/**
 * The registry, the catalog and the project view as ONE statement that must agree: every one stated field by field, and the project
 * view held exactly when either of the others is, with the hold of the first of them (the registry's, then the catalog's).
 */
export function projectsProof(status: Record<string, unknown>): Proof | null {
  const registry = registryOf(status)
  const agents = agentsOf(status)
  const projects = projectsOf(status)
  if (!registry || !agents || !projects) return null
  const held = registry.state === "held" || agents.state === "held"
  if ((projects.state === "held") !== held) return null
  if (held) {
    const expected = registry.state === "held" ? closedHold(registry.hold) : agents.hold
    if (projects.hold !== expected) return null
  }
  return {
    registry: { supported: true, state: registry.state, hold: registry.hold, authority: "none" } as Facts,
    agents,
    projects,
  }
}

/** A name is display only: controls, bidirectional controls, line and paragraph breaks and zero width characters become '?'. */
const UNSAFE_RANGES: ReadonlyArray<readonly [number, number]> = [
  [0x0000, 0x001f],
  [0x007f, 0x009f],
  [0x061c, 0x061c],
  [0x200b, 0x200f],
  [0x2028, 0x202e],
  [0x2060, 0x206f],
  [0xfeff, 0xfeff],
  [0xfff9, 0xfffb],
]
const unsafe = (code: number) => UNSAFE_RANGES.some(([from, to]) => code >= from && code <= to)
export function displayName(name: unknown): { name: string; altered: boolean } {
  const text = typeof name === "string" ? name : ""
  const cleaned = Array.from(text)
    .map((char) => (unsafe(char.codePointAt(0) ?? 0) ? "?" : char))
    .slice(0, 48)
    .join("")
  return { name: cleaned, altered: typeof name !== "string" || cleaned !== text }
}

// ---------------------------------------------------------------------------------------------------------------------------
// One failure type for everything that goes wrong here: a typed, closed output

class Fail extends Error {
  constructor(readonly out: Output) {
    super("projects")
  }
}
const fail = (code: FailureCode, message: string, reason?: string): never => {
  throw new Fail({ ok: false, code, message, ...(reason ? { reason } : {}) })
}

const FIXED: Partial<Record<FailureCode, string>> = {
  principal_refused: "The service refused the request. Nothing was changed.",
  unavailable: "The service could not complete the request right now. Nothing was changed.",
  timeout: "The request did not finish in time. Nothing was changed.",
  not_running: "No service is announced for this profile.",
  secure_unavailable: "The protected channel could not be proven. Nothing was changed.",
  unsupported: "This owner does not offer that operation. Nothing was changed.",
  incompatible_protocol: "The service speaks a protocol this build cannot use. Nothing was changed.",
  unauthorized: "The service did not accept the operator credential. Nothing was changed.",
  stale_discovery: "The announced service is not the one that answered. Nothing was changed.",
  untrusted_path: "The service folder is not private enough. Nothing was changed.",
  malformed_state: "The service folder holds a record that cannot be read. Nothing was changed.",
  bad_request: "The request was not accepted. Nothing was changed.",
}

/** A fixed, safe failure for ANY error: its code and a typed reason from a closed set. A peer's own sentence is never carried. */
export function safeFailure(error: unknown): Output {
  if (error instanceof Fail) return error.out
  const code: FailureCode = error instanceof ServiceError ? error.code : "unavailable"
  const raw = error instanceof ServiceError ? error.detail["reason"] : undefined
  const reason = typeof raw === "string" ? (REASONS.has(raw) ? raw : UNKNOWN) : undefined
  return {
    ok: false,
    code,
    message: FIXED[code] ?? "The service command failed. Nothing was changed.",
    ...(reason ? { reason } : {}),
  }
}

// ---------------------------------------------------------------------------------------------------------------------------
// The connection

export interface Session {
  client: SecureClient
  call: (op: string, args: Record<string, unknown>) => Promise<Record<string, unknown>>
}

/**
 * One finite ELAPSED budget on a monotonic clock. `remaining()` gives what is left for the next call and ends the command as a
 * timeout once nothing is. It is asked again AFTER every costly await, so a reply that was already waiting when the budget ran out
 * does not win.
 */
export function deadlineOf(timeoutMs: number, now: () => number = () => performance.now()) {
  const until = now() + timeoutMs
  return () => {
    const left = until - now()
    if (left <= 0) fail("timeout", FIXED.timeout!)
    return left
  }
}

export const IDENTITY_UNPROVEN =
  "The running service's own record does not match the connection that was verified, so it is not reported. It was left as it is."

/**
 * The public identity of a running service, only when the lifecycle record it reported matches the VERIFIED handshake in id,
 * generation and incarnation, and each is well formed. Nothing else of the record is ever returned.
 */
export function lifecycleIdentity(
  service: unknown,
  verified: { service_id?: unknown; generation?: unknown; incarnation?: unknown } | undefined,
): { service_id: string; generation: number; incarnation: string } | null {
  if (!isObject(service) || !verified) return null
  const id = service["service_id"]
  const generation = service["generation"]
  const incarnation = service["incarnation"]
  if (
    typeof id !== "string" ||
    !HEX32.test(id) ||
    typeof incarnation !== "string" ||
    !HEX32.test(incarnation) ||
    // A service generation is any safe integer the service has counted to: it is not the registry's revision, and has no such cap.
    !whole(generation)
  )
    return null
  if (verified.service_id !== id || verified.generation !== generation || verified.incarnation !== incarnation)
    return null
  return { service_id: id, generation, incarnation }
}

/** Whether a status answer is the operator's, on protocol 2, from the exact service, generation and incarnation announced. */
export function boundTo(
  status: Record<string, unknown>,
  announced: { service_id: string; generation: number; incarnation: string },
): boolean {
  return (
    status["role"] === "operator" &&
    status["protocol"] === 2 &&
    status["service_id"] === announced.service_id &&
    status["generation"] === announced.generation &&
    status["incarnation"] === announced.incarnation
  )
}

/** The status that opened this connection, bound to the exact owner this profile announces and to the operator role. */
export function bindStatus(
  status: Record<string, unknown>,
  announced: { service_id: string; generation: number; incarnation: string },
): Proof {
  if (!boundTo(status, announced))
    return fail("secure_unavailable", "The secure channel did not answer as the operator of the announced service.")
  const proof = projectsProof(status)
  if (!proof) return fail("secure_unavailable", NO_PROJECTS)
  if (proof.projects.state !== "released")
    return fail(
      "unavailable",
      "The service is held until its registry and catalog are released. Nothing was shown.",
      "held",
    )
  return proof
}

/**
 * The ONE way every call of this command is made: it gets only what the budget has left, any failure becomes a closed one, and the
 * budget is asked AGAIN after the await, so a reply that was already waiting when the budget ran out does not win. A reply that is
 * not an object is a failure.
 */
export function boundedCall(
  client: { call: (op: string, args: Record<string, unknown>, timeoutMs?: number) => Promise<unknown> },
  remaining: () => number,
): (op: string, args: Record<string, unknown>) => Promise<Record<string, unknown>> {
  return async (op, args) => {
    let answer: unknown
    try {
      answer = await client.call(op, args, remaining())
    } catch (error) {
      throw new Fail(safeFailure(error))
    }
    remaining()
    return isObject(answer) ? answer : fail("unavailable", FIXED.unavailable!)
  }
}

/** The operator's own route, bound to the exact owner this profile announces, with its own status as proof of the capability. */
async function open(remaining: () => number): Promise<Session> {
  const discovery = readDiscovery(serviceDir())
  if (!discovery) return fail("not_running", FIXED.not_running!)
  if (!discovery.secure_endpoint)
    return fail("secure_unavailable", "This service has no secure channel. It was left as it is.")
  let client: SecureClient
  try {
    client = await SecureClient.operator({ timeoutMs: remaining() })
  } catch (error) {
    throw new Fail(safeFailure(error))
  }
  const call = boundedCall(client, remaining)
  try {
    bindStatus(await call("service.status", {}), discovery)
    return { client, call }
  } catch (error) {
    client.close()
    throw error
  }
}

// ---------------------------------------------------------------------------------------------------------------------------
// The directory

export interface Row {
  workspace_id: string
  name: string
  generation: number
  root_status: string
  history_only: boolean
  view: string
}
export interface Directory {
  revision: number
  total: number
  rows: Row[]
}

const PAGE = 16
const MAX_PAGES = 5
const MAX_ROWS = 64
const ROW_KEYS = ["workspace_id", "name", "generation", "history_only", "root_status", "selected", "owner", "view"]
const PAGE_KEYS = ["source", "registry_revision", "page", "total", "offset", "projects"]

const invalid = (): never =>
  fail("unavailable", "The service answered with a directory this build cannot trust. Nothing was shown.", "changed")

function row(value: unknown): Row {
  if (!isObject(value) || !exact(value, ROW_KEYS)) return invalid()
  const owner = value["owner"]
  if (
    typeof value["workspace_id"] !== "string" ||
    !WS_ID.test(value["workspace_id"]) ||
    typeof value["name"] !== "string" ||
    value["name"].length > MAX_NAME ||
    !whole(value["generation"]) ||
    value["generation"] < 1 ||
    typeof value["history_only"] !== "boolean" ||
    typeof value["root_status"] !== "string" ||
    !ROOT.has(value["root_status"]) ||
    // An operator has no persisted selection: a row that says it is selected is not from this protocol.
    value["selected"] !== false ||
    !isObject(owner) ||
    !exact(owner, ["slot", "active"]) ||
    owner["active"] !== false ||
    typeof value["view"] !== "string" ||
    !HEX32.test(value["view"])
  )
    return invalid()
  // A registration kept only as history has no slot and is unverified. Any other registration has a passive slot.
  if (
    value["history_only"]
      ? owner["slot"] !== "none" || value["root_status"] !== "unverified"
      : owner["slot"] !== "passive"
  )
    return invalid()
  return {
    workspace_id: value["workspace_id"],
    name: value["name"],
    generation: value["generation"],
    root_status: value["root_status"],
    history_only: value["history_only"],
    view: value["view"],
  }
}

/**
 * The whole directory, from the first page, on this connection and under this budget. Every page is checked against the first: the
 * same token and revision, the offset it was asked for, a total that never moves, ascending unique ids, and a count that ends at the
 * total. Anything else (a mixed revision, a repeated or missing row, an extra field, a reply that stops early) ends the command with
 * no data. A returned offset is only ever followed after it equals the length already read.
 */
export async function readDirectory(session: Pick<Session, "call">): Promise<Directory> {
  const rows: Row[] = []
  let first: { revision: number; page: string; total: number } | null = null
  let offset = 0
  for (let pages = 0; pages < MAX_PAGES; pages++) {
    const args: Record<string, unknown> = { limit: PAGE }
    if (first) Object.assign(args, { offset, page: first.page, revision: first.revision })
    const reply = await session.call("project.list", args)
    const keys = "next" in reply ? [...PAGE_KEYS, "next"] : PAGE_KEYS
    if (
      !exact(reply, keys) ||
      reply["source"] !== "directory" ||
      !whole(reply["registry_revision"]) ||
      typeof reply["page"] !== "string" ||
      !HEX32.test(reply["page"]) ||
      !whole(reply["total"]) ||
      reply["total"] > MAX_ROWS ||
      reply["offset"] !== offset ||
      !Array.isArray(reply["projects"]) ||
      reply["projects"].length > PAGE
    )
      return invalid()
    if (
      first &&
      (reply["registry_revision"] !== first.revision || reply["page"] !== first.page || reply["total"] !== first.total)
    )
      return invalid()
    first ??= { revision: reply["registry_revision"], page: reply["page"], total: reply["total"] }
    for (const item of reply["projects"]) {
      const next = row(item)
      const last = rows[rows.length - 1]
      if (last && !(last.workspace_id < next.workspace_id)) return invalid()
      rows.push(next)
    }
    const read = offset + reply["projects"].length
    if (rows.length !== read || read > first.total) return invalid()
    if (read === first.total) {
      if ("next" in reply) return invalid()
      return { revision: first.revision, total: first.total, rows }
    }
    // More to read: the reply must say so, name exactly the length read so far, and have made progress.
    if (reply["projects"].length === 0 || reply["next"] !== read) return invalid()
    offset = read
  }
  return invalid()
}

const observable = (entry: Row) => entry.root_status === "ready" && !entry.history_only
const recipe = (revision: number) =>
  `opencomms service projects observe --workspace <workspace> --generation <generation> --expected-revision ${revision}`

function listed(rows: Row[]): Record<string, unknown>[] {
  return rows.map((entry) => {
    const shown = displayName(entry.name)
    return {
      workspace: entry.workspace_id,
      name: shown.name,
      ...(shown.altered ? { name_altered: true } : {}),
      generation: entry.generation,
      root_status: entry.root_status,
      history_only: entry.history_only,
      // Only a ready registration that is not history can be observed. The others say so, and get no command.
      observable: observable(entry),
    }
  })
}

// ---------------------------------------------------------------------------------------------------------------------------
// observe: one stored, read only look

/** The stored summary, field by field, with the relations between its fields. A contradiction is refused, never reconciled. */
export function storedFacts(value: unknown): Record<string, unknown> {
  if (
    !isObject(value) ||
    !exact(value, [
      "source",
      "activation",
      "storage",
      "runtime_holder",
      "agents",
      "work_waiting",
      "stop_recorded",
      "ledger",
      "unknown",
    ])
  )
    return invalid()
  const agents = value["agents"]
  const waiting = value["work_waiting"]
  const stopped = value["stop_recorded"]
  const unknown = value["unknown"]
  if (
    value["source"] !== "stored" ||
    typeof value["activation"] !== "string" ||
    !ACTIVATION.has(value["activation"]) ||
    typeof value["storage"] !== "string" ||
    !STORAGE.has(value["storage"]) ||
    typeof value["runtime_holder"] !== "string" ||
    !HOLDER.has(value["runtime_holder"]) ||
    typeof value["ledger"] !== "string" ||
    !LEDGER.has(value["ledger"]) ||
    !(typeof waiting === "boolean" || waiting === "unknown") ||
    !(typeof stopped === "boolean" || stopped === "unknown") ||
    !(
      agents === null ||
      (isObject(agents) &&
        exact(agents, ["read", "omitted", "exact"]) &&
        whole(agents["read"]) &&
        agents["read"] <= 10_000 &&
        whole(agents["omitted"]) &&
        agents["omitted"] <= 1_000_000 &&
        typeof agents["exact"] === "boolean" &&
        agents["exact"] === (agents["omitted"] === 0))
    ) ||
    !Array.isArray(unknown) ||
    unknown.length > 8 ||
    !unknown.every((item) => typeof item === "string" && UNKNOWNS.has(item)) ||
    new Set(unknown).size !== unknown.length
  )
    return invalid()
  const names = unknown as string[]
  const has = (name: string) => names.includes(name)
  const activation = value["activation"]
  const holder = value["runtime_holder"]
  const ledger = value["ledger"]
  const counts = agents as { exact: boolean } | null
  // An unknown is listed exactly when it is one: a definite value never sits beside its own name in the list.
  const listed =
    has("stop_recorded") === (stopped === "unknown") &&
    has("work_waiting") === (waiting === "unknown") &&
    (value["storage"] === "not_inspected" || has("ledger") === (ledger === "unreadable" || ledger === "unknown")) &&
    (value["storage"] === "not_inspected" ||
      value["storage"] === "absent" ||
      has("agents") === (counts === null ? true : !counts.exact))
  const consistent = (() => {
    switch (value["storage"]) {
      case "absent":
        return (
          activation === "inactive" &&
          holder === "none_seen" &&
          counts === null &&
          waiting === false &&
          stopped === false &&
          ledger === "none" &&
          names.length === 0
        )
      case "read":
        return (
          ((activation === "inactive" && holder === "none_seen") ||
            (activation === "owned_elsewhere" && holder === "lease_present_unproven")) &&
          counts !== null &&
          typeof stopped === "boolean" &&
          ledger !== "unknown" &&
          has("agents") === !counts.exact &&
          has("work_waiting") === (waiting === "unknown") &&
          has("ledger") === (ledger === "unreadable") &&
          has("runtime_holder") === (activation === "owned_elsewhere") &&
          !has("storage") &&
          !has("state")
        )
      case "unreadable":
        return (
          activation === "unreadable" &&
          holder === "unknown" &&
          counts === null &&
          waiting === "unknown" &&
          stopped === "unknown" &&
          ledger === "unknown" &&
          has("storage")
        )
      case "unknown":
        return (
          activation === "owned_elsewhere" &&
          holder === "lease_present_unproven" &&
          counts === null &&
          waiting === "unknown" &&
          stopped === "unknown" &&
          ledger === "unknown" &&
          has("storage") &&
          has("runtime_holder")
        )
      default:
        return (
          activation === "not_inspected" &&
          holder === "unknown" &&
          counts === null &&
          waiting === "unknown" &&
          stopped === "unknown" &&
          ledger === "unknown" &&
          names.length >= 1
        )
    }
  })()
  if (!consistent || (value["storage"] !== "not_inspected" && !listed)) return invalid()
  const a = agents as Record<string, unknown> | null
  return {
    source: "stored",
    activation,
    storage: value["storage"],
    runtime_holder: holder,
    agents: a === null ? null : { read: a["read"], omitted: a["omitted"], exact: a["exact"] },
    work_waiting: waiting,
    stop_recorded: stopped,
    ledger,
    unknown: [...names],
  }
}

export async function runProjects(
  tokens: string[],
  json: boolean,
  stream: NodeJS.WritableStream,
  _io: ServiceIo,
  deps: Deps,
): Promise<number> {
  const finish = (out: Output) => {
    deps.print(out, json, stream)
    return deps.exitFor(out)
  }
  const parsed = parse(tokens)
  if ("ok" in parsed) return finish(parsed)
  const remaining = deadlineOf(parsed.timeoutMs)
  let session: Session | undefined
  try {
    session = await open(remaining)
    const all = await readDirectory(session)
    remaining()
    if (parsed.action === "list") {
      const example = all.rows.find(observable)
      return finish({
        ok: true,
        code: "projects",
        source: "directory",
        registry_revision: all.revision,
        total: all.total,
        projects: listed(all.rows),
        // A recipe built from the validated revision, and a concrete example only from a row that can really be observed.
        observe_recipe: recipe(all.revision),
        ...(example
          ? {
              example: `opencomms service projects observe --workspace ${example.workspace_id} --generation ${example.generation} --expected-revision ${all.revision}`,
            }
          : { note: "No registration can be observed right now. Nothing here enrolls, selects or activates one." }),
      })
    }
    const target = all.rows.find((candidate) => candidate.workspace_id === parsed.workspace)
    if (!target) return fail("principal_refused", FIXED.principal_refused!, "not_visible")
    // The revision and the generation the operator asked for must be the CURRENT ones, before anything is read.
    if (parsed.expected !== all.revision) return fail("principal_refused", FIXED.principal_refused!, "stale_revision")
    if (parsed.generation !== target.generation)
      return fail("principal_refused", FIXED.principal_refused!, "stale_generation")
    if (target.history_only) return fail("principal_refused", FIXED.principal_refused!, "history_only")
    if (target.root_status !== "ready") return fail("principal_refused", FIXED.principal_refused!, "root_not_ready")
    const seen = await session.call("project.observe", {
      workspace_id: target.workspace_id,
      expected_generation: target.generation,
      view: target.view,
    })
    if (
      !exact(seen, [
        "workspace_id",
        "name",
        "generation",
        "root_status",
        "selected",
        "owner",
        "registry_revision",
        "view",
        "stored",
      ]) ||
      seen["workspace_id"] !== target.workspace_id ||
      seen["name"] !== target.name ||
      seen["generation"] !== target.generation ||
      seen["registry_revision"] !== all.revision ||
      seen["view"] !== target.view ||
      seen["root_status"] !== "ready" ||
      seen["selected"] !== false ||
      !isObject(seen["owner"]) ||
      !exact(seen["owner"], ["slot", "active"]) ||
      seen["owner"]["slot"] !== "passive" ||
      seen["owner"]["active"] !== false
    )
      return invalid()
    const facts = storedFacts(seen["stored"])
    // The budget is asked once more after the last await, so a late final reply cannot win over the clock.
    remaining()
    const shown = displayName(target.name)
    return finish({
      ok: true,
      code: "observed",
      workspace: target.workspace_id,
      name: shown.name,
      ...(shown.altered ? { name_altered: true } : {}),
      generation: target.generation,
      registry_revision: all.revision,
      root_status: "ready",
      owner: { slot: "passive", active: false },
      stored: facts,
      note: "This is the last saved state, read once and not kept. It is not live telemetry, and it implies no running agent.",
    })
  } catch (error) {
    return finish(safeFailure(error))
  } finally {
    session?.client.close()
  }
}
