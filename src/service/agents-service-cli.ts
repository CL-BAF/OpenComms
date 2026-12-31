/**
 * `opencomms service agents ...` (OC21-A35 S5): the operator's inspection and deliberate edits of the agent catalog on a protected
 * owner started with --secure --registry --agents.
 *
 * One process, one new protected operator connection. Passive views (list, members, availability, review) change nothing. An edit names
 * the exact agent, generation and reviewed revision; the CLI makes the operation id, sends ONE request and never repeats it, and a reply
 * lost after the request was sent is an unknown outcome (exit 19). `release` is the reviewed approval: review, the consequences, a fresh
 * confirmation phrase, and one request on the SAME connection, at a real terminal only. No credential is ever an argument or output.
 */
import { randomBytes, randomInt } from "node:crypto"
import { ServiceError } from "./protocol.js"
import {
  ask,
  bad,
  connect,
  declined,
  refusal,
  type Deps,
  type Interrupts,
  type Output,
  type PromptInput,
  type PromptOutput,
  type ServiceIo,
} from "./workspace-service-cli.js"

const AGENT = /^ag-[0-9a-f]{32}$/
const GRANT = /^[0-9a-f]{32}$/
const WS = /^[A-Za-z0-9_-]{8,64}$/
const NUMBER = /^\d{1,9}$/
const CAPABILITY = /^[a-z][a-z0-9._-]{0,31}$/
const NAME = /^[^\u0000-\u001f\u007f-\u009f]{1,80}$/
const MODE = /^(linked|managed|native|external)$/
const DECLARED = /^[a-z][a-z0-9._-]{0,31}(,[a-z][a-z0-9._-]{0,31}){0,15}$/
const TTL = /^\d{4,6}$/

interface Spec {
  one: Record<string, RegExp>
  need: string[]
  op: string
  args: Record<string, string>
  /** view: passive. edit: a revision-bound catalog write. write: a live observation (memory only) that changes what the service believes. */
  kind: "view" | "edit" | "write"
  /** The key of the rows a paged view returns. */
  rows?: string
}
const EDIT = (op: string, one: Record<string, RegExp>, args: Record<string, string>): Spec => ({
  one: { ...one, "--expected-revision": NUMBER },
  need: [...Object.keys(one).filter((k) => !OPTIONAL.has(k)), "--expected-revision"],
  op,
  args: { ...args, "--expected-revision": "expected_revision" },
  kind: "edit",
})
const OPTIONAL = new Set(["--declared", "--scope", "--capability"])
const SPECS: Record<string, Spec> = {
  review: { one: {}, need: [], op: "agent.review", args: {}, kind: "view" },
  list: { one: {}, need: [], op: "agent.inventory", args: {}, kind: "view", rows: "agents" },
  members: {
    one: { "--agent": AGENT },
    need: [],
    op: "agent.members",
    args: { "--agent": "agent_id" },
    kind: "view",
    rows: "members",
  },
  availability: {
    one: { "--agent": AGENT, "--workspace": WS, "--capability": CAPABILITY },
    need: ["--agent", "--workspace"],
    op: "agent.availability",
    args: { "--agent": "agent_id", "--workspace": "workspace_id", "--capability": "capability" },
    kind: "view",
  },
  register: EDIT(
    "agent.register",
    { "--name": NAME, "--mode": MODE, "--declared": DECLARED },
    { "--name": "name", "--mode": "mode", "--declared": "declared" },
  ),
  retire: EDIT(
    "agent.retire",
    { "--agent": AGENT, "--generation": NUMBER },
    { "--agent": "agent_id", "--generation": "expected_generation" },
  ),
  bind: EDIT(
    "agent.bind",
    { "--agent": AGENT, "--grant": GRANT, "--generation": NUMBER },
    { "--agent": "agent_id", "--grant": "grant_id", "--generation": "expected_generation" },
  ),
  rebind: EDIT(
    "agent.rebind",
    { "--agent": AGENT, "--grant": GRANT, "--generation": NUMBER },
    { "--agent": "agent_id", "--grant": "grant_id", "--generation": "expected_generation" },
  ),
  unbind: EDIT(
    "agent.unbind",
    { "--agent": AGENT, "--generation": NUMBER },
    { "--agent": "agent_id", "--generation": "expected_generation" },
  ),
  "grant-member": EDIT(
    "agent.grant_member",
    { "--agent": AGENT, "--workspace": WS, "--workspace-generation": NUMBER },
    { "--agent": "agent_id", "--workspace": "workspace_id", "--workspace-generation": "expected_workspace_generation" },
  ),
  "revoke-member": EDIT(
    "agent.revoke_member",
    { "--agent": AGENT, "--workspace": WS, "--membership-generation": NUMBER },
    {
      "--agent": "agent_id",
      "--workspace": "workspace_id",
      "--membership-generation": "expected_membership_generation",
    },
  ),
}
// attest is a WRITE of live evidence, not a view: it is not revision-bound, so it names everything it was reviewed against: the
// endpoint generation, the CONNECTION (a reconnect makes it refuse), an explicit scope (global is a deliberate word, never a default) and,
// for a registration, the membership generation (a revoke and re-grant makes it refuse).
SPECS["attest"] = {
  one: {
    "--agent": AGENT,
    "--capability": CAPABILITY,
    "--scope": /^(global|[A-Za-z0-9_-]{8,64})$/,
    "--connection": NUMBER,
    "--membership-generation": NUMBER,
    "--binding-generation": NUMBER,
    "--ttl-ms": TTL,
  },
  need: ["--agent", "--capability", "--scope", "--connection", "--binding-generation", "--ttl-ms"],
  op: "agent.attest",
  args: {
    "--agent": "agent_id",
    "--capability": "capability",
    "--scope": "scope",
    "--connection": "expected_connection",
    "--membership-generation": "expected_membership_generation",
    "--binding-generation": "binding_generation",
    "--ttl-ms": "ttl_ms",
  },
  kind: "write",
}
const NUMERIC = new Set([
  "expected_connection",
  "expected_revision",
  "expected_generation",
  "expected_workspace_generation",
  "expected_membership_generation",
  "binding_generation",
  "ttl_ms",
])

