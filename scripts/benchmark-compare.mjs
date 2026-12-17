#!/usr/bin/env node
/** Repeat identical local workloads in independent processes. JSON goes to stdout. */
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { readdirSync, readFileSync } from "node:fs"
import { join, resolve } from "node:path"

const [before, after, count = "4"] = process.argv.slice(2)
const rounds = Number(count)
assert.ok(
  before && after && process.argv.length <= 5 && [2, 4, 6, 8, 10].includes(rounds),
  "Usage: node scripts/benchmark-compare.mjs BASELINE_DIST CANDIDATE_DIST [even number of pairs, 2–10]",
)
const builds = { baseline: resolve(before), candidate: resolve(after) }
assert.notEqual(builds.baseline, builds.candidate)
const script = join(import.meta.dirname, "benchmark.mjs")
const names = Object.keys(builds)
const digest = (dir) => {
  const hash = createHash("sha256")
  const modules = readdirSync(dir, { recursive: true })
    .filter((name) => name.endsWith(".js") && !name.endsWith(".bundled.js"))
    .sort()
  for (const name of modules)
    hash
      .update(name.replaceAll("\\", "/"))
      .update("\0")
      .update(readFileSync(join(dir, name)))
      .update("\0")
  return hash.digest("hex")
}
const checksums = Object.fromEntries(names.map((key) => [key, digest(builds[key])]))
const runs = []
for (let i = 0; i < rounds; i++) {
  for (const key of i % 2 ? [...names].reverse() : names) {
    console.error("Pair " + (i + 1) + "/" + rounds + ", " + key)
    const child = spawnSync(process.execPath, [script, builds[key]], {
      windowsHide: true,
      encoding: "utf8",
      timeout: 180000,
    })
    if (child.error) throw child.error
    assert.equal(child.status, 0, child.stderr)
    const result = JSON.parse(child.stdout)
    assert.equal(result.smoke, false)
    assert.deepEqual(
      result.teams.map((t) => t.members),
      [2, 4, 8, 16],
    )
    if (runs.length)
      for (const field of ["schema", "cpu", "logicalCpus", "runtime", "os", "workload"])
        assert.equal(result[field], runs[0][field])
    runs.push({ pair: i + 1, build: key, ...result })
  }
}
const median = (values) => {
  const sorted = values.toSorted((a, b) => a - b)
  const i = sorted.length / 2
  return Math.round((sorted[i - 1] + sorted[i]) * 500) / 1000
}
function summarize(key) {
  assert.equal(digest(builds[key]), checksums[key], "Build changed during measurement")
  const samples = runs.filter((run) => run.build === key)
  const first = samples[0]
  for (const s of samples) assert.equal(s.version, first.version)
  return {
    version: first.version,
    modulesSha256: checksums[key],
    cliStatusP50Ms: median(samples.map((s) => s.cliStatusP50Ms)),
    idleCpuMs: samples.reduce((total, s) => total + s.extendedIdle.cpuMs, 0),
    idleWallMs: Math.round(samples.reduce((total, s) => total + s.extendedIdle.wallMs, 0)),
    idleEventLoopActiveMs: median(samples.map((s) => s.extendedIdle.eventLoopActiveMs)),
    teams: first.teams.map((team, i) =>
      Object.fromEntries(
        Object.entries(team).map(([field, value]) => {
          const values = samples.map((s) => s.teams[i][field])
          if (typeof value === "number") {
            assert.ok(values.every(Number.isFinite))
            return [field, median(values)]
          }
          assert.ok(values.every((v) => v === value))
          return [field, value]
        }),
      ),
    ),
  }
}
const summary = Object.fromEntries(names.map((key) => [key, summarize(key)]))
console.log(JSON.stringify({ rounds, summary, runs }, null, 2))
