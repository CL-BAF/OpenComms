/** All Git commands and mutations in this suite use private, disposable fixture repositories. */
import { test, type TestContext } from "node:test"
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { runInNewContext } from "node:vm"
import { cleanDisplayLine } from "../../../src/core/display.js"
import { WORKSPACE } from "../../../src/gui/client/workspace.js"
import { gitView } from "../../../src/gui/git-view.js"
import { workspaceLines } from "../../../src/tui/git-info.js"
import { workspaceChanges } from "../../../src/orchestrator/changes.js"
import { createManagedWorktree } from "../../../src/orchestrator/worktrees.js"
import { agentWorktreeDir } from "../../../src/orchestrator/runtime.js"
import { newAgentId } from "../../../src/orchestrator/state.js"
import type { TaskRecord } from "../../../src/orchestrator/tasks.js"

interface Summary {
  project_root: string
  branch: string | null
  branch_state: string
  head: string | null
  changed: Array<{
    path: string
    status: string
    worktree: string
    owners: string[]
    claims_available: boolean
    task_ids: string[]
    uncertain_task_ids: string[]
    conflict: boolean
    unmerged: boolean
    staged?: { added: number; deleted: number; binary: boolean } | null
    unstaged?: { added: number; deleted: number } | null
  }>
  worktrees: Array<{
    path: string
    branch: string | null
    branch_state: string
    head: string | null
    agent_id: string | null
    disabled_filters: number
  }>
  conflicts: Array<{ path: string; reasons: string[]; worktrees: string[]; uncertain_task_ids: string[] }>
  patches: Array<{
    sha256: string
    scope: string
    hunks: Array<{ old_start: number; new_start: number }>
    files: string[]
  }>
  commits: Array<{ commit: string; task_ids: string[]; worktree: string; files: Array<{ path: string }> }>
  unresolved_commit_references: number
  task_state_available: boolean
  partial: boolean
}

function gitFixtureEnv() {
  return {
    PATH: process.env.PATH,
    SystemRoot: process.env.SystemRoot,
    TEMP: process.env.TEMP,
    TMP: process.env.TMP,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_TERMINAL_PROMPT: "0",
    GIT_ALLOW_PROTOCOL: "",
  }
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
      env: gitFixtureEnv(),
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
  assert.equal(empty.branch_state, "named")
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
  assert.equal(detached.branch_state, "detached")
  assert.ok(workspaceLines({ ...detached }).some((line) => line === "Branch · Detached HEAD"))
  assert.equal(detached.head, git(f.root, ["rev-parse", "HEAD"]))
  assert.equal(detached.partial, false)
  assert.deepEqual(detached.changed, [])
})

test("a withheld branch is reported as unknown, including worktree summaries", async (t) => {
  const f = fixture(t)
  git(f.root, ["branch", "-m", "feature/token=sample"])
  const snapshot = await f.inspect()
  assert.equal(snapshot.head, f.head)
  assert.equal(snapshot.partial, true)
  assert.equal(snapshot.branch, null)
  assert.equal(snapshot.branch_state, "unknown")
  assert.equal(snapshot.worktrees[0]!.branch_state, "unknown")
  const info = gitView({ ...snapshot }, cleanDisplayLine)
  assert.match(info.branch({ ...snapshot }), /unknown/i)
  const lines = workspaceLines({ ...snapshot }).join("\n")
  assert.match(lines, /branch.*unknown|unknown.*branch/i)
  assert.doesNotMatch(JSON.stringify(snapshot) + lines, /feature\/token|sample|detached/i)
})

function browserFiles(snapshot: Record<string, unknown>): string {
  const context = {
    projectResets: new Set(),
    snapshot,
    gitView,
    cleanDisplayLine,
    icon: () => "",
    plural: (n: number) => String(n),
    esc: (value: unknown) => String(value),
  }
  return runInNewContext(
    WORKSPACE +
      "\nconst info = gitView(snapshot, cleanDisplayLine)\n" +
      "gitChanges(snapshot.changed,info)+gitConflicts(snapshot.conflicts,info)+gitPatches(snapshot.patches,info)",
    context,
  )
}

