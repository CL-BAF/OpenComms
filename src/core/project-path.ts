/** A stored worktree or host-reported path must stand on its own. Calling
 * relative() or realpath() first can implicitly supply the current directory
 * or the current Windows drive, making an incomplete identity appear valid. */
import { isAbsolute, parse, relative } from "node:path"

export function isAbsoluteProjectPath(value: unknown): value is string {
  return (
    typeof value === "string" &&
    !value.includes("\0") &&
    isAbsolute(value) &&
    (process.platform !== "win32" || parse(value).root.length > 1)
  )
}

/** Compare metadata using native path semantics. Never access a stored path
 * on disk. A live caller may separately resolve its own verified directory. */
export function sameWorktree(project: string, recorded: string): boolean {
  return isAbsoluteProjectPath(project) && isAbsoluteProjectPath(recorded) && relative(project, recorded) === ""
}
