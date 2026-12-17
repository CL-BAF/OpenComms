/** Explicit, local-only review of legacy schema 2 documents. No host or
 * integration receives authority to approve or adopt a different worktree. */
import { createHash } from "node:crypto"
import { isAbsolute, join, relative } from "node:path"
import { checkPrivateDirectory, documentRevision } from "../core/atomic-file.js"
import { inspectProjectDocuments } from "../core/diagnostics.js"
import { backupDocument, loadDocument, projectBinding, snapshotDigest } from "../core/document.js"
import { StateStore, validateState, isEmptyOperatorState } from "../core/store.js"
import { LEGACY_STATE_DIR, MIGRATION_MARKER, STATE_FILE, type State } from "../core/types.js"
import { refused, result, type CommandResult, type Options } from "./diagnostic-command.js"

const inspectAgain =
  "Project state changed. Review the original project and request a new revision with opencomms init --bind-project --project ."
const usage =
  "Use opencomms init --bind-project --project <original-root> for a read-only review. Apply separately with --revision <reviewed-value> --confirm."

type BindingReview =
  | { error: string }
  | { bound: true; channels: number }
  | { bound: false; channels: number; revision: string; sha256: string; version: string }

function inspectBinding(store: StateStore): BindingReview {
  checkPrivateDirectory(store.dir)
  const version = documentRevision(store.file)
  if (!version) return { error: "No channel state to bind. Use opencomms init --status to inspect project setup." }
  const docs = inspectProjectDocuments(store.projectDir)
  const state = docs?.state.value
  if (!docs || docs.state.status !== "ok" || !state || !["absent", "ok"].includes(docs.orchestration.status))
    return {
      error:
        "Cannot verify the original root of every document and channel. Preserve all copies and run opencomms doctor in the original project.",
    }
  const channels = Object.keys(state.channels).length
  if (state.project_binding === docs.binding) return { bound: true, channels }
  if (
    Object.values(state.channels).some((c) => !isAbsolute(c.worktree) || relative(store.projectDir, c.worktree) !== "")
  )
    return { error: "Verify the original absolute worktree for every channel. No project identity was changed." }
  const legacy = join(store.projectDir, LEGACY_STATE_DIR)
  checkPrivateDirectory(legacy)
  if (
    !state.migrated_from_v1 &&
    isEmptyOperatorState(state) &&
    !documentRevision(join(docs.dir, MIGRATION_MARKER), 4096) &&
    documentRevision(join(legacy, STATE_FILE))
  )
    return {
      error:
        "A schema 1 file may replace this empty project. Preserve both directories and review the legacy import before binding.",
    }
  if (!channels)
    return {
      error:
        "There is no channel worktree to verify. Preserve the original files and review the project before explicitly creating a channel.",
    }
  if (Object.values(state.messages).some((m) => m.delivery_status === "in_flight"))
    return {
      error:
        "A delivery is still in flight. Inspect the original coordinator and receiving host before binding the project.",
    }
  const sha256 = snapshotDigest(store.file)
  if (version !== documentRevision(store.file)) return { error: inspectAgain }
  const revision = createHash("sha256")
    .update(JSON.stringify(["bind-project", docs.binding, version, sha256]))
    .digest("hex")
  return { bound: false, channels, revision, sha256, version }
}

export async function bindProject(projectDir: string, args: Options): Promise<CommandResult> {
  const json = args.has("json")
  const revision = args.get("revision")
  const confirm = args.has("confirm")
  if (
    !args.has("project") ||
    [...args.keys()].some(
      (k) => !["bind-project", "revision", "confirm", "project", "json", "non-interactive"].includes(k),
    ) ||
    confirm !== !!revision ||
    (revision !== undefined && !/^[a-f0-9]{64}$/.test(revision))
  )
    return refused(json, usage, 2)
  const store = new StateStore(projectDir)
  let writing = false
  try {
    const before = inspectBinding(store)
    if ("error" in before) return refused(json, before.error)
    if (before.bound)
      return result(json, 0, { ok: true, status: "bound", changed: false, channels: before.channels }, [
        "Project state is already bound to this root. No files changed.",
      ])
    if (!confirm) {
      const guidance =
        "Check the original project and channel worktrees. Stop other writers and review pending deliveries. This operation adds only a project binding and preserves a private backup."
      return result(
        json,
        0,
        {
          ok: true,
          status: "review_required",
          changed: false,
          project: projectDir,
          channels: before.channels,
          revision: before.revision,
          guidance,
        },
        [
          "Original project to review " + JSON.stringify(projectDir),
          "Unbound channel state with " + before.channels + " channel(s). No files changed.",
          guidance,
          "To apply from that directory, run opencomms init --bind-project --project . --revision " +
            before.revision +
            " --confirm",
        ],
      )
    }
    if (revision !== before.revision) return refused(json, inspectAgain)
    return await store.withLock(() => {
      const current = inspectBinding(store)
      if ("error" in current || current.bound || current.revision !== revision) return refused(json, inspectAgain)
      // Avoid the normal startup path. This operation must neither import
      // schema 1 nor backfill identities, timers, queues or pending receipts.
      const state = loadDocument<State>(
        store.file,
        validateState,
        () => {
          throw new Error("Invalid project state")
        },
        undefined,
        "inspect",
      )
      if (!state || state.project_binding !== undefined || documentRevision(store.file) !== current.version)
        return refused(json, inspectAgain)
      const backup = backupDocument(store.file, validateState)
      if (backup.sha256 !== current.sha256 || documentRevision(store.file) !== current.version)
        return refused(json, inspectAgain)
      state.project_binding = projectBinding(projectDir)
      writing = true
      store.save(state)
      const verified = inspectProjectDocuments(projectDir)
      if (!verified?.state.value || verified.state.value.project_binding !== verified.binding)
        throw new Error("Binding could not be confirmed")
      return result(json, 0, { ok: true, status: "bound", changed: true, channels: current.channels, backup }, [
        "Bound existing state to the reviewed project. Preserved the original bytes in .opencomms/" + backup.file + ".",
        "Run opencomms doctor in the same project. Recheck host identities and pending deliveries before resuming coordination.",
      ])
    })
  } catch {
    return refused(
      json,
      writing
        ? "Binding outcome is uncertain. Inspect the original state and backup with opencomms doctor before retrying."
        : "Binding refused. Verify the original directory, private state, active writers and backup storage with opencomms doctor.",
    )
  }
}
