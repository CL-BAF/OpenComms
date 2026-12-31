/**
 * How long the service may go on trusting that its folder is private (OC21-A06-E7).
 *
 * Readiness proves the folder and its records are private once. A change of who may read the folder afterwards moves
 * none of the identity the service watches, so this keeps the proof current: a fresh inspection is started from the
 * watchdog at a modest interval, never blocks the service, and its result counts only if it still describes the objects
 * the service published, under the election it still holds, and it arrived in time.
 *
 * The rules, all fail closed:
 *  - Evidence is good for at most `capMs` from the START of the inspection that produced it, measured on the monotonic
 *    clock and the wall clock together (the larger reading wins), so a delayed timer, a sleep or a clock set backwards
 *    cannot make it older than it is allowed to look, and a clock set backwards cannot make it younger.
 *  - On Windows the folder's own metadata can change independently of its records. A change advances the next
 *    regular inspection. It cannot shorten a retry delay or authorize a request.
 *  - Expired evidence is never renewed afterwards, and never authorizes new work. A late answer is dropped.
 *  - A definite loss of protection, or an answer that cannot be tied to the objects asked about, stops the service.
 *  - Only a failure of the inspection itself (it did not start, ran out of time, was stopped) is retried, a bounded
 *    number of times, each start at least `floorMs` after the last, one at a time, inside the evidence window.
 *  - Nothing here runs a child on a request path, and nothing here launches anything a user controls.
 */
import { performance } from "node:perf_hooks"
import { ServiceError } from "./protocol.js"
import {
  checkPosixAccess,
  folderStamp,
  inspectWindowsAsync,
  InspectionUnavailable,
  judgeWindowsAccess,
  prepareAccessCheck,
  type AclReport,
  type StatFacts,
} from "./state.js"

/** The defaults. Options may only shorten them (tests); nothing lengthens them. */
export const ACCESS_INTERVAL_MS = 60_000
export const ACCESS_CAP_MS = 120_000
export const ACCESS_DEADLINE_MS = 15_000
export const ACCESS_FLOOR_MS = 5_000
const JITTER = 0.1
/** How many times in a row an inspection may be retried after the helper itself failed. */
const MAX_RETRIES = 2
/** How many times in a row an answer for objects that changed meanwhile may be set aside before it is a refusal. */
const MAX_OBSOLETE = 3

/** What the service tells this module about itself. */
export interface AccessHooks {
  /** Whether the election is still held, judged now. A check that fails is "no". */
  held(): boolean
  /** The identity of the folder and the records as they are now. */
  subject(): string
  /** The identity as published at readiness; null before it. */
  published(): string | null
  /** The service is stopping or stopped: nothing new starts, nothing late counts. */
  stopping(): boolean
  /** Protection was lost, or cannot be shown: the service must stop. Called at most once. */
  loss(reason: string): void
}

export interface AccessOptions {
  dir: string
  names: string[]
  /** How long the service's own loop waits between ticks (for reporting only). */
  tickMs?: number
  intervalMs?: number
  capMs?: number
  deadlineMs?: number
  floorMs?: number
  /** How long a stop waits for an inspection that does not end. */
  settleMs?: number
  /** Controlled fixtures: which kind of check runs, what is inspected, what the clocks say. */
  platform?: "win32" | "posix"
  inspect?: (paths: string[], signal: AbortSignal) => HelperRun | Promise<AclReport>
  facts?: (path: string) => StatFacts | null
  uid?: () => number | undefined
  mono?: () => number
  wall?: () => number
  random?: () => number
}

/** An inspection and the confirmation that whatever it launched has actually ended (immediately, if nothing was launched). */
export interface HelperRun {
  report: Promise<AclReport>
  settled: Promise<void>
}

interface Stamp {
  mono: number
  wall: number
  folder: string | null
}

const shorter = (requested: number | undefined, limit: number): number =>
  typeof requested === "number" && Number.isFinite(requested) && requested >= 0 ? Math.min(limit, requested) : limit

