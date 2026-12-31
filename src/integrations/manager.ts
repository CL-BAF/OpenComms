/**
 * Adapter operations share an in-process mutex and the project's state lock.
 * Failure restores the previous version marker so an unsuccessful operation
 * never leaves a success stamp. Detection stays lock-free.
 */

import { StateStore } from "../core/store.js"
import {
  failureReport,
  PLACEHOLDER_ISSUE,
  type HostIntegration,
  type IntegrationContext,
  type IntegrationDetection,
  type IntegrationReport,
} from "./types.js"
import { compareVersions, getInstalledVersion, removeIntegrationMarker, updateIntegrationMarker } from "./versioning.js"

function adapterError(message: string, error: unknown): string {
  const detail = error instanceof Error ? error.message : String(error)
  return detail ? `${message}: ${detail}` : message
}

function safeInstalledVersion(projectDir: string, id: string): string | null {
  try {
    return getInstalledVersion(projectDir, id)
  } catch {
    return null
  }
}

export class IntegrationManager {
  private readonly adapters = new Map<string, HostIntegration>()
  /** In-process async mutex: chained so concurrent ops fully serialize. */
  private queue: Promise<void> = Promise.resolve()

  register(adapter: HostIntegration): void {
    this.adapters.set(adapter.id, adapter)
  }

  list(): HostIntegration[] {
    return [...this.adapters.values()]
  }

  get(id: string): HostIntegration | null {
    return this.adapters.get(id) ?? null
  }

  /** Detect a single registered host. Throws on unknown id; maps adapter throws to broken. */
  async detect(ctx: IntegrationContext, id: string): Promise<IntegrationDetection> {
    const adapter = this.adapters.get(id)
    if (!adapter) throw new Error(`Unknown integration "${id}".`)
    try {
      return await adapter.detect(ctx)
    } catch (error) {
      return { status: "broken", details: [], issues: [adapterError(`Detection for "${id}" failed`, error)] }
    }
  }

  /** Detect every registered host; per-host failures become broken entries, never throws. */
  async detectAll(ctx: IntegrationContext): Promise<Record<string, IntegrationDetection>> {
    const out: Record<string, IntegrationDetection> = {}
    for (const adapter of this.adapters.values()) {
      try {
        out[adapter.id] = await adapter.detect(ctx)
      } catch (error) {
        out[adapter.id] = {
          status: "broken",
          details: [],
          issues: [adapterError(`Detection for "${adapter.id}" failed`, error)],
        }
      }
    }
    return out
  }

  private async serialized<T>(fn: () => Promise<T>): Promise<T> {
    const previous = this.queue
    let release = (): void => undefined
    this.queue = new Promise<void>((resolve) => {
      release = resolve
    })
    await previous
    try {
      return await fn()
    } finally {
      release()
    }
  }

  /**
   * Restore the pre-operation marker when an op fails, so ok:false never
   * leaves a success stamp. Best effort and write-free when untouched.
   */
  private rollbackMarker(projectDir: string, id: string, before: string | null): void {
    let now: string | null
    try {
      now = getInstalledVersion(projectDir, id)
    } catch {
      return
    }
    if (now === before) return
    try {
      if (before === null) removeIntegrationMarker(projectDir, id)
      else updateIntegrationMarker(projectDir, id, { version: before })
    } catch {
      /* rollback is best effort; the ok:false Report already carries the failure */
    }
  }

  /**
   * Run one mutating adapter op under the in-process mutex + the project
   * StateStore lock, with failure rollback of the integration.json marker.
   */
  private async runGuarded(
    ctx: IntegrationContext,
    id: string,
    op: string,
    invoke: () => Promise<IntegrationReport>,
  ): Promise<IntegrationReport> {
    const adapter = this.adapters.get(id)
    if (!adapter) return failureReport(`Unknown integration "${id}".`)
    return this.serialized(() => {
      const store = new StateStore(ctx.projectDir)
      return store.withLock(() => {
        const before = safeInstalledVersion(ctx.projectDir, id)
        const guard = (report: IntegrationReport): IntegrationReport => {
          if (!report.ok) this.rollbackMarker(ctx.projectDir, id, before)
          return report
        }
        let pending: Promise<IntegrationReport>
        try {
          pending = invoke()
        } catch (error) {
          this.rollbackMarker(ctx.projectDir, id, before)
          return Promise.resolve(failureReport(adapterError(`${op} for "${id}" failed`, error)))
        }
        return pending.then(guard, (error: unknown) => {
          this.rollbackMarker(ctx.projectDir, id, before)
          return failureReport(adapterError(`${op} for "${id}" failed`, error))
        })
      })
    })
  }