interface Parsed {
  action: string
  spec: Spec
  values: Record<string, unknown>
  timeoutMs: number
}
const invalid = () =>
  bad("That agents command is not valid. Nothing was started or changed. See 'opencomms service help'.")

function parse(tokens: string[]): Parsed | Output {
  const [action, ...rest] = tokens
  if (action === "release") return { action, spec: SPECS["review"]!, values: {}, timeoutMs: 10_000 }
  const spec = action === undefined ? undefined : SPECS[action]
  if (!spec) return invalid()
  const values: Record<string, unknown> = {}
  const seen = new Set<string>()
  let timeout: number | undefined
  for (let i = 0; i < rest.length; i++) {
    const token = rest[i]!
    const value = rest[i + 1]
    if (token === "--timeout") {
      if (timeout !== undefined || !NUMBER.test(value ?? "")) return invalid()
      timeout = Math.min(Math.max(Number(value), 500), 60_000)
      i++
      continue
    }
    const pattern = spec.one[token]
    if (!pattern || seen.has(token) || value === undefined || !pattern.test(value)) return invalid()
    seen.add(token)
    const key = spec.args[token]!
    values[key] = key === "declared" ? value.split(",") : NUMERIC.has(key) ? Number(value) : value
    i++
  }
  for (const need of spec.need) if (!seen.has(need)) return invalid()
  // A registration scope names its reviewed membership; global names none (a deliberate choice, not an omission).
  if (action === "attest" && (values["scope"] === "global") !== !seen.has("--membership-generation")) return invalid()
  return { action: action!, spec, values, timeoutMs: timeout ?? 10_000 }
}

/** Agents-related invocations are validated whole, before anything is stripped or opened (one --json at most, anywhere). */
export function validateAgentsInvocation(all: string[]): Output | null {
  const bare = all.filter((token) => token !== "--json")
  const related = bare[0] === "agents" || bare.some((token) => token.startsWith("--agents"))
  if (!related) return null
  if (all.length - bare.length > 1) return invalid()
  if (bare[0] !== "agents") return null // --agents with run/start/status is judged with the other start flags
  const parsed = parse(bare.slice(1))
  if ("ok" in parsed) return invalid()
  // The approval prints for a person: it has no machine-readable form.
  if (parsed.action === "release" && all.includes("--json"))
    return bad(
      "agents release is interactive and prints for a person; it has no --json form. Nothing was started or changed.",
    )
  if (parsed.action === "release" && bare.length !== 2) return invalid()
  return null
}

