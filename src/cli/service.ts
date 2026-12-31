/**
 * `opencomms service run | start | status | stop`: the opt-in per-user service.
 *
 * `status` only attaches to a service that is already there. It never starts, creates or changes anything.
 * `stop` goes through the authenticated channel to the exact instance it identified and reports success only
 * once that instance is shown to be gone; nothing is ever ended by process id or by port. No credential appears
 * in an argument, an environment variable, a log or any output, and nothing a peer says before it has proved
 * itself is repeated.
 */
import { spawn } from "node:child_process"
import { basename, join } from "node:path"
import { processIsGone } from "../core/project-lock.js"
import { EXIT_CODES, ServiceError, type FailureCode } from "../service/protocol.js"
import { ServiceClient } from "../service/client.js"
import { SecureClient } from "../service/secure-transport.js"
import { ServiceServer } from "../service/server.js"
import {
  CONTROL_LIMITS,
  assertControlsBounded,
  CREDENTIAL_FILE,
  DISCOVERY_FILE,
  LOCK_FILE,
  STATE_FILE,
  readControl,
  readDiscovery,
  readStopResultPrivately,
  serviceDir,
  verifyPrivate,
} from "../service/state.js"
import { VERSION } from "../version.js"
import { WORKSPACE_USAGE, runWorkspace, validateWorkspaceInvocation } from "../service/workspace-service-edit-cli.js"
import {
  AGENTS_USAGE,
  NO_AGENTS,
  agentsFlag,
  runAgents,
  validateAgentsInvocation,
} from "../service/agents-service-cli.js"
import {
  IDENTITY_UNPROVEN,
  NO_PROJECTS,
  PROJECTS_USAGE,
  WILL_NOT,
  boundTo,
  lifecycleIdentity,
  projectsFlag,
  projectsProof,
  runProjects,
  safeFailure,
  validateProjectsInvocation,
} from "../service/project-service-cli.js"
import {
  NO_CAPABILITY,
  REGISTRY_USAGE,
  registryFlag,
  registryOf,
  runRegistry,
  validateRegistryInvocation,
  type ServiceIo,
} from "../service/workspace-service-cli.js"

export const SERVICE_USAGE = [
  "opencomms service run [--secure [--registry [--agents [--projects]]]]    # run the per-user service in the foreground (this process is the owner)",
  "opencomms service start [--secure [--registry [--agents [--projects]]]] [--timeout <ms>]   # explicitly start it detached; returns when it is really ready",
  "opencomms service status [--secure [--registry [--agents [--projects]]]] # attach read-only to a running service; never starts one",
  "opencomms service stop [--timeout <ms>]    # authenticated stop of the instance found; no kill by pid or port",
  "  add --json for structured output. Failure codes: not_running, already_running, incompatible_protocol,",
  "  unauthorized, stale_stop, stale_discovery, untrusted_path, unsupported_platform, malformed_state, timeout,",
  "  unavailable, incomplete_stop (a stop that was not shown to have finished cleanly; see outcome),",
  "  secure_unavailable (--secure was asked for and cannot be provided; nothing fell back), principal_refused.",
  REGISTRY_USAGE,
  WORKSPACE_USAGE,
  AGENTS_USAGE,
  PROJECTS_USAGE,
].join("\n")

/** What to do about the failures a user can fix, shown wherever the failure is reported. */
const ADVICE: Partial<Record<FailureCode, string>> = {
  untrusted_path:
    "Set OPENCOMMS_CONFIG_DIR to a new folder directly inside your profile folder (one that other accounts cannot read), then run the command again.",
}

interface Output {
  ok: boolean
  code: string
  message?: string
  [key: string]: unknown
}

function print(out: Output, json: boolean, stream: NodeJS.WritableStream): void {
  if (json) stream.write(JSON.stringify(out) + "\n")
  else {
    const { ok, code, message, ...rest } = out
    const extra = Object.entries(rest)
      .map(([key, value]) => `${key}=${typeof value === "object" ? JSON.stringify(value) : String(value)}`)
      .join(" ")
    stream.write(`${ok ? "ok" : "failed"} ${code}${message ? ": " + message : ""}${extra ? "  " + extra : ""}\n`)
  }
}

