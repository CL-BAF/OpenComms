/**
 * `opencomms service registry status | review | recover` and the `--registry` option (OC21-A13-T1).
 *
 * Everything here goes through ONE protected operator connection to the owner it names (loopback only, no host, port, token,
 * decision, operation or purpose argument exists). `status` is passive and says what the owner reports, live. `review` asks the
 * owner for its content-free review and applies nothing; it does start the owner's short-lived approval, which replaces any pending
 * one (even at another terminal). `recover` is interactive only: on that same connection it takes a fresh review, shows exactly what
 * it would act on and
 * what each choice means, and sends one request only after the person types the purpose and then `apply <set> <code>` (a fresh code) for that exact review,
 * at a real terminal, within one total deadline. The decision and the operation come from that review and are never shown or
 * accepted as arguments. After the request is sent nothing is ever called declined or clean unless the owner said so, and nothing
 * is repeated.
 */
import { randomInt } from "node:crypto"
import { SecureClient } from "./secure-transport.js"
import { ServiceError } from "./protocol.js"
import { readDiscovery, serviceDir } from "./state.js"

export interface Output {
  ok: boolean
  code: string
  message?: string
  [key: string]: unknown
}

/** The helpers of the service CLI, passed in so this module does not depend on it. */
export interface Deps {
  print(out: Output, json: boolean, stream: NodeJS.WritableStream): void
  failure(error: unknown): Output
  exitFor(out: Output): number
}

/** Real input and output terminals, a total deadline for the whole approval, and nothing else. Injected by tests. */
export interface ServiceIo {
  stdin?: PromptInput
  stdout?: PromptOutput
  /** The one total deadline for review, choice and confirmation. Default 45 s: less than the owner's 60 s decision life. */
  promptMs?: number
  /**
   * After the consequences and the confirmation question are shown, anything that arrives for this long is discarded: only a
   * deliberate answer given after they could be read counts. Default 300 ms; tests that type at once set 0.
   */
  quietMs?: number
  /** Where Ctrl+C arrives: by default the process's SIGINT. Returns how to stop listening. Injected by tests. */
  onInterrupt?: (handler: () => void) => () => void
}
export type PromptInput = NodeJS.ReadableStream & { isTTY?: boolean }
export type PromptOutput = NodeJS.WritableStream & { isTTY?: boolean }

export const REGISTRY_USAGE = [
  "opencomms service run|start --secure --registry   # opt in to registry recovery on the protected service; the registry is HELD on every start",
  "opencomms service status --secure --registry      # passive: the owner's own live statement of capability and hold; confers no authority (--json)",
  "opencomms service registry status [--timeout <ms>]   # the same, read-only; asks the owner nothing else (--json)",
  "opencomms service registry review [--timeout <ms>]   # asks the owner for its content-free review. It applies nothing, but it DOES start a short-lived",
  "                                                    # approval on the owner that replaces any pending one, including one waiting at another terminal (--json)",
  "opencomms service registry recover                   # interactive, at a real terminal for input AND output; it has no --json form (refused before the owner is asked).",
  "                                                    # It reviews, shows what each choice means, asks for the purpose, then for 'apply <set> <code>' with a fresh",
  "                                                    # four-digit code shown only with the consequences; answers typed ahead are ignored. One request is sent.",
  "  A declined approval (Enter, wrong text, Ctrl+C, end of input, timeout, lost connection) prints 'failed declined' (exit 1):",
  "  no approval was sent and nothing was applied, but the owner WAS asked for a review (which may have replaced a pending one).",
  "  After the request is sent a lost or unreadable reply is outcome unknown (exit 19) and nothing is repeated; an owner's refusal is exit 25.",
  "  Other exit codes: 24 owner without the capability or without protection, 21 invalid use / piped terminal, 10 no service running.",
].join("\n")

export const bad = (message: string): Output => ({ ok: false, code: "bad_request", message })

