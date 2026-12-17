/** Describe a read-only workspace snapshot consistently in both operator
 * clients. The offline console embeds this pure function without imports. */
export function gitView(snapshot: Record<string, unknown>, clean: (value: unknown) => string) {
  type Item = Record<string, unknown>
  const item = (value: unknown): value is Item => !!value && typeof value === "object"
  const trees = Array.isArray(snapshot.worktrees) ? snapshot.worktrees.filter(item) : []
  const treeNames = new Map(trees.map((tree) => [tree.path, clean(tree.agent_id)]))
  const unresolved = snapshot.unresolved_commit_references
  return {
    taskState: snapshot.task_state_available !== false,
    unresolved: Number.isSafeInteger(unresolved) && Number(unresolved) >= 0 ? Number(unresolved) : null,
    treeName(path: unknown): string {
      if (path === "." || path === snapshot.project_root) return "Project"
      return treeNames.get(path) || clean(path) || "Unknown worktree"
    },
    branch(tree: Item): string {
      return clean(tree.branch) || (tree.head ? "Detached HEAD" : "No commits")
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
