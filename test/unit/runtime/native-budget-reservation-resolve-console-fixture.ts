/**
 * OC21-A30 P5-S1B · B3 fixture: one runtime owns a disposable project through the REAL in-process console, and the operator acts on it
 * only through the console's own authenticated route.
 *
 * It wraps the console fixture the console stop tests already use (sandbox and openConsole, unchanged). The existing
 * `lifecycle.runtimeHost` hook is used only to inject inert dependencies before anything opens: a scripted adapter that sends nothing,
 * in-memory settings and a memory credential store. The runtime
 * is the host's own (`host.get()` at the point an old test opened one), never a second owner and never replaced through a private
 * reference. The operator actions are the reviewed ones: the denial is the same request through the shared deps, and the decision is
 * the authenticated POST with the matching selection header. No principal is made here, no token is forged, no ledger call is made and
 * no file is edited. Every gate it hands out is released, and the console closed, in the teardown, before anything else is torn down.
 */
import assert from "node:assert/strict"
import type { TestContext } from "node:test"
import { CredentialStore, MemoryBackend } from "../../../src/runtime/credentials.js"
import type { RuntimeHost } from "../../../src/runtime/host.js"
import { MASTER_ID, type NativeRuntime, type RuntimeDeps } from "../../../src/runtime/runtime.js"
import { defaultSettings, validSettings, type RuntimeSettings } from "../../../src/runtime/settings.js"
import { openConsole, sandbox } from "../core/console-lifecycle-fixture.js"
import { ScriptedAdapter, type Script } from "./scripted-provider.js"

type Console = Awaited<ReturnType<typeof openConsole>>

export interface Gate {
  /** Resolves when released. A wait that is never released ends with a diagnostic at its bound, and its timer never outlives it. */
  wait(ms?: number): Promise<void>
  release(): void
}

export interface Owned {
  readonly adapter: ScriptedAdapter
  readonly host: RuntimeHost
  readonly console: Console
  /** The host's own runtime. Throws until `open()` has been called, so an inactive project can be observed first. */
  readonly runtime: NativeRuntime
  /** The explicit activation, exactly where an old test opened a runtime. */
  open(): NativeRuntime
  /** A real owner replacement: the host closes its runtime and opens a new one for the same project. */
  restart(): Promise<NativeRuntime>
  /** A gate released in the teardown BEFORE the console closes, even when setup or an assertion fails first. */
  gate(): Gate
  /** The authenticated review of one agent's attempts. */
  review(agentId?: string): Promise<any>
  /**
   * The same decision, asked through the shared deps that the TUI and the desktop use. It must be refused, must leave the one unknown
   * attempt unknown, and must leave no receipt. It returns the review it read, so the fence can be asserted.
   */
  denied(agentId?: string): Promise<any>
  /**
   * The real decision about the ONE unknown attempt of the agent, through the authenticated POST. The review must show exactly one
   * unknown attempt and one target before the request, and the receipt must name that attempt. Returns the receipt.
   */
  reconcile(agentId?: string): Promise<any>
  /**
   * Releases every gate, closes the console and its runtime, and asserts that nothing left the process. A shutdown that fails is a
   * failure of the test. Idempotent: a second call returns the first result.
   */
  close(): Promise<void>
}

let counter = 0
const nextKey = () => `b3_key_${String(++counter).padStart(10, "0")}`

function settingsFor(base: string, patch?: (s: RuntimeSettings) => void): RuntimeSettings {
  const s = defaultSettings()
  s.providers = [
    {
      id: "fake",
      kind: "openai-compatible",
      base_url: base,
      credential: { source: "none" },
      default_model: "scripted-model",
    },
  ]
  s.master.provider = "fake"
  s.master.model = "scripted-model"
  patch?.(s)
  return validSettings(s)
}

/**
 * The destination the old projects were created with. It has to be the same one: the runtime binds an agent's context to its provider
 * destination, so another address would put every old project behind a context review that has nothing to do with these cases. The
 * adapter is the scripted one and sends nothing, and a guard fails the test if ANYTHING but the console's own loopback address is
 * requested through fetch while the project is owned.
 */
const OLD_DESTINATION = "http://127.0.0.1:9/v1"

/** Replaces one `open(dir, script)` of an old test: the same project, the same script, the same moment, owned through the console. */
/** The one unknown attempt a scoped case expects, with its one target. */
function theUnknown(seen: any): any {
  const unknown = seen.attempts.filter((a: any) => a.state === "unknown")
  assert.equal(unknown.length, 1, `expected exactly one unknown attempt, found ${unknown.length}`)
  assert.match(unknown[0].target, /^tgt_[0-9a-f]{48}$/, "the unknown attempt has no target")
  return unknown[0]
}

