#!/usr/bin/env node
/** Run after npm run build. Only in-memory fixture data is used. */
import assert from "node:assert/strict"
import { cpus } from "node:os"
import { resolve } from "node:path"
import { performance } from "node:perf_hooks"
import { pathToFileURL } from "node:url"

const build = resolve(process.argv[2] || "dist")
const { dependencyBlockers, ownershipConflicts, indexTaskConstraints } = await import(
  pathToFileURL(resolve(build, "orchestrator/tasks.js")).href
)
assert.equal(typeof indexTaskConstraints, "function", "Rebuild OpenComms before running this benchmark.")

const taskCount = 300
const pathsPerTask = 4
const tasks = Array.from({ length: taskCount }, (_, i) => ({
  task_id: String(i),
  execution_state: "running",
  ownership: Array.from({ length: pathsPerTask }, (_, k) => `src/${i}/${k}`),
  dependencies: [String((i + 1) % taskCount)],
}))

// Reference scan from v1.5.0, kept here only for the before/after comparison.
const normalize = (path) => path.replace(/\\/g, "/").replace(/\/$/, "").toLowerCase()
const scan = () =>
  tasks.map((task) => [
    task.dependencies.filter((id) => tasks.find((t) => t.task_id === id)?.execution_state !== "verified_complete"),
    tasks
      .filter(
        (t) =>
          t.task_id !== task.task_id &&
          !["verified_complete", "failed", "cancelled"].includes(t.execution_state) &&
          t.ownership.some((held) =>
            task.ownership.some((requested) => {
              const a = normalize(held),
                b = normalize(requested)
              return a === b || a.startsWith(b + "/") || b.startsWith(a + "/")
            }),
          ),
      )
      .map((t) => t.task_id),
  ])
const indexed = () => {
  const index = indexTaskConstraints(tasks)
  return tasks.map((task) => [
    dependencyBlockers(task, tasks, index),
    ownershipConflicts(task.ownership, tasks, task.task_id, index),
  ])
}
const output = {
  runtime: process.version,
  platform: process.platform,
  cpu: cpus()[0].model.trim(),
  workload:
    "Compute conflicts and blockers for 300 active tasks with four unique paths and one blocked dependency each. Index construction is timed. No persistence, rendering or provider checks.",
  scan_ms: [],
  indexed_ms: [],
}
const measure = (compute, results) => {
  const start = performance.now()
  const rows = compute()
  results.push(Math.round((performance.now() - start) * 1000) / 1000)
  return rows
}
for (let i = 0; i < 5; i++) {
  const before = measure(scan, output.scan_ms)
  const after = measure(indexed, output.indexed_ms)
  assert.ok(before.every(([deps, conflicts]) => deps.length === 1 && conflicts.length === 0))
  assert.deepEqual(before, after)
}
console.log(JSON.stringify(output, null, 2))
