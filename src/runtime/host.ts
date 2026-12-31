/**
 * Owns the native runtime for the coordinator's selected project. Selecting a project opens nothing: the runtime opens
 * only when an operator asks (an explicit activation, or a first message to a project with nothing waiting), closes on
 * project switch, and never opens twice for one project: a second process gets a clear "busy" answer instead.
 */
import { randomUUID } from "node:crypto"
import { resolve } from "node:path"
import { inspectRuntime, passiveView, type Activation, type Inspection } from "./passive.js"
import {
  NativeRuntime,
  RuntimeError,
  UnconfirmedDeploymentError,
  type RuntimeDeps,
  type WorkTargets,
} from "./runtime.js"
import type { RuntimeEvent } from "./model.js"

/** The fixed answer for a command that would release a stored backlog. Only a count, never the messages. */
function activationRequired(queued: number, unknown: boolean): RuntimeError {
  return new RuntimeError(
    unknown
      ? "This project has stored messages that could not be read and may be waiting to be delivered. Activate its native runtime explicitly first (opencomms runtime start)."
      : `This project has ${queued} stored message${queued === 1 ? "" : "s"} waiting to be delivered. Activate its native runtime explicitly first (opencomms runtime start), then repeat this.`,
    "conflict",
    { reason: "activation_required", queued, ...(unknown ? { queued_unknown: true } : {}) },
  )
}

export interface RuntimeHostOptions {
  isEmergencyStopped?: () => boolean
  /** Tests inject dependencies; production uses settings and OS credential storage. */
  deps?: Partial<RuntimeDeps>
  onEvent?: (event: RuntimeEvent) => void
}

export class RuntimeHost {
  private runtime: NativeRuntime | null = null
  private pendingStart: string | null = null
  private project: string | null = null
  private failure: string | null = null
  private unsubscribe: (() => void) | null = null
  private readonly waiters = new Set<() => void>()
  /** Runtimes that left the selection but are not closed yet. A close that fails keeps its runtime here so it can be retried. */
  private readonly retiring = new Set<NativeRuntime>()
  /** Discarded instances must never go through close(), which could save them.
   * Retain only the release operation until it succeeds or observes a successor. */
  private readonly pendingRelease = new Map<string, { release: (tries?: number) => void; timer?: NodeJS.Timeout }>()
  /** Closes run one after another, so concurrent close and select calls never overlap. */
  private draining: Promise<void> | null = null
  /** Projects whose stop has begun. Set before the stop is committed and cleared only by an explicit resume, whether or not a runtime is open. */
  private readonly fenced = new Set<string>()

  constructor(private readonly options: RuntimeHostOptions = {}) {}

  /** Switch to a project (or none). Closes the previous runtime. */
  select(projectDir: string | null): Promise<void> {
    if (projectDir === this.project) return Promise.resolve()
    // The new project applies at once; the previous runtime closes in the background.
    this.project = projectDir
    return this.retire()
  }

  /**
   * The runtime for the selected project, opening AND starting it if needed. This is a deliberate activation: it is
   * used by the console's startup and project selection and by the explicit activate action, and it hands any stored
   * backlog to the agents.
   */
  get(): NativeRuntime {
    return this.open_(false, (runtime) => runtime)
  }

  /**
   * The runtime for a command that does work (a chat, an agent or a task). With one already open it is that one. With
   * none, it is opened only if nothing is waiting to be delivered: a stored backlog is released by a deliberate
   * activation, never as a side effect of some other command. The check is made on what the runtime has just loaded
   * under its lease (every message, whatever a view limit shows, and an unreadable state is never taken as empty), and
   * if anything is waiting the runtime is given back untouched, without starting.
   */
  getForWork(reviewedDeployment?: string): NativeRuntime {
    return this.forWork((runtime) => runtime, reviewedDeployment)
  }

  /** Validate identifiers using the actual store under the lease, after the
   * backlog guard and before starting or retrying any runners. */
  getForControl(targets: WorkTargets): NativeRuntime {
    return this.forWork((runtime) => runtime, undefined, targets)
  }