export class AccessEvidence {
  private readonly platform: "win32" | "posix"
  private readonly interval: number
  private readonly cap: number
  private readonly deadline: number
  private readonly floor: number
  private readonly settle: number
  private readonly mono: () => number
  private readonly wall: () => number
  private readonly random: () => number
  /** The start of the inspection that produced the evidence in force. */
  private evidence: Stamp | null = null
  private lastStart = Number.NEGATIVE_INFINITY
  private nextDue = 0
  /** Only a regular inspection can be brought forward. During an inspection or a retry this stays null. */
  private watchedFolder: string | null = null
  private retries = 0
  private obsolete = 0
  private run: { id: number; controller: AbortController; done: Promise<void> } | null = null
  private sequence = 0
  private lost = false
  private reason: string | null = null
  /** A helper did not end when told to: nothing more is launched. */
  private blocked = false
  private closed = false
  private unsettledHelpers = 0
  /** For reports and tests. */
  starts = 0
  completions = 0

  constructor(
    private readonly options: AccessOptions,
    private readonly hooks: AccessHooks,
  ) {
    this.platform = options.platform ?? (process.platform === "win32" ? "win32" : "posix")
    this.interval = shorter(options.intervalMs, ACCESS_INTERVAL_MS)
    this.cap = shorter(options.capMs, ACCESS_CAP_MS)
    this.deadline = shorter(options.deadlineMs, ACCESS_DEADLINE_MS)
    this.floor = typeof options.floorMs === "number" && options.floorMs >= 0 ? options.floorMs : ACCESS_FLOOR_MS
    this.settle = shorter(options.settleMs, 2000)
    this.mono = options.mono ?? (() => performance.now())
    this.wall = options.wall ?? (() => Date.now())
    this.random = options.random ?? Math.random
  }

  /** Read both clocks now. Taken BEFORE the inspection it describes. */
  begin(): Stamp {
    return {
      mono: this.mono(),
      wall: this.wall(),
      folder: this.platform === "win32" ? folderStamp(this.options.dir) : null,
    }
  }

  /** Readiness: the inspection that started at `stamp` showed the folder private. Counts only inside its window. */
  confirm(stamp: Stamp): boolean {
    // No side effect on a refusal: the caller is in the middle of starting, and ends that start itself.
    if (this.closed || this.lost || this.ageOf(stamp) > this.cap) return false
    this.evidence = stamp
    this.scheduleNext(stamp)
    return true
  }

  /** Whether valid evidence is in force, with no side effect (used to decide readiness). */
  valid(): boolean {
    return !this.closed && !this.lost && this.evidence !== null && this.ageOf(this.evidence) <= this.cap
  }

  /**
   * Whether the proof was still good and unbroken when the stop began and still is now, whether or not the checks have
   * been ended. A stop that asks "is the folder still private" at its very last step asks this.
   */
  holdsAtStop(): boolean {
    return !this.lost && this.evidence !== null && this.ageOf(this.evidence) <= this.cap
  }

  /** Why protection was lost, if it was. */
  get lostReason(): string | null {
    return this.reason
  }

  private ageOf(stamp: Stamp): number {
    // A clock set backwards can only make the wall reading smaller: it never makes the evidence younger.
    return Math.max(this.mono() - stamp.mono, this.wall() - stamp.wall, 0)
  }

  /** The age of the evidence in force, or null when there is none. */
  age(): number | null {
    return this.evidence ? this.ageOf(this.evidence) : null
  }

  /** Whether access is shown to be private, now. An expired answer ends the service and is never renewed. */
  fresh(): boolean {
    if (this.closed || this.lost) return false
    if (!this.evidence) return false
    if (this.ageOf(this.evidence) > this.cap) {
      this.fail("The proof that the service folder is private expired.")
      return false
    }
    return true
  }

  private fail(reason: string): void {
    if (this.lost) return
    this.lost = true
    this.reason = reason
    this.evidence = null
    try {
      this.hooks.loss(reason)
    } catch {
      /* the service is already ending; a failing notice changes nothing */
    }
  }

