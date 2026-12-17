export const WORKSPACE = String.raw`
let gitRead = null,
  gitAt = 0,
  gitEpoch,
  gitFilter = "all"
const deltaLabel = (delta) =>
  delta ? (delta.binary ? "Binary" : delta.added === null ? "Unknown" : "+" + delta.added + " −" + delta.deleted) : "—"
const openTaskFromAnywhere = (id) => {
  taskDetailId = id
  app.route = "tasks"
  app.detail = null
  renderShell()
  window.scrollTo(0, 0)
  return openTaskDetail(id)
}
function wireTaskRefs(root) {
  bindAll("[data-task-ref]", (el) => openTaskFromAnywhere(el.dataset.taskRef), root)
}
function taskRef(id, title) {
  return (
    '<button type="button" class="link task-ref" data-task-ref="' +
    esc(id) +
    '" title="' +
    esc(id) +
    '">' +
    esc(title || id) +
    "</button>"
  )
}
async function renderWorkspace() {
  const token = viewToken
  if (!hasProject()) {
    emptyProject()
    return
  }
  if (!gitRead || gitEpoch !== projectEpoch || Date.now() - gitAt > 15000) {
    const response = await api("/api/workspace/changes")
    if (token !== viewToken || app.route !== "workspace") return
    if (!response.ok) {
      $("#view").innerHTML =
        unavailable("Git inspection", response) +
        '<p class="settings-note">Open a local repository root. OpenComms reads its branch, file status and patch metadata without running repository hooks or filters.</p>'
      wireRecovery(renderWorkspace)
      return
    }
    gitRead = response.data
    gitEpoch = projectEpoch
    gitAt = Date.now()
    gitFilter = "all"
  }
  const snap = gitRead
  const filters = [
    ["all", "All changes", snap.changed.length],
    ["attention", "Conflicts", snap.conflicts.length],
    ["patches", "Patches", snap.patches.length],
    ["commits", "Task commits", snap.commits.length],
  ]
  const refs = (ids) =>
    ids?.length ? ids.map((id) => taskRef(id, id.slice(0, 12))).join(" ") : '<span class="muted">Unassigned</span>'
  const treeName = (path) => (path === snap.project_root ? "Project" : cleanName(path))
  let h =
    '<div class="toolbar"><div><h2>' +
    icon("workspace") +
    esc(snap.branch || (snap.head ? "Detached HEAD" : "No commits")) +
    "</h2><p>Read-only Git snapshot · " +
    esc(new Date(gitAt).toLocaleTimeString()) +
    ' · Ownership is advisory</p></div><button id="scanGit">' +
    icon("refresh") +
    "Inspect now</button></div>"
  if (snap.partial)
    h +=
      '<p class="notice warning">Partial results. Inspect unresolved changes and references in your local Git client.</p>'
  h +=
    '<section class="panel"><div class="section-head"><h3>Worktrees</h3><span class="count">' +
    snap.worktrees.length +
    "</span></div>" +
    snap.worktrees
      .map(
        (tree) =>
          '<div class="data-row"><div class="grow"><strong>' +
          esc(tree.branch || "Detached") +
          "</strong> <code>" +
          esc((tree.head || "").slice(0, 12) || "No commit") +
          '</code><div class="muted mono">' +
          esc(tree.path) +
          "</div></div><span>" +
          esc(tree.agent_id || "Primary project") +
          "</span><span>" +
          esc(plural(tree.changed, "change")) +
          "</span></div>",
      )
      .join("") +
    "</section>"
  h +=
    '<div class="tabbar">' +
    filters
      .map(
        ([key, title, n]) =>
          '<button data-git-filter="' +
          key +
          '" aria-pressed="' +
          (key === gitFilter) +
          '" class="' +
          (key === gitFilter ? "active" : "") +
          '">' +
          title +
          ' <span class="count">' +
          n +
          "</span></button>",
      )
      .join("") +
    "</div>"
  if (gitFilter === "all") {
    h += snap.changed.length
      ? '<div class="table-wrap"><table><thead><tr><th>Working file</th><th>Tree</th><th>Staged</th><th>Unstaged</th><th>Agent</th><th>Task</th></tr></thead><tbody>' +
        snap.changed
          .map(
            (row) =>
              '<tr><td><span class="badge ' +
              (row.conflict ? "warning" : "") +
              '">' +
              esc(row.status) +
              "</span> <code>" +
              esc(row.path) +
              "</code>" +
              (row.unmerged ? " · Unmerged" : row.conflict ? " · Check overlap" : "") +
              "</td><td>" +
              esc(treeName(row.worktree)) +
              "</td><td>" +
              esc(deltaLabel(row.staged)) +
              "</td><td>" +
              esc(deltaLabel(row.unstaged)) +
              "</td><td>" +
              esc(row.owners.join(", ") || "—") +
              "</td><td>" +
              refs(row.task_ids) +
              "</td></tr>",
          )
          .join("") +
        "</tbody></table></div>"
      : notice("No changes reported", "No local changes were found in the inspected worktrees.")
  } else if (gitFilter === "attention") {
    h +=
      snap.conflicts
        .map(
          (row) =>
            '<article class="panel"><h3>' +
            icon("warn") +
            esc(row.path) +
            "</h3><p>" +
            esc(row.reasons.map(words).join(" · ")) +
            '</p><p class="muted">' +
            esc(row.worktrees.map(treeName).join(", ")) +
            "</p>" +
            refs(row.task_ids) +
            "</article>",
        )
        .join("") || notice("No overlaps reported", "Check staged files and any uninspected worktrees before merging.")
  } else if (gitFilter === "patches") {
    h +=
      '<p class="settings-note">Inspect the listed ranges in your editor. Only patch coordinates and checksums are shown here.</p>'
    h +=
      snap.patches
        .map(
          (patch, i) =>
            '<details class="panel" id="patch' +
            i +
            '"><summary>' +
            esc(treeName(patch.worktree)) +
            " · " +
            esc(patch.scope) +
            " · " +
            esc(plural(patch.files.length, "file")) +
            (patch.truncated ? " · Partial" : "") +
            '</summary><p class="mono">SHA-256 ' +
            esc(patch.sha256) +
            "</p>" +
            patch.files
              .map(
                (file, index) =>
                  '<div class="data-row"><code class="grow">' +
                  esc(file) +
                  '</code><span class="mono muted">' +
                  esc(
                    patch.hunks
                      .filter((range) => range.file_index === index)
                      .map(
                        (range) =>
                          "−" +
                          range.old_start +
                          "," +
                          range.old_lines +
                          "  +" +
                          range.new_start +
                          "," +
                          range.new_lines,
                      )
                      .join("  ·  ") || "No ranges reported",
                  ) +
                  "</span></div>",
              )
              .join("") +
            "</details>",
        )
        .join("") || notice("No tracked changes", "A tracked edit or staged file is needed to calculate a patch.")
  } else {
    h +=
      snap.commits
        .map(
          (row, i) =>
            '<details class="panel" id="commit' +
            i +
            '"><summary><code>' +
            esc(row.commit.slice(0, 12)) +
            "</code> · " +
            esc(treeName(row.worktree)) +
            "</summary>" +
            refs(row.task_ids) +
            row.files
              .map(
                (file) =>
                  '<div class="data-row"><code class="grow">' +
                  esc(file.path) +
                  "</code><span>" +
                  esc(deltaLabel(file)) +
                  "</span></div>",
              )
              .join("") +
            "</details>",
        )
        .join("") || notice("No matching commit references", "Task evidence can reference a full Git commit ID.")
    if (snap.unresolved_commit_references?.length)
      h +=
        '<p class="notice warning">Unresolved references · ' +
        esc(snap.unresolved_commit_references.join(", ")) +
        "</p>"
  }
  $("#view").innerHTML = h
  $("#scanGit").onclick = () => {
    gitRead = null
    renderWorkspace()
  }
  bindAll("[data-git-filter]", (el) => {
    gitFilter = el.dataset.gitFilter
    renderWorkspace()
  })
  wireTaskRefs()
}
`