  /** On first use, commit under the lease before starting any runners. A refusal gives
   * the lease back. Once published, the worker stays visible even if its receipt failed. */
  deployWorker(spec: Parameters<NativeRuntime["deploy"]>[1], reviewed?: string) {
    const wasOpen = this.runtime !== null
    try {
      return this.forWork((runtime) => ({ runtime, agent: runtime.deploy("user", spec, reviewed) }), reviewed)
    } catch (error) {
      // On first use, publishing the worker precedes starting the runners. A later
      // failure must not turn the committed worker into a retryable refusal.
      if (!wasOpen && this.runtime) throw new UnconfirmedDeploymentError()
      throw error
    }
  }

  private forWork<T>(begin: (runtime: NativeRuntime) => T, reviewedDeployment?: string, targets?: WorkTargets): T {
    if (this.runtime) return this.open_(true, begin, reviewedDeployment, targets)
    const seen = this.observe()
    // Before anything is acquired: an unreadable or backlogged store ends here without a lease.
    if (seen.kind === "passive") {
      if (seen.activation === "unreadable") throw new RuntimeError(seen.inspection.reason, "limit")
      const doc = seen.inspection.document
      if (doc && (doc.queued > 0 || doc.queued_unknown)) throw activationRequired(doc.queued, doc.queued_unknown)
    }
    return this.open_(true, begin, reviewedDeployment, targets)
  }

  private open_<T>(
    guarded: boolean,
    begin: (runtime: NativeRuntime) => T,
    reviewedDeployment?: string,
    targets?: WorkTargets,
  ): T {
    if (this.runtime) {
      const current = this.runtime
      if (this.pendingStart) {
        if (this.isStopped() || current.snapshot().emergency_stopped === true)
          throw new RuntimeError("Resume the stopped project before retrying startup.", "busy")
        const queued = current.queuedBacklog()
        if (guarded && queued) throw activationRequired(queued, false)
        if (targets) current.requireTargets(targets)
        this.start(current)
      }
      return begin(current)
    }
    if (!this.project) throw new RuntimeError("Select a project first.", "not_configured")
    const root = resolve(this.project)
    this.releaseDiscarded(root)
    // A runtime of this project whose close failed still holds it. Say so instead of opening a second one.
    for (const retiring of this.retiring)
      if (retiring.projectDir === resolve(this.project))
        throw new RuntimeError(
          "This project's previous native runtime could not finish closing. Close it again before reopening.",
          "busy",
        )
    let runtime: NativeRuntime | null = null
    try {
      runtime = new NativeRuntime(
        {
          projectDir: this.project,
          ...(this.options.isEmergencyStopped ? { isEmergencyStopped: this.options.isEmergencyStopped } : {}),
          ...this.options.deps,
          deferRelease: (release) => this.deferRelease(root, release),
        },
        reviewedDeployment,
      )
      // Authoritative: what was loaded under the lease just now, which may differ from what was seen a moment ago.
      if (guarded) {
        const queued = runtime.queuedBacklog()
        if (queued > 0) throw activationRequired(queued, false)
      }
      if (targets) runtime.requireTargets(targets)
      this.unsubscribe = runtime.subscribe((event) => {
        for (const wake of this.waiters) wake()
        this.options.onEvent?.(event)
      })
      // A project whose stop has begun opens already stopped, so a first get() cannot slip past it.
      if (this.fenced.has(resolve(this.project))) runtime.stopProject()
      let result: T
      try {
        result = begin(runtime)
      } catch (error) {
        if (error instanceof UnconfirmedDeploymentError) {
          this.start(runtime)
        }
        throw error
      }
      this.start(runtime)
      return result
    } catch (error) {
      if (runtime && !this.runtime) {
        this.unsubscribe?.()
        this.unsubscribe = null
        runtime.discard()
      }
      this.failure = error instanceof Error ? error.message : "The runtime could not start."
      throw error
    }
  }

