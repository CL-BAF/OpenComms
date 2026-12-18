/** Read-only, project-scoped Git inspection. Never load source files into the browser. */
export const WORKSPACE = String.raw`
let gitRead = null,
  gitAt = 0,
  gitPending = null,
  gitEpoch,
  gitFilter = "all",
  gitQuery = "",
  gitTree = ""
projectResets.add(() => {
  gitRead = null
  gitPending = null
  gitFilter = "all"
  gitQuery = gitTree = ""
})
let boardOrigin = null
const openTaskFromAnywhere = (id, fromBoard = false) => {
  boardOrigin = fromBoard ? { id, project: projectEpoch } : null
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

function gitText(value) {
  return esc(cleanDisplayLine(value))
}
function gitFile(value, info) {
  return '<code class="git-file" dir="auto">' + esc(info.file(value)) + "</code>"
}
function gitRefs(ids, held, info, claimsAvailable) {
  if (!info.taskState || claimsAvailable === false) return '<span class="warn-text">Ownership unknown</span>'
  if (!ids?.length) return '<span class="muted">No claim</span>'
  return (
    '<div class="git-claims">' +
    ids
      .map(
        (id) =>
          "<span>" +
          taskRef(id, id.slice(0, 12)) +
          (held?.includes(id) ? ' <span class="badge warning">Owner pending</span>' : "") +
          "</span>",
      )
      .join("") +
    "</div>"
  )
}
function gitTrees(snap, info) {
  return (
    '<section class="panel git-trees"><div class="section-head"><h3>Worktrees</h3><span class="count">' +
    snap.worktrees.length +
    "</span></div>" +
    snap.worktrees
      .map(
        (tree) =>
          '<div class="git-tree"><div><strong>' +
          esc(info.treeName(tree.path)) +
          "</strong>" +
          (tree.path === "." ? "" : '<div class="mono muted">' + gitText(tree.path) + "</div>") +
          "</div><div><strong>" +
          esc(info.branch(tree)) +
          '</strong><div class="mono muted" title="' +
          gitText(tree.head) +
          '">' +
          gitText(tree.head?.slice(0, 12) || "No commit") +
          '</div></div><div class="git-state">' +
          esc(plural(tree.changed, "change")) +
          (tree.partial ? ' <span class="badge warning">Partial</span>' : "") +
          (tree.disabled_filters
            ? '<div class="muted">Filters disabled · ' + gitText(tree.disabled_filters) + "</div>"
            : "") +
          "</div></div>",
      )
      .join("") +
    "</section>"
  )
}
function gitChanges(rows, info) {
  if (!rows.length) return ""
  return (
    '<div class="git-grid" role="table" aria-label="Changed paths"><div role="row" class="git-grid-head">' +
    ["Working file", "Tree", "Staged", "Unstaged", "Agent and task claims"]
      .map((name) => '<div role="columnheader">' + name + "</div>")
      .join("") +
    "</div>" +
    rows
      .map(
        (row) =>
          '<div class="git-line" role="row"><div class="git-path" role="cell"><span class="badge mono ' +
          (row.conflict ? "warning" : "") +
          '">' +
          gitText(row.status) +
          "</span>" +
          gitFile(row.path, info) +
          (row.unmerged
            ? '<span class="badge warning">Unmerged</span>'
            : row.conflict
              ? '<span class="badge warning">Review overlap</span>'
              : "") +
          '</div><div role="cell" data-caption="Worktree">' +
          esc(info.treeName(row.worktree)) +
          '</div><div class="mono" role="cell" data-caption="Staged">' +
          esc(info.delta(row.staged)) +
          '</div><div class="mono" role="cell" data-caption="Unstaged">' +
          esc(info.delta(row.unstaged)) +
          '</div><div role="cell" data-caption="Claims">' +
          (info.taskState && row.claims_available !== false && row.owners?.length
            ? '<div class="git-agents">' + row.owners.map(gitText).join("<br>") + "</div>"
            : "") +
          gitRefs(row.task_ids, row.uncertain_task_ids, info, row.claims_available) +
          "</div></div>",
      )
      .join("") +
    "</div>"
  )
}
function gitConflicts(rows, info) {
  return rows
    .map(
      (row) =>
        '<article class="panel git-risk"><div class="section-head"><h3>' +
        icon("warn") +
        gitFile(row.path, info) +
        "</h3></div><p>" +
        row.reasons.map((reason) => esc(info.risk(reason))).join(" · ") +
        '</p><p class="muted">' +
        row.worktrees.map((path) => esc(info.treeName(path))).join(" · ") +
        "</p>" +
        gitRefs(row.task_ids, row.uncertain_task_ids, info, row.claims_available) +
        "</article>",
    )
    .join("")
}
function gitPatches(rows, info) {
  return rows
    .map((patch) => {
      const ranges = new Map()
      for (const item of patch.hunks) {
        const current = ranges.get(item.file_index) || []
        current.push("−" + item.old_start + "," + item.old_lines + "  +" + item.new_start + "," + item.new_lines)
        ranges.set(item.file_index, current)
      }
      const heading = info.treeName(patch.worktree) + " · " + patch.scope + " · " + plural(patch.files.length, "file")
      return (
        '<details class="panel git-group" id="patch-' +
        esc(patch.sha256) +
        "-" +
        esc(patch.scope) +
        "-" +
        gitText(info.treeName(patch.worktree)).replaceAll(" ", "-") +
        '"><summary>' +
        esc(heading) +
        (patch.truncated ? " · Partial" : "") +
        '</summary><p class="mono muted">SHA-256 ' +
        esc(patch.sha256) +
        "</p>" +
        patch.files
          .map(
            (file, index) =>
              '<div class="git-range">' +
              gitFile(file, info) +
              '<span class="mono">' +
              esc(ranges.get(index)?.join("  ·  ") || "No ranges reported") +
              "</span></div>",
          )
          .join("") +
        "</details>"
      )
    })
    .join("")
}
function gitCommits(rows, info) {
  return rows
    .map(
      (row) =>
        '<details class="panel git-group" id="commit-' +
        esc(row.commit) +
        '"><summary><code>' +
        gitText(row.commit.slice(0, 12)) +
        "</code> · " +
        esc(info.treeName(row.worktree)) +
        (row.partial ? " · Partial" : "") +
        '</summary><p class="mono muted">' +
        gitText(row.commit) +
        "</p>" +
        gitRefs(row.task_ids, [], info) +
        row.files
          .map(
            (file) =>
              '<div class="git-range">' +
              gitFile(file.path, info) +
              '<span class="mono">' +
              esc(info.delta(file)) +
              "</span></div>",
          )
          .join("") +
        "</details>",
    )
    .join("")
}

const gitSections = [
  [
    "all",
    "Changes",
    "changed",
    gitChanges,
    "No changes reported",
    "No local changes were returned for the inspected worktrees.",
  ],
  [
    "attention",
    "Conflicts",
    "conflicts",
    gitConflicts,
    "No overlaps reported",
    "Review any uninspected paths locally before merging.",
  ],
  [
    "patches",
    "Patches",
    "patches",
    gitPatches,
    "No patch summaries",
    "A tracked edit or staged file is needed for patch metadata.",
  ],
  [
    "commits",
    "Task commits",
    "commits",
    gitCommits,
    "No matching commits",
    "Use full Git commit IDs in task evidence or artifacts.",
  ],
]
function gitResults(snap, info) {
  const matchesTree = (row) => !gitTree || row.worktree === gitTree || row.worktrees?.includes(gitTree)
  const q = gitQuery.trim().toLowerCase()
  const matches = (row) => {
    if (!matchesTree(row)) return false
    if (!q) return true
    const trees = row.worktrees || [row.worktree]
    const values = [
      row.path,
      row.status,
      row.commit,
      row.scope,
      row.sha256,
      ...trees,
      ...trees.map(info.treeName),
      ...(row.task_ids || []),
      ...(row.owners || []),
      ...(row.reasons || []).map(info.risk),
    ]
    return (
      values.some((v) => cleanDisplayLine(v).toLowerCase().includes(q)) ||
      !!row.files?.some((file) =>
        cleanDisplayLine(typeof file === "string" ? file : file.path)
          .toLowerCase()
          .includes(q),
      )
    )
  }
  const area = $("#gitResults")
  for (const [key, , field, render, title, hint] of gitSections) {
    const items = snap[field].filter(matches)
    const button = $("#gitFilters [data-git-filter=" + key + "]")
    const missing = field === "commits" && !info.taskState
    button.querySelector(".count").textContent = missing ? "—" : items.length
    button.classList.toggle("active", key === gitFilter)
    button.setAttribute("aria-pressed", String(key === gitFilter))
    if (key !== gitFilter) continue
    $("#gitCounts").textContent = missing ? "Unavailable" : plural(items.length, "result")
    area.innerHTML = missing
      ? notice("Task commits unavailable", "Recover the project journal before checking task evidence.")
      : render(items, info) ||
        (gitTree || q ? notice("No matches", "Try another path, task ID or worktree.") : notice(title, hint))
  }
  wireTaskRefs(area)
}
function showGitSnapshot(snap) {
  const expanded = new Set(qAll("#gitResults details[open]").map((el) => el.id))
  const info = gitView(snap, cleanDisplayLine)
  if (gitTree && !snap.worktrees.some((tree) => tree.path === gitTree)) gitTree = ""
  const unresolved = info.unresolved
  const problems = [...info.warnings]
  if (!info.taskState)
    problems.push("Task records are unavailable. Recover the project journal before relying on file ownership.")
  if (unresolved)
    problems.push(
      plural(unresolved, "commit reference") + " unresolved. Check full task evidence IDs and local history.",
    )
  if ([...snap.changed, ...snap.conflicts].some((row) => row.uncertain_task_ids?.length))
    problems.push("One or more paths are reserved during an unconfirmed assignment. Inspect the task before editing.")
  if (snap.partial) problems.push("Partial results. Verify remaining changes and references locally.")
  $("#view").innerHTML =
    '<div class="toolbar git-toolbar"><div><h2>' +
    icon("workspace") +
    esc(info.branch(snap)) +
    "</h2><p><code>" +
    gitText(snap.head?.slice(0, 12) || "No commit") +
    "</code> · Last checked " +
    esc(new Date(gitAt).toLocaleTimeString()) +
    '</p></div><button id="scanGit">' +
    icon("refresh") +
    "Inspect now</button></div>" +
    (problems.length
      ? '<div id="gitWarnings" class="notice warning">' +
        problems.map((p) => "<div>" + esc(p) + "</div>").join("") +
        "</div>"
      : "") +
    gitTrees(snap, info) +
    '<form id="gitSearch" role="search"><div class="field"><label for="gitQuery">Search snapshot</label><input id="gitQuery" type="search" placeholder="Path, agent, task or commit" maxlength="256" value="' +
    esc(gitQuery) +
    '"></div><div class="field"><label for="gitTree">Worktree</label><select id="gitTree"><option value="">All worktrees</option>' +
    snap.worktrees
      .map(
        (tree) =>
          '<option value="' +
          esc(tree.path) +
          '"' +
          (tree.path === gitTree ? " selected" : "") +
          ">" +
          esc(info.treeName(tree.path)) +
          "</option>",
      )
      .join("") +
    '</select></div><button id="clearGit" class="ghost" type="button">Reset</button><span class="muted" role="status" id="gitCounts"></span></form>' +
    '<div class="tabbar" id="gitFilters" role="group" aria-label="Snapshot sections">' +
    gitSections
      .map(([key, label]) => '<button data-git-filter="' + key + '">' + label + ' <span class="count"></span></button>')
      .join("") +
    '</div><div id="gitResults"></div><p class="settings-note">' +
    esc(info.limits) +
    " Staged and unstaged lines use + for additions and − for deletions. Patch summaries omit source text.</p>"
  const search = $("#gitQuery"),
    tree = $("#gitTree")
  const draw = () => gitResults(snap, info)
  search.oninput = () => {
    gitQuery = search.value
    draw()
  }
  tree.onchange = () => {
    gitTree = tree.value
    draw()
  }
  $("#gitSearch").onsubmit = (e) => {
    e.preventDefault()
    draw()
  }
  $("#clearGit").onclick = () => {
    search.value = gitQuery = tree.value = gitTree = ""
    draw()
    search.focus()
  }
  $("#scanGit").onclick = async () => {
    if (gitPending) return
    const restore = retainViewFocus()
    await renderWorkspace(true)
    restore()
  }
  bindAll("[data-git-filter]", (el) => {
    gitFilter = el.dataset.gitFilter
    draw()
  })
  draw()
  for (const group of qAll("#gitResults details")) if (expanded.has(group.id)) group.open = true
}
async function renderWorkspace(force = false) {
  if (!hasProject()) return emptyProject()
  const token = viewToken,
    project = projectEpoch
  if (gitPending || force || !gitRead || gitEpoch !== project || Date.now() - gitAt > 15000) {
    const button = $("#scanGit")
    if (button) {
      button.setAttribute("aria-busy", "true")
      button.setAttribute("aria-disabled", "true")
    } else $("#view").innerHTML = '<p class="muted" role="status">Inspecting Git worktrees…</p>'
    // A refresh can replace the view while an operator scan is still in flight.
    // Join that scan and publish only to the current view and project.
    const pending = (gitPending ??= api("/api/workspace/changes"))
    let response
    try {
      response = await pending
    } finally {
      if (pending === gitPending) gitPending = null
    }
    if (token !== viewToken || app.route !== "workspace" || project !== projectEpoch) return
    if (!response.ok) {
      gitRead = null
      $("#view").innerHTML =
        unavailable("Git inspection", response) +
        '<p class="settings-note">Open an existing local repository root. OpenComms reads Git metadata without executing project hooks or content filters.</p>'
      wireRecovery(() => renderWorkspace(true))
      return
    }
    gitRead = response.data
    gitEpoch = project
    gitAt = Date.now()
  }
  showGitSnapshot(gitRead)
}
`
