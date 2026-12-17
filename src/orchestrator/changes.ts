/** Bounded read-only Git observations. No paths, switches or revisions come from a client. */
import { createHash } from "node:crypto"
import { lstatSync, opendirSync, realpathSync } from "node:fs"
import { join, relative } from "node:path"
import type { ApiResult } from "./api.js"
import { indexTaskConstraints, ownershipConflicts, type TaskRecord } from "./tasks.js"
import { inspectCheckout, queryCheckout, objectId, WorkspaceIssue, type LocalCheckout } from "./worktrees.js"

const LIMIT = { worktrees: 8, changes: 512, commits: 8, paths: 3000, hunks: 128 }
interface Delta {
  path: string
  added: number | null
  deleted: number | null
  binary: boolean
}
interface FileStatus {
  path: string
  status: string
  unmerged: boolean
  index_object: string | null
  staged: Delta | null
  unstaged: Delta | null
}
interface PatchReview {
  scope: "staged" | "unstaged"
  sha256: string
  hunks: Array<{ old_start: number; old_lines: number; new_start: number; new_lines: number; file_index: number }>
  files: string[]
  truncated: boolean
}
interface Checkout {
  repo: LocalCheckout
  path: string
  agent_id: string | null
  head: string | null
  branch: string | null
  files: FileStatus[]
  patches: PatchReview[]
  partial: boolean
}

const invalid = () =>
  new WorkspaceIssue(
    "Unexpected Git status format. Verify the local checkout and Git version.",
    "temporarily_unavailable",
  )