/** Only these details are ever shown, only as plain values, and never in place of the code or the outcome. */
const SAFE_DETAIL = new Set(["preserved", "records", "stale_record", "service_min", "service_max", "last"])
export const describeFailure = (error: unknown): Output => failure(error)
const failure = (error: unknown): Output => {
  if (error instanceof ServiceError) {
    const detail: Record<string, unknown> = {}
    for (const [key, value] of Object.entries(error.detail))
      if (
        SAFE_DETAIL.has(key) &&
        (typeof value === "string" || typeof value === "number" || typeof value === "boolean" || Array.isArray(value))
      )
        detail[key] = Array.isArray(value) ? value.filter((item) => typeof item === "string").slice(0, 8) : value
    const advice = ADVICE[error.code]
    return { ...detail, ok: false, code: error.code, message: error.message + (advice ? " " + advice : "") }
  }
  return { ok: false, code: "unavailable", message: "The service command failed." }
}

const exitFor = (out: Output): number => (out.ok ? 0 : (EXIT_CODES[out.code as FailureCode] ?? 1))

const flag = (tokens: string[], name: string): string | undefined => {
  const at = tokens.indexOf(name)
  return at >= 0 ? tokens[at + 1] : undefined
}
const bounded = (value: string | undefined, fallback: number, min: number, max: number) =>
  Math.min(Math.max(Number(value ?? fallback) || fallback, min), max)

/** How to run this same program as a service child: the Node script, or the packaged executable itself. */
function selfCommand(): { command: string; args: string[] } {
  const exe = process.execPath
  return /^node(\.exe)?$/i.test(basename(exe)) ? { command: exe, args: [process.argv[1]!] } : { command: exe, args: [] }
}

/** A client attached and asked for the service's own status, then detached. */
async function probe(timeoutMs: number): Promise<{
  service: Record<string, unknown>
  verified?: { incarnation: string; service_id?: string; generation?: number }
}> {
  const client = await ServiceClient.connect({ name: "status", timeoutMs })
  try {
    // The status is the respondent's own statement; the connection's handshake is what was proved to this client.
    return {
      service: (await client.call("service.status")) as Record<string, unknown>,
      verified: {
        incarnation: client.info.incarnation,
        service_id: client.info.service_id,
        generation: client.info.generation,
      },
    }
  } finally {
    client.close()
  }
}

async function runForeground(
  json: boolean,
  stream: NodeJS.WritableStream,
  secure = false,
  registry = false,
  agents = false,
  projects = false,
): Promise<number> {
  const server = new ServiceServer({
    version: VERSION,
    ...(secure ? { secure: true } : {}),
    ...(registry ? { registry: true } : {}),
    ...(agents ? { agents: true } : {}),
    ...(projects ? { projects: true } : {}),
  })
  let discovery
  try {
    discovery = await server.start()
  } catch (error) {
    const out = failure(error)
    print(out, json, stream)
    return exitFor(out)
  }
  const stop = () => void server.stop("signal").catch(() => undefined)
  process.once("SIGINT", stop)
  process.once("SIGTERM", stop)
  print(
    {
      ok: true,
      code: "running",
      service_id: discovery.service_id,
      generation: discovery.generation,
      incarnation: discovery.incarnation,
      endpoint: discovery.endpoint,
      ...(discovery.secure_endpoint ? { secure: true } : {}),
      // The capability and the initial hold, as the protected status states them.
      ...(server.registryFacts() ? { registry: server.registryFacts() } : {}),
      ...(server.projectFacts() ? { projects: server.projectFacts() } : {}),
    },
    json,
    stream,
  )
  await server.whenStopped()
  process.off("SIGINT", stop)
  process.off("SIGTERM", stop)
  // Zero only for an end that was asked for and finished cleanly. Anything else is said, once, as its own typed line (the
  // first line stays exactly as it was), and the exit code is not zero.
  const cause = server.stopCause
  const summary = server.stopSummary
  const asked = cause === "requested" || cause === "signal" || cause === "local"
  const clean =
    summary !== null &&
    !summary.cleanup_failed &&
    !summary.protection_lost &&
    !summary.helper_accounting_failed &&
    summary.unsettled === 0 &&
    summary.helpers === 0
  if (asked && clean) return 0
  const out: Output = asked
    ? {
        ok: false,
        code: "incomplete_stop",
        outcome: summary?.cleanup_failed
          ? "cleanup_failed"
          : summary && (summary.unsettled > 0 || summary.helpers > 0 || summary.helper_accounting_failed)
            ? "unsettled"
            : "protection_lost",
        unsettled: summary?.unsettled ?? 0,
        helpers: summary?.helpers ?? 0,
        message: "The service stopped, but its shutdown did not finish cleanly.",
      }
    : {
        ok: false,
        code: "unavailable",
        reason: cause ?? "unknown",
        message: "The service stopped on its own because it could no longer vouch for itself.",
      }
  print(out, json, stream)
  return exitFor(out)
}

