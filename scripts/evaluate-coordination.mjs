#!/usr/bin/env node
/** Read-only, opt-in comparison of real task outcomes; never launches agents. */
import { createHash, randomUUID } from "node:crypto"
import { existsSync, linkSync, lstatSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { openConsole } from "./console-access.mjs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const terminal = new Set(["verified_complete", "failed", "cancelled"])
const executionStates = new Set(["ready", "assigned", "running", "blocked", "review", ...terminal])
const dispatchStates = new Set(["planned", "dispatching", "sent", "failed", "legacy"])
const deliveryStates = new Set([
  "unknown",
  "queued",
  "in_flight",
  "uncertain",
  "delivered",
  "acknowledged",
  "failed",
  "stale",
])
const count = (value) => Number.isSafeInteger(value) && value >= 0
const boundedText = (value, max = 200) => typeof value === "string" && value.trim() && value.length <= max
const hostName = (name) => name.normalize("NFKC").trim().toLowerCase().replace(/\s+/g, " ")

function recordedUsage(usage) {
  if (usage === undefined) return null
  if (usage?.source !== "host_telemetry" || !boundedText(usage.reference, 4_000))
    throw new Error("Usage must identify a real host_telemetry reference. Unverified estimates are excluded.")
  const { tokens, cost, currency } = usage
  if (tokens === undefined && cost === undefined)
    throw new Error("Usage needs a measured token count or cost. Omit usage when both are unknown.")
  if (tokens !== undefined && !count(tokens)) throw new Error("Recorded tokens must be a nonnegative safe integer.")
  if (cost !== undefined && (!Number.isFinite(cost) || cost < 0))
    throw new Error("Recorded cost must be a nonnegative finite number.")
  if (currency !== undefined && (cost === undefined || !boundedText(currency, 32) || /[\r\n]/.test(currency)))
    throw new Error("Supply a short currency label only with a recorded cost, or omit it if unknown.")
  return {
    source: "host_telemetry",
    reference: usage.reference,
    tokens: tokens ?? null,
    cost: cost ?? null,
    currency: currency ?? null,
  }
}

// Compare only recorded contributors. A handoff of untouched mail is not
// evidence of participation by the first intended recipient.
function participantIssue(task, cohort) {
  const reviewer = task.review?.reviewer
  const reviewRequired = "Unverifiable without an accepted review independent of the recorded contributors."
  if (task.review?.outcome !== "accepted" || !boundedText(reviewer)) return reviewRequired
  const contributors = [task.owner, task.recipient_session_id, task.owner_name]
  for (const change of task.reassignments ?? []) {
    if (change.dispatch_state !== "sent" || !change.handoff_confirmed) continue
    if (!cohort.agent_ids.includes(change.from_owner)) return "A prior contributor is missing from the declared cohort."
    contributors.push(change.from_owner, change.from_recipient_session_id)
  }
  const name = reviewer.trim().toLowerCase()
  return contributors.some((id) => typeof id === "string" && id.trim().toLowerCase() === name) ? reviewRequired : null
}

// Keep the recorded execution outcome separate from whether this comparison
// can substantiate it. An old journal can prove work without proving delivery.
function verificationIssue(task, cohort, criteria, evidence) {
  if (task.execution_state === "failed") return "Task failed."
  if (task.execution_state === "cancelled") return "Task cancelled."
  if (task.execution_state !== "verified_complete") return "Task is unfinished."
  if (task.recovery_pending || task.reassignments?.some((change) => change.dispatch_state === "dispatching"))
    return "Unverifiable until the operator reconciles the interrupted handoff."
  if (["uncertain", "in_flight"].includes(task.delivery_state)) return "Unverifiable while delivery remains unsettled."
  const legacy = task.dispatch_state === "legacy" && task.legacy === true
  if (task.dispatch_state !== "sent" && !legacy)
    return "Unverifiable without a recorded dispatch or a legacy assignment."
  // Operator acceptance may revoke a still-queued assignment. A successful
  // task alone cannot establish that its intended worker received the work.
  if (!["delivered", "acknowledged"].includes(task.delivery_state) && !(legacy && task.delivery_state === "unknown"))
    return "Unverifiable without recorded delivery or acknowledgement of the assignment."
  const participant = participantIssue(task, cohort)
  if (participant) return participant
  if (evidence.some((e) => e?.passed === false && criteria.includes(e.criterion)))
    return "Recorded completion conflicts with failed acceptance evidence."
  for (const criterion of criteria)
    if (
      !evidence.some(
        (e) =>
          e?.criterion === criterion &&
          e.passed === true &&
          ["behavior", "check", "review"].includes(e.kind) &&
          boundedText(e.reference, 4_000),
      )
    )
      return "Incomplete acceptance evidence. Each criterion needs a passing check, behavior or review reference."
  return null
}

// Validate the entire comparison before reading even the first task.
function prepareComparison(manifest) {
  if (manifest?.version !== 1 || !boundedText(manifest.build_version) || !boundedText(manifest.tested_revision))
    throw new Error(
      "Manifest requires version:1, build_version and tested_revision (use source-archive if no Git revision is available).",
    )
  if (!Array.isArray(manifest.cases) || !manifest.cases.length || manifest.cases.length > 16)
    throw new Error("Provide 1–16 identical representative cases for all cohorts.")
  const cases = new Map()
  for (const benchmark of manifest.cases) {
    if (
      !boundedText(benchmark?.id) ||
      cases.has(benchmark.id) ||
      !boundedText(benchmark.prompt, 90_000) ||
      !Array.isArray(benchmark.acceptance_criteria) ||
      !benchmark.acceptance_criteria.length ||
      !benchmark.acceptance_criteria.every((c) => boundedText(c, 2_000))
    )
      throw new Error("Each case requires a unique id, exact task prompt and nonempty acceptance criteria.")
    cases.set(benchmark.id, benchmark)
  }
  if (!Array.isArray(manifest.cohorts) || manifest.cohorts.length !== 3)
    throw new Error("Provide exactly solo, mixed and eight cohorts.")
  const names = new Set()
  const taskIds = new Set()
  const prepared = []
  for (const cohort of manifest.cohorts) {
    if (
      !["solo", "mixed", "eight"].includes(cohort?.name) ||
      names.has(cohort.name) ||
      !Array.isArray(cohort.agent_ids) ||
      new Set(cohort.agent_ids).size !== cohort.agent_ids.length ||
      !cohort.agent_ids.every((id) => typeof id === "string" && /^agt_[0-9a-f]{24}$/.test(id))
    )
      throw new Error("Cohorts require unique solo/mixed/eight names and explicit distinct managed agent ids.")
    names.add(cohort.name)
    const size = cohort.agent_ids.length
    if (
      (cohort.name === "solo" && size !== 1) ||
      (cohort.name === "mixed" && (size < 2 || size > 4)) ||
      (cohort.name === "eight" && (size < 5 || size > 8))
    )
      throw new Error("Use 1 agent for solo, 2–4 for mixed, and 5–8 for eight.")
    if (
      !Array.isArray(cohort.hosts) ||
      cohort.hosts.length !== size ||
      !cohort.hosts.every((h) => boundedText(h)) ||
      !Array.isArray(cohort.host_versions) ||
      cohort.host_versions.length !== size ||
      !cohort.host_versions.every((h) => boundedText(h))
    )
      throw new Error("Record an actual host for each participant. Use unknown for an unavailable version.")
    const hosts = cohort.hosts.map(hostName)
    if (hosts.some((host) => /^(?:unknown|unspecified|unavailable|not available|n\/?a|-)$/.test(host)))
      throw new Error("Record each actual integration host. Only its version may be unknown.")
    if (cohort.name === "mixed" && new Set(hosts).size < 2)
      throw new Error(
        "The mixed cohort requires two distinct integration hosts. Case and spacing differences do not count.",
      )
    if (
      !Array.isArray(cohort.runs) ||
      cohort.runs.length !== cases.size ||
      new Set(cohort.runs.map((r) => r?.case_id)).size !== cases.size
    )
      throw new Error("Every cohort must record one actual run of each identical case.")
    const entries = []
    let interventions = 0
    for (const run of cohort.runs) {
      const benchmark = cases.get(run?.case_id)
      if (
        !benchmark ||
        typeof run.task_id !== "string" ||
        !/^tsk_[0-9a-f]{24}$/.test(run.task_id) ||
        taskIds.has(run.task_id)
      )
        throw new Error("Runs require a known case id and a distinct durable task id for every outcome.")
      if (!count(run.human_interventions) || !count(interventions + run.human_interventions))
        throw new Error("Human intervention counts and their cohort total must be nonnegative safe integers.")
      interventions += run.human_interventions
      taskIds.add(run.task_id)
      entries.push({ benchmark, run, usage: recordedUsage(run.usage) })
    }
    prepared.push({ cohort, entries, interventions })
  }
  return prepared
}

export async function evaluateCoordination(manifest, getTask) {
  const cohorts = []
  for (const { cohort, entries, interventions } of prepareComparison(manifest)) {
    const runs = []
    for (const { benchmark, run, usage } of entries) {
      const task = await getTask(run.task_id)
      if (!task || task.task_id !== run.task_id || !cohort.agent_ids.includes(task.owner))
        throw new Error(`Task ${run.task_id} is not owned by a declared cohort participant.`)
      const criteriaMatch =
        Array.isArray(task.acceptance_criteria) &&
        JSON.stringify([...task.acceptance_criteria].sort()) ===
          JSON.stringify([...benchmark.acceptance_criteria].sort())
      if (task.body !== benchmark.prompt || !criteriaMatch)
        throw new Error(`Task ${run.task_id} differs from the shared benchmark prompt or acceptance criteria.`)
      const evidence = Array.isArray(task.evidence) ? task.evidence : []
      const issue = verificationIssue(task, cohort, benchmark.acceptance_criteria, evidence)
      runs.push({
        case_id: run.case_id,
        task_id: run.task_id,
        task_revision: count(task.revision) && task.revision > 0 ? task.revision : null,
        execution_state: executionStates.has(task.execution_state) ? task.execution_state : null,
        dispatch_state: dispatchStates.has(task.dispatch_state) ? task.dispatch_state : null,
        delivery_state: deliveryStates.has(task.delivery_state) ? task.delivery_state : null,
        verified: issue === null,
        verification_issue: issue,
        terminal: terminal.has(task.execution_state),
        failed: task.execution_state === "failed",
        cancelled: task.execution_state === "cancelled",
        human_interventions: run.human_interventions,
        elapsed_ms:
          count(task.assigned_at) && count(task.updated_at) && task.updated_at >= task.assigned_at
            ? task.updated_at - task.assigned_at
            : null,
        elapsed_basis: "recorded assigned_at to updated_at, including any waiting time",
        review_rounds: count(task.review_rounds) ? task.review_rounds : null,
        evidence_reference_sha256: evidence
          .filter((e) => e?.passed === true && boundedText(e.reference, 4_000))
          .map((e) => createHash("sha256").update(e.reference, "utf8").digest("hex")),
        usage,
      })
    }
    const elapsed = runs.every((r) => r.elapsed_ms !== null) ? runs.reduce((sum, r) => sum + r.elapsed_ms, 0) : null
    cohorts.push({
      name: cohort.name,
      participant_count: cohort.agent_ids.length,
      hosts: cohort.hosts,
      host_versions: cohort.host_versions,
      verified_cases: runs.filter((r) => r.verified).length,
      total_cases: runs.length,
      failures: runs.filter((r) => r.failed).length,
      cancelled: runs.filter((r) => r.cancelled).length,
      unverifiable: runs.filter((r) => r.execution_state === "verified_complete" && !r.verified).length,
      unfinished: runs.filter((r) => !r.terminal).length,
      human_interventions: interventions,
      elapsed_ms: count(elapsed) ? elapsed : null,
      runs,
    })
  }
  return {
    evaluation_schema_version: 2,
    build_version: manifest.build_version,
    tested_revision: manifest.tested_revision,
    recorded_at: new Date().toISOString(),
    verification_basis:
      "Recorded handover, passing evidence and independent acceptance. Legacy assignments may have unknown delivery.",
    usage_basis: "Operator-supplied host telemetry declarations and references. The evaluator does not verify them.",
    participant_visibility:
      "Recorded owners and confirmed prior contributors are checked against the declared cohort. Other participation and host versions are unverified.",
    cohorts,
  }
}

// Use paged task detail to avoid fetching the full related-message transcript.
// A changed snapshot or workspace invalidates the entire comparison.
async function readTask({ origin, headers }, id) {
  const signal = AbortSignal.timeout(10_000)
  const url = new URL("/api/orchestrator/tasks/" + id + "?view=detail", origin)
  const parts = []
  let size = 0,
    snapshot,
    total
  const invalid = () => new Error("Task detail changed or was incomplete. Recheck the project and restart evaluation.")
  const record = (detail) => {
    if (!detail?.task || detail.task.task_id !== id) throw invalid()
    return { ...detail.task, owner_name: detail.owner_name, recovery_pending: detail.recovery != null }
  }
  for (;;) {
    const response = await fetch(url, { headers, redirect: "error", signal })
    if (response.status !== 200 || response.headers.get("X-OpenComms-Project") !== headers["X-OpenComms-Project"]) {
      await response.body?.cancel()
      throw new Error(`Task ${id} unavailable (HTTP ${response.status}). Check the selected project and coordinator.`)
    }
    const payload = await response.json().catch(() => null)
    const data = payload?.data
    if (payload?.ok !== true || !data) throw invalid()
    if (data.fragment === undefined) {
      if (size) throw invalid()
      return record(data)
    }
    snapshot ??= data.snapshot
    total ??= data.total
    if (
      !Number.isSafeInteger(total) ||
      total < 1 ||
      total > 64 * 1024 * 1024 ||
      total !== data.total ||
      typeof snapshot !== "string" ||
      !/^[a-f0-9]{64}$/.test(snapshot) ||
      snapshot !== data.snapshot ||
      data.offset !== size ||
      typeof data.fragment !== "string" ||
      !data.fragment
    )
      throw invalid()
    const bytes = Buffer.from(data.fragment, "base64")
    if (!bytes.length || bytes.toString("base64") !== data.fragment || size + bytes.length > total) throw invalid()
    parts.push(bytes)
    size += bytes.length
    if (data.next_offset === null) {
      const wire = Buffer.concat(parts)
      if (size !== total || createHash("sha256").update(wire).digest("hex") !== snapshot) throw invalid()
      try {
        return record(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(wire)))
      } catch {
        throw invalid()
      }
    }
    if (data.next_offset !== size || size >= total) throw invalid()
    url.searchParams.set("offset", String(size))
    url.searchParams.set("snapshot", snapshot)
  }
}

