/**
 * OC21-A08 independent peer review (Qwen Max). Inert, single-process fixtures:
 * no providers, no network, no credentials, nothing outside the disposable folder.
 *
 * The green test is the combined deterministic stale-recovery interleaving the
 * review brief asks for: both close orders, an unchanged loser and no lost task
 * on reopen. It complements native-ownership.test.ts, which covers the orders
 * pairwise, by exercising takeover, a displaced dirty writer and the reopen in
 * one deterministic sequence per order.
 *
 * The second green test pins the stop-barrier contract around a restart: mail
 * queued before a persisted project stop must still be queued after a reopen
 * under that stop, and only the resume may wake it. On the frozen review
 * baseline (digest 4dcc6917f0ce) this contract was violated — turn() consumed
 * the queue before its first stop check and start() woke every runner ungated
 * (frozen agent.ts takeMessages ahead of stopIssue; frozen runtime.ts start()).
 * The post-freeze queue-entry redesign satisfies it; this test keeps it that way.
 */
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test, type TestContext } from "node:test"
import { CredentialStore, MemoryBackend } from "../../../src/runtime/credentials.js"
import { NativeRuntime } from "../../../src/runtime/runtime.js"
import { defaultSettings, validSettings } from "../../../src/runtime/settings.js"
import { ScriptedAdapter, type Script } from "./scripted-provider.js"

function project(t: TestContext): string {
  const root = mkdtempSync(join(tmpdir(), "oc-peer-"))
  const dir = join(root, "project")
  mkdirSync(dir)
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return dir
}

const runtimeDir = (dir: string) => join(dir, ".opencomms", "runtime")
const lockPath = (dir: string) => join(runtimeDir(dir), "runtime.lock")
const statePath = (dir: string) => join(runtimeDir(dir), "state.json")

const settle = (ms = 300) => new Promise((resolve) => setTimeout(resolve, ms))

/** The PID of a process that has already exited. */
function deadPid(): number {
  const result = spawnSync(process.execPath, ["-e", "0"])
  assert.ok(result.pid, "the helper process started")
  return result.pid
}

/** Replace the lock with one whose owner is conclusively gone, as after a crash. */
function forgeStaleLock(dir: string): void {
  writeFileSync(lockPath(dir), JSON.stringify({ pid: deadPid(), nonce: "stale-owner", at: 1 }))
}

function settingsWith() {
  const settings = defaultSettings()
  settings.providers = [
    {
      id: "fake",
      kind: "openai-compatible",
      base_url: "http://127.0.0.1:9/v1",
      credential: { source: "none" },
      default_model: "scripted-model",
    },
  ]
  settings.master.provider = "fake"
  settings.master.model = "scripted-model"
  return validSettings(settings)
}

function open(dir: string, script?: Script, stopFlag?: { value: boolean }) {
  const valid = settingsWith()
  const adapter = script ? new ScriptedAdapter(script) : undefined
  const runtime = new NativeRuntime({
    projectDir: dir,
    loadSettings: () => valid,
    saveSettings: (next) => next,
    credentials: new CredentialStore(new MemoryBackend(), {}),
    ...(adapter ? { adapterFor: () => adapter } : {}),
    ...(stopFlag ? { isEmergencyStopped: () => stopFlag.value } : {}),
  })
  return { runtime, adapter }
}

function addTask(runtime: NativeRuntime, title: string, assign_to: string | null = null): void {
  runtime.createTask("user", {
    title,
    description: title,
    criteria: [],
    priority: "normal",
    depends_on: [],
    assign_to,
  })
}

const diskTitles = (dir: string) =>
  (JSON.parse(readFileSync(statePath(dir), "utf8")) as { tasks: Array<{ title: string }> }).tasks
    .map((task) => task.title)
    .sort()

const diskNotes = (dir: string) =>
  (JSON.parse(readFileSync(statePath(dir), "utf8")) as { notifications: Array<{ title: string }> }).notifications.map(
    (n) => n.title,
  )

/** The loser's close may report its lost write; either outcome must not touch the winner's state. */
async function closeAllowingVisibleFailure(runtime: NativeRuntime): Promise<void> {
  await runtime.close().then(
    () => undefined,
    () => undefined,
  )
}

for (const order of ["loser closes first", "winner closes first"] as const) {
  test(`deterministic stale recovery (${order}): the loser is unchanged and no task is lost on reopen`, async (t) => {
    const dir = project(t)
    const { runtime: loser } = open(dir)
    addTask(loser, "task-a1") // durable before createTask returns (A04)
    // The loser "crashes": its lease is replaced by one with a conclusively dead owner.
    forgeStaleLock(dir)
    const { runtime: winner } = open(dir) // takes the stale lease over inside the mutex
    addTask(winner, "task-b1")
    // The loser wakes up dirty; its fenced write must be refused (synchronously or in the
    // background), never resurrected onto the winner's disk.
    try {
      loser.notify("info", "loser-note", "loser-note")
    } catch {
      /* a displaced instance says so instead of writing — the ownership contract */
    }
    await settle(350) // let any background save attempt run and be refused
    assert.ok(!diskNotes(dir).includes("loser-note"), "the displaced writer's note never reaches the disk")
    addTask(winner, "task-b2")
    if (order === "loser closes first") {
      await closeAllowingVisibleFailure(loser)
      await winner.close()
    } else {
      await winner.close()
      await closeAllowingVisibleFailure(loser)
    }
    assert.deepEqual(diskTitles(dir), ["task-a1", "task-b1", "task-b2"], "every committed task survives both orders")
    assert.ok(!diskNotes(dir).includes("loser-note"), "the loser's unsaved change stayed unsaved through its close")
    const { runtime: reopened } = open(dir)
    assert.deepEqual(diskTitles(dir), ["task-a1", "task-b1", "task-b2"], "the reopen did not rewrite the tasks")
    await reopened.close()
  })
}

test("queued work survives a reopen under a persisted project stop and runs after the resume", async (t) => {
  const dir = project(t)
  const flag = { value: false }
  const script: Script = (request) =>
    request.messages.some((m) => m.content.includes("queued work item")) ? { text: "Done." } : { text: "Noted." }
  const first = open(dir, script, flag)
  // Queue a chat message while the runtime is not started: it is durable and nothing is awake.
  first.runtime.chat("queued work item")
  await first.runtime.close()
  const diskMessages = () =>
    (
      JSON.parse(readFileSync(statePath(dir), "utf8")) as {
        messages: Array<{ to: string; status: string }>
      }
    ).messages.filter((m) => m.to === "master" && m.status === "queued")
  assert.equal(diskMessages().length, 1, "the message is queued on disk before the stop")

  flag.value = true // the persisted project stop is in force across the restart
  const second = open(dir, script, flag)
  second.runtime.start()
  await settle(350)
  const view = second.runtime.snapshot() as {
    messages: Array<{ to: string; status: string }>
  }
  assert.equal(second.adapter!.requests.length, 0, "a stopped project never starts inference")
  assert.ok(
    view.messages.some((m) => m.to === "master" && m.status === "queued"),
    "the queued message is NOT consumed by the stopped open: it must wait for the resume",
  )
  flag.value = false
  second.runtime.resumeProject()
  await settle(500)
  assert.ok(second.adapter!.requests.length >= 1, "the resume wakes the retained queued work")
  await second.runtime.close()
})
