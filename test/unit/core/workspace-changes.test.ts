/** All Git commands and mutations in this suite use private, disposable fixture repositories. */
import { test, type TestContext } from "node:test"
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { workspaceChanges } from "../../../src/orchestrator/changes.js"
import { createManagedWorktree } from "../../../src/orchestrator/worktrees.js"
import { agentWorktreeDir } from "../../../src/orchestrator/runtime.js"
import { newAgentId } from "../../../src/orchestrator/state.js"
import type { TaskRecord } from "../../../src/orchestrator/tasks.js"

interface Summary {
  project_root: string
  branch: string | null
  head: string | null
  changed: Array<{
    path: string
    status: string
    worktree: string
    owners: string[]
    task_ids: string[]
    conflict: boolean
    unmerged: boolean
    staged?: { added: number; deleted: number; binary: boolean } | null
    unstaged?: { added: number; deleted: number } | null
  }>
  worktrees: Array<{
    path: string
    branch: string | null
    head: string | null
    agent_id: string | null
    disabled_filters: number
  }>
  conflicts: Array<{ path: string; reasons: string[]; worktrees: string[] }>
  patches: Array<{
    sha256: string
    scope: string
    hunks: Array<{ old_start: number; new_start: number }>
    files: string[]
  }>
  commits: Array<{ commit: string; task_ids: string[]; worktree: string; files: Array<{ path: string }> }>
  unresolved_commit_references: number
  partial: boolean
}

function git(root: string, args: string[], input?: string) {
  return execFileSync(
    "git",
    [
      "--no-pager",
      "-C",
      root,
      "-c",
      "user.name=Local Fixture",
      "-c",
      "user.email=fixture@invalid.example",
      "-c",
      "commit.gpgSign=false",
      "-c",
      "core.hooksPath=/dev/null",
      "-c",
      "core.autocrlf=false",
      ...args,
    ],
    {
      shell: false,
      windowsHide: true,
      encoding: "utf8",
      timeout: 5000,
      stdio: ["pipe", "pipe", "pipe"],
      input,
      env: {
        PATH: process.env.PATH,
        SystemRoot: process.env.SystemRoot,
        TEMP: process.env.TEMP,
        TMP: process.env.TMP,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_TERMINAL_PROMPT: "0",
        GIT_ALLOW_PROTOCOL: "",
      },
    },
  ).trim()
}
function fixture(t: TestContext, commit = true) {
  const base = mkdtempSync(join(tmpdir(), "oc-git-check-"))
  const root = join(base, "Project with spaces")
  t.after(() => rmSync(base, { recursive: true, force: true }))
  mkdirSync(root)
  git(root, ["init", "-b", "trunk"])
  git(root, ["config", "core.autocrlf", "false"])
  if (commit) {
    writeFileSync(join(root, "shared.txt"), "initial fixture source\n")
    git(root, ["add", "shared.txt"])
    git(root, ["commit", "-m", "private fixture commit message"])
  }
  const head = commit ? git(root, ["rev-parse", "HEAD"]) : null
  const inspect = async (tasks: TaskRecord[] = [], path = root) => {
    const response = await workspaceChanges(path, tasks)
    assert.ok(response.ok, response.message)
    return response.data as Summary
  }
  return { base, root, head, inspect }
}

function task(index: number, owner: string, ownership: string[], artifacts: string[] = []): TaskRecord {
  return {
    task_id: "tsk_" + String(index).padStart(24, "0"),
    owner,
    agent_id: owner,
    recipient_session_id: "member",
    channel: "team",
    title: "A fixture task",
    body: "Fixture",
    scope: "project",
    dependencies: [],
    acceptance_criteria: [],
    ownership,
    ownership_mode: "advisory",
    execution_state: "running",
    dispatch_state: "sent",
    delivery_state: "acknowledged",
    acknowledged_at: 2,
    blocker: null,
    message_id: "msg",
    related_message_ids: ["msg"],
    artifacts,
    evidence: [],
    review: null,
    review_rounds: 0,
    max_review_rounds: 2,
    assigned_at: 1,
    updated_at: 2,
    revision: 1,
    request_id: null,
    request_fingerprint: null,
    legacy: false,
  }
}