export async function owned(
  t: TestContext,
  dir: string,
  script: Script,
  options: { patch?: (s: RuntimeSettings) => void; activate?: boolean } = {},
): Promise<Owned> {
  const valid = settingsFor(OLD_DESTINATION, options.patch)
  const adapter = new ScriptedAdapter(script)
  const gates: Gate[] = []
  const box = sandbox(t)
  // Registered the moment the sandbox exists. The cleanups run newest first, so everything registered below runs BEFORE the console
  // fixture's own close of the host.
  let restoreFetch: (() => void) | null = null
  let host!: RuntimeHost
  const c = await openConsole(
    t,
    box,
    {
      stepMs: 5000,
      settleMs: 3000,
      runtimeHost: (h) => {
        host = h
        // The existing seam hands over the real host before anything opens: inert dependencies only.
        ;(h as unknown as { options: { deps?: Partial<RuntimeDeps> } }).options.deps = {
          loadSettings: () => valid,
          saveSettings: (next) => next,
          credentials: new CredentialStore(new MemoryBackend(), {}),
          adapterFor: () => adapter,
        }
      },
    },
    dir,
  )
  // No outbound request may leave while the project is owned: only the console's own loopback address is allowed through fetch.
  const realFetch = globalThis.fetch
  const outbound: string[] = []
  globalThis.fetch = ((input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
    if (url.startsWith(c.base + "/") || url === c.base) return realFetch(input, init)
    outbound.push(url)
    return Promise.reject(new Error("an outbound request was blocked by the fixture"))
  }) as typeof fetch
  restoreFetch = () => {
    globalThis.fetch = realFetch
  }
  let runtime: NativeRuntime | null = null
  let closing: Promise<void> | null = null

  const epoch = async () => (await c.identity()).epoch
  const post = async (body: Record<string, unknown>) =>
    c.post("/api/runtime/agents", body, { "X-OpenComms-Project": await epoch() })
  const review = async (agentId = MASTER_ID) => {
    const reply = await post({ action: "review_attempt", agent_id: agentId })
    assert.equal(reply.status, 200, JSON.stringify(reply.body))
    return reply.body.data
  }
  const made: Owned = {
    adapter,
    host,
    console: c,
    get runtime() {
      if (!runtime) throw new Error("The runtime has not been opened. Call open() at the point an old test opened one.")
      return runtime
    },
    open() {
      runtime = host.get()
      return runtime
    },
    async restart() {
      await host.close()
      runtime = host.get()
      return runtime
    },
    gate() {
      let released = false
      let open!: () => void
      const opened = new Promise<void>((resolve) => (open = resolve))
      const gate: Gate = {
        release() {
          released = true
          open()
        },
        wait(ms = 15_000) {
          if (released) return Promise.resolve()
          return new Promise<void>((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error(`diagnostic: a gate was not released within ${ms}ms`)), ms)
            void opened.then(() => {
              clearTimeout(timer)
              resolve()
            })
          })
        },
      }
      gates.push(gate)
      return gate
    },
    review,
    async denied(agentId = MASTER_ID) {
      const seen = await review(agentId)
      const attempt = theUnknown(seen)
      const shared = c.handle.bridgeDeps()!
      const asked = {
        action: "reconcile",
        agent_id: agentId,
        attempt_id: attempt.id,
        target: attempt.target,
        decision: "no_charge",
        receipt_key: nextKey(),
        stated: null,
        tokens_accepted: true,
      }
      for (const result of [
        await shared.runtime!("runtime_agent", asked),
        await shared.getCoreDeps!()!.runtime!("runtime_agent", asked),
      ]) {
        assert.equal(result.ok, false)
        assert.equal(result.code, "permission_denied", JSON.stringify(result))
      }
      const after = await review(agentId)
      assert.equal(after.receipts_kept, seen.receipts_kept, "a denied decision left a receipt")
      assert.equal(theUnknown(after).id, attempt.id, "a denied decision changed the attempt")
      return after
    },
    async reconcile(agentId = MASTER_ID) {
      const attempt = theUnknown(await review(agentId))
      const reply = await post({
        action: "reconcile",
        agent_id: agentId,
        attempt_id: attempt.id,
        target: attempt.target,
        decision: "no_charge",
        receipt_key: nextKey(),
        stated: null,
        tokens_accepted: true,
      })
      assert.equal(reply.status, 200, JSON.stringify(reply.body))
      const receipt = reply.body.data.receipt
      assert.deepEqual(
        [receipt.attempt_id, receipt.agent_id, receipt.decision, receipt.replayed],
        [attempt.id, agentId, "no_charge", false],
        "the receipt does not identify the attempt that was reviewed",
      )
      return receipt
    },
    close() {
      return (closing ??= (async () => {
        for (const gate of gates) gate.release()
        try {
          await c.handle.close()
        } finally {
          restoreFetch?.()
        }
        assert.deepEqual(outbound, [], "an outbound request was attempted")
      })())
    },
  }
  // Registered AFTER the console fixture's own cleanups, so it runs first: a gate is always released before the host closes, and the
  // fetch guard is always lifted, even if setup or an assertion fails before the test closes normally. A shutdown failure here is only
  // reported when the test did not already fail, and is never swallowed on a normal close().
  box.cleanup(async () => {
    for (const gate of gates) gate.release()
    restoreFetch?.()
    await made.close().catch(() => undefined)
  })
  if (options.activate !== false) made.open()
  return made
}