const visible = (path: string) =>
  !!path &&
  path.length <= 4096 &&
  !path.includes("\uFFFD") &&
  !/(?:^|\/)(?:\.git|\.opencomms|\.opencode-comms|\.{1,2})(?:$|\/)/i.test(path) &&
  !/(?:sk-[a-z0-9_-]{16,}|gh[pousr]_[a-z0-9]{20,}|github_pat_|(?:secret|token|password|api[_-]?key)[=:])/i.test(path) &&
  !/^[\\/]|^[a-z]:|[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/i.test(path)

function statusRecords(raw: string) {
  let head: string | null = null
  let branch: string | null = null
  let partial = false
  let sawHead = false
  const files: FileStatus[] = []
  for (const line of raw.split("\0")) {
    if (!line) continue
    if (line.startsWith("# branch.oid ")) {
      const oid = line.slice(13)
      if (!objectId(oid) && oid !== "(initial)") throw invalid()
      head = oid === "(initial)" ? null : oid
      sawHead = true
      continue
    }
    if (line.startsWith("# branch.head ")) {
      const name = line.slice(14)
      if (name !== "(detached)" && name !== "(unknown)") {
        if (visible(name) && name.length <= 255) branch = name
        else partial = true
      }
      continue
    }
    if (line.startsWith("# ")) continue
    const unmerged = line.startsWith("u ")
    const prefix = unmerged ? 10 : line.startsWith("1 ") ? 8 : line.startsWith("? ") ? 1 : 0
    if (!prefix) throw invalid()
    const fields = line.split(" ", prefix)
    if (fields.length !== prefix) throw invalid()
    const path = line.slice(fields.join(" ").length + 1)
    if (!visible(path) || files.length >= LIMIT.changes) {
      partial = true
      continue
    }
    const status = prefix === 1 ? "??" : fields[1]!
    if (!/^(?:[.ADMTU]{2}|\?\?)$/.test(status)) throw invalid()
    const index = fields[7]
    files.push({
      path,
      status,
      unmerged,
      index_object: !unmerged && index && objectId(index) && !/^[0]+$/.test(index) ? index : null,
      staged: null,
      unstaged: null,
    })
  }
  if (!sawHead) throw invalid()
  return { head, branch, files, partial }
}

function parseStats(raw: string) {
  const files: Delta[] = []
  let partial = false
  for (const line of raw.split("\0")) {
    if (!line) continue
    const record = /^([0-9]+|-)\t([0-9]+|-)\t([\s\S]+)$/.exec(line)
    if (!record) throw invalid()
    const [, plus, minus, path] = record
    if (!visible(path!) || files.length >= LIMIT.changes) {
      partial = true
      continue
    }
    const binary = plus === "-" || minus === "-"
    files.push({ path: path!, binary, added: binary ? null : Number(plus), deleted: binary ? null : Number(minus) })
  }
  return { files, partial }
}

/** Discard all source text and context. Only expose the digest and line ranges. */
function reviewPatch(raw: string, files: Delta[], scope: PatchReview["scope"]): PatchReview | null {
  const hunks: PatchReview["hunks"] = []
  let fileIndex = -1
  let truncated = false
  for (const match of raw.matchAll(/^(?:diff --git |@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@)/gm)) {
    if (match[1] === undefined) {
      fileIndex++
      continue
    }
    if (fileIndex < 0) return null
    if (hunks.length >= LIMIT.hunks) {
      truncated = true
      continue
    }
    hunks.push({
      file_index: fileIndex,
      old_start: Number(match[1]),
      old_lines: Number(match[2] ?? 1),
      new_start: Number(match[3]),
      new_lines: Number(match[4] ?? 1),
    })
  }
  if (fileIndex + 1 !== files.length) return null
  return {
    scope,
    sha256: createHash("sha256").update(raw).digest("hex"),
    files: files.map((f) => f.path),
    hunks,
    truncated,
  }
}

async function observe(
  repo: LocalCheckout,
  path: string,
  agent_id: string | null,
  deadline: number,
): Promise<Checkout> {
  const parsed = statusRecords(await queryCheckout(repo, { kind: "status" }, deadline))
  const result: Checkout = { repo, path, agent_id, ...parsed, patches: [] }
  const byName = new Map(parsed.files.map((file) => [file.path, file]))
  for (const [position, scope] of (["staged", "unstaged"] as const).entries()) {
    if (!parsed.files.some((f) => !f.unmerged && f.status !== "??" && f.status[position] !== ".")) continue
    try {
      // Pair line ranges and paths from one Git observation, even during edits.
      let combined: string
      try {
        combined = await queryCheckout(repo, { kind: scope === "staged" ? "staged-patch" : "unstaged-patch" }, deadline)
      } catch {
        result.partial = true
        combined = await queryCheckout(repo, { kind: scope }, deadline)
      }
      const split = combined.indexOf("\0\0")
      const stats = parseStats(split < 0 ? combined : combined.slice(0, split))
      result.partial ||= stats.partial
      for (const delta of stats.files) {
        const file = byName.get(delta.path)
        if (file) file[scope] = delta
        else result.partial = true
      }
      if (!stats.partial && stats.files.length) {
        const patch = split < 0 ? "" : combined.slice(split + 2)
        const review = reviewPatch(patch, stats.files, scope)
        if (review) result.patches.push(review)
        else result.partial = true
      }
    } catch {
      result.partial = true
    }
  }
  return result
}

function managedPaths(root: string) {
  const paths: Array<{ path: string; id: string }> = []
  let partial = false
  const realDirectory = (dir: string) =>
    lstatSync(dir, { throwIfNoEntry: false })?.isDirectory() === true && realpathSync.native(dir) === dir
  const base = join(root, ".opencomms")
  const agents = join(base, "agents")
  if (!realDirectory(base) || !realDirectory(agents)) return { paths, partial }
  const directory = opendirSync(agents)
  try {
    let examined = 0
    for (let item = directory.readSync(); item; item = directory.readSync()) {
      if (++examined > 128 || paths.length >= LIMIT.worktrees) {
        partial = true
        break
      }
      if (!item.isDirectory() || !/^agt_[a-f0-9]{24}$/.test(item.name)) continue
      const parent = join(agents, item.name)
      const path = join(parent, "worktree")
      if (realDirectory(parent) && realDirectory(path)) paths.push({ path, id: item.name })
    }
  } finally {
    directory.closeSync()
  }
  return { paths, partial }
}

function taskReferences(tasks: TaskRecord[]) {
  const refs = new Map<string, Set<string>>()
  let partial = false
  for (const task of tasks) {
    for (const value of [...task.artifacts, ...task.evidence.map((e) => e.reference)]) {
      const match = /^(?:(?:git|commit|git:commit):)?([0-9a-f]{40}|[0-9a-f]{64})$/i.exec(value.trim())
      if (!match) continue
      const revision = match[1]!.toLowerCase()
      if (refs.size >= 128 && !refs.has(revision)) {
        partial = true
        continue
      }
      const ids = refs.get(revision) ?? new Set<string>()
      ids.add(task.task_id)
      refs.set(revision, ids)
    }
  }
  return { refs, partial }
}

/** References are lookup keys. Only object IDs from rev-list enter a Git argument list. */
async function evidence(tasks: TaskRecord[], checkouts: Checkout[], deadline: number) {
  const collected = taskReferences(tasks)
  const { refs } = collected
  let partial = collected.partial
  const commits: Array<{ commit: string; task_ids: string[]; worktree: string; files: Delta[]; partial: boolean }> = []
  for (const checkout of checkouts) {
    if (!refs.size || commits.length >= LIMIT.commits) break
    if (!checkout.head) continue
    try {
      const history = await queryCheckout(checkout.repo, { kind: "history", head: checkout.head }, deadline)
      for (const line of history.split(/\r?\n/)) {
        if (!objectId(line) || !refs.has(line)) continue
        const stats = parseStats(await queryCheckout(checkout.repo, { kind: "commit", head: line }, deadline))
        commits.push({
          commit: line,
          task_ids: [...refs.get(line)!],
          worktree: checkout.path,
          files: stats.files,
          partial: stats.partial,
        })
        refs.delete(line)
        partial ||= stats.partial
        if (commits.length >= LIMIT.commits) break
      }
    } catch {
      partial = true
    }
  }
  return { commits, partial: partial || refs.size > 0, unresolved: refs.size }
}

const fileKey = (value: string) => value.toLowerCase()
type Reason = "git_unmerged" | "ownership_overlap" | "worktree_overlap"
interface Risk {
  path: string
  worktrees: Set<string>
  reasons: Set<Reason>
}
async function overlaps(checkouts: Checkout[], deadline: number) {
  const risks = new Map<string, Risk>()
  const changedBy = new Map<string, Set<string>>()
  let partial = false
  function flag(path: string, worktree: string, reason: Reason) {
    const key = fileKey(path)
    if (risks.size >= LIMIT.paths && !risks.has(key)) {
      partial = true
      return
    }
    const risk = risks.get(key) ?? { path, worktrees: new Set<string>(), reasons: new Set<Reason>() }
    risk.reasons.add(reason)
    risk.worktrees.add(worktree)
    risks.set(key, risk)
  }
  for (const checkout of checkouts) {
    for (const file of checkout.files) {
      const key = fileKey(file.path)
      if (file.unmerged) flag(file.path, checkout.path, "git_unmerged")
      const others = changedBy.get(key) ?? new Set<string>()
      if ([...others].some((previous) => previous !== checkout.path)) {
        for (const previous of others) flag(file.path, previous, "worktree_overlap")
        flag(file.path, checkout.path, "worktree_overlap")
      }
      others.add(checkout.path)
      changedBy.set(key, others)
    }
  }
  const source = checkouts[0]!
  for (const checkout of checkouts.slice(1)) {
    if (!source.head || !checkout.head || source.head === checkout.head) continue
    try {
      const base = (
        await queryCheckout(source.repo, { kind: "base", head: source.head, other: checkout.head }, deadline)
      ).trim()
      if (!objectId(base)) throw invalid()
      const since = async (tree: Checkout) => {
        const paths = new Map(tree.files.map((file) => [fileKey(file.path), file.path]))
        if (base !== tree.head) {
          const raw = await queryCheckout(tree.repo, { kind: "paths", head: base, other: tree.head! }, deadline)
          for (const path of raw.split("\0")) {
            if (!path) continue
            if (paths.size >= LIMIT.paths) {
              partial = true
              break
            }
            if (!visible(path)) {
              partial = true
              continue
            }
            paths.set(fileKey(path), path)
          }
        }
        return paths
      }
      const [ours, theirs] = await Promise.all([since(source), since(checkout)])
      for (const [key, path] of ours) {
        if (!theirs.has(key)) continue
        flag(path, source.path, "worktree_overlap")
        flag(path, checkout.path, "worktree_overlap")
      }
    } catch {
      partial = true
    }
  }
  return { risks, flag, partial }
}

export async function workspaceChanges(projectDir: string, tasks: TaskRecord[]): Promise<ApiResult> {
  try {
    const deadline = Date.now() + 15_000
    const repo = await inspectCheckout(projectDir, deadline)
    const source = await observe(repo, ".", null, deadline)
    const checkouts = [source]
    const managed = managedPaths(repo.root)
    let partial = source.partial || managed.partial
    for (const candidate of managed.paths) {
      try {
        const verified = await inspectCheckout(candidate.path, deadline, repo.common)
        const observed = await observe(
          verified,
          relative(repo.root, verified.root).replace(/\\/g, "/"),
          candidate.id,
          deadline,
        )
        checkouts.push(observed)
        partial ||= observed.partial
      } catch {
        partial = true
      }
    }
    const associated = await evidence(tasks, checkouts, deadline)
    const { risks, flag, partial: incomplete } = await overlaps(checkouts, deadline)
    partial ||= incomplete || associated.partial
    const constraints = indexTaskConstraints(tasks)
    const owners = new Map(tasks.map((task) => [task.task_id, task.owner]))
    function claims(path: string) {
      const task_ids = ownershipConflicts([path], tasks, undefined, constraints)
      const ids = new Set(task_ids.map((id) => owners.get(id)).filter((v): v is string => !!v))
      if (task_ids.length > 64 || ids.size > 64) partial = true
      return { owners: [...ids].slice(0, 64), task_ids: task_ids.slice(0, 64) }
    }
    const changes = checkouts.flatMap((tree) =>
      tree.files.map((file) => {
        const claim = claims(file.path)
        if (claim.task_ids.length > 1) flag(file.path, tree.path, "ownership_overlap")
        return { ...file, ...claim, worktree: tree.path }
      }),
    )
    const changed = changes
      .slice(0, LIMIT.changes)
      .map((file) => ({ ...file, conflict: risks.has(fileKey(file.path)) }))
    const conflicts = [...risks.values()].slice(0, LIMIT.changes).map((risk) => ({
      path: risk.path,
      ...claims(risk.path),
      worktrees: [...risk.worktrees],
      reasons: [...risk.reasons],
    }))
    const worktrees = checkouts.map(({ path, head, branch, agent_id, files, repo, partial }) => ({
      path,
      head,
      branch,
      agent_id,
      changed: files.length,
      partial,
      disabled_filters: repo.disabledFilters,
    }))
    const patches = checkouts.flatMap((tree) => tree.patches.map((patch) => ({ ...patch, worktree: tree.path })))
    partial ||=
      changes.length > changed.length || risks.size > conflicts.length || patches.some((patch) => patch.truncated)
    // Stay comfortably inside the native bridge's frame limit, including
    // UTF-8 escaping and unusually long paths or large ownership lists.
    function limit(rows: unknown[], budget: number) {
      for (const [index, item] of rows.entries()) {
        budget -= Buffer.byteLength(JSON.stringify(item)) + 1
        if (budget < 0) {
          rows.length = index
          partial = true
          break
        }
      }
    }
    limit(changed, 900_000)
    limit(conflicts, 500_000)
    limit(patches, 500_000)
    limit(associated.commits, 500_000)
    return {
      ok: true,
      message: partial
        ? "Partial Git snapshot. Review omitted changes and unresolved references locally."
        : "Read-only Git snapshot.",
      data: {
        project_root: repo.root,
        branch: source.branch,
        head: source.head,
        changed,
        worktrees,
        conflicts,
        patches,
        commits: associated.commits,
        unresolved_commit_references: associated.unresolved,
        partial,
      },
    }
  } catch (error) {
    return {
      ok: false,
      code: error instanceof WorkspaceIssue ? error.code : "temporarily_unavailable",
      message:
        error instanceof WorkspaceIssue
          ? error.message
          : "Unable to inspect the selected Git root. Check local permissions and metadata.",
    }
  }
}