  private scheduleNext(from: Stamp): void {
    const spread = 1 + (this.random() * 2 - 1) * JITTER
    this.nextDue = from.mono + this.interval * spread
    // Use the start of the successful inspection so a change during it still prompts another check.
    this.watchedFolder = from.folder
    this.retries = 0
  }

  /** Called from the service's own loop. Cheap: it only decides, and starts at most one inspection. */
  tick(): void {
    if (this.closed || this.lost || this.hooks.stopping()) return
    try {
      if (!this.fresh()) return
      if (this.platform === "posix") return this.tickPosix()
      if (this.run || this.blocked) return
      const now = this.mono()
      if (now - this.lastStart < this.floor) return
      if (now < this.nextDue && (this.watchedFolder === null || folderStamp(this.options.dir) === this.watchedFolder))
        return
      if (!this.hooks.held()) return
      const published = this.hooks.published()
      if (published === null || this.hooks.subject() !== published) return // the service's own checks decide this
      this.start()
    } catch {
      // Metadata that cannot be read is a refusal, never an error that escapes the service's own timer.
      this.fail("The folder's metadata could not be read while its permissions were being checked.")
    }
  }

  private tickPosix(): void {
    const stamp = this.begin()
    try {
      checkPosixAccess(
        this.options.dir,
        this.options.names,
        (this.options.uid ?? (() => process.getuid?.()))(),
        this.options.facts,
      )
    } catch (error) {
      return this.fail(error instanceof ServiceError ? error.message : "The folder's permissions could not be checked.")
    }
    if (this.hooks.stopping() || !this.hooks.held()) return
    this.starts++
    this.completions++
    this.evidence = stamp
  }

  private start(): void {
    const id = ++this.sequence
    const controller = new AbortController()
    const stamp = this.begin()
    this.lastStart = stamp.mono
    this.watchedFolder = null
    this.starts++
    const launched = this.hooks.subject()
    // The run is recorded BEFORE the inspection can finish, so a failure that happens at once clears it and cannot leave a
    // stale single-flight record behind.
    const run = { id, controller, done: Promise.resolve() }
    this.run = run
    run.done = this.inspect(id, stamp, launched, controller).catch(() =>
      this.fail("The permissions check failed unexpectedly."),
    )
  }

  private async inspect(id: number, stamp: Stamp, launched: string, controller: AbortController): Promise<void> {
    let outcome: "ok" | "loss" | "infrastructure" | "ambiguous" | "unsettled" = "ok"
    let reason = ""
    const timer = setTimeout(() => controller.abort(), this.deadline)
    timer.unref()
    let helperSettled: Promise<void> = Promise.resolve()
    try {
      const plan = prepareAccessCheck(this.options.dir, this.options.names)
      let report: Promise<AclReport>
      if (this.options.inspect) {
        const made = this.options.inspect(plan.real, controller.signal)
        if (made instanceof Promise) report = made
        else {
          report = made.report
          helperSettled = made.settled
        }
      } else {
        const started = inspectWindowsAsync(plan.real, { signal: controller.signal, timeoutMs: this.deadline })
        report = started.report
        helperSettled = started.settled
      }
      // An inspection that ignores its signal is still cut off at the deadline: the answer is not waited for longer.
      const answer = await Promise.race([
        report,
        new Promise<never>((_, reject) => {
          if (controller.signal.aborted) return reject(new InspectionUnavailable("timeout"))
          controller.signal.addEventListener("abort", () => reject(new InspectionUnavailable("timeout")), {
            once: true,
          })
        }),
      ])
      judgeWindowsAccess(plan.real, answer)
    } catch (error) {
      if (error instanceof InspectionUnavailable) {
        outcome = "infrastructure"
        reason = "The permissions inspection did not complete."
      } else if (error instanceof ServiceError && error.code === "untrusted_path") {
        outcome = "loss"
        reason = error.message
      } else {
        outcome = "ambiguous"
        reason =
          error instanceof ServiceError ? error.message : "The permissions inspection could not be tied to the folder."
      }
    } finally {
      clearTimeout(timer)
    }
    // Whatever was launched must have ENDED, on its own report of having ended: telling it to stop, or hearing that it
    // failed or was cancelled, is not that. Within a bound; if it has not, nothing more is launched and the service stops.
    const ended = await Promise.race([
      // A helper whose confirmation itself fails has not confirmed anything: it is not an end.
      helperSettled.then(
        () => true,
        () => false,
      ),
      new Promise<boolean>((resolve) => setTimeout(() => resolve(false), this.settle).unref()),
    ])
    if (!ended) {
      this.unsettledHelpers++
      this.blocked = true
      outcome = "unsettled"
      reason = "A permissions helper did not end when it was told to."
    }
    this.completions++
    this.finish(id, stamp, launched, outcome, reason)
  }