test("unborn and detached roots report actual identity without accessing a parent project or returning private files", async (t) => {
  const f = fixture(t, false)
  assert.equal((await workspaceChanges(f.base, [])).ok, false)
  const nested = join(f.root, "nested")
  mkdirSync(nested)
  assert.equal((await workspaceChanges(nested, [])).ok, false)
  for (const directory of [".opencomms", ".opencode-comms"]) {
    mkdirSync(join(f.root, directory))
    writeFileSync(join(f.root, directory, "owner-secret.json"), "fixture private material")
  }
  writeFileSync(join(f.root, "--option name.txt"), "new source\n")
  const empty = await f.inspect()
  assert.equal(empty.head, null)
  assert.equal(empty.branch, "trunk")
  assert.equal(empty.project_root, realpathSync.native(f.root))
  assert.deepEqual(
    empty.changed.map((r) => [r.path, r.status]),
    [["--option name.txt", "??"]],
  )
  assert.doesNotMatch(JSON.stringify(empty), /owner-secret|fixture private material|new source/)
  git(f.root, ["add", "--", "--option name.txt"])
  const staged = await f.inspect()
  assert.equal(staged.changed[0]!.staged?.added, 1)
  git(f.root, ["commit", "-m", "private first commit"])
  git(f.root, ["switch", "--detach", "HEAD"])
  const detached = await f.inspect()
  assert.equal(detached.branch, null)
  assert.equal(detached.head, git(f.root, ["rev-parse", "HEAD"]))
  assert.equal(detached.partial, false)
  assert.deepEqual(detached.changed, [])
})

test("staged and working changes show bounded patch evidence, active ownership and exact commit references", async (t) => {
  const f = fixture(t)
  writeFileSync(join(f.root, "shared.txt"), "api_key=private-staged-value\n")
  writeFileSync(join(f.root, "binary.dat"), Buffer.from([0, 1, 2, 0, 3]))
  git(f.root, ["add", "shared.txt", "binary.dat"])
  writeFileSync(join(f.root, "shared.txt"), "api_key=private-changed-value\nextra content\n")
  mkdirSync(join(f.root, "src"))
  writeFileSync(join(f.root, "src", "z file.ts"), "untracked secret body")
  const a = task(1, newAgentId(), ["shared.txt", "src/"], ["git:" + f.head!])
  const b = task(2, newAgentId(), ["SHARED.TXT"], ["commit:" + "f".repeat(40), "HEAD", "--all"])
  b.evidence.push({ kind: "check", criterion: "fixture", reference: f.head!, summary: "Observed", passed: true })
  const prior = { ...task(3, newAgentId(), ["src"]), execution_state: "failed" as const }
  const before = readFileSync(join(f.root, ".git", "index"))
  const result = await f.inspect([a, b, prior])
  assert.deepEqual(readFileSync(join(f.root, ".git", "index")), before)
  assert.equal(result.head, f.head)
  const shared = result.changed.find((entry) => entry.path === "shared.txt")!
  assert.equal(shared.status, "MM")
  assert.deepEqual(shared.owners, [a.owner, b.owner])
  assert.equal(shared.staged?.added, 1)
  assert.equal(shared.unstaged?.added, 2)
  assert.equal(shared.conflict, true)
  assert.equal(shared.unmerged, false)
  assert.ok(result.conflicts.some((entry) => entry.reasons.includes("ownership_overlap")))
  assert.equal(result.changed.find((entry) => entry.path === "binary.dat")!.staged?.binary, true)
  assert.deepEqual(result.changed.find((entry) => entry.path === "src/z file.ts")!.task_ids, [a.task_id])
  assert.equal(result.commits.length, 1)
  assert.deepEqual(result.commits[0]!.task_ids, [a.task_id, b.task_id])
  assert.equal(result.commits[0]!.commit, f.head)
  assert.deepEqual(
    result.commits[0]!.files.map((item) => item.path),
    ["shared.txt"],
  )
  assert.equal(result.unresolved_commit_references, 1)
  assert.equal(result.partial, true)
  assert.equal(result.patches.length, 2)
  for (const patch of result.patches) {
    assert.match(patch.sha256, /^[a-f0-9]{64}$/)
    assert.ok(patch.files.includes("shared.txt"))
    assert.equal(patch.hunks[0]!.old_start, 1)
  }
  assert.doesNotMatch(
    JSON.stringify(result),
    /private-changed-value|private-staged-value|private fixture commit message|extra content|untracked secret body/,
  )
})