test("literal Git names cannot inherit a different file's normalized claim", async (t) => {
  const f = fixture(t)
  const names = [" shared.txt"]
  if (process.platform !== "win32") names.push("shared.txt ", " ", "src\\file.ts", "file:part")
  for (const name of names) writeFileSync(join(f.root, name), "unusual filename fixture\n")
  git(f.root, ["add", "--", names[0]!])
  writeFileSync(join(f.root, "shared.txt"), "legitimate edit\n")
  const owner = task(1, newAgentId(), ["shared.txt"])
  const snapshot = await f.inspect([owner, task(2, newAgentId(), ["src/file.ts"])])
  const actual = snapshot.changed.find((row) => row.path === "shared.txt")!
  assert.deepEqual(actual.owners, [owner.owner])
  assert.equal(actual.claims_available, true)
  for (const name of names) {
    const row = snapshot.changed.find((entry) => entry.path === name)!
    assert.ok(row)
    assert.equal(row.claims_available, false)
    assert.deepEqual(row.owners, [])
    assert.deepEqual(row.task_ids, [])
    assert.equal(row.conflict, false)
  }
  assert.equal(snapshot.partial, true)
  assert.deepEqual(snapshot.conflicts, [])
  assert.ok(gitView({ ...snapshot }, cleanDisplayLine).warnings.some((message) => /ownership unknown/i.test(message)))
  assert.ok(snapshot.patches.some((p) => p.files.includes(names[0]!)))
  for (const output of [workspaceLines({ ...snapshot }).join("\n"), browserFiles({ ...snapshot })]) {
    assert.ok(output.includes(JSON.stringify(names[0])))
    assert.match(output, /ownership unknown/i)
  }
})