// Mirror core/createPrivateFile without requiring a built dist directory.
// An interrupted write can only leave an unpublished temporary file. Linking
// complete bytes also protects a report created after our initial path check.
function publishReport(output, result) {
  const temp = join(dirname(output), ".opencomms-evaluation-" + randomUUID() + ".tmp")
  let cleanup = true
  try {
    try {
      writeFileSync(temp, JSON.stringify(result, null, 2) + "\n", { mode: 0o600, flag: "wx", flush: true })
    } catch (error) {
      if (error.code === "EEXIST") cleanup = false
      throw new Error("Could not write the private report. Check free space and the output directory.")
    }
    try {
      linkSync(temp, output)
    } catch (error) {
      if (error.code === "EEXIST") throw new Error("Choose a new --output file. Existing files are preserved.")
      throw new Error("Could not publish the report. Choose a writable directory on a volume supporting hard links.")
    }
  } finally {
    if (cleanup) rmSync(temp, { force: true })
  }
}

async function main(argv) {
  const help = argv.length === 1 && argv[0] === "--help"
  if (help || !argv.includes("--allow-evaluation")) {
    console.log(
      "Usage: node scripts/evaluate-coordination.mjs --allow-evaluation --key-file <console key path> --manifest <runs.json> --output <new report.json> [--project <root>] [--base http://127.0.0.1:4919]\nReads recorded tasks only. See docs/TASK_EXECUTION.md.",
    )
    return help ? 0 : 2
  }
  const options = new Map()
  for (let i = 0; i < argv.length; i++) {
    const name = argv[i]
    if (options.has(name)) throw new Error("Duplicate evaluation option. See --help.")
    if (name === "--allow-evaluation") options.set(name, true)
    else {
      const value = argv[++i]
      if (
        !["--key-file", "--project", "--base", "--manifest", "--output"].includes(name) ||
        !value?.trim() ||
        value.startsWith("--")
      )
        throw new Error("Invalid evaluation option or missing value. See --help.")
      options.set(name, value)
    }
  }
  const arg = (name) => options.get(name)
  if (!arg("--manifest") || !arg("--output") || !arg("--key-file"))
    throw new Error("--manifest, --key-file and --output are required.")
  const output = resolve(arg("--output"))
  if (lstatSync(output, { throwIfNoEntry: false }))
    throw new Error("Choose a new --output file. Existing files are preserved.")
  let manifest
  try {
    const file = resolve(arg("--manifest"))
    const info = lstatSync(file)
    if (!info.isFile() || info.size > 32 * 1024 * 1024) throw new Error()
    // Accept the optional UTF-8 BOM from Windows editors. Invalid bytes must
    // not silently change a case prompt or host name to replacement text.
    manifest = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(readFileSync(file)))
  } catch {
    throw new Error("Use a regular UTF-8 JSON manifest file up to 32 MiB.")
  }
  let session
  const result = await evaluateCoordination(manifest, async (id) => {
    session ??= await openConsole(resolve(arg("--key-file")), arg("--base") ?? "http://127.0.0.1:4919", {
      project: arg("--project") ?? process.cwd(),
    })
    return readTask(session, id)
  })
  publishReport(output, result)
  for (const cohort of result.cohorts)
    console.log(
      `${cohort.name}  ${cohort.verified_cases}/${cohort.total_cases} verified, ${cohort.failures} failed, ${cohort.cancelled} cancelled, ${cohort.unfinished} unfinished, ${cohort.unverifiable} unverifiable, ${cohort.human_interventions} recorded human interventions`,
    )
  if (result.cohorts.every((c) => c.verified_cases === c.total_cases)) return 0
  console.log("Check verification_issue in each unsuccessful run in the report.")
  return 1
}
const entry = process.argv[1]
if (entry && existsSync(entry) && realpathSync.native(entry) === realpathSync.native(fileURLToPath(import.meta.url))) {
  main(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code
    })
    .catch((error) => {
      console.error(error.message)
      process.exitCode = 2
    })
}