/**
 * Secure readiness is a positive, current round trip as the operator, over the secure channel, with the same service, instance,
 * generation, role and protocol the plain channel just reported: a running service and a discovery field establish nothing
 * (and a service that cannot be reached securely is never taken over, stopped or replaced for it).
 */
async function secureReady(service: Record<string, unknown>, timeoutMs: number): Promise<Record<string, unknown>> {
  const client = await SecureClient.operator({ timeoutMs })
  try {
    const answer = (await client.call("service.status", {}, timeoutMs)) as Record<string, unknown>
    if (
      answer["role"] !== "operator" ||
      answer["protocol"] !== 2 ||
      answer["service_id"] !== service["service_id"] ||
      answer["generation"] !== service["generation"] ||
      answer["incarnation"] !== service["incarnation"]
    )
      throw new ServiceError("secure_unavailable", "The secure channel is not the service that is running.")
    return answer
  } finally {
    client.close()
  }
}

/** The agreed, reprojected facts of a --projects answer. Only known fields; nothing else the peer said. */
function proofFields(answer: Record<string, unknown>): Record<string, unknown> {
  const proof = projectsProof(answer)
  return proof ? { registry: proof.registry, agents: proof.agents, projects: proof.projects } : {}
}

async function start(tokens: string[], json: boolean, stream: NodeJS.WritableStream): Promise<number> {
  const secure = tokens.includes("--secure")
  const registry = registryFlag(tokens).requested
  const agents = agentsFlag(tokens).requested
  const projects = projectsFlag(tokens).requested
  const timeoutMs = bounded(flag(tokens, "--timeout"), 15_000, 1000, 120_000)
  const finish = (out: Output) => {
    print(out, json, stream)
    return exitFor(out)
  }
  // The folder is judged here, before anything is spawned, so a problem the user can fix is reported with its advice.
  try {
    verifyPrivate(serviceDir(), [STATE_FILE, LOCK_FILE, DISCOVERY_FILE, CREDENTIAL_FILE], true)
  } catch (error) {
    return finish(failure(error))
  }
  // A service that is already there is reported as such, and nothing is spawned. If a secure channel was asked for, the
  // running one must announce a valid one; an older or non-secure owner is never replaced, stopped or asked for a key.
  try {
    const running = await probe(2000)
    // With --projects only the identity the VERIFIED handshake proved is ever reported, and a record that disagrees with it is a
    // refusal. It is never permission to start another service, and the running one is left as it is.
    const identity = projects ? lifecycleIdentity(running.service, running.verified) : null
    if (projects && !identity) return finish({ ok: false, code: "secure_unavailable", message: IDENTITY_UNPROVEN })
    let registryAnswer: Record<string, unknown> | undefined
    if (secure) {
      try {
        if (!readDiscovery(serviceDir())?.secure_endpoint)
          throw new ServiceError("secure_unavailable", "A service is already running here without a secure channel.")
        const answer = await secureReady(running.service, 4000)
        if (registry && !registryOf(answer)) throw new ServiceError("secure_unavailable", NO_CAPABILITY)
        if (agents && typeof answer["agents"] !== "object") throw new ServiceError("secure_unavailable", NO_AGENTS)
        // The registry, the catalog and the project view must each be stated field by field and agree with one another.
        if (projects && !projectsProof(answer)) throw new ServiceError("secure_unavailable", NO_PROJECTS)
        registryAnswer = answer
      } catch (error) {
        return finish({
          ok: false,
          code: "secure_unavailable",
          message:
            // A projects request never repeats a peer's own sentence: only a fixed one.
            projects
              ? NO_PROJECTS
              : (error instanceof ServiceError ? error.message : "The secure channel could not be proven.") +
                ` The running service was left as it is; stop it and start it with ${registry ? "--secure --registry" : "--secure"}.`,
        })
      }
    }
    return finish({
      ok: true,
      code: "already_running",
      started: false,
      ...(secure ? { secure: true } : {}),
      // With --projects every fact is the reprojected, agreed one. Without it nothing here changed.
      ...(projects && registryAnswer
        ? { ...proofFields(registryAnswer), will_not: WILL_NOT }
        : {
            ...(registry && registryAnswer ? { registry: registryOf(registryAnswer) } : {}),
            ...(agents && registryAnswer ? { agents: registryAnswer["agents"] } : {}),
          }),
      service: identity ?? running.service,
    })
  } catch (error) {
    if (
      !(error instanceof ServiceError) ||
      !["not_running", "timeout", "stale_discovery", "unavailable"].includes(error.code)
    )
      return finish(projects ? safeFailure(error) : failure(error))
  }
  const { command, args } = selfCommand()
  const child = spawn(
    command,
    [
      ...args,
      "service",
      "run",
      ...(secure ? ["--secure"] : []),
      ...(registry ? ["--registry"] : []),
      ...(agents ? ["--agents"] : []),
      ...(projects ? ["--projects"] : []),
      "--json",
    ],
    {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
    },
  )
  let childExit: number | null | undefined
  child.once("exit", (code) => (childExit = code ?? -1))
  child.once("error", () => (childExit = -1))
  child.unref()
  /** Only the child created here is ever ended, and only if it is still running, then briefly waited for. */
  const cleanup = async () => {
    if (childExit === undefined) {
      child.kill()
      const until = Date.now() + 2000
      while (childExit === undefined && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 20))
    }
  }
  const failed = async (out: Output) => {
    await cleanup()
    return finish(out)
  }
  const until = Date.now() + timeoutMs
  const fatal = new Set<string>([
    "untrusted_path",
    "unsupported_platform",
    "malformed_state",
    "incompatible_protocol",
    "unauthorized",
  ])
  let last: ServiceError | null = null
  while (Date.now() < until) {
    try {
      const running = await probe(1500)
      const identity = projects ? lifecycleIdentity(running.service, running.verified) : null
      if (projects && !identity) return failed({ ok: false, code: "secure_unavailable", message: IDENTITY_UNPROVEN })
      // A secure start is ready only after a positive operator round trip over the secure channel to THIS instance.
      const answer = secure ? await secureReady(running.service, 2500) : undefined
      // Whichever instance won the election, a registry request is answered by what THAT instance reports.
      if (registry && !(answer && registryOf(answer)))
        return failed({ ok: false, code: "secure_unavailable", message: NO_CAPABILITY })
      if (agents && !(answer && typeof answer["agents"] === "object"))
        return failed({ ok: false, code: "secure_unavailable", message: NO_AGENTS })
      if (projects && !(answer && projectsProof(answer)))
        return failed({ ok: false, code: "secure_unavailable", message: NO_PROJECTS })
      // Several concurrent starts report one service: only the child that won the election says started.
      return finish({
        ok: true,
        code: "running",
        started: (running.service as { pid?: number }).pid === child.pid,
        ...(secure ? { secure: true } : {}),
        ...(projects && answer
          ? { ...proofFields(answer), will_not: WILL_NOT }
          : {
              ...(registry && answer ? { registry: registryOf(answer) } : {}),
              ...(agents && answer ? { agents: answer["agents"] } : {}),
            }),
        service: identity ?? running.service,
      })
    } catch (error) {
      if (!(error instanceof ServiceError)) return failed(projects ? safeFailure(error) : failure(error))
      last = error
      if (fatal.has(error.code)) return failed(projects ? safeFailure(error) : failure(error))
    }
    if (childExit !== undefined && childExit !== 0 && childExit !== EXIT_CODES.already_running) {
      const code = (Object.entries(EXIT_CODES).find(([, value]) => value === childExit)?.[0] ??
        "unavailable") as FailureCode
      return failed(failure(new ServiceError(code, "The service process ended before it was ready.")))
    }
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  return failed({
    ok: false,
    code: "timeout",
    message: "The service was not ready in time.",
    ...(last ? { last: last.code } : {}),
  })
}

