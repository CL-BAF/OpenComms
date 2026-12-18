/** A stored worktree or host-reported path must stand on its own. Calling
 * relative() or realpath() first can implicitly supply the current directory
 * or the current Windows drive, making an incomplete identity appear valid. */
import { lstatSync } from "node:fs"
import { isAbsolute, join, parse, relative, resolve, sep } from "node:path"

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

/** Join and delivery require a live caller's worktree. Keep exact legacy
 * identities and separator aliases cheap. Native Windows relative() also
 * folds case on case-sensitive volumes, so prove each changed directory name
 * under its live parent. Never follow an alternate tree from the journal. */
export function matchesLiveWorktree(project: string, recorded: string): boolean {
  if (project === recorded) return true
  if (!sameWorktree(project, recorded)) return false
  const divider = process.platform === "win32" ? /[\\/]/ : "/"
  if (project.split(divider).includes("..") || recorded.split(divider).includes("..")) return false
  const live = resolve(project)
  const saved = resolve(recorded)
  if (live === saved) return true
  if (process.platform !== "win32" || !/^[a-z]:\\/i.test(live) || !/^[a-z]:\\/i.test(saved)) return false
  const names = live.slice(3).split(sep)
  const aliases = saved.slice(3).split(sep)
  if (names.length !== aliases.length) return false
  let parent = live.slice(0, 3)
  try {
    for (const [index, name] of names.entries()) {
      const directory = join(parent, name)
      const alias = aliases[index]!
      if (name !== alias) {
        const a = lstatSync(directory, { bigint: true })
        const b = lstatSync(join(parent, alias), { bigint: true })
        if (!a.isDirectory() || !b.isDirectory() || !a.ino || a.dev !== b.dev || a.ino !== b.ino) return false
      }
      parent = directory
    }
    return true
  } catch {
    return false
  }
}