/** `--registry`: exactly this spelling, at most once, never with a value. */
export function registryFlag(tokens: string[]): { requested: boolean; refusal?: Output } {
  let count = 0
  for (const token of tokens) {
    if (token === "--registry") count++
    else if (token.startsWith("--registry"))
      return {
        requested: false,
        refusal: bad("--registry takes no value and has no variants. Nothing was started or changed."),
      }
  }
  if (count > 1)
    return { requested: false, refusal: bad("--registry was given more than once. Nothing was started or changed.") }
  return { requested: count === 1 }
}

/**
 * Registry-related invocations only (anything with a --registry token, and `registry ...`) are checked as a whole BEFORE any flag is
 * stripped or anything is opened: exactly one supported command, each option at most once, a timeout only with its number, nothing
 * trailing. A refusal says nothing about the arguments. Every other invocation is left to the existing parsing, unchanged.
 */
export function validateRegistryInvocation(all: string[]): Output | null {
  // Registry-related means: the command (the first word that is not --json) is `registry`, or any --registry option appears,
  // wherever --json is placed. --json is allowed once in total, as the first word or among the options.
  const bare = all.filter((token) => token !== "--json")
  const related = bare[0] === "registry" || bare.some((token) => token.startsWith("--registry"))
  if (!related) return null
  const invalid = bad(
    "That registry command is not valid. Nothing was started or changed. See 'opencomms service help'.",
  )
  if (all.length - bare.length > 1) return invalid
  const leading = all[0] === "--json"
  const tokens = leading ? all.slice(1) : all
  // After the one leading --json the command itself must come first: no other option may stand in its place.
  if (tokens[0]?.startsWith("--")) return invalid
  const [sub, ...rest] = tokens
  let flags: string[]
  let allowed: string[]
  if (sub === "registry") {
    const [action, ...more] = rest
    if (action !== "status" && action !== "review" && action !== "recover") return invalid
    flags = more
    // The approval is for a person at a terminal and prints for one: it has no machine-readable form, so --json is refused
    // before anything is opened (status and review keep theirs).
    if (action === "recover" && (leading || flags.includes("--json")))
      return bad(
        "registry recover is interactive and prints for a person; it has no --json form. Nothing was started or changed.",
      )
    allowed = action === "recover" ? [] : ["--json", "--timeout"]
  } else if (sub === "run") {
    flags = rest
    allowed = ["--secure", "--registry", "--agents", "--projects", "--json"]
  } else if (sub === "start" || sub === "status") {
    flags = rest
    allowed = ["--secure", "--registry", "--agents", "--projects", "--json", "--timeout"]
  } else return null // another command with --registry: refused by its own, specific message
  const seen = new Set<string>(leading ? ["--json"] : [])
  for (let i = 0; i < flags.length; i++) {
    const token = flags[i]!
    if (!allowed.includes(token) || seen.has(token)) return invalid
    seen.add(token)
    if (token === "--timeout" && !/^\d{1,6}$/.test(flags[++i] ?? "")) return invalid
  }
  return null
}

export interface Facts {
  supported: true
  state: "held" | "released"
  hold: "unconfirmed" | "changed" | null
  authority: "none"
}
/** The registry facts of a protected status answer, or null when the owner does not state them in exactly this shape. */
export function registryOf(status: Record<string, unknown>): Facts | null {
  const value = status["registry"]
  if (typeof value !== "object" || value === null) return null
  const v = value as Record<string, unknown>
  if (
    v["supported"] !== true ||
    (v["state"] !== "held" && v["state"] !== "released") ||
    !(v["hold"] === null || v["hold"] === "unconfirmed" || v["hold"] === "changed") ||
    v["authority"] !== "none" ||
    (v["state"] === "held") !== (v["hold"] !== null)
  )
    return null
  // Only the public facts are built; whatever else the answer carried is never repeated.
  return { supported: true, state: v["state"], hold: v["hold"], authority: "none" } as Facts
}

export const NO_CAPABILITY =
  "This owner does not offer registry recovery (it was not started with --secure --registry, or it is an older build). Nothing was changed."

