/** The orchestrator can create worktrees only in its reserved agent directory. */
import { basename, dirname, resolve } from "node:path"
import { createAgentCheckout, WorkspaceIssue } from "../core/local-checkout.js"
import { agentWorktreeDir } from "./runtime.js"

export {
  inspectCheckout,
  queryCheckout,
  queryPatch,
  objectId,
  WorkspaceIssue,
  type LocalCheckout,
} from "../core/local-checkout.js"

export function createManagedWorktree(projectDir: string, worktree: string): void {
  const source = resolve(projectDir)
  const target = resolve(worktree)
  const id = basename(dirname(target))
  if (!/^agt_[a-f0-9]{24}$/.test(id) || target !== agentWorktreeDir(source, id))
    throw new WorkspaceIssue("Managed worktree target must match the reserved agent directory in this project.")
  createAgentCheckout(source, id, "managed")
}
