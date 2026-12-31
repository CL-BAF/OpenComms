/** A real runtime behind the operator commands, with scripted workers. No provider, network or real project is involved. */
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { TestContext } from "node:test"
import { CredentialStore, MemoryBackend } from "../../../src/runtime/credentials.js"
import { RuntimeHost } from "../../../src/runtime/host.js"
import { handleRuntimeCommand } from "../../../src/runtime/operations.js"
import { defaultSettings, validSettings } from "../../../src/runtime/settings.js"
import { isMaster, lastToolResult, lastUser, ScriptedAdapter, type Script } from "./scripted-provider.js"

export type Doc = Record<string, any>
export const REVIEW_NOTES = "The build fails on Windows."

/** Tasks with "Break" in the title are reported failed, other tasks completed, and every review rejects. */
const script: Script = (request) => {
  if (isMaster(request) || lastToolResult(request)) return { text: "ok" }
  const review = /Verify task (task_[0-9a-f]+)/.exec(lastUser(request))
  if (review)
    return {
      calls: [{ name: "report_verification", args: { task_id: review[1], passed: false, notes: REVIEW_NOTES } }],
    }
  const task = /Task (task_[0-9a-f]+): ([^\n]+)/.exec(lastUser(request))
  if (!task) return { text: "ok" }
  const failed = task[2]!.includes("Break")
  const args = {
    task_id: task[1],
    status: failed ? "failed" : "completed",
    summary: failed ? "No compiler." : "Built.",
  }
  return { calls: [{ name: "report_task", args: { ...args, evidence: "log" } }] }
}

/** What a runtime host needs to run the script above. */
export function scriptedDeps() {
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
  const valid = validSettings(settings)
  const adapter = new ScriptedAdapter(script)
  return {
    loadSettings: () => valid,
    saveSettings: <T>(next: T) => next,
    credentials: new CredentialStore(new MemoryBackend(), {}),
    adapterFor: () => adapter,
  }
}

export async function reworkProject(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "oc-rework-"))
  const project = join(root, "project")
  mkdirSync(project)
  const deps = scriptedDeps()
  let host = new RuntimeHost({ deps })
  const start = async () => {
    await host.select(project)
    host.get()
  }
  await start()
  t.after(async () => {
    await host.close().catch(() => undefined)
    rmSync(root, { recursive: true, force: true, maxRetries: 4 })
  })
  const call = (cmd: string, args: Doc = {}) => handleRuntimeCommand(host, cmd, args)
  const task = (args: Doc) => call("runtime_task", args)
  const tasks = () => host.get().snapshot().tasks as Doc[]
  const find = (id: string) => tasks().find((candidate) => candidate.id === id)!
  const until = async (id: string, check: (task: Doc) => boolean) => {
    const end = Date.now() + 15_000
    while (!check(find(id))) {
      if (Date.now() > end) throw new Error("Timed out: " + JSON.stringify(find(id)).slice(0, 400))
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
  }
  const deploy = (name: string, template = "general") => host.get().deploy("user", { name, template }).id
  const create = async (title: string, assign_to: string, depends_on: string[] = []) => {
    const known = new Set(tasks().map((candidate) => candidate.id))
    const made = await task({
      action: "create",
      title,
      description: "Do it",
      criteria: ["works"],
      assign_to,
      depends_on,
    })
    if (!made.ok) throw new Error(made.message)
    return tasks().find((candidate) => !known.has(candidate.id))!.id as string
  }
  return {
    project,
    call,
    revision: async (id: string) => {
      const reply = await call("runtime_state")
      return (reply.data as Doc).tasks.find((task: Doc) => task.id === id).rework_revision as string
    },
    task,
    tasks,
    find,
    until,
    deploy,
    create,
    runtime: () => host.get(),
    async reopen() {
      await host.close()
      host = new RuntimeHost({ deps })
      await start()
    },
    /** A task its reviewer rejected. */
    async rejected(title: string, worker: string, reviewer: string, depends_on: string[] = []) {
      const id = await create(title, worker, depends_on)
      await until(id, (v) => v.status === "completed")
      await task({ action: "verify", task_id: id, agent_id: reviewer })
      await until(id, (v) => v.verification.status === "failed")
      return id
    },
    /** A task its worker reported as failed. The title must contain "Break". */
    async failed(title: string, worker: string) {
      const id = await create(title, worker)
      await until(id, (v) => v.status === "failed")
      return id
    },
    /** A task the operator cancelled after its worker had finished or started. */
    async cancelled(title: string, worker: string) {
      const id = await create(title, worker)
      const done = await task({ action: "update", task_id: id, status: "cancelled" })
      if (!done.ok) throw new Error(done.message)
      return id
    },
  }
}
