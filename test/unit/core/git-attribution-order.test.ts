/** Deterministic, local Git history in the dispatch fixture's disposable project. */
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { test, type TestContext } from "node:test"
import { deflateSync } from "node:zlib"
import { workspaceChanges } from "../../../src/orchestrator/changes.js"
import { agentWorktreeDir } from "../../../src/orchestrator/runtime.js"
import type { TaskRecord } from "../../../src/orchestrator/tasks.js"
import { createManagedWorktree } from "../../../src/orchestrator/worktrees.js"
import { dispatchFixture, ok } from "./dispatch-fixture.js"

interface Snapshot {
  partial: boolean
  unresolved_commit_references: number
  commits: { commit: string; task_ids: string[]; worktree: string }[]
}

async function history(t: TestContext, count: number) {
  const f = await dispatchFixture(t, "complete")
  const root = f.queue.projectDir
  // Loose objects let Git inspect a real, linear history without running one
  // Git command per commit, relying on a user configuration or touching an index.
  const dot = join(root, ".git")
  mkdirSync(dot)
  mkdirSync(join(dot, "refs", "heads"), { recursive: true })
  const object = (kind: string, data: string) => {
    const body = Buffer.from(kind + " " + Buffer.byteLength(data) + "\0" + data)
    const sha = createHash("sha1").update(body).digest("hex")
    const dir = join(dot, "objects", sha.slice(0, 2))
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, sha.slice(2)), deflateSync(body))
    return sha
  }
  const tree = object("tree", "")
  const refs: string[] = []
  for (let i = 0; i < count; i++) {
    const actor = "Local Fixture <fixture@invalid.example> " + (1600000000 + i) + " +0000"
    refs.push(
      object(
        "commit",
        "tree " +
          tree +
          "\n" +
          (i ? "parent " + refs[i - 1] + "\n" : "") +
          "author " +
          actor +
          "\ncommitter " +
          actor +
          "\n\nFixture " +
          i +
          "\n",
      ),
    )
  }
  writeFileSync(join(dot, "HEAD"), "ref: refs/heads/trunk\n")
  const point = (index: number) => writeFileSync(join(dot, "refs", "heads", "trunk"), refs[index]! + "\n")
  point(count - 1)
  const inspect = async (...tasks: TaskRecord[]) => ok<Snapshot>(await workspaceChanges(root, tasks))
  return { root, refs, point, inspect, task: f.original }
}

test("current evidence remains attributable beyond 128 older artifact and evidence references", async (t) => {
  const { task, refs, inspect } = await history(t, 129)
  task.artifacts = refs.slice(0, 64).map((id) => "git:" + id)
  task.evidence = refs.slice(64).map((id) => ({
    criterion: "Check changes",
    kind: "check",
    reference: "git:commit:" + id.toUpperCase(),
    passed: true,
    summary: "Inspected the local change.",
  }))
  const second = { ...task, task_id: "tsk_" + "2".repeat(24), artifacts: ["commit:" + refs.at(-1)], evidence: [] }
  for (const record of [task, { ...task, evidence: [...task.evidence].reverse() }]) {
    const report = await inspect(record, second)
    assert.deepEqual(
      report.commits.map((c) => c.commit),
      refs.slice(-8).reverse(),
    )
    assert.deepEqual(report.commits[0]!.task_ids, [task.task_id, second.task_id])
    assert.equal(report.unresolved_commit_references, 120)
    assert.equal(report.partial, true)
  }
})

test("inspected worktree heads outrank older matches even if also reachable from the project", async (t) => {
  const { root, task, refs, point, inspect } = await history(t, 16)
  point(2)
  createManagedWorktree(root, agentWorktreeDir(root, "agt_" + "1".repeat(24)))
  point(15)
  task.artifacts = [...refs, refs[2]!, refs[15]!.slice(0, 12)]
  const report = await inspect(task)
  assert.deepEqual(
    report.commits.map((c) => c.commit),
    [refs[15], refs[2], refs[14], refs[1], refs[13], refs[0], refs[12], refs[11]],
  )
  assert.equal(report.commits[1]!.worktree, ".", "Shared history keeps the first matching checkout")
  assert.equal(report.unresolved_commit_references, 8)
  assert.equal(report.partial, true)
})

test("without a referenced HEAD the most recent reachable IDs still win and stay in the 256-commit window", async (t) => {
  const { refs, inspect, task } = await history(t, 258)
  task.artifacts = [refs[0]!, "git:" + refs[1]!, refs[2]!, "commit:" + refs[256]!, refs[257]!.slice(0, 16)]
  const report = await inspect(task)
  assert.deepEqual(
    report.commits.map((c) => c.commit),
    [refs[256], refs[2]],
  )
  assert.equal(report.unresolved_commit_references, 2)
  assert.equal(report.partial, true)
})

test("the bounded count includes commit summaries omitted to fit the response", async (t) => {
  const { refs, inspect, task } = await history(t, 8)
  const records = Array.from({ length: 4000 }, (_, index) => ({
    ...task,
    task_id: "tsk_" + index.toString(16).padStart(24, "0"),
    execution_state: "failed" as const,
    artifacts: refs,
  }))
  const report = await inspect(...records)
  assert.ok(report.commits.length > 0 && report.commits.length < refs.length)
  assert.equal(report.commits[0]!.task_ids.length, records.length)
  assert.equal(report.unresolved_commit_references, refs.length - report.commits.length)
  assert.equal(report.partial, true)
})