/**
 * Whether the instance with this incarnation is gone. Only two things prove it: nothing is announced and nothing
 * answers (`not_running`), or a service that proved itself is a different instance. Any other failure leaves
 * the question open.
 */
/** none: no election record. live: its owner is a running process. dead: that process is gone. unknown: unreadable. */
function electionState(): "none" | "live" | "dead" | "unknown" {
  try {
    // The same bounded, link-refusing read every other service record gets.
    const stored = readControl(join(serviceDir(), LOCK_FILE), CONTROL_LIMITS[LOCK_FILE]!)
    if (stored === null) return "none"
    const owner = JSON.parse(stored.toString("utf8")) as { pid?: unknown }
    if (!Number.isSafeInteger(owner.pid) || (owner.pid as number) <= 0) return "unknown"
    return processIsGone(owner.pid as number) ? "dead" : "live"
  } catch {
    return "unknown"
  }
}
/** Whether something may still hold the election. An unreadable record counts as held. */
const electionHeld = (): boolean => ["live", "unknown"].includes(electionState())

/**
 * What can be said about one instance right now. `present` only when that very instance answered an authenticated status
 * (a proven same respondent). `gone` when nothing answers and no record or election still names it, or when a different
 * instance answers. Anything else (a probe that failed, timed out or was refused, a record still there) is `unknown`.
 */
