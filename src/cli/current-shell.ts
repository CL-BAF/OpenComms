import { realpathSync } from "node:fs"
import { isAbsoluteProjectPath, sameWorktree } from "../core/project-path.js"
import { hostSessionId } from "../mcp/identity.js"

export const CURRENT_SHELL_HELP =
  "Run --bind-current inside the intended host session. Use the approved Claude Code or Codex shell at the project root. Check its native identity, member ID and project. Mixed host environments cannot bind."

/** Shared by registration and linked operations. Only the host's native
 * identity can identify a session. A Codex child thread can legitimately
 * have a different CODEX_THREAD_ID from the shared CODEX_SESSION_ID. */
export function currentShell(project: string, host: string) {
  const env = process.env
  const native = hostSessionId(host, env)
  if (!native || env.GEMINI_CLI === "1") return null
  if (host === "claude-code") {
    if (env.CODEX_THREAD_ID !== undefined || env.CODEX_SESSION_ID !== undefined) return null
  } else if (host === "codex") {
    if (env.CLAUDE_CODE_SESSION_ID !== undefined || env.CLAUDECODE === "1" || env.CLAUDE_PROJECT_DIR !== undefined)
      return null
  } else return null
  try {
    if (!sameWorktree(project, realpathSync.native(process.cwd()))) return null
    const reported = env.CLAUDE_PROJECT_DIR
    if (
      reported !== undefined &&
      (!isAbsoluteProjectPath(reported) || !sameWorktree(project, realpathSync.native(reported)))
    )
      return null
  } catch {
    return null
  }
  return { native, memberHint: env.OPENCOMMS_MEMBER_ID }
}

/** A member hint can exclude a conflicting choice. It cannot select an
 * identity, including when the operator wants a generated member ID. */
export function bindingSession(project: string, host: string, memberId: string | undefined) {
  const shell = currentShell(project, host)
  if (!shell || (shell.memberHint !== undefined && shell.memberHint !== memberId)) return null
  return shell.native
}