/** The one connection: the operator's, to the owner announced here, with that owner's own status as proof of capability. */
export async function connect(
  timeoutMs: number,
): Promise<{ client: SecureClient; status: Record<string, unknown>; facts: Facts }> {
  const discovery = readDiscovery(serviceDir())
  if (!discovery) throw new ServiceError("not_running", "No service is announced for this profile.")
  if (!discovery.secure_endpoint)
    throw new ServiceError("secure_unavailable", "This service has no secure channel. It was left as it is.")
  const client = await SecureClient.operator({ timeoutMs })
  try {
    const status = (await client.call("service.status", {}, timeoutMs)) as Record<string, unknown>
    if (status["role"] !== "operator" || status["protocol"] !== 2)
      throw new ServiceError("secure_unavailable", "The secure channel did not answer as the operator.")
    const facts = registryOf(status)
    if (!facts) throw new ServiceError("secure_unavailable", NO_CAPABILITY)
    return { client, status, facts }
  } catch (error) {
    client.close()
    throw error
  }
}

const REASON = /^[a-z_]{1,30}$/
/** What a refusal may say: its typed reason, never free text from anywhere. */
export function refusal(error: unknown, deps: Deps): Output {
  if (error instanceof ServiceError && error.code === "principal_refused") {
    const reason = String(error.detail["reason"] ?? "")
    const held = error.detail["held"]
    const partial = typeof held === "boolean"
    return {
      ok: false,
      code: "principal_refused",
      ...(REASON.test(reason) ? { reason } : {}),
      outcome: partial ? "incomplete" : "refused",
      ...(partial ? { held } : {}),
      message: partial
        ? "The recovery did not finish. It may have partly happened; nothing was repeated. Run 'opencomms service registry review' to see where it stands."
        : "The owner refused the request. Nothing was changed.",
    }
  }
  return deps.failure(error)
}

// ---------------------------------------------------------------------------------------------------------------- review

const DIGEST = /^[0-9a-f]{12}$/
const WORD = /^[a-z_]{1,40}$/
const int = (value: unknown) => (Number.isSafeInteger(value) && (value as number) >= 0 ? (value as number) : null)
const word = (value: unknown) => (typeof value === "string" && WORD.test(value) ? value : null)
const digest = (value: unknown) => (typeof value === "string" && DIGEST.test(value) ? value : null)

interface PublicReview {
  held: string | null
  classification: string | null
  cause: string | null
  purposes: string[]
  revision: number | null
  counts: Record<string, number> | null
  sources: Record<string, { state: string | null; digest: string | null; size: number | null }>
  interruption: { phase: string | null; purpose: string | null } | null
  last_receipt: { outcome: string | null; purpose: string | null } | null
  evidence: {
    sets: number | null
    capacity: number | null
    full: boolean
    partial: number | null
    unrecognised: number | null
  }
  set: string | null
  changed_since_last_review: boolean
  eligible: boolean
  ineligible: string | null
}
/** The allowlisted public view of a review: typed words, counts and short digests only. No identifier of a decision or an operation. */
function publicReview(raw: Record<string, unknown>): PublicReview {
  const obj = (value: unknown): Record<string, unknown> =>
    typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {}
  const counts = raw["counts"] === null ? null : obj(raw["counts"])
  const sources: PublicReview["sources"] = {}
  for (const name of ["identity", "registry", "mark", "intent", "journal"]) {
    const source = obj(obj(raw["sources"])[name])
    sources[name] = { state: word(source["state"]), digest: digest(source["digest"]), size: int(source["size"]) }
  }
  const evidence = obj(raw["evidence"])
  const interruption = raw["interruption"] === null ? null : obj(raw["interruption"])
  const receipt = raw["last_receipt"] === null ? null : obj(raw["last_receipt"])
  return {
    held: word(raw["held"]),
    classification: word(raw["classification"]),
    cause: word(raw["cause"]),
    purposes: Array.isArray(raw["purposes"]) ? raw["purposes"].map(word).filter((p): p is string => p !== null) : [],
    revision: int(raw["revision"]),
    counts: counts
      ? Object.fromEntries(
          Object.entries(counts).flatMap(([k, v]) => (WORD.test(k) && int(v) !== null ? [[k, int(v)!]] : [])),
        )
      : null,
    sources,
    interruption: interruption ? { phase: word(interruption["phase"]), purpose: word(interruption["purpose"]) } : null,
    last_receipt: receipt ? { outcome: word(receipt["outcome"]), purpose: word(receipt["purpose"]) } : null,
    evidence: {
      sets: int(evidence["sets"]),
      capacity: int(evidence["capacity"]),
      full: evidence["full"] === true,
      partial: int(evidence["partial"]),
      unrecognised: int(evidence["unrecognised"]),
    },
    set: digest(raw["set"]),
    changed_since_last_review: raw["changed_since_last_review"] === true,
    eligible: raw["eligible"] === true,
    ineligible: word(raw["ineligible"]),
  }
}