export type Observation = "gone" | "present" | "unknown"
export async function observeInstance(
  incarnation: string,
  perAttemptMs: number,
  deps: {
    probe: (ms: number) => Promise<{ service: Record<string, unknown>; verified?: { incarnation: string } }>
    announced: () => string | undefined
    electionHeld: () => boolean
  } = { probe, announced: () => readDiscovery(serviceDir())?.incarnation, electionHeld },
): Promise<Observation> {
  try {
    const answer = await deps.probe(perAttemptMs)
    const said = (answer?.service as { incarnation?: unknown } | null | undefined)?.incarnation
    // A respondent's identity must be present and well formed, and must be the one its own verified connection proved. A
    // missing, mistyped or contradicting identity settles nothing: that is `unknown`, never "gone" and never "present".
    if (typeof said !== "string" || !/^[0-9a-f]{32}$/.test(said)) return "unknown"
    if (answer.verified !== undefined && answer.verified.incarnation !== said) return "unknown"
    return said !== incarnation ? "gone" : "present"
  } catch (error) {
    if (!(error instanceof ServiceError) || error.code !== "not_running") return "unknown"
    // Nothing answered. It is gone only if the record no longer names it and nobody still holds the election:
    // a missing record beside a live owner is a service that is still there, not a stopped one.
    return deps.announced() !== incarnation && !deps.electionHeld() ? "gone" : "unknown"
  }
}