test("both Git clients preserve ambiguous whitespace and literal backslashes on every platform", () => {
  for (const path of [" leading.txt", " ", "trailing.txt ", "src\\file.ts", '"quoted"']) {
    const snapshot = {
      partial: true,
      task_state_available: true,
      worktrees: [],
      changed: [{ path, claims_available: false, worktree: ".", status: "??", owners: [], task_ids: [] }],
      patches: [],
      conflicts: [],
    }
    for (const output of [workspaceLines(snapshot).join("\n"), browserFiles(snapshot)]) {
      assert.ok(output.includes(JSON.stringify(path)), output)
      assert.match(output, /ownership unknown/i)
      assert.doesNotMatch(output, /no claim|confirmed owners/i)
    }
  }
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

test("independent managed checkouts report sibling overlaps while an unchanged source stays out of the warning", async (t) => {
  const f = fixture(t)
  const a = agentWorktreeDir(f.root, newAgentId())
  const b = agentWorktreeDir(f.root, newAgentId())
  for (const dir of [a, b]) createManagedWorktree(f.root, dir)
  writeFileSync(join(a, "shared.txt"), "first change\n")
  git(a, ["add", "shared.txt"])
  git(a, ["commit", "-m", "first fixture edit"])
  const first = git(a, ["rev-parse", "HEAD"])
  writeFileSync(join(b, "shared.txt"), "second change\n")
  const dirty = await f.inspect()
  git(b, ["add", "shared.txt"])
  git(b, ["commit", "-m", "second fixture edit"])
  const second = git(b, ["rev-parse", "HEAD"])
  const clean = await f.inspect([task(1, newAgentId(), [], ["commit:" + first, "git:" + second])])
  for (const result of [dirty, clean]) {
    assert.equal(result.partial, false)
    assert.equal(result.conflicts.length, 1)
    assert.equal(result.conflicts[0]!.path, "shared.txt")
    assert.deepEqual(result.conflicts[0]!.reasons, ["worktree_overlap"])
    assert.deepEqual(
      new Set(result.conflicts[0]!.worktrees),
      new Set(result.worktrees.slice(1).map((tree) => tree.path)),
    )
  }
  assert.equal(dirty.changed[0]!.conflict, true)
  assert.deepEqual(clean.changed, [])
  assert.deepEqual(new Set(clean.commits.map((row) => row.commit)), new Set([first, second]))
  assert.ok(clean.commits.every((row) => row.worktree !== "."))
  const claims = await f.inspect([task(2, newAgentId(), ["shared.txt"]), task(3, newAgentId(), ["shared.txt"])])
  assert.deepEqual(claims.changed, [])
  assert.deepEqual(claims.conflicts[0]!.reasons, ["worktree_overlap", "ownership_overlap"])
  assert.equal(git(f.root, ["rev-parse", "HEAD"]), f.head)
})

test("a nested repository reports only its own branch, paths, references and managed worktrees", async (t) => {
  const f = fixture(t)
  const nested = join(f.root, "nested")
  mkdirSync(nested)
  git(nested, ["init", "-b", "inside"])
  writeFileSync(join(nested, "nested.txt"), "independent project\n")
  git(nested, ["add", "nested.txt"])
  git(nested, ["commit", "-m", "nested fixture"])
  writeFileSync(join(nested, "local.txt"), "nested change\n")
  writeFileSync(join(f.root, "outside.txt"), "parent change\n")
  createManagedWorktree(f.root, agentWorktreeDir(f.root, newAgentId()))
  const child = await f.inspect([task(1, newAgentId(), [], [f.head!])], nested)
  assert.equal(child.branch, "inside")
  assert.equal(child.worktrees.length, 1)
  assert.deepEqual(
    child.changed.map((row) => row.path),
    ["local.txt"],
  )
  assert.equal(child.unresolved_commit_references, 1)
  assert.deepEqual(child.commits, [])
  const parent = await f.inspect()
  assert.equal(parent.worktrees.length, 2)
  assert.equal(parent.partial, true)
  assert.ok(parent.changed.some((row) => row.path === "outside.txt"))
  assert.doesNotMatch(JSON.stringify(parent), /local.txt|nested.txt|independent project/)
  const incomplete = join(f.root, "incomplete")
  mkdirSync(join(incomplete, ".git"), { recursive: true })
  const result = await workspaceChanges(incomplete, [])
  assert.equal(result.ok, false)
  assert.equal(result.code, "unsupported")
})

test("recovery and an interrupted assignment reserve paths without certifying an uncertain owner", async (t) => {
  const f = fixture(t)
  writeFileSync(join(f.root, "shared.txt"), "edit\n")
  const active = task(1, newAgentId(), ["shared.txt"])
  const held: TaskRecord = {
    ...task(2, newAgentId(), ["shared.txt"]),
    dispatch_state: "dispatching",
    execution_state: "ready",
    delivery_state: "unknown",
    acknowledged_at: null,
  }
  const cancelled: TaskRecord = { ...task(3, newAgentId(), ["shared.txt"]), execution_state: "cancelled" }
  const ended: TaskRecord = { ...task(4, newAgentId(), ["shared.txt"]), execution_state: "failed" }
  const records = [active, held, cancelled, ended]
  const snapshot = structuredClone(records)
  const pending = await f.inspect(records)
  assert.deepEqual(pending.changed[0]!.owners, [active.owner])
  assert.equal(pending.task_state_available, true)
  assert.equal(pending.partial, true)
  assert.deepEqual(pending.changed[0]!.task_ids, [active.task_id, held.task_id])
  assert.deepEqual(pending.changed[0]!.uncertain_task_ids, [held.task_id])
  assert.deepEqual(pending.conflicts[0]!.uncertain_task_ids, [held.task_id])
  assert.deepEqual(records, snapshot)
  held.dispatch_state = "sent"
  held.execution_state = "assigned"
  held.delivery_state = "queued"
  const finalized = await f.inspect(records)
  assert.equal(finalized.partial, false)
  assert.deepEqual(finalized.changed[0]!.owners, [active.owner, held.owner])
  assert.deepEqual(finalized.changed[0]!.uncertain_task_ids, [])
  held.reassignments = [
    {
      request_id: "transfer",
      request_fingerprint: "f".repeat(64),
      from_owner: held.owner,
      from_recipient_session_id: held.recipient_session_id,
      from_channel: held.channel,
      from_message_id: held.message_id,
      from_execution_state: held.execution_state,
      from_review: null,
      from_blocker: null,
      to_owner: newAgentId(),
      to_recipient_session_id: "replacement",
      to_channel: "team",
      reason: "fixture",
      handoff_confirmed: true,
      at: 3,
      dispatch_state: "dispatching",
      message_id: null,
      blocker: null,
    },
  ]
  const transfer = await f.inspect(records)
  assert.equal(transfer.partial, true)
  assert.deepEqual(transfer.changed[0]!.owners, [active.owner])
  assert.deepEqual(transfer.changed[0]!.uncertain_task_ids, [held.task_id])
  held.reassignments[0]!.dispatch_state = "failed"
  assert.deepEqual((await f.inspect(records)).changed[0]!.owners, [active.owner, held.owner])
  const missing = await workspaceChanges(f.root, null)
  assert.ok(missing.ok, missing.message)
  const unknown = missing.data as Summary
  assert.equal(unknown.task_state_available, false)
  assert.equal(unknown.partial, true)
  assert.deepEqual(unknown.changed[0]!.owners, [])
  assert.equal(unknown.changed[0]!.path, "shared.txt")
})

test("patch ranges use Git line boundaries and checksums preserve non-UTF-8 bytes", async (t) => {
  const f = fixture(t)
  // An embedded carriage return and Unicode line separator are text inside the changed Git line.
  const contents = Buffer.concat([
    Buffer.from("fixture\r@@ -20 +42 @@ one\u2028@@ -70 +88 @@ two\n"),
    Buffer.from([0xe9, 10]),
  ])
  writeFileSync(join(f.root, "shared.txt"), contents)
  const raw = execFileSync(
    "git",
    [
      "--no-pager",
      "-C",
      f.root,
      "-c",
      "core.hooksPath=/dev/null",
      "diff",
      "--no-ext-diff",
      "--no-textconv",
      "--no-color",
      "--no-renames",
      "--ignore-submodules=all",
      "--patch",
      "--unified=0",
      "--full-index",
      "--",
      "shared.txt",
    ],
    { shell: false, windowsHide: true, timeout: 5000, stdio: ["ignore", "pipe", "pipe"], env: gitFixtureEnv() },
  )
  const observed = await f.inspect()
  assert.equal(observed.partial, false)
  assert.equal(observed.patches[0]!.hunks.length, 1)
  assert.equal(observed.patches[0]!.sha256, createHash("sha256").update(raw).digest("hex"))
  assert.doesNotMatch(JSON.stringify(observed), /@@ -20|@@ -70/)
})

test("an unavailable managed checkout is omitted and explicitly marks an incomplete observation", async (t) => {
  const f = fixture(t)
  const agents = join(f.root, ".opencomms", "agents")
  const elsewhere = join(f.base, "detached")
  mkdirSync(agents, { recursive: true })
  mkdirSync(elsewhere)
  symlinkSync(elsewhere, join(agents, newAgentId()), process.platform === "win32" ? "junction" : "dir")
  const result = await f.inspect()
  assert.equal(result.worktrees.length, 1)
  assert.equal(result.partial, true)
  assert.doesNotMatch(JSON.stringify(result), /detached/)
})

test("multiple merge bases require local review and leave both checkouts untouched", async (t) => {
  const f = fixture(t)
  const child = agentWorktreeDir(f.root, newAgentId())
  createManagedWorktree(f.root, child)
  const tree = git(f.root, ["rev-parse", "HEAD^{tree}"])
  // Construct a criss-cross ancestry fixture using identical trees. No merge operation.
  const commit = (message: string, ...parents: string[]) =>
    git(f.root, ["commit-tree", tree, ...parents.flatMap((id) => ["-p", id]), "-m", message])
  const a = commit("A", f.head!)
  const b = commit("B", f.head!)
  const first = commit("AB", a, b)
  const second = commit("BA", b, a)
  git(f.root, ["switch", "--detach", first])
  git(child, ["switch", "--detach", second])
  const bases = git(f.root, ["merge-base", "--all", first, second]).split(/\r?\n/)
  assert.deepEqual(new Set(bases), new Set([a, b]))
  const record = await f.inspect()
  assert.equal(record.partial, true)
  assert.deepEqual(record.conflicts, [])
  assert.equal(git(f.root, ["rev-parse", "HEAD"]), first)
  assert.equal(git(child, ["rev-parse", "HEAD"]), second)
})

test("a project with a submodule manifest signals the scope limit without inspecting the other repository", async (t) => {
  const f = fixture(t)
  writeFileSync(join(f.root, ".gitmodules"), '[submodule "component"]\n\tpath = component\n\turl = ../component\n')
  git(f.root, ["add", ".gitmodules"])
  git(f.root, ["commit", "-m", "fixture declaration"])
  git(f.root, ["update-index", "--add", "--cacheinfo", "160000," + f.head! + ",component"])
  const snapshot = await f.inspect()
  assert.equal(snapshot.partial, true)
  assert.equal(snapshot.worktrees.length, 1)
  assert.doesNotMatch(JSON.stringify(snapshot), /\.\.\/component/)
})