  /**
   * Operator surfaces offer a specific project action against the detected state.
   * Check eligibility again after acquiring the writer lease. An update must
   * never turn into a new install or a repair while an operator is deciding.
   */
  async runProjectAction(
    ctx: IntegrationContext,
    id: string,
    action: "install" | "update" | "repair" | "verify" | "uninstall",
    check: (detection: IntegrationDetection) => string | null,
  ): Promise<IntegrationReport> {
    const adapter = this.adapters.get(id)
    if (!adapter || adapter.scope !== "project") return failureReport("Select a project integration.")
    return this.runGuarded(ctx, id, action, async () => {
      const denied = check(await adapter.detect(ctx))
      if (denied) return failureReport(denied)
      if (action === "uninstall" && !adapter.uninstall) return failureReport("Uninstall is unavailable.")
      return adapter[action]!(ctx)
    })
  }

  async install(ctx: IntegrationContext, id: string): Promise<IntegrationReport> {
    const adapter = this.adapters.get(id)
    if (!adapter) return failureReport(`Unknown integration "${id}".`)
    return this.runGuarded(ctx, id, "Install", () => adapter.install(ctx))
  }

  /**
   * Smart update: absent -> install, broken -> repair, outdated (adapter
   * status OR marker drift) -> update, installed-but-marker-absent ->
   * update (pre-1.x adoption, P2-4), otherwise a no-op ok Report.
   */
  async update(ctx: IntegrationContext, id: string): Promise<IntegrationReport> {
    const adapter = this.adapters.get(id)
    if (!adapter) return failureReport(`Unknown integration "${id}".`)
    let detection: IntegrationDetection
    try {
      detection = await adapter.detect(ctx)
    } catch (error) {
      return failureReport(adapterError(`Detection for "${id}" failed`, error))
    }
    if (detection.status === "absent") {
      return this.runGuarded(ctx, id, "Install", () => adapter.install(ctx))
    }
    if (detection.status === "broken") {
      return this.runGuarded(ctx, id, "Repair", () => adapter.repair(ctx))
    }
    const markerVersion = safeInstalledVersion(ctx.projectDir, id)
    const drift = markerVersion !== null && compareVersions(markerVersion, ctx.currentVersion) < 0
    const adoption = markerVersion === null
    if (detection.status !== "outdated" && !drift && !adoption) {
      return {
        ok: true,
        actions: [`"${id}" already current (version ${ctx.currentVersion}).`],
        warnings: [],
        capabilities: {},
        changedFiles: [],
      }
    }
    return this.runGuarded(ctx, id, "Update", () => adapter.update(ctx))
  }

  async repair(ctx: IntegrationContext, id: string): Promise<IntegrationReport> {
    const adapter = this.adapters.get(id)
    if (!adapter) return failureReport(`Unknown integration "${id}".`)
    return this.runGuarded(ctx, id, "Repair", () => adapter.repair(ctx))
  }

  /** Doctor can only repair the installation it inspected. Re-check under the
   * same lease as the mutation, including after waiting on another installer.
   * The ordinary update path may install absent integrations by design. */
  async repairIfPresent(
    ctx: IntegrationContext,
    id: string,
    expected: "broken" | "outdated",
  ): Promise<IntegrationReport> {
    const adapter = this.adapters.get(id)
    if (!adapter || adapter.scope !== "project") return failureReport("Select a project integration.")
    return this.runGuarded(ctx, id, "Doctor", async () => {
      const current = await adapter.detect(ctx)
      if (
        (expected !== "broken" && expected !== "outdated") ||
        current.status !== expected ||
        current.recordOnly ||
        current.issues.includes(PLACEHOLDER_ISSUE) ||
        [...current.issues, ...current.details].some((s) => /placeholder/i.test(s)) ||
        (current.installedVersion && compareVersions(current.installedVersion, ctx.currentVersion) > 0)
      )
        return failureReport("The integration changed or requires manual setup. Inspect it before retrying.")
      return expected === "outdated" ? adapter.update(ctx) : adapter.repair(ctx)
    })
  }

  async verify(ctx: IntegrationContext, id: string): Promise<IntegrationReport> {
    const adapter = this.adapters.get(id)
    if (!adapter) return failureReport(`Unknown integration "${id}".`)
    return this.runGuarded(ctx, id, "Verify", () => adapter.verify(ctx))
  }

  /**
   * Optional lifecycle: delegates to the adapter's uninstall member when it
   * has one. Removing the marker (adapters do this themselves) makes
   * uninstall a MUTATING op, so it runs in the same runGuarded window as
   * install/update/repair/verify. Adapters without the member report
   * ok:false "uninstall unsupported" — honest, never a crash.
   */
  async uninstall(ctx: IntegrationContext, id: string): Promise<IntegrationReport> {
    const adapter = this.adapters.get(id)
    if (!adapter) return failureReport(`Unknown integration "${id}".`)
    const member = adapter.uninstall
    if (!member) return failureReport(`Uninstall unsupported by "${id}".`)
    return this.runGuarded(ctx, id, "Uninstall", () => member(ctx))
  }
}