/** `--agents` is a start option that takes no value, at most once, and only together with --secure and --registry. */
export function agentsFlag(tokens: string[]): { requested: boolean; refusal?: Output } {
  let count = 0
  for (const token of tokens) {
    if (token === "--agents") count++
    else if (token.startsWith("--agents"))
      return {
        requested: false,
        refusal: bad("--agents takes no value and has no variants. Nothing was started or changed."),
      }
  }
  if (count > 1)
    return { requested: false, refusal: bad("--agents was given more than once. Nothing was started or changed.") }
  return { requested: count === 1 }
}

export const NO_AGENTS =
  "This owner does not state an agent catalog. It was left as it is; stop it and start it with --secure --registry --agents."

export const AGENTS_USAGE = [
  "opencomms service agents list|review|members [--agent <id>]|availability --agent <id> --workspace <id> [--capability <name>]   # passive (--json)",
  "opencomms service agents register --name <text> --mode linked|managed|native|external [--declared a,b] --expected-revision <n>",
  "opencomms service agents retire|unbind --agent <id> --generation <n> --expected-revision <n>",
  "opencomms service agents bind|rebind --agent <id> --grant <grant_id> --generation <n> --expected-revision <n>",
  "opencomms service agents grant-member --agent <id> --workspace <id> --workspace-generation <n> --expected-revision <n>",
  "opencomms service agents revoke-member --agent <id> --workspace <id> --membership-generation <n> --expected-revision <n>",
  "opencomms service agents attest --agent <id> --capability <name> --scope global|<registration id> --connection <n> [--membership-generation <n>] --binding-generation <n> --ttl-ms 1000-600000",
  "  attest WRITES live evidence (memory only, expires, lost on restart): copy the connection from 'list' and the membership generation from 'members';",
  "  a reconnect or a membership change makes it refuse. --scope is required; 'global' is a deliberate choice and takes no --membership-generation.",
  "opencomms service agents release                                                    # reviewed approval, a real terminal, no --json",
  "  Needs 'service run|start|status --secure --registry --agents' with the registry released. Each edit is ONE request on a new operator connection with an",
  "  operation id the CLI makes; it is never repeated and a lost reply is outcome unknown (exit 19). No credential is an argument or output.",
].join("\n")

const isPlain = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)
const clean = (value: unknown, max = 300) =>
  typeof value === "string" ? value.replace(/[\u0000-\u001f\u007f-\u009f]/g, " ").slice(0, max) : ""
const hex = (value: unknown, n: number) =>
  typeof value === "string" && /^[0-9a-f]{16,64}$/.test(value) ? value.slice(0, n) : null
const count = (value: unknown) => (Number.isSafeInteger(value) && (value as number) >= 0 ? (value as number) : null)

/** A passive review shown to a person: typed facts only. The owner's one-use decision is never printed, stored or returned. */
function publicReview(raw: Record<string, unknown>): Output {
  const list = (value: unknown, max: number) => (Array.isArray(value) ? value.slice(0, max) : [])
  const catalog = isPlain(raw["catalog"]) ? raw["catalog"] : {}
  const archive = isPlain(raw["archive"]) ? raw["archive"] : {}
  const consequences = isPlain(raw["consequences"]) ? raw["consequences"] : {}
  return {
    ok: true,
    code: "agents_review",
    state: word(raw["state"]),
    reason: word(raw["reason"]),
    purposes: list(raw["purposes"], 3)
      .map((p) => word(p))
      .filter((p) => p !== null),
    guidance: list(raw["guidance"], 8).map((l) => clean(l)),
    catalog: {
      revision: count(catalog["revision"]),
      agents: count(catalog["agents"]),
      memberships: count(catalog["memberships"]),
      digest: hex(catalog["digest"], 16),
      stored_epoch: hex(catalog["epoch"], 12),
    },
    current_epoch: hex(raw["epoch"], 12),
    stored_epoch_matches: typeof raw["stored_epoch_matches"] === "boolean" ? raw["stored_epoch_matches"] : null,
    set: hex(raw["set"], 16),
    archive: {
      used: count(archive["used"]),
      total: count(archive["total"]),
      full: archive["full"] === true,
      unaccounted: count(archive["unaccounted"]),
      already_kept: typeof archive["already_kept"] === "boolean" ? archive["already_kept"] : null,
      kept_as: word(archive["kept_as"]),
      needs_slot: typeof archive["needs_slot"] === "boolean" ? archive["needs_slot"] : null,
    },
    preserves: list(raw["preserves"], 3).map((p) =>
      isPlain(p) ? { record: word(p["record"]), bytes: count(p["bytes"]), sha256: hex(p["sha256"], 16) } : null,
    ),
    history: list(raw["history"], 8).map((h) =>
      isPlain(h) ? { kind: word(h["kind"]), revision: count(h["revision"]) } : null,
    ),
    retained_agent_ids: list(raw["agent_ids"], 64).filter(
      (id): id is string => typeof id === "string" && AGENT.test(id),
    ),
    ids: word(raw["ids"]),
    consequences: Object.fromEntries(
      Object.entries(consequences)
        .slice(0, 3)
        .map(([purpose, lines]) => [word(purpose) ?? "?", list(lines, 8).map((l) => clean(l))]),
    ),
    // Said only when the owner really issued an approval for this review; the handle itself is never kept or shown.
    message:
      typeof raw["decision"] === "string"
        ? "This review applied nothing and changed no catalog state. It did start a short-lived approval on the owner, which expires after 60 seconds and works once. The owner keeps at most 8 pending approvals and drops the oldest when more are made; use 'agents release' to act."
        : "This review applied nothing and changed no catalog state. No approval was started: nothing can be released now.",
  }
}

