/**
 * OC21-A09-R3 (R04, G04, O7), amended by OC21-A22-L: after a project switch the new project's native runtime evaluates
 * only its own stop state, and (A22-L) nothing is started by the switch: B's queued message is handled once, by an
 * explicit Start, after any required resume. Real listening GUI backend, a scripted local provider, one queued master message in B.
 * Everything is a disposable folder; no live profile, credential or network is used.
 */
import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { startGuiServer, type GuiServerHandle } from "../../../src/gui/server.js"
import { dispatchBridgeCommand } from "../../../src/orchestrator/bridge.js"
import { StateStore } from "../../../src/core/store.js"
import { CredentialStore, MemoryBackend } from "../../../src/runtime/credentials.js"
import { NativeRuntime } from "../../../src/runtime/runtime.js"
import { defaultSettings, saveSettings, validSettings } from "../../../src/runtime/settings.js"
import { ScriptedAdapter } from "./scripted-provider.js"
import { FakeProvider, finishChunk, sse, textChunk } from "./fake-provider.js"

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
async function waitFor(check: () => boolean | Promise<boolean>, what: string, ms = 6000) {
  const until = Date.now() + ms
  while (!(await check())) {
    if (Date.now() > until) throw new Error(`Timed out waiting for ${what}`)
    await pause(20)
  }
}

function settings(base: string) {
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
  return validSettings(s)
}

/** Stop a project the way its own stored state records it. */
function markStopped(dir: string) {
  const store = new StateStore(dir)
  const state = store.load()
  state.coordination_stopped = true
  store.save(state)
}

