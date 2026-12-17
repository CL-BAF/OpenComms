/** Describe a read-only workspace snapshot consistently in both operator
 * clients. The offline console embeds this pure function without imports. */
export function gitView(snapshot: Record<string, unknown>, clean: (value: unknown) => string) {
  type Item = Record<string, unknown>
  const item = (value: unknown): value is Item => !!value && typeof value === "object"
  const trees = Array.isArray(snapshot.worktrees) ? snapshot.worktrees.filter(item) : []
  const treeNames = new Map(trees.map((tree) => [tree.path, clean(tree.agent_id)]))
  const unresolved = snapshot.unresolved_commit_references
  const warnings: string[] = []
  if (snapshot.branch_state === "unknown" || trees.some((tree) => tree.branch_state === "unknown"))
    warnings.push("Branch unknown for one or more checkouts. Verify the branch name locally.")
  if (
    snapshot.task_state_available !== false &&
    [snapshot.changed, snapshot.conflicts].some(
      (rows) => Array.isArray(rows) && rows.some((row) => item(row) && row.claims_available === false),
    )
  )
    warnings.push(
      "File ownership unknown for paths that task claims cannot represent exactly. Review these names locally.",
    )
  return {
    warnings,
    taskState: snapshot.task_state_available !== false,
    unresolved: Number.isSafeInteger(unresolved) && Number(unresolved) >= 0 ? Number(unresolved) : null,
    treeName(path: unknown): string {
      if (path === "." || path === snapshot.project_root) return "Project"
      return treeNames.get(path) || clean(path) || "Unknown worktree"
    },
    branch(tree: Item): string {
      if (tree.branch_state === "detached") return "Detached HEAD"
      if (tree.branch_state === "unknown") return "Branch unknown"
      return clean(tree.branch) || (tree.head ? "Branch unknown" : "No commits")
    },
    file(path: unknown): string {
      const value = clean(path)
      // Quotes distinguish literal whitespace and backslashes from the
      // normalized path that an operator might otherwise copy into a claim.
      return value !== value.trim() || /["\\]/.test(value) ? JSON.stringify(value) : value
    },
    delta(delta: unknown): string {
      if (!item(delta)) return "—"
      if (delta.binary) return "Binary"
      return Number.isSafeInteger(delta.added) && Number.isSafeInteger(delta.deleted)
        ? "+" + delta.added + " −" + delta.deleted
        : "Unknown"
    },
    risk(reason: unknown): string {
      switch (reason) {
        case "worktree_overlap":
          return "Overlapping worktrees"
        case "ownership_overlap":
          return "Multiple task claims"
        case "git_unmerged":
          return "Unmerged in Git"
        default:
          return clean(reason) || "Requires review"
      }
    },
    limits: "Read-only Git snapshot. File ownership is advisory. Submodules and nested checkout contents are excluded.",
  }
}