const word = (value: unknown, max = 64) =>
  typeof value === "string" && /^[A-Za-z0-9_.:-]{1,64}$/.test(value) ? value.slice(0, max) : null

export async function runAgents(
  tokens: string[],
  json: boolean,
  stream: NodeJS.WritableStream,
  io: ServiceIo,
  deps: Deps,
): Promise<number> {
  const finish = (out: Output) => {
    deps.print(out, json, stream)
    return deps.exitFor(out)
  }
  const parsed = parse(tokens)
  if ("ok" in parsed) return finish(parsed)
  const { spec, values, timeoutMs, action } = parsed
  const interactive = action === "release"
  const stdin = io.stdin ?? (process.stdin as PromptInput)
  const out = io.stdout ?? (process.stdout as PromptOutput)
  if (interactive && (stdin.isTTY !== true || out.isTTY !== true))
    return finish(
      bad(
        "agents release needs a real terminal for input and output; it cannot be scripted or piped. Nothing was sent or changed.",
      ),
    )
  let session: Awaited<ReturnType<typeof connect>>
  try {
    session = await connect(timeoutMs)
  } catch (error) {
    return finish(deps.failure(error))
  }
  const { client, status } = session
  const signals: Interrupts = { cancelled: false, lost: false, wake: null }
  const releases: Array<() => void> = []
  if (interactive) {
    const listen =
      io.onInterrupt ?? ((handler: () => void) => (process.on("SIGINT", handler), () => process.off("SIGINT", handler)))
    releases.push(
      listen(() => {
        signals.cancelled = true
        signals.wake?.()
      }),
      client.onClose(() => {
        signals.lost = true
        signals.wake?.()
      }),
    )
  }
  try {
    if (typeof status["agents"] !== "object" || status["agents"] === null)
      return finish({
        ok: false,
        code: "secure_unavailable",
        message: "This owner was not started with --agents. Nothing was changed.",
      })
    const call = async (op: string, args: Record<string, unknown>) =>
      client.call(op, args, timeoutMs) as Promise<Record<string, unknown>>
    if (action === "release") return await release(client, call, io, deps, finish, signals, stdin, out)
    if (spec.rows) {
      const key = spec.rows
      const rows: unknown[] = []
      let offset = 0
      let revision: unknown
      let total: unknown
      try {
        for (let page = 0; page < 80; page++) {
          const reply = await call(spec.op, { ...values, limit: 64, ...(offset > 0 ? { offset, revision } : {}) })
          revision ??= reply["revision"]
          total = reply["total"]
          rows.push(...((reply[key] as unknown[]) ?? []))
          if (typeof reply["next"] !== "number")
            return finish({ ok: true, code: `agents_${action}`, revision, total, [key]: rows })
          offset = reply["next"]
        }
      } catch (error) {
        return finish(refusal(error, deps))
      }
      return finish(bad("The view is larger than this command reads. Nothing was changed."))
    }
    const operation = spec.kind === "edit" ? "op-" + randomBytes(8).toString("hex") : null
    const args = { ...values, ...(operation ? { operation_id: operation } : {}) }
    const unknown = (): Output => ({
      ok: false,
      code: "unavailable",
      outcome: "unknown",
      ...(operation ? { operation_id: operation } : {}),
      message:
        "The reply was lost, invalid or incomplete, or the owner reports the write may or may not have taken effect. Whether it was applied is not known, and nothing was repeated. Run 'opencomms service agents list' and 'members' to see where it stands.",
    })
    try {
      const reply = await call(spec.op, args)
      if (action === "review") return finish(publicReview(reply))
      if (spec.kind === "edit") {
        // An edit counts as done only when the owner's receipt names THIS operation, a real outcome and a revision.
        const receipt = isPlain(reply["receipt"]) ? reply["receipt"] : null
        if (
          !receipt ||
          receipt["operation_id"] !== operation ||
          (receipt["outcome"] !== "applied" && receipt["outcome"] !== "replayed") ||
          !Number.isSafeInteger(receipt["revision"])
        )
          return finish(unknown())
        return finish({
          ok: true,
          code: `agents_${action}`,
          operation_id: operation,
          outcome: receipt["outcome"],
          revision: receipt["revision"],
          ...(isPlain(reply["data"]) ? { data: reply["data"] } : {}),
        })
      }
      if (spec.kind === "write") {
        // Success is claimed only for the binding that was REQUESTED: the same scope, the same connection and the lifetime asked for
        // (a positive, bounded one). Anything missing, malformed or different is an unknown outcome.
        const ttl = values["ttl_ms"]
        if (
          reply["ok"] !== true ||
          reply["scope"] !== values["scope"] ||
          reply["connection"] !== values["expected_connection"] ||
          typeof ttl !== "number" ||
          ttl < 1000 ||
          ttl > 600_000 ||
          reply["expires_in_ms"] !== ttl
        )
          return finish(unknown())
        return finish({
          ok: true,
          code: "agents_attest",
          scope: reply["scope"],
          connection: reply["connection"],
          expires_in_ms: reply["expires_in_ms"],
          message:
            "Live evidence was recorded. It expires, is lost on a restart, and applies only to that connection and scope.",
        })
      }
      return finish({ ok: true, code: `agents_${action}`, ...reply })
    } catch (error) {
      if (error instanceof ServiceError && error.code === "principal_refused") return finish(refusal(error, deps))
      if (spec.kind === "view") return finish(deps.failure(error))
      return finish(unknown())
    }
  } finally {
    for (const done of releases) done()
    client.close()
  }
}