for (const aStopped of [false, true])
  for (const bStopped of [false, true])
    test(`switch A(${aStopped ? "stopped" : "open"}) to B(${bStopped ? "stopped" : "open"}): B reads only its own stop at its first wake`, async (t) => {
      const root = mkdtempSync(join(tmpdir(), "oc-switch-"))
      const dirA = join(root, "a")
      const dirB = join(root, "b")
      mkdirSync(dirA)
      mkdirSync(dirB)
      const previous = process.env["OPENCOMMS_CONFIG_DIR"]
      process.env["OPENCOMMS_CONFIG_DIR"] = join(root, "config")
      const provider = await new FakeProvider().start()
      saveSettings(settings(provider.base))
      provider.queue(...Array.from({ length: 40 }, () => sse([textChunk("Handled."), finishChunk("stop")])))
      const handles: GuiServerHandle[] = []
      t.after(async () => {
        for (const handle of handles) await handle.close().catch(() => undefined)
        await provider.stop()
        if (previous === undefined) delete process.env["OPENCOMMS_CONFIG_DIR"]
        else process.env["OPENCOMMS_CONFIG_DIR"] = previous
        rmSync(root, { recursive: true, force: true })
      })

      // B holds one queued master message, written by a runtime that was never started.
      const seed = new NativeRuntime({
        projectDir: dirB,
        // The disposable settings file itself (not an injected copy), so the seed and the consumer share one real revision.
        credentials: new CredentialStore(new MemoryBackend(), {}),
        adapterFor: () => new ScriptedAdapter(() => ({ text: "unused" })),
      })
      seed.chat("a message waiting in B")
      await seed.close()
      if (bStopped) markStopped(dirB)
      if (aStopped) markStopped(dirA)

      const open = async (dir: string) => {
        const handle = await startGuiServer({ projectDir: dir, port: 0, hostname: "127.0.0.1" })
        handles.push(handle)
        return handle
      }
      const call = (handle: GuiServerHandle, cmd: string, args: Record<string, unknown> = {}) => {
        const deps = handle.bridgeDeps()
        assert.ok(deps)
        return dispatchBridgeCommand(deps, { id: randomUUID(), cmd, args })
      }
      const masterCalls = () => provider.requests.filter((r) => r.path.endsWith("/chat/completions")).length
      const state = async (handle: GuiServerHandle) =>
        (await call(handle, "runtime_state")).data as {
          emergency_stopped: boolean
          messages: Array<{ status: string }>
        }

      const server = await open(dirA)
      // An open runtime for A: opening a console only selects the project, so A is activated explicitly.
      if (!aStopped) assert.equal((await call(server, "runtime_control", { action: "activate" })).ok, true)
      const selected = await call(server, "workspace_select", { path: dirB })
      assert.equal(selected.ok, true, selected.message)
      await pause(700) // several first wakes

      // B's actual state, established before anything is started: its message is waiting, nothing was asked of a
      // model, and the stop it carries (if any) is its own.
      const before = await state(server)
      assert.equal(before.emergency_stopped, bStopped, "B reports its own stop state")
      assert.deepEqual(
        before.messages.map((m) => m.status),
        ["queued"],
        "its one message is waiting",
      )
      assert.equal(masterCalls(), 0, "selecting B asked no model")
      assert.equal(existsSync(join(dirB, ".opencomms", "runtime", "runtime.lock")), false, "and took no lease")

      if (bStopped) {
        // An explicit Start of a stopped project is refused, and nothing happens.
        const refused = await call(server, "runtime_control", { action: "activate" })
        assert.equal(refused.ok, false, "Start is refused while B is stopped")
        assert.equal(masterCalls(), 0, "a refused start made no provider call")
        const view = await state(server)
        assert.equal(view.emergency_stopped, true, "B is shown as stopped")
        assert.ok(
          view.messages.every((m) => m.status === "queued"),
          "its message was not consumed or converted",
        )
        const transcript = (await call(server, "runtime_transcript", { agent_id: "master" })).data as {
          items: unknown[]
        }
        assert.equal(transcript.items.length, 0, "nothing was written to its history")
        // An explicit, successful resume of B starts nothing by itself.
        const resumed = await call(server, "emergency_stop", { resume: true })
        assert.equal(resumed.ok, true, resumed.message)
        await pause(700)
        assert.equal(masterCalls(), 0, "the resume alone made no provider call")
      } else {
        await pause(700) // several wakes that must not happen
        assert.equal(masterCalls(), 0, "B (open) made no provider call between the selection and an intentional Start")
      }
      // The intentional Start: the message is handled exactly once.
      const started = await call(server, "runtime_control", { action: "activate" })
      assert.equal(started.ok, true, started.message)
      await waitFor(() => masterCalls() === 1, "B's message to be handled after the explicit Start")
      await pause(500)
      assert.equal(masterCalls(), 1, "handled exactly once")

      // Reopened later: still once.
      await server.close()
      handles.length = 0
      const again = await open(dirB)
      await call(again, "runtime_state") // a read, which starts nothing
      await pause(700)
      assert.equal(masterCalls(), 1, "and still once after the project is reopened")
      assert.equal((await state(again)).emergency_stopped, false)
    })

test("a failed selection leaves the previous project and its stop state untouched", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "oc-switch-fail-"))
  const dirA = join(root, "a")
  mkdirSync(dirA)
  const previous = process.env["OPENCOMMS_CONFIG_DIR"]
  process.env["OPENCOMMS_CONFIG_DIR"] = join(root, "config")
  const provider = await new FakeProvider().start()
  saveSettings(settings(provider.base))
  markStopped(dirA)
  const handle = await startGuiServer({ projectDir: dirA, port: 0, hostname: "127.0.0.1" })
  t.after(async () => {
    await handle.close().catch(() => undefined)
    await provider.stop()
    if (previous === undefined) delete process.env["OPENCOMMS_CONFIG_DIR"]
    else process.env["OPENCOMMS_CONFIG_DIR"] = previous
    rmSync(root, { recursive: true, force: true })
  })
  const deps = handle.bridgeDeps()!
  const failed = await dispatchBridgeCommand(deps, {
    id: randomUUID(),
    cmd: "workspace_select",
    args: { path: join(root, "does-not-exist") },
  })
  assert.equal(failed.ok, false)
  const view = (await dispatchBridgeCommand(handle.bridgeDeps()!, { id: randomUUID(), cmd: "runtime_state", args: {} }))
    .data as {
    emergency_stopped: boolean
    project: string
  }
  assert.equal(view.emergency_stopped, true, "A is still stopped")
  assert.ok(view.project.endsWith("a"), "and still the selected project")
})