export async function goneProof(
  incarnation: string,
  perAttemptMs: number,
  deps?: Parameters<typeof observeInstance>[2],
): Promise<boolean> {
  return (await observeInstance(incarnation, perAttemptMs, deps)) === "gone"
}

/** A failure of the connection itself, as opposed to the service saying no: the reply may or may not have been sent. */
const lostResponse = (error: unknown): boolean =>
  error instanceof ServiceError &&
  (error.code === "timeout" || error.code === "unavailable" || /did not carry a valid proof/.test(error.message))

async function stop(tokens: string[], json: boolean, stream: NodeJS.WritableStream): Promise<number> {
  const timeoutMs = bounded(flag(tokens, "--timeout"), 10_000, 1000, 120_000)
  const finish = (out: Output) => {
    print(out, json, stream)
    return exitFor(out)
  }
  let client: ServiceClient
  try {
    client = await ServiceClient.connect({ name: "stop", timeoutMs })
  } catch (error) {
    return finish(failure(error))
  }
  const { service_id: serviceId, generation, incarnation } = client.info
  let reply: { unsettled: number } | undefined
  let lost = false
  try {
    reply = (await client.call("service.stop", {
      expected: { service_id: serviceId, generation, incarnation },
    })) as { unsettled: number }
  } catch (error) {
    // The service saying no (a stale stop, a refusal) is reported as it is. A reply that never arrived is not retried and
    // not guessed at: whether the stop was accepted is not known to this caller.
    if (!lostResponse(error)) return finish(failure(error))
    lost = true
  } finally {
    client.close()
  }
  // The acknowledgement is not the end: only the SAME instance is watched, and only its own end counts.
  const until = Date.now() + timeoutMs
  let gone = false
  let last: Observation = "unknown"
  while (!gone && Date.now() < until) {
    last = await observeInstance(incarnation, 500)
    gone = last === "gone"
    if (!gone) await new Promise((resolve) => setTimeout(resolve, 50))
  }
  if (!gone)
    return finish(
      lost
        ? {
            ok: false,
            code: "incomplete_stop",
            outcome: "unconfirmed",
            // Present only if that very instance was last seen answering; an inconclusive probe is not "still there".
            owner: last === "present" ? "present" : "unknown",
            incarnation,
            message:
              last === "present"
                ? "The reply to the stop was lost and the service is still there. Nothing was retried. Check it with status."
                : "The reply to the stop was lost and the service could not be observed. Nothing was retried. Check it with status.",
          }
        : {
            ok: false,
            code: "timeout",
            message: "The stop was accepted but the service was not shown to be gone in time. Check it with status.",
            unsettled: reply?.unsettled ?? 0,
            incarnation,
          },
    )
  if (lost)
    return finish({
      ok: false,
      code: "incomplete_stop",
      outcome: "unconfirmed",
      owner: "gone",
      incarnation,
      message:
        "The reply to the stop was lost. The service is gone, but this stop was not confirmed. Nothing was retried.",
    })
  // The owner is gone. How it ended is what ITS OWN record says, for this exact instance and nobody else's. No record, an
  // unreadable one, or one for another instance (an older service that writes none, an owner that died, a stop that lost
  // protection before it could write) is never reported as clean.
  const record = readStopResultPrivately(serviceDir())
  const mine =
    record !== null &&
    record !== "damaged" &&
    record.service_id === serviceId &&
    record.generation === generation &&
    record.incarnation === incarnation
      ? record
      : null
  if (mine?.outcome === "complete" && mine.unsettled === 0 && mine.helpers === 0)
    return finish({ ok: true, code: "stopped", unsettled: 0, helpers: 0, incarnation })
  return finish({
    ok: false,
    code: "incomplete_stop",
    outcome: mine ? mine.outcome : "unknown",
    ...(mine ? { unsettled: mine.unsettled, helpers: mine.helpers } : {}),
    owner: "gone",
    incarnation,
    message: mine
      ? "The service is gone, but its shutdown did not finish cleanly."
      : "The service is gone, but how it ended was not recorded, so the stop is not confirmed.",
  })
}