function describe(review: PublicReview): string[] {
  const lines = [
    `Registry state: ${review.held ? "held (" + review.held + ")" : "released"}; found: ${review.classification ?? "unknown"}${review.cause ? " (" + review.cause + ")" : ""}`,
    `Stored revision: ${review.revision ?? "none"}${
      review.counts
        ? "; " +
          Object.entries(review.counts)
            .map(([k, v]) => `${v} ${k}`)
            .join(", ")
        : ""
    }`,
    "Records: " +
      Object.entries(review.sources)
        .map(([name, s]) => `${name} ${s.state ?? "?"}${s.digest ? " " + s.digest : ""}`)
        .join("; "),
    `Evidence archive: ${review.evidence.sets ?? "?"} of ${review.evidence.capacity ?? "?"} slots used${review.evidence.full ? " (full)" : ""}${review.evidence.partial ? `, ${review.evidence.partial} partial` : ""}`,
  ]
  if (review.interruption)
    lines.push(
      `An earlier ${review.interruption.purpose ?? "?"} was interrupted at phase ${review.interruption.phase ?? "?"}.`,
    )
  if (review.last_receipt)
    lines.push(`Last receipt: ${review.last_receipt.purpose ?? "?"} ${review.last_receipt.outcome ?? "?"}.`)
  if (review.changed_since_last_review) lines.push("What is stored changed since the previous review.")
  lines.push(
    review.eligible
      ? `You may choose: ${review.purposes.join(", ")}.   Set ${review.set ?? "?"}`
      : `Nothing can be applied now: ${review.ineligible ?? "unknown"}. Nothing was changed.`,
  )
  return lines
}

/** What a choice does, in plain words: what is lost, what is kept, and that project data is never touched. */
function consequences(purpose: string, review: PublicReview): string[] {
  const common = [
    "Project folders and their files are never read, changed or deleted.",
    "Every earlier grant, selection, session and receipt is retired: clients need new grants. Roots stay only as inactive history until they are revalidated and granted again.",
    "Reviewing again, here or from another terminal, replaces this confirmation: it will then be refused.",
  ]
  const slot = `One of the ${review.evidence.capacity ?? 4} evidence slots is used (${review.evidence.sets ?? "?"} used now), and the records found are preserved there first, byte for byte.`
  switch (purpose) {
    case "initialize":
      return [
        "Starts the registry at revision 1. You confirm that this is a first use; nothing is preserved because nothing was found.",
        ...common,
      ]
    case "reopen":
      return [
        "Keeps the stored registry and its audit and starts a new epoch above everything seen. You confirm that the stored set is the one you expect. No evidence slot is used.",
        ...common,
      ]
    case "recover":
      return ["Starts a new epoch above everything seen because you dispute the stored set.", slot, ...common]
    case "adopt_legacy":
      return ["Adopts a registry that has no commit record, in a new epoch.", slot, ...common]
    case "resume":
      return [
        "Finishes the interrupted transition exactly as the owner recorded it, after proving the whole recorded transition.",
        ...common,
      ]
    case "abandon":
      return [
        "Drops the interrupted attempt. Nothing is released and nothing else changes; the registry stays held.",
        "Reviewing again replaces this confirmation: it will then be refused.",
      ]
    case "cleanup":
      return [
        "Removes only the leftover record of a transition that already finished. The receipt stays as it is and nothing is released.",
        "Reviewing again replaces this confirmation: it will then be refused.",
      ]
    default:
      return common
  }
}