test("worktree registration, overlapping changes and committed divergence are scoped to the selected project", async (t) => {
  const f = fixture(t)
  const id = newAgentId()
  const worktree = agentWorktreeDir(f.root, id)
  const external = join(f.base, "other checkout")
  git(f.root, ["worktree", "add", "--detach", external, f.head!])
  writeFileSync(join(external, "external-private-file"), "unrelated fixture")
  writeFileSync(join(f.root, "shared.txt"), "source dirty\n")
  createManagedWorktree(f.root, worktree)
  assert.equal(readFileSync(join(worktree, "shared.txt"), "utf8"), "initial fixture source\n")
  writeFileSync(join(worktree, "shared.txt"), "worktree dirty\n")
  const changed = await f.inspect()
  assert.equal(changed.worktrees.length, 2)
  assert.equal(changed.worktrees[1]!.agent_id, id)
  assert.equal(changed.worktrees[1]!.branch, null)
  assert.equal(changed.changed.length, 2)
  assert.ok(changed.changed.every((item) => item.conflict))
  assert.ok(changed.conflicts.some((c) => c.path === "shared.txt" && c.reasons.includes("worktree_overlap")))
  assert.doesNotMatch(JSON.stringify(changed), /external-private-file|other checkout|unrelated fixture/)
  for (const source of [f.root, worktree]) {
    git(source, ["add", "shared.txt"])
    git(source, ["commit", "-m", "independent fixture change"])
  }
  const managedHead = git(worktree, ["rev-parse", "HEAD"])
  const observed = await f.inspect([task(1, id, ["shared.txt"], ["git:commit:" + managedHead])])
  assert.deepEqual(observed.changed, [])
  assert.ok(observed.conflicts.some((c) => c.path === "shared.txt" && c.reasons.includes("worktree_overlap")))
  assert.equal(observed.commits[0]!.commit, managedHead)
  assert.equal(observed.commits[0]!.worktree, observed.worktrees[1]!.path)
  assert.equal(observed.partial, false)
  assert.equal((await f.inspect([], worktree)).head, managedHead)
  assert.equal(readFileSync(join(f.root, "shared.txt"), "utf8"), "source dirty\n")
  assert.equal(readFileSync(join(worktree, "shared.txt"), "utf8"), "worktree dirty\n")
  assert.throws(() => createManagedWorktree(f.root, worktree), /already exists/)
})

test("an unmerged index is reported distinctly from advisory overlaps", async (t) => {
  const f = fixture(t)
  const base = git(f.root, ["rev-parse", "HEAD:shared.txt"])
  const ours = git(f.root, ["hash-object", "-w", "--stdin"], "ours\n")
  const theirs = git(f.root, ["hash-object", "-w", "--stdin"], "theirs\n")
  git(
    f.root,
    ["update-index", "--index-info"],
    [
      "0 " + "0".repeat(40) + "\tshared.txt",
      "100644 " + base + " 1\tshared.txt",
      "100644 " + ours + " 2\tshared.txt",
      "100644 " + theirs + " 3\tshared.txt",
      "",
    ].join("\n"),
  )
  const before = readFileSync(join(f.root, ".git", "index"))
  const result = await f.inspect()
  assert.equal(result.changed[0]!.status, "UU")
  assert.equal(result.changed[0]!.unmerged, true)
  assert.deepEqual(result.conflicts[0]!.reasons, ["git_unmerged"])
  assert.deepEqual(readFileSync(join(f.root, ".git", "index")), before)
})