  /** A published instance can already have durable work. Keep it visible
   * if starting a runner fails. A fresh start wakes only idle runners. */
  private start(runtime: NativeRuntime): void {
    this.runtime = runtime
    this.pendingStart = null
    try {
      runtime.start()
      this.failure = null
    } catch {
      if (this.runtime === runtime) this.pendingStart = randomUUID()
      this.failure = "Runtime startup did not finish. Check agents and queued work before starting again."
      throw new RuntimeError(this.failure, "busy", { reason: "startup_pending", retryable: true })
    }
  }

  /** A new start attempt, event or settings change invalidates any open
   * prompt. No message content is included in this comparison. */
  startupRevision(snapshot: Record<string, unknown>): string | undefined {
    if (
      !this.pendingStart ||
      !this.runtime ||
      snapshot.settings_unavailable !== undefined ||
      typeof snapshot.settings_revision !== "string"
    )
      return undefined
    return [this.pendingStart, snapshot.seq, this.runtime.queuedBacklog(), snapshot.settings_revision].join(":")
  }

  get startupPending(): boolean {
    return this.pendingStart !== null && this.runtime !== null
  }

  private releaseDiscarded(root: string, background = false): void {
    const entry = this.pendingRelease.get(root)
    if (!entry) return
    try {
      entry.release(background ? 1 : undefined)
    } catch {
      throw new RuntimeError("The previous runtime lock is still being released here. Try again shortly.", "busy", {
        retryable: true,
      })
    }
    if (entry.timer) clearTimeout(entry.timer)
    this.pendingRelease.delete(root)
  }

  private deferRelease(root: string, release: (tries?: number) => void): void {
    const entry: { release: typeof release; timer?: NodeJS.Timeout } = { release }
    this.pendingRelease.set(root, entry)
    // Keep each automatic attempt non-blocking on the project mutex. After the
    // bounded retries, opening work or closing the host will still retry cleanup.
    const schedule = (delay: number) => {
      entry.timer = setTimeout(() => {
        if (this.pendingRelease.get(root) !== entry) return
        try {
          this.releaseDiscarded(root, true)
        } catch {
          if (delay < 1600) schedule(delay * 2)
        }
      }, delay)
      entry.timer.unref()
    }
    schedule(100)
  }

  /** The stores and adapter factory this host gives every runtime it opens, for checks that need no runtime. */
  get dependencies(): Partial<RuntimeDeps> {
    return this.options.deps ?? {}
  }

  /** The selected project, resolved, or null. */
  get selected(): string | null {
    return this.project ? resolve(this.project) : null
  }

  /**
   * Look at the selected project's runtime WITHOUT opening it. An open runtime is itself (its live view); otherwise the
   * stored state is read, read-only, and described as it is: inactive, owned elsewhere, closing here, or unreadable.
   * Nothing is created, locked, recovered, woken or consumed, and no stop barrier is touched.
   */
  observe():
    | { kind: "open"; runtime: NativeRuntime }
    | { kind: "none" }
    | {
        kind: "passive"
        activation: Exclude<Activation, "active">
        inspection: Inspection
        view: () => Record<string, unknown>
      } {
    if (this.runtime) return { kind: "open", runtime: this.runtime }
    const root = this.selected
    if (!root) return { kind: "none" }
    // A runtime of this project that is still closing here holds it: say so, and look at nothing.
    const closing = [...this.retiring].some((retiring) => retiring.projectDir === root)
    const inspection: Inspection = closing
      ? { activation: "owned_elsewhere", reason: "This project's previous native runtime is still closing." }
      : this.pendingRelease.has(root)
        ? {
            activation: "owned_elsewhere",
            reason: "This console is releasing a temporary runtime lock. Try again shortly.",
          }
        : inspectRuntime(root)
    return {
      kind: "passive",
      activation: inspection.activation,
      inspection,
      // The coordinator's project stop is read when the view is built, exactly as a live runtime reads it.
      view: () =>
        passiveView(root, inspection, this.fenced.has(root) || (this.options.isEmergencyStopped?.() ?? false)),
    }
  }

  get lastFailure(): string | null {
    return this.failure
  }

  get open(): NativeRuntime | null {
    return this.runtime
  }