// ---------------------------------------------------------------------------------------------------------------- prompt

export type Answer = { line: string } | { gone: "timeout" | "eof" | "cancelled" | "lost" | "too_long" }

/** What can end an approval early: Ctrl+C, and the owner's connection going away. */
export interface Interrupts {
  cancelled: boolean
  lost: boolean
  /** Called when either happens, so a pending question ends at once. */
  wake: (() => void) | null
}

const LINE_LIMIT = 200

/**
 * One line from the terminal, within the one total deadline. Anything typed before the prompt was shown is discarded, anything after
 * the first line is dropped, a line is bounded before more is accumulated, Ctrl+C (in the input or as a signal), the end of input and
 * the owner's connection going away all end the wait, and the handles are released on every exit, so no answer can be queued ahead
 * of its question and a paused terminal never lingers.
 */
export function ask(
  stdin: PromptInput,
  out: PromptOutput,
  prompt: string,
  deadline: number,
  signals: Interrupts,
  quietMs = 0,
): Promise<Answer> {
  const input = stdin as NodeJS.ReadableStream & { read?: () => unknown; pause(): unknown; resume(): unknown }
  if (signals.cancelled) return Promise.resolve({ gone: "cancelled" })
  if (signals.lost) return Promise.resolve({ gone: "lost" })
  input.pause()
  while (typeof input.read === "function" && input.read() !== null) {
    /* typed ahead of the question: discarded */
  }
  out.write(prompt)
  const shownAt = Date.now()
  return new Promise((resolve) => {
    let buffer = ""
    const finish = (answer: Answer) => {
      clearTimeout(timer)
      signals.wake = null
      stdin.off("data", onData)
      stdin.off("end", onEnd)
      stdin.off("close", onEnd)
      input.pause()
      resolve(answer)
    }
    const onData = (chunk: unknown) => {
      const text = String(chunk)
      // Ctrl+C typed into a terminal in raw mode arrives as the character itself.
      if (text.includes("\u0003")) return finish({ gone: "cancelled" })
      // What arrives before a person could have read the question is not an answer to it (typed ahead, pasted, scripted).
      if (Date.now() - shownAt < quietMs) return
      buffer += text
      const end = buffer.search(/\r?\n/)
      if (end >= 0) return finish({ line: buffer.slice(0, end) })
      if (buffer.length > LINE_LIMIT) finish({ gone: "too_long" })
    }
    const onEnd = () => finish({ gone: "eof" })
    const timer = setTimeout(() => finish({ gone: "timeout" }), Math.max(0, deadline - Date.now()))
    signals.wake = () => finish({ gone: signals.cancelled ? "cancelled" : "lost" })
    stdin.on("data", onData)
    stdin.once("end", onEnd)
    stdin.once("close", onEnd)
    input.resume()
  })
}

export type Declined = "cancelled" | "timeout" | "eof" | "lost" | "too_long"
export const declined = (reason: Declined): Output => ({
  ok: false,
  code: "declined",
  reason,
  // The owner WAS asked for a review (it applies nothing, but it can replace another pending approval); no approval was sent.
  contacted: "review",
  message:
    (reason === "timeout"
      ? "The approval timed out."
      : reason === "eof"
        ? "The terminal closed before the approval was given."
        : reason === "lost"
          ? "The connection to the owner was lost while waiting."
          : reason === "too_long"
            ? "The answer was too long."
            : "Cancelled.") +
    " No approval was sent and nothing was applied or changed. The owner was asked for a review: it applied nothing, but it may have replaced another pending approval.",
})

// ---------------------------------------------------------------------------------------------------------------- commands

const timeoutOf = (value: string | undefined, fallback: number) =>
  Math.min(Math.max(Number(value ?? fallback) || fallback, 500), 60_000)