test("local environment, filters and hook settings cannot redirect inspection or managed creation", async (t) => {
  const f = fixture(t)
  writeFileSync(join(f.root, ".gitattributes"), "*.txt filter=fixture diff=fixture\n")
  git(f.root, ["add", ".gitattributes"])
  git(f.root, ["commit", "-m", "fixture attributes"])
  // Nonexistent helpers make accidental use fail. No executable hook or script is supplied.
  for (const [name, value] of [
    ["filter.fixture.required", "true"],
    ["filter.fixture.process", "missing-fixture-process"],
    ["filter.fixture.smudge", "missing-fixture-smudge"],
    ["filter.fixture.clean", "missing-fixture-clean"],
    ["core.fsmonitor", "missing-fixture-fsmonitor"],
    ["core.hooksPath", "missing-fixture-hooks"],
    ["diff.external", "missing-fixture-diff"],
    ["diff.fixture.textconv", "missing-fixture-textconv"],
  ])
    git(f.root, ["config", name!, value!])
  writeFileSync(join(f.root, "shared.txt"), "working content\n")
  const vars: NodeJS.ProcessEnv = {
    GIT_DIR: join(f.base, "incorrect"),
    GIT_INDEX_FILE: join(f.base, "untrusted-index"),
    GIT_WORK_TREE: f.base,
    GIT_EXTERNAL_DIFF: "missing-from-env",
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "core.worktree",
    GIT_CONFIG_VALUE_0: f.base,
  }
  const prior = { ...process.env }
  try {
    Object.assign(process.env, vars)
    const result = await f.inspect()
    assert.equal(result.worktrees[0]!.disabled_filters, 1)
    assert.equal(result.changed[0]!.unstaged?.added, 1)
    assert.equal(result.patches.length, 1)
    assert.equal(result.partial, false)
    const target = agentWorktreeDir(f.root, newAgentId())
    createManagedWorktree(f.root, target)
    assert.equal(readFileSync(join(target, "shared.txt"), "utf8"), "initial fixture source\n")
    assert.equal(readFileSync(join(f.root, "shared.txt"), "utf8"), "working content\n")
  } finally {
    for (const name of Object.keys(vars)) {
      if (prior[name] === undefined) delete process.env[name]
      else process.env[name] = prior[name]
    }
  }
})

test("arbitrary paths, aliased parents, local include directives and unrelated registrations are refused", async (t) => {
  const f = fixture(t)
  const id = newAgentId()
  assert.throws(() => createManagedWorktree(f.root, join(f.root, "arbitrary")), /reserved/)
  assert.throws(() => createManagedWorktree(f.root, join(f.base, "outside")), /reserved/)
  const agents = join(f.root, ".opencomms", "agents")
  mkdirSync(agents, { recursive: true })
  const elsewhere = join(f.base, "fixture-alias")
  mkdirSync(elsewhere)
  symlinkSync(elsewhere, join(agents, id), process.platform === "win32" ? "junction" : "dir")
  assert.throws(() => createManagedWorktree(f.root, agentWorktreeDir(f.root, id)), /real project/)
  const malformed = agentWorktreeDir(f.root, newAgentId())
  mkdirSync(malformed, { recursive: true })
  writeFileSync(join(malformed, ".git"), "gitdir: " + join(f.base, "unrelated", ".git", "worktrees", "bad") + "\n")
  const result = await f.inspect()
  assert.equal(result.worktrees.length, 1)
  assert.equal(result.partial, true)
  assert.doesNotMatch(JSON.stringify(result), /unrelated|fixture-alias/)
  git(f.root, ["config", "include.path", "missing-include"])
  const refused = await workspaceChanges(f.root, [])
  assert.equal(refused.ok, false)
  assert.equal(refused.code, "unsupported")
  assert.doesNotMatch(refused.message, /missing-include|fixture-alias/)
  assert.throws(() => createManagedWorktree(f.root, agentWorktreeDir(f.root, newAgentId())), /metadata/)
})

test("large change sets are bounded and explicitly marked partial", async (t) => {
  const f = fixture(t)
  for (let i = 0; i < 516; i++) writeFileSync(join(f.root, "file-" + i + ".txt"), "fixture")
  const result = await f.inspect()
  assert.equal(result.partial, true)
  assert.equal(result.changed.length, 512)
})

test("an oversized patch falls back to line totals and project-local binaries never run", async (t) => {
  const f = fixture(t)
  writeFileSync(join(f.root, "shared.txt"), "large private payload ".repeat(110_000))
  writeFileSync(join(f.root, "token=do-not-display"), "omitted")
  const summary = await f.inspect()
  assert.ok(summary.partial)
  assert.equal(summary.changed[0]!.unstaged?.added, 1)
  assert.equal(summary.patches.length, 0)
  assert.doesNotMatch(JSON.stringify(summary), /large private payload|do-not-display/)
  const previous = process.env.PATH
  try {
    process.env.PATH = f.root
    writeFileSync(join(f.root, process.platform === "win32" ? "git.exe" : "git"), "untrusted project binary", {
      mode: 0o700,
    })
    const refused = await workspaceChanges(f.root, [])
    assert.equal(refused.ok, false)
    assert.equal(refused.code, "temporarily_unavailable")
    assert.match(refused.message, /PATH/)
  } finally {
    if (previous === undefined) delete process.env.PATH
    else process.env.PATH = previous
  }
})