  /** Events after `since`, waiting up to `waitMs` for the first new one. */
  async events(since: number, waitMs: number, limit: number) {
    // Never opens: with nothing open there are no events (the caller asks observe() first, and a close in between ends the wait).
    const runtime = this.runtime
    if (!runtime) return { events: [], seq: 0, reset: false }
    let result = runtime.eventsSince(since, limit)
    if (result.events.length || result.reset || waitMs <= 0) return result
    await new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer)
        this.waiters.delete(done)
        resolve()
      }
      const timer = setTimeout(done, Math.min(waitMs, 25_000))
      this.waiters.add(done)
    })
    if (this.runtime !== runtime) {
      if (this.selected === runtime.projectDir)
        throw new RuntimeError("The runtime closed while waiting for events.", "busy", { reason: "runtime_closed" })
      throw new RuntimeError("The workspace changed.", "busy")
    }
    result = runtime.eventsSince(since, limit)
    return result
  }

  /**
   * Begin the stop of `project` (default: the selected one). Synchronous and scoped to that root: it never
   * starts a runtime, a later project switch cannot clear or move it, and only resumeProject() removes it.
   */
  stopProject(project: string | null = this.project): {
    open: boolean
    cancelled_requests: number
    in_flight: string[]
    command_exit_pending?: string[]
  } {
    if (!project) return { open: false, cancelled_requests: 0, in_flight: [] }
    const root = resolve(project)
    this.fenced.add(root)
    const runtime = this.runtime && this.runtime.projectDir === root ? this.runtime : null
    for (const retiring of this.retiring) if (retiring.projectDir === root) retiring.stopProject()
    if (!runtime) return { open: false, cancelled_requests: 0, in_flight: [] }
    return { open: true, ...runtime.stopProject() }
  }

  /** Lift the project stop after the operator's resume was committed. */
  resumeProject(project: string | null = this.project): void {
    if (!project) return
    const root = resolve(project)
    this.fenced.delete(root)
    if (this.runtime && this.runtime.projectDir === root) this.runtime.resumeProject()
  }

  /**
   * Whether `project` is stopped by ANY authority: this host's own stop of it, or the coordinator's project stop that
   * the runtime would read. Asked before anything is acquired or opened for it.
   */
  isStopped(project: string | null = this.project): boolean {
    return this.isFenced(project) || (this.options.isEmergencyStopped?.() ?? false)
  }

  /** Whether the stop of `project` has begun and not been resumed. */
  isFenced(project: string | null = this.project): boolean {
    return !!project && this.fenced.has(resolve(project))
  }

  /**
   * Close the open runtime, and retry any earlier close that failed. A rejected close keeps
   * the runtime, so calling close again retries it instead of leaving its lock held.
   */
  close(): Promise<void> {
    return this.retire()
  }

  private retire(): Promise<void> {
    for (const wake of this.waiters) wake()
    this.unsubscribe?.()
    this.unsubscribe = null
    if (this.runtime) {
      this.retiring.add(this.runtime)
      this.runtime = null
      this.pendingStart = null
    }
    return this.drain()
  }

  private drain(): Promise<void> {
    const previous = this.draining ?? Promise.resolve()
    const next = previous
      .catch(() => undefined)
      .then(async () => {
        let failure: unknown = null
        for (const runtime of [...this.retiring]) {
          try {
            await runtime.close()
            this.retiring.delete(runtime)
          } catch (error) {
            // It stays in `retiring` for the next attempt. The failure that is REPORTED is the first one, unless a later one is not
            // retryable and the first was: a retryable failure never hides a terminal one (a lost write is not repairable).
            const retryable = (e: unknown) =>
              (e as { detail?: { retryable?: unknown } } | null)?.detail?.retryable === true
            if (failure === null || (retryable(failure) && !retryable(error))) failure = error
          }
        }
        for (const root of this.pendingRelease.keys()) {
          try {
            this.releaseDiscarded(root)
          } catch (error) {
            failure ??= error
          }
        }
        if (failure) throw failure
      })
    this.draining = next
    const clear = () => {
      if (this.draining === next) this.draining = null
    }
    next.then(clear, clear)
    return next
  }
}