  /** Apply one result, if and only if it still describes what the service holds. */
  private finish(
    id: number,
    stamp: Stamp,
    launched: string,
    outcome: "ok" | "loss" | "infrastructure" | "ambiguous" | "unsettled",
    reason: string,
  ): void {
    try {
      this.apply(id, stamp, launched, outcome, reason)
    } catch {
      this.fail("The folder's metadata could not be read while its permissions were being checked.")
    }
  }

  private apply(
    id: number,
    stamp: Stamp,
    launched: string,
    outcome: "ok" | "loss" | "infrastructure" | "ambiguous" | "unsettled",
    reason: string,
  ): void {
    if (this.run?.id === id) this.run = null
    if (this.closed || this.lost || this.hooks.stopping()) return // late: nothing it says counts
    // After the work, ownership is checked again. A lost election ends the service, whatever the answer said.
    if (!this.hooks.held()) return this.fail("The election was lost while the folder's permissions were being checked.")
    if (outcome === "loss" || outcome === "ambiguous" || outcome === "unsettled") return this.fail(reason)
    if (outcome === "infrastructure") {
      // Only the inspection itself failed. It is tried again, shortly and a bounded number of times; the evidence in
      // force keeps its own age meanwhile, and the service stops when it has none left.
      if (this.retries < MAX_RETRIES) {
        this.retries++
        this.nextDue = this.mono() + this.floor
      } else this.nextDue = this.lastStart + this.interval
      return
    }
    // A positive answer. It counts only if the objects are still the very ones published, under a lease still held,
    // and it arrived inside its own window (an answer that took longer than allowed, or that outlived its evidence age,
    // is never used late).
    if (!this.evidence || this.ageOf(this.evidence) > this.cap)
      return this.fail("The proof that the service folder is private expired before this answer arrived.")
    const published = this.hooks.published()
    const now = this.hooks.subject()
    if (published === null || now !== published)
      return this.fail("The service folder or its records changed while the permissions were being checked.")
    if (this.ageOf(stamp) > this.deadline) {
      // Too slow: the same as no answer. (A sleep or a stalled loop spanned it.)
      this.nextDue = this.mono() + this.floor
      return
    }
    if (launched !== now) {
      // The objects were replaced and put back during the inspection: it describes neither. Looked at again, a few times.
      if (++this.obsolete >= MAX_OBSOLETE)
        return this.fail("The service folder kept changing while it was being checked.")
      this.nextDue = this.mono() + this.floor
      return
    }
    if (this.ageOf(stamp) > this.cap) return this.fail("The proof that the service folder is private expired.")
    this.obsolete = 0
    // Evidence is only ever replaced by evidence that started later.
    if (!this.evidence || stamp.mono >= this.evidence.mono) this.evidence = stamp
    this.scheduleNext(stamp)
  }

  /**
   * End the checks: nothing new starts, an inspection in flight is told to stop and waited for, within a bound. Returns
   * how many helper processes did not end in time.
   */
  async stop(): Promise<number> {
    this.closed = true
    this.blocked = true
    const run = this.run
    run?.controller.abort()
    if (run) {
      await Promise.race([run.done, new Promise<void>((resolve) => setTimeout(resolve, this.settle + 100).unref())])
    }
    return this.unsettledHelpers
  }

  get inFlight(): boolean {
    return this.run !== null
  }
}