/**
 * Prove the operator's own route to the secure channel, with nothing secret in the output: the credential is read from the
 * private service folder, used for one TLS 1.3 connection, and only what the service says about itself is printed. A
 * service without a secure channel is reported as such and left alone.
 */
async function secureStatus(
  tokens: string[],
  json: boolean,
  stream: NodeJS.WritableStream,
  registry = false,
  agents = false,
  projects = false,
): Promise<number> {
  const timeoutMs = bounded(flag(tokens, "--timeout"), 10_000, 500, 60_000)
  const finish = (out: Output) => {
    print(out, json, stream)
    return exitFor(out)
  }
  const discovery = readDiscovery(serviceDir())
  if (!discovery) return finish(failure(new ServiceError("not_running", "No service is announced for this profile.")))
  if (!discovery.secure_endpoint)
    return finish(
      failure(new ServiceError("secure_unavailable", "This service has no secure channel. It was left as it is.")),
    )
  let client: SecureClient | undefined
  try {
    client = await SecureClient.operator({ timeoutMs })
    const status = (await client.call("service.status", {}, timeoutMs)) as Record<string, unknown>
    if (projects) {
      // A projects status is the operator's own, from the exact announced service, and states every fact field by field.
      if (!boundTo(status, discovery))
        return finish({
          ok: false,
          code: "secure_unavailable",
          message: "The secure channel did not answer as the operator of the announced service.",
        })
      const proof = projectsProof(status)
      if (!proof) return finish({ ok: false, code: "secure_unavailable", message: NO_PROJECTS })
      return finish({
        ok: true,
        code: "running",
        secure: true,
        registry: proof.registry,
        agents: proof.agents,
        projects: proof.projects,
        will_not: WILL_NOT,
        role: "operator",
        protocol: 2,
        service_id: discovery.service_id,
        generation: discovery.generation,
        incarnation: discovery.incarnation,
      })
    }
    const facts = registryOf(status)
    // A registry request is never silently ignored: an owner that does not state the capability is a failure, not a success.
    if (registry && !facts) return finish({ ok: false, code: "secure_unavailable", message: NO_CAPABILITY })
    if (agents && typeof status["agents"] !== "object")
      return finish({ ok: false, code: "secure_unavailable", message: NO_AGENTS })
    return finish({
      ok: true,
      code: "running",
      secure: true,
      ...(facts ? { registry: facts } : {}),
      ...(typeof status["agents"] === "object" ? { agents: status["agents"] } : {}),
      role: status["role"],
      protocol: status["protocol"],
      service_id: status["service_id"],
      generation: status["generation"],
      incarnation: status["incarnation"],
      grants: status["grants"],
    })
  } catch (error) {
    return finish(projects ? safeFailure(error) : failure(error))
  } finally {
    client?.close()
  }
}

