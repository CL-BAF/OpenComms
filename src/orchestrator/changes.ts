/** Bounded read-only Git observations. No paths, switches or revisions come from a client. */
import { createHash } from "node:crypto"
import { lstatSync, opendirSync, realpathSync } from "node:fs"
import { join, relative } from "node:path"
import { cleanDisplayLine } from "../core/display.js"
import type { ApiResult } from "./api.js"
import { indexTaskConstraints, ownershipConflicts, parseOwnership, type TaskRecord } from "./tasks.js"
import {
  inspectCheckout,
  queryCheckout,
  queryPatch,
  objectId,
  WorkspaceIssue,
  type LocalCheckout,
} from "./worktrees.js"

const LIMIT = { worktrees: 8, changes: 512, references: 128, commits: 8, paths: 3000, hunks: 128 }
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
  branch_state: "named" | "detached" | "unknown"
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
  cleanDisplayLine(path) === path &&
  !/(?:^|\/)(?:\.git|\.opencomms|\.opencode-comms|\.{1,2})(?:$|\/)/i.test(path) &&
  !/(?:sk-[a-z0-9_-]{16,}|gh[pousr]_[a-z0-9]{20,}|github_pat_|(?:secret|token|password|api[_-]?key)[=:])/i.test(path) &&
  !/^[\\/]|^[a-z]:|[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/i.test(path)

// Git reports slash-separated literal names on every platform. The task
// editor trims external whitespace and interprets backslashes as separators.
// A filename that would change during that conversion is still reviewable,
// but looking it up would silently assign a different path's owner.
function literalClaim(path: string) {
  const claim = parseOwnership([path])
  return Array.isArray(claim) && claim[0] === path
}

function statusRecords(raw: string) {
  let head: string | null = null
  let branch: string | null = null
  let branch_state: Checkout["branch_state"] = "unknown"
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
      if (name === "(detached)") branch_state = "detached"
      else if (name !== "(unknown)" && visible(name) && name.length <= 255) {
        branch = name
        branch_state = "named"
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
  return { head, branch, branch_state, files, partial: partial || branch_state === "unknown" }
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
function reviewPatch(raw: Buffer, files: Delta[], scope: PatchReview["scope"]): PatchReview | null {
  const hunks: PatchReview["hunks"] = []
  let fileIndex = -1
  let truncated = false
  // Git headers start after LF. A CR or Unicode separator inside a line is source text.
  const headers = /(?:^|\n)(?:diff --git |@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@)/g
  for (const match of raw.toString("latin1").matchAll(headers)) {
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
  // Submodules and nested repositories are separate projects. Signal the
  // known omission without opening a manifest, following a link or querying a peer checkout.
  result.partial ||=
    !!lstatSync(join(repo.root, ".gitmodules"), { throwIfNoEntry: false }) ||
    parsed.files.some((file) => file.path === ".gitmodules" || file.path.endsWith("/"))
  for (const [position, scope] of (["staged", "unstaged"] as const).entries()) {
    const expected = new Map(
      parsed.files
        .filter((f) => !f.unmerged && f.status !== "??" && f.status[position] !== ".")
        .map((file) => [file.path, file]),
    )
    if (!expected.size) continue
    try {
      // Pair line ranges and paths from one Git observation, even during edits.
      let stats: ReturnType<typeof parseStats>
      let patch: Buffer | undefined
      try {
        const combined = await queryPatch(repo, scope, deadline)
        const split = combined.indexOf("\0\0")
        stats = parseStats((split < 0 ? combined : combined.subarray(0, split)).toString("utf8"))
        if (split >= 0) patch = combined.subarray(split + 2)
      } catch {
        result.partial = true
        stats = parseStats(await queryCheckout(repo, { kind: scope }, deadline))
      }
      result.partial ||= stats.partial
      for (const delta of stats.files) {
        const file = expected.get(delta.path)
        if (file) {
          file[scope] = delta
          expected.delete(delta.path)
        } else result.partial = true
      }
      if (expected.size) result.partial = true
      if (!stats.partial && stats.files.length) {
        const review = patch && reviewPatch(patch, stats.files, scope)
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
  const realDirectory = (dir: string) => {
    const stat = lstatSync(dir, { throwIfNoEntry: false })
    if (!stat) return false
    if (stat.isDirectory() && realpathSync.native(dir) === dir) return true
    partial = true
    return false
  }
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
      if (!/^agt_[a-f0-9]{24}$/.test(item.name)) continue
      const parent = join(agents, item.name)
      const path = join(parent, "worktree")
      if (realDirectory(parent) && realDirectory(path)) paths.push({ path, id: item.name })
    }
  } finally {
    directory.closeSync()
  }
  return { paths, partial }
}

/** A task link is an exact identifier, never a Git argument. */
function* taskReferences(tasks: TaskRecord[]) {
  for (const task of tasks) {
    for (const value of [...task.artifacts, ...task.evidence.map((e) => e.reference)]) {
      const match = /^(?:(?:git|commit|git:commit):)?([0-9a-f]{40}|[0-9a-f]{64})$/i.exec(value.trim())
      if (match) yield { revision: match[1]!.toLowerCase(), taskId: task.task_id }
    }
  }
}

/** Read at most one existing 256-commit window per distinct inspected HEAD.
 * Git provides a traversal order within each history, no cross-branch clock.
 * Interleave by position with project-first, stable worktree order for ties. */
async function evidence(tasks: TaskRecord[], checkouts: Checkout[], deadline: number) {
  const refs = new Set<string>()
  for (const { revision } of taskReferences(tasks)) {
    refs.add(revision)
    if (refs.size > LIMIT.references) break
  }
  const overflow = refs.size > LIMIT.references
  const count = Math.min(refs.size, LIMIT.references)
  let partial = overflow
  const commits: Array<{ commit: string; task_ids: string[]; worktree: string; files: Delta[]; partial: boolean }> = []
  if (!count) return { commits, count, partial }
  const inspected = new Set<string>()
  const candidates = new Map<string, { position: number; sources: Checkout[] }>()
  const trees = [...checkouts].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
  const heads = new Set(trees.map((tree) => tree.head))
  for (const checkout of trees) {
    if (count <= LIMIT.commits && candidates.size === count) break
    if (!checkout.head || inspected.has(checkout.head)) continue
    try {
      const history = await queryCheckout(checkout.repo, { kind: "history", head: checkout.head }, deadline)
      for (const [index, revision] of history.split(/\r?\n/).entries()) {
        if (!objectId(revision) || (!overflow && !refs.has(revision))) continue
        const position = heads.has(revision) ? 0 : index
        const prior = candidates.get(revision)
        if (prior) {
          prior.position = Math.min(prior.position, position)
          prior.sources.push(checkout)
        } else candidates.set(revision, { position, sources: [checkout] })
      }
      inspected.add(checkout.head)
    } catch {
      partial = true
    }
  }

  // When input order cannot fit the lookup budget, intersect all references
  // with the bounded Git windows before applying the 128-reference limit.
  if (overflow) {
    refs.clear()
    for (const { revision } of taskReferences(tasks)) if (candidates.has(revision)) refs.add(revision)
  }
  const matches = [...candidates]
    .filter(([revision]) => refs.has(revision))
    .sort((a, b) => a[1].position - b[1].position)
    .slice(0, LIMIT.references)
  const links = new Map<string, Set<string>>()
  for (const [revision, { sources }] of matches) {
    if (commits.length >= LIMIT.commits) break
    for (const checkout of sources) {
      try {
        const stats = parseStats(await queryCheckout(checkout.repo, { kind: "commit", head: revision }, deadline))
        commits.push({
          commit: revision,
          worktree: checkout.path,
          task_ids: [],
          files: stats.files,
          partial: stats.partial,
        })
        links.set(revision, new Set())
        partial ||= stats.partial
        break
      } catch {
        // A failed observation must not hide independent, smaller references.
        partial = true
      }
    }
  }
  // Retain task associations only for summaries we can actually display.
  if (links.size) {
    for (const { revision, taskId } of taskReferences(tasks)) links.get(revision)?.add(taskId)
    for (const commit of commits) commit.task_ids = [...links.get(commit.commit)!]
  }
  return { commits, count, partial: partial || commits.length < count }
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
  // Only immutable, repository-local object pairs can share work, and only during this observation.
  const bases = new Map<string, string>()
  const deltas = new Map<string, string[]>()
  async function since(tree: Checkout, base: string) {
    const paths = new Map(tree.files.map((file) => [fileKey(file.path), file.path]))
    if (!tree.head || base === tree.head) return paths
    const key = base + ":" + tree.head
    let committed = deltas.get(key)
    if (!committed) {
      const raw = await queryCheckout(tree.repo, { kind: "paths", head: base, other: tree.head }, deadline)
      committed = []
      for (const path of raw.split("\0")) {
        if (!path) continue
        if (committed.length >= LIMIT.paths) {
          partial = true
          break
        }
        if (!visible(path)) {
          partial = true
          continue
        }
        committed.push(path)
      }
      if (deltas.size < checkouts.length) deltas.set(key, committed)
    }
    for (const path of committed) paths.set(fileKey(path), path)
    return paths
  }
  for (const [index, left] of checkouts.entries()) {
    for (const right of checkouts.slice(index + 1)) {
      if (left.head === right.head) continue // Dirty paths already compared above.
      if (!left.head || !right.head) {
        partial = true
        continue
      }
      try {
        const key = [left.head, right.head].sort().join(":")
        let base = bases.get(key)
        if (!base) {
          base = (await queryCheckout(left.repo, { kind: "base", head: left.head, other: right.head }, deadline)).trim()
          // --all can yield several merge bases. Do not pick one arbitrarily.
          if (!objectId(base)) throw invalid()
          bases.set(key, base)
        }
        if ((base === left.head && !left.files.length) || (base === right.head && !right.files.length)) continue
        const [ours, theirs] = await Promise.all([since(left, base), since(right, base)])
        for (const [name, path] of ours) {
          if (!theirs.has(name)) continue
          flag(path, left.path, "worktree_overlap")
          flag(path, right.path, "worktree_overlap")
        }
      } catch {
        partial = true
      }
    }
  }
  return { risks, flag, partial }
}

export async function workspaceChanges(projectDir: string, records: TaskRecord[] | null): Promise<ApiResult> {
  try {
    const tasks = records ?? []
    const deadline = Date.now() + 15_000
    const repo = await inspectCheckout(projectDir, deadline)
    const source = await observe(repo, ".", null, deadline)
    const checkouts = [source]
    let managed: ReturnType<typeof managedPaths>
    try {
      managed = managedPaths(repo.root)
    } catch {
      managed = { paths: [], partial: true }
    }
    let partial = records === null || source.partial || managed.partial
    const observeManaged = async (candidate: (typeof managed.paths)[number]) => {
      try {
        const verified = await inspectCheckout(candidate.path, deadline, repo.common)
        return await observe(verified, relative(repo.root, verified.root).replace(/\\/g, "/"), candidate.id, deadline)
      } catch {
        return null
      }
    }
    // Restrict Git subprocess concurrency while retaining stable checkout ordering.
    for (let i = 0; i < managed.paths.length; i += 2) {
      const observations = await Promise.all(managed.paths.slice(i, i + 2).map(observeManaged))
      for (const observed of observations) {
        if (observed) checkouts.push(observed)
        partial ||= !observed || observed.partial
      }
    }
    const associated = await evidence(tasks, checkouts, deadline)
    const { risks, flag, partial: incomplete } = await overlaps(checkouts, deadline)
    partial ||= incomplete || associated.partial
    const constraints = indexTaskConstraints(tasks)
    const owners = new Map(tasks.map((task) => [task.task_id, task.owner]))
    // An interrupted journal may already name the proposed owner. Reserve its
    // paths while the operator checks delivery, without finalizing a transfer.
    const uncertain = new Set(
      tasks
        .filter(
          (task) =>
            task.dispatch_state === "dispatching" ||
            task.reassignments?.some((handoff) => handoff.dispatch_state === "dispatching"),
        )
        .map((task) => task.task_id),
    )
    const cached = new Map<
      string,
      { claims_available: boolean; owners: string[]; task_ids: string[]; uncertain_task_ids: string[] }
    >()
    function claims(path: string) {
      const known = cached.get(path)
      if (known) return known
      const claims_available = records !== null && literalClaim(path)
      const matches = claims_available ? ownershipConflicts([path], tasks, undefined, constraints) : []
      const task_ids = matches.slice(0, 64)
      const uncertain_task_ids = task_ids.filter((id) => uncertain.has(id))
      const ids = new Set(
        task_ids
          .filter((id) => !uncertain.has(id))
          .map((id) => owners.get(id))
          .filter((v): v is string => !!v),
      )
      if (!claims_available || matches.length > task_ids.length || uncertain_task_ids.length) partial = true
      const result = { claims_available, owners: [...ids], task_ids, uncertain_task_ids }
      cached.set(path, result)
      return result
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
      .map((file) => ({ ...file, conflict: risks.get(fileKey(file.path))?.worktrees.has(file.worktree) ?? false }))
    const conflicts = [...risks.values()].slice(0, LIMIT.changes).map((risk) => {
      // A path shared by two committed branches may be absent from both
      // working trees' status rows. It can still have multiple task claims.
      const claim = claims(risk.path)
      if (claim.task_ids.length > 1) risk.reasons.add("ownership_overlap")
      return {
        path: risk.path,
        ...claim,
        worktrees: [...risk.worktrees],
        reasons: [...risk.reasons],
      }
    })
    const worktrees = checkouts.map(({ path, head, branch, branch_state, agent_id, files, repo, partial }) => ({
      path,
      head,
      branch,
      branch_state,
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
        : "Read-only Git snapshot. Submodule pointers and nested checkout contents are excluded.",
      data: {
        project_root: repo.root,
        task_state_available: records !== null,
        branch: source.branch,
        branch_state: source.branch_state,
        head: source.head,
        changed,
        worktrees,
        conflicts,
        patches,
        commits: associated.commits,
        unresolved_commit_references: associated.count - associated.commits.length,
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
