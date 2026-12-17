import { gitView } from "../gui/git-view.js"
import type { Fields } from "./backend.js"
import { entries, strings, text } from "./data.js"
import { clean } from "./text.js"

/** Read the exact same snapshot as the browser, with no source or command execution. */
export function workspaceLines(result: Fields): string[] {
  const git = gitView(result, clean)
  const claims = (row: Fields): string[] => {
    if (!git.taskState || row.claims_available === false) return ["  Ownership unknown"]
    const pending = new Set(strings(row.uncertain_task_ids))
    const owners = strings(row.owners).map(clean)
    return [
      ...(owners.length ? ["  Confirmed owners · " + owners.join(", ")] : []),
      ...strings(row.task_ids).map((id) => "  " + (pending.has(id) ? "Owner pending · " : "Task · ") + clean(id)),
    ]
  }
  return [
    git.limits,
    ...git.warnings,
    ...(result.partial ? ["Partial Git snapshot. Verify worktrees and task records before coordinating edits."] : []),
    ...(!git.taskState ? ["Task journal unavailable. Ownership unknown. Recover the project journal first."] : []),
    "Branch · " + git.branch(result),
    "Revision · " + text(result.head, "No commit"),
    "Unresolved commit references · " + (git.taskState ? (git.unresolved ?? "unknown") : "unknown"),
    "",
    "Worktrees",
    ...entries(result.worktrees).flatMap((tree) => [
      git.treeName(tree.path) +
        " · " +
        git.branch(tree) +
        " · " +
        text(tree.head, "No commit") +
        (tree.partial ? " · partial" : ""),
      "  " +
        text(tree.path) +
        " · changes " +
        text(tree.changed) +
        (tree.disabled_filters ? " · filters disabled " + text(tree.disabled_filters) : ""),
    ]),
    "",
    "Conflicts · " + entries(result.conflicts).length,
    ...entries(result.conflicts).flatMap((c) => [
      git.file(c.path) + " · " + strings(c.reasons).map(git.risk).join(", "),
      "  " + strings(c.worktrees).map(git.treeName).join(", "),
      ...claims(c),
    ]),
    "",
    "Changed files · " + entries(result.changed).length,
    ...entries(result.changed).flatMap((file) => [
      (file.conflict ? "CONFLICT · " : "") + text(file.status) + " · " + git.file(file.path),
      "  " +
        git.treeName(file.worktree) +
        " · staged " +
        git.delta(file.staged) +
        " · unstaged " +
        git.delta(file.unstaged),
      ...claims(file),
    ]),
    "",
    "Patch summaries",
    ...entries(result.patches).flatMap((p) => {
      const hunks = entries(p.hunks)
      return [
        git.treeName(p.worktree) + " · " + text(p.scope) + (p.truncated ? " · truncated" : ""),
        "  SHA-256 " + text(p.sha256),
        ...strings(p.files).map(
          (file, i) =>
            "  " +
            git.file(file) +
            " · " +
            (hunks
              .filter((h) => h.file_index === i)
              .map(
                (h) =>
                  "−" +
                  text(h.old_start) +
                  "," +
                  text(h.old_lines) +
                  " +" +
                  text(h.new_start) +
                  "," +
                  text(h.new_lines),
              )
              .join(" · ") || "No ranges reported"),
        ),
      ]
    }),
    "",
    "Task commits",
    ...entries(result.commits).flatMap((c) => [
      git.treeName(c.worktree) + " · " + text(c.commit) + (c.partial ? " · partial" : ""),
      ...claims(c),
      ...entries(c.files).map((file) => "  " + git.file(file.path) + " · " + git.delta(file)),
    ]),
  ]
}