/** The reviewed approval on ONE connection: review, consequences, a fresh phrase, one request. Nothing else is sent. */
async function release(
  client: { call: (op: string, args: Record<string, unknown>, ms?: number) => Promise<unknown> },
  call: (op: string, args: Record<string, unknown>) => Promise<Record<string, unknown>>,
  io: ServiceIo,
  deps: Deps,
  finish: (out: Output) => number,
  signals: Interrupts,
  stdin: PromptInput,
  out: PromptOutput,
): Promise<number> {
  const deadline = Date.now() + Math.min(Math.max(io.promptMs ?? 45_000, 50), 55_000)
  const say = (lines: string[]) => out.write(lines.join("\n") + "\n")
  let review: Record<string, unknown>
  try {
    review = await call("agent.review", {})
  } catch (error) {
    return finish(refusal(error, deps))
  }
  const purposes = Array.isArray(review["purposes"])
    ? review["purposes"].filter((p): p is string => typeof p === "string" && /^[a-z]{1,12}$/.test(p))
    : []
  const archive = (review["archive"] ?? {}) as Record<string, unknown>
  const catalog = (review["catalog"] ?? {}) as Record<string, unknown>
  const lines = (value: unknown) =>
    Array.isArray(value)
      ? value
          .filter((l): l is string => typeof l === "string")
          .slice(0, 8)
          .map((l) => l.slice(0, 300))
      : []
  const history = Array.isArray(review["history"]) ? review["history"].slice(-8) : []
  const ids = Array.isArray(review["agent_ids"])
    ? review["agent_ids"].filter((id): id is string => typeof id === "string" && AGENT.test(id))
    : []
  const preserves = Array.isArray(review["preserves"]) ? review["preserves"].slice(0, 3) : []
  say([
    "",
    `Agent catalog review: ${String(word(review["state"]) ?? "?")}${review["reason"] ? " (" + String(word(review["reason"])) + ")" : ""}`,
    `Stored revision ${String(catalog["revision"] ?? "none")}, ${String(catalog["agents"] ?? 0)} agents, ${String(catalog["memberships"] ?? 0)} memberships, digest ${String(word(catalog["digest"]) ?? "?").slice(0, 16)}`,
    `Epoch: stored ${String(word(catalog["epoch"]) ?? "none").slice(0, 12)}, current ${String(word(review["epoch"]) ?? "none").slice(0, 12)} (${review["stored_epoch_matches"] === true ? "same" : review["stored_epoch_matches"] === false ? "DIFFERENT: the registry started a new epoch" : "no stored catalog"})`,
    `History: ${history.length === 0 ? "none" : history.map((h) => (h && typeof h === "object" ? `${String(word((h as Record<string, unknown>)["kind"]) ?? "?")}@${String((h as Record<string, unknown>)["revision"])}` : "?")).join(", ")}`,
    `Agent ids that would be kept: ${ids.length === 0 ? "none" : ids.length + " (" + ids.slice(0, 4).join(", ") + (ids.length > 4 ? ", ..." : "") + ")"}`,
    `Records that would be replaced, and first kept byte for byte: ${preserves.length === 0 ? "none" : preserves.map((p) => (p && typeof p === "object" ? `${String(word((p as Record<string, unknown>)["record"]) ?? "?")} ${String((p as Record<string, unknown>)["bytes"])} bytes` : "?")).join(", ")}`,
    `Archive slots used ${String(archive["used"] ?? 0)} of ${String(archive["total"] ?? 4)}${archive["needs_slot"] === true ? " (this needs a free one)" : archive["already_kept"] === true ? " (these exact records are already kept: " + String(word(archive["kept_as"]) ?? "?") + ")" : ""}`,
    ...lines(review["guidance"]).map((l) => "  ! " + l),
  ])
  const decision = review["decision"]
  if (purposes.length === 0 || typeof decision !== "string")
    return finish({ ok: false, code: "held", message: "Nothing can be released now. Nothing was changed." })
  const chosen = await ask(
    stdin,
    out,
    `\nType the purpose you approve (${purposes.join(", ")}), or press Enter to cancel: `,
    deadline,
    signals,
  )
  if ("gone" in chosen) return finish(declined(chosen.gone))
  const purpose = chosen.line.trim()
  if (!purposes.includes(purpose)) return finish(declined("cancelled"))
  const consequences = (review["consequences"] ?? {}) as Record<string, unknown>
  say(["", `If you apply "${purpose}":`, ...lines(consequences[purpose]).map((l) => "  - " + l)])
  const set = String(word(review["set"]) ?? "").slice(0, 16)
  const phrase = `apply ${set} ${randomInt(1000, 10_000)}`
  const confirmed = await ask(
    stdin,
    out,
    `\nType "${phrase}" to confirm, anything else cancels: `,
    deadline,
    signals,
    io.quietMs ?? 300,
  )
  if ("gone" in confirmed) return finish(declined(confirmed.gone))
  if (confirmed.line.trim() !== phrase) return finish(declined("cancelled"))
  const operation = "op-" + randomBytes(8).toString("hex")
  try {
    const reply = (await client.call(
      "agent.release",
      { decision, purpose, operation_id: operation },
      20_000,
    )) as Record<string, unknown>
    const receipt = isPlain(reply["receipt"]) ? reply["receipt"] : null
    // Never defaulted: a release counts only when the owner's receipt names THIS operation, a real outcome and a revision.
    if (
      !receipt ||
      receipt["operation_id"] !== operation ||
      (receipt["outcome"] !== "applied" && receipt["outcome"] !== "replayed") ||
      !Number.isSafeInteger(receipt["revision"])
    )
      throw new ServiceError("unavailable", "The reply could not be verified.")
    return finish({
      ok: true,
      code: "agents_released",
      purpose,
      operation_id: operation,
      outcome: receipt["outcome"],
      revision: receipt["revision"],
    })
  } catch (error) {
    if (error instanceof ServiceError && error.code === "principal_refused") return finish(refusal(error, deps))
    return finish({
      ok: false,
      code: "unavailable",
      outcome: "unknown",
      operation_id: operation,
      message:
        "The reply was lost after the request was sent. Whether it was applied is not known, and nothing was repeated. Run 'opencomms service agents review' to see where it stands.",
    })
  }
}
