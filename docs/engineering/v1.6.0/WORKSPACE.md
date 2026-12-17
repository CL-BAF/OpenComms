# Workspace changes and managed Git checkouts

## Inspect the selected project

The operator's `workspace_changes` operation takes no arguments. The backend chooses the active repository and obtains the existing project task records. Select the Git root or a registered linked checkout. A nested directory without its own Git metadata is refused. The operation reports the canonical project root, current branch and HEAD. A detached checkout has a null branch. A repository without a first commit has a null HEAD.

Changes use [Git porcelain v2 status](https://git-scm.com/docs/git-status#_porcelain_format_version_2). The two positions describe the index and working tree. For example, `M.` means staged changes and `.M` means unstaged changes. `??` marks an untracked path. Renames can appear as an addition and a deletion. Private OpenComms state and selected credential-like names are omitted.

| Field       | Interpretation                                                                                                                                                                              |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `changed`   | Project-relative paths with status, worktree, staged and unstaged line counts, active advisory owners, task IDs and conflict indicators. Binary counts are null.                            |
| `worktrees` | The selected checkout and verified managed checkouts under its own agents directory. External checkouts are outside this query.                                                             |
| `conflicts` | `git_unmerged` identifies unresolved index entries. `ownership_overlap` identifies multiple active task claims. `worktree_overlap` identifies potentially overlapping changes.              |
| `patches`   | Staged or unstaged review summaries with SHA-256 of Git's zero-context UTF-8 patch, ordered paths and old/new line ranges. A hunk's `file_index` is zero-based. Source lines are discarded. |
| `commits`   | Exact referenced commits found in the inspected checkout histories, with associated task IDs and changed-file statistics.                                                                   |
| `partial`   | A limit, unavailable checkout, omitted name, unresolved reference or missing comparison affected the result. Inspect locally before drawing conclusions.                                    |

File claims are advisory and project-wide. A worker can still edit a path outside its assignment. For each managed HEAD, OpenComms checks overlapping changes since its merge base with the selected HEAD. It also compares currently changed filenames across inspected worktrees. These warnings identify files worth reviewing. Git may still merge changes to different lines cleanly, or encounter conflicts outside the reported set. The feature never executes a merge, updates branches, stages files, deletes a worktree or sends a patch to another agent.

## Review task evidence

Record a full 40- or 64-character Git object ID in a task artifact or evidence reference. The prefixes `git:`, `commit:` and `git:commit:` are supported. The coordinator matches these values against the latest 256 commits reachable from each inspected HEAD. Only IDs observed in local Git history can enter a subsequent statistics query. Unresolved references remain unknown. A matching commit supplies traceability. Task completion still requires the existing evidence and operator review process.

OpenComms keeps file contents, raw diff text, author details, commit messages and Git error output out of the response. Use a trusted local Git client to inspect the complete diff, confirm the current branch and HEAD, and reconcile any concurrent edits before authorising further work. The status, history and patch observations occur separately. Refresh after edits.

## Explicit isolation

A managed launch can request `isolated_worktree: true`. The coordinator creates a [detached worktree](https://git-scm.com/docs/git-worktree) at `.opencomms/agents/<agent-id>/worktree` using the selected project's current commit. Local uncommitted changes remain in the source tree. Existing destinations, linked directory parents and paths outside the reserved layout are refused. The coordinator verifies the reciprocal Git registration, detached state and HEAD. If verification fails, inspect any retained checkout before retrying. Existing interactive sessions remain in their original worktrees. Create a matching OpenComms channel for the new workspace before linking its managed member.

## Local safety and limits

- Use a current, trusted native Git executable on an absolute PATH outside the project. Git 2.36 or newer is required for [boolean filesystem monitor configuration](https://git-scm.com/docs/git-config#Documentation/git-config.txt-corefsmonitor).
- The backend uses fixed argument arrays and a limited environment. It suppresses system and global Git configuration, optional index writes, external filesystem monitors, checkout hooks, submodule recursion, lazy fetching, external diffs and text conversion. Local [content filters](https://git-scm.com/docs/gitattributes#_filter) are disabled during inspection and managed checkout. A large-file pointer may remain a pointer. Status and patch statistics can differ from a normally configured client.
- Inspect repositories with local configuration includes, redirected worktrees, partial-clone configuration, alternate object stores or unsupported filter names in a trusted local Git client. OpenComms declines these configurations. Keep local Git metadata and executable paths operator-controlled.
- Each observation has a 5-second command timeout and a shared 15-second inspection deadline. Git output is bounded at 2 MiB per command. The response covers up to eight managed checkouts, 512 change rows, 512 conflicts, 128 hunks per patch summary and eight associated commit summaries. Additional response byte limits protect desktop IPC. A large patch can fall back to file totals.
- Untrusted pathnames, concurrent repository edits and platform-specific Git behaviour merit local inspection. Read-only metadata does not prove a patch is correct or that a merge will succeed.

## Verification

Run these tests from the source root. All Git mutations in the fixtures use disposable repositories.

```sh
npm run build:test
node --test --test-concurrency=1 dist-test/test/unit/core/workspace-changes.test.js dist-test/test/unit/core/managed-create-safety.test.js
```

Coverage includes initial and detached HEADs, staged and unstaged changes, a real unmerged index, unrelated checkout exclusion, divergent worktree commits, ownership conflicts, exact evidence references, path aliases, helper suppression and bounded outputs. The development run used Windows. Linux and macOS execution remain separate verification steps.