export async function runService(
  tokens: string[],
  stream: NodeJS.WritableStream = process.stdout,
  io: ServiceIo = {},
): Promise<number> {
  const json = tokens.includes("--json")
  const refuse = (out: Output) => {
    print(out, json, stream)
    return exitFor(out)
  }
  // Registry-related requests are validated as a whole first, before anything is stripped, opened or started.
  const invalid =
    validateRegistryInvocation(tokens) ??
    validateWorkspaceInvocation(tokens) ??
    validateAgentsInvocation(tokens) ??
    validateProjectsInvocation(tokens)
  if (invalid) return refuse(invalid)
  const [sub, ...rest] = tokens.filter((token) => token !== "--json")
  // A registry request is never silently ignored: it is valid only as the exact option, once, with --secure, on run, start or
  // status, and refused before anything is touched anywhere else.
  const wanted = registryFlag(rest)
  if (wanted.refusal) return refuse(wanted.refusal)
  if (wanted.requested) {
    if (!["run", "start", "status"].includes(sub ?? ""))
      return refuse({
        ok: false,
        code: "bad_request",
        message: `service ${sub ?? ""} does not take --registry. Nothing was changed.`,
      })
    if (!rest.includes("--secure"))
      return refuse({
        ok: false,
        code: "secure_unavailable",
        message: "--registry needs --secure (the protected channel). Nothing was started or changed.",
      })
  }
  // The agent catalog is the same kind of opt-in: exactly "--agents", once, with --secure AND --registry, on run, start or status.
  const agentsWanted = agentsFlag(rest)
  if (agentsWanted.refusal) return refuse(agentsWanted.refusal)
  if (agentsWanted.requested) {
    if (!["run", "start", "status"].includes(sub ?? ""))
      return refuse({
        ok: false,
        code: "bad_request",
        message: `service ${sub ?? ""} does not take --agents. Nothing was changed.`,
      })
    if (!rest.includes("--secure") || !rest.includes("--registry"))
      return refuse({
        ok: false,
        code: "secure_unavailable",
        message:
          "--agents needs --secure and --registry (the protected channel and the same registry). Nothing was started or changed.",
      })
  }
  try {
    switch (sub) {
      case "agents":
        return await runAgents(rest, json, stream, io, { print, failure, exitFor })
      case "projects":
        return await runProjects(rest, json, stream, io, { print, failure, exitFor })
      case "registry":
        return await runRegistry(rest, json, stream, io, { print, failure, exitFor })
      case "workspace":
        return await runWorkspace(rest, json, stream, { print, failure, exitFor })
      case "run":
        return await runForeground(
          json,
          stream,
          rest.includes("--secure"),
          wanted.requested,
          agentsWanted.requested,
          rest.includes("--projects"),
        )
      case "start":
        return await start(rest, json, stream)
      case "stop":
        // Stopping is the plain owner path only. The flag is refused before anything is touched: nothing is stopped, and no
        // plain stop is quietly done in its name.
        if (rest.includes("--secure")) {
          const out: Output = {
            ok: false,
            code: "bad_request",
            message:
              "service stop does not take --secure: stopping is the owner's plain operation. Run service stop without it.",
          }
          print(out, json, stream)
          return exitFor(out)
        }
        return await stop(rest, json, stream)
      case "status": {
        if (rest.includes("--secure"))
          return await secureStatus(
            rest,
            json,
            stream,
            wanted.requested,
            agentsWanted.requested,
            rest.includes("--projects"),
          )
        try {
          const { service } = await probe(bounded(flag(rest, "--timeout"), 5000, 500, 60_000))
          print({ ok: true, code: "running", service }, json, stream)
          return 0
        } catch (error) {
          // Nothing is announced. Whether anything is running is only "no" if the election record agrees.
          if (error instanceof ServiceError && error.code === "not_running") {
            // An oversized, linked or non-ordinary record is reported as such, not as "nothing is there".
            assertControlsBounded(serviceDir())
            const election = electionState()
            if (election === "live" || election === "unknown") {
              const out = {
                ok: false,
                code: "unavailable",
                message:
                  election === "live"
                    ? "A process holds the service election but no service is announced. Try again shortly."
                    : "The election record cannot be read, so it is not known whether a service is running. Nothing was changed.",
              }
              print(out, json, stream)
              return exitFor(out)
            }
          }
          throw error
        }
      }
      case undefined:
      case "--help":
      case "-h":
      case "help":
        stream.write(SERVICE_USAGE + "\n")
        return sub === undefined ? EXIT_CODES.bad_request : 0
      default:
        print(
          { ok: false, code: "bad_request", message: `Unknown service command "${String(sub).slice(0, 40)}".` },
          json,
          stream,
        )
        return EXIT_CODES.bad_request
    }
  } catch (error) {
    const out = failure(error)
    print(out, json, stream)
    return exitFor(out)
  }
}