/** Only `--timeout <ms>` (once) on status and review, nothing on recover; everything else is refused before a connection. */
function options(tokens: string[], allowTimeout: boolean): { timeoutMs: number } | Output {
  let timeout: string | undefined
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]!
    if (allowTimeout && token === "--timeout" && timeout === undefined && /^\d{1,6}$/.test(tokens[i + 1] ?? "")) {
      timeout = tokens[++i]
      continue
    }
    return bad("An option here is not accepted. Nothing was changed.")
  }
  return { timeoutMs: timeoutOf(timeout, 10_000) }
}

export async function runRegistry(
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
  const [action, ...rest] = tokens
  if (action !== "status" && action !== "review" && action !== "recover")
    return finish(bad("Use: opencomms service registry status | review | recover."))
  const parsed = options(rest, action !== "recover")
  if ("ok" in parsed) return finish(parsed)
  const { timeoutMs } = parsed

  if (action === "recover") {
    const stdin = io.stdin ?? (process.stdin as PromptInput)
    const out = io.stdout ?? (process.stdout as PromptOutput)
    if (stdin.isTTY !== true || out.isTTY !== true)
      return finish(
        bad(
          "registry recover needs a real terminal for input and output; it cannot be scripted or piped. Nothing was sent or changed.",
        ),
      )
  }

  let session: Awaited<ReturnType<typeof connect>>
  try {
    session = await connect(timeoutMs)
  } catch (error) {
    return finish(deps.failure(error))
  }
  const { client, status, facts } = session
  // For an approval: Ctrl+C and the owner's connection going away end it wherever it is waiting.
  const signals: Interrupts = { cancelled: false, lost: false, wake: null }
  const releases: Array<() => void> = []
  if (action === "recover") {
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
    const base = {
      service_id: status["service_id"],
      generation: status["generation"],
      incarnation: status["incarnation"],
      registry: facts,
    }
    if (action === "status") return finish({ ok: true, code: "registry_status", ...base, message: statusLine(facts) })
    if (facts.state === "released")
      return finish({
        ok: true,
        code: "registry_released",
        ...base,
        message: "This owner's registry is released. There is nothing to review or apply.",
      })
    let raw: Record<string, unknown>
    try {
      const asked = client.call("registry.review", {}, timeoutMs) as Promise<Record<string, unknown>>
      if (action === "recover") {
        // Ctrl+C or a lost connection while the review is still on its way ends it before a first question is ever asked.
        const gone = new Promise<"gone">((resolve) => {
          signals.wake = () => resolve("gone")
          if (signals.cancelled || signals.lost) resolve("gone")
        })
        const first = await Promise.race([asked.then((value) => ({ value })), gone])
        signals.wake = null
        if (first === "gone") {
          asked.catch(() => undefined)
          return finish(declined(signals.cancelled ? "cancelled" : "lost"))
        }
        raw = first.value
      } else raw = await asked
    } catch (error) {
      return finish(refusal(error, deps))
    }
    const review = publicReview(raw)
    if (action === "review")
      return finish({
        ok: true,
        code: "registry_review",
        ...base,
        review,
        message:
          "This review applied nothing and changed no registry state. It did start a short-lived approval on the owner, which replaces any pending one (even at another terminal) and which a later review replaces; use 'registry recover' to act.",
      })
    return await recover(client, raw, review, io, deps, finish, base, signals)
  } finally {
    for (const release of releases) release()
    client.close()
  }
}

const statusLine = (facts: Facts) =>
  facts.state === "held"
    ? `Registry recovery is available and the registry is HELD (${facts.hold}). Seeing this confers no authority: acting needs an operator connection and an interactive, informed approval.`
    : "Registry recovery is available and the registry is released."

