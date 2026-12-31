import { randomUUID } from "node:crypto"
import type { ApiResult } from "../orchestrator/api.js"

interface Check {
  current: () => boolean
  controller: AbortController
  result?: ApiResult
  expiry?: NodeJS.Timeout
}

/** One set per stdio connection. A poll can collect an existing check only.
 * Neither a workspace change nor a new connection can inherit its answers. */
export class SerialProviderChecks {
  private readonly checks = new Map<string, Check>()
  private running = 0

  async begin(work: (signal: AbortSignal) => Promise<ApiResult>, current: () => boolean): Promise<ApiResult> {
    // An invalidated, unfinished check still occupies its slot until the
    // existing provider timeout or completion. Never build a queue of work.
    if (this.running >= 4 || this.checks.size >= 4)
      return { ok: false, code: "temporarily_unavailable", message: "Wait for a provider check to finish." }
    const id = randomUUID()
    const check: Check = { current, controller: new AbortController() }
    // Match the desktop's 120 second deadline, even if an endpoint sends
    // a few bytes frequently enough to keep its HTTP idle timeout alive.
    check.expiry = setTimeout(() => {
      this.checks.delete(id)
      check.controller.abort()
    }, 120_000)
    check.expiry.unref()
    this.checks.set(id, check)
    this.running++
    const completion = Promise.resolve()
      .then(() => work(check.controller.signal))
      .then(
        (answer) => this.finish(id, check, answer),
        () => this.finish(id, check, { ok: false, message: "The provider check could not be completed." }),
      )
    // Preserve a single response for fast checks. Keep the same upper
    // bound on waiting in the serial queue as for a slow worker control.
    let timer: NodeJS.Timeout | undefined
    try {
      await Promise.race([
        completion,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, 75)
        }),
      ])
    } finally {
      clearTimeout(timer)
    }
    return this.read(id)
  }

  private finish(id: string, check: Check, result: ApiResult): void {
    this.running--
    if (this.checks.get(id) !== check) return
    clearTimeout(check.expiry)
    check.result = result
    check.expiry = setTimeout(() => this.checks.delete(id), 30_000)
    check.expiry.unref()
  }

  read(id: string): ApiResult {
    const check = this.checks.get(id)
    if (!check) return { ok: false, message: "This provider check is unavailable or has expired." }
    if (!check.result)
      return { ok: true, message: "The provider check is pending.", data: { provider_check_pending: id } }
    clearTimeout(check.expiry)
    this.checks.delete(id)
    if (!check.current())
      return {
        ok: false,
        code: "snapshot_changed",
        message: "The workspace or settings changed. Check the current provider again.",
      }
    return check.result
  }

  clear(): void {
    for (const check of this.checks.values()) {
      clearTimeout(check.expiry)
      if (!check.result) check.controller.abort()
    }
    this.checks.clear()
  }
}