async function recover(
  client: SecureClient,
  raw: Record<string, unknown>,
  review: PublicReview,
  io: ServiceIo,
  deps: Deps,
  finish: (out: Output) => number,
  base: Record<string, unknown>,
  signals: Interrupts,
): Promise<number> {
  const stdin = io.stdin ?? (process.stdin as PromptInput)
  const out = io.stdout ?? (process.stdout as PromptOutput)
  const deadline = Date.now() + Math.min(Math.max(io.promptMs ?? 45_000, 50), 55_000)
  const say = (lines: string[]) => out.write(lines.join("\n") + "\n")
  say(["", ...describe(review)])
  if (!review.eligible)
    return finish({
      ok: false,
      code: "held",
      ...base,
      review,
      message: "Nothing can be applied now. Nothing was changed.",
    })
  const decision = raw["decision"]
  const operation = raw["operation_id"]
  if (typeof decision !== "string" || typeof operation !== "string")
    return finish({
      ok: false,
      code: "held",
      ...base,
      message: "The owner offered no decision for this review. Nothing was changed.",
    })

  const chosen = await ask(
    stdin,
    out,
    `\nType the purpose you approve (${review.purposes.join(", ")}), or press Enter to cancel: `,
    deadline,
    signals,
  )
  if ("gone" in chosen) return finish(declined(chosen.gone))
  const purpose = chosen.line.trim()
  if (!review.purposes.includes(purpose)) return finish(declined("cancelled"))
  say(["", `If you apply "${purpose}":`, ...consequences(purpose, review).map((line) => "  - " + line)])
  // A fresh code, shown only now with the consequences: an answer typed ahead cannot contain it, and anything that arrives before
  // a person could have read the question is discarded.
  const phrase = `apply ${review.set} ${randomInt(1000, 10_000)}`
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

  // One request, on the same connection, with what THIS review issued. Nothing after this point is called declined or clean unless
  // the owner said so.
  try {
    const reply = (await client.call(
      "registry.recover",
      { decision, purpose, operation_id: operation },
      20_000,
    )) as unknown
    // A reply that is not an object is not an answer: whether it was applied is not known.
    if (typeof reply !== "object" || reply === null || Array.isArray(reply))
      throw new ServiceError("unavailable", "The reply could not be read.")
    return finish(answered(reply as Record<string, unknown>, base, purpose))
  } catch (error) {
    if (error instanceof ServiceError && error.code === "principal_refused") return finish(refusal(error, deps))
    // The connection or the owner went away after the request was sent: whether it was applied is not known to this process.
    return finish({
      ok: false,
      code: "unavailable",
      outcome: "unknown",
      ...base,
      message:
        "The reply was lost after the request was sent. Whether it was applied is not known, and nothing was repeated. Run 'opencomms service registry review' to see where it stands.",
    })
  }
}

/** What the owner said about the one request it received: only typed facts, and nothing it did not say. */
function answered(reply: Record<string, unknown>, base: Record<string, unknown>, purpose: string): Output {
  {
    const receipt =
      typeof reply["receipt"] === "object" && reply["receipt"] !== null
        ? (reply["receipt"] as Record<string, unknown>)
        : {}
    const safeReceipt = {
      purpose: word(receipt["purpose"]),
      outcome: word(receipt["outcome"]),
      revision: int(receipt["revision"]),
      slot: int(receipt["slot"]),
    }
    const released = reply["released"] === true
    const code =
      reply["replayed"] === true
        ? "registry_replayed"
        : reply["cleaned"] === true
          ? "registry_cleaned"
          : reply["applied"] === true
            ? "registry_applied"
            : "registry_not_applied"
    return {
      ok: reply["applied"] === true || reply["cleaned"] === true || reply["replayed"] === true,
      code,
      ...base,
      // What the owner says now, not what it said before the request.
      registry: {
        ...(base["registry"] as Facts),
        state: released ? "released" : "held",
        hold: released ? null : (base["registry"] as Facts).hold,
      },
      purpose,
      released,
      receipt: safeReceipt,
      ...(reply["cleanup"] === "pending" ? { cleanup: "pending" } : {}),
      message: released
        ? "Applied. The registry is released; earlier grants and selections stay retired."
        : reply["cleaned"] === true
          ? "Cleaned up. Nothing was released: review again to continue."
          : "Done. The registry is still held: review again to continue.",
    }
  }
}
