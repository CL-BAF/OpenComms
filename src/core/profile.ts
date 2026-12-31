import { realpathSync } from "node:fs"
import { homedir } from "node:os"
import { basename, dirname, join, resolve, sep } from "node:path"

/** User profile shared by the console and optional services. Existing project stores are separate. */
export function workspaceConfigDir(): string {
  if (process.env["OPENCOMMS_CONFIG_DIR"]) return resolve(process.env["OPENCOMMS_CONFIG_DIR"]!)
  const root =
    process.platform === "win32"
      ? process.env["LOCALAPPDATA"] || join(homedir(), "AppData", "Local")
      : process.env["XDG_CONFIG_HOME"] || join(homedir(), ".config")
  return join(root, "OpenComms")
}

// An operator can pick a project above their configuration directory, or
// create a profile after opening a project. Cover both the configured path
// and the native spelling of its longest existing parent, including aliases.
function nativeParent(path: string): string {
  const tail: string[] = []
  for (;;) {
    try {
      return join(realpathSync.native(path), ...tail)
    } catch {
      const parent = dirname(path)
      if (parent === path) return join(path, ...tail)
      tail.unshift(basename(path))
      path = parent
    }
  }
}

const folded = (name: string) => name.normalize("NFC").toUpperCase()

/** Literal forward-slash paths relative to a canonical checkout. An empty
 * string protects the entire checkout. Recompute for each operation. */
export function workspaceProfiles(workspace: string): string[] {
  const profile = workspaceConfigDir()
  const paths = new Set<string>()
  const root = resolve(workspace).split(sep)
  if (!root.at(-1)) root.pop()
  for (const path of [profile, nativeParent(profile)]) {
    const parts = path.split(sep)
    if (!parts.at(-1)) parts.pop()
    const common = Math.min(root.length, parts.length)
    if (root.slice(0, common).every((name, i) => folded(name) === folded(parts[i]!)))
      paths.add(parts.slice(root.length).join("/"))
  }
  return [...paths]
}

export function privateProfilePath(profiles: readonly string[], relativeName: string): boolean {
  if (!profiles.length) return false
  const name = folded(relativeName)
  return profiles.some((path) => !path || name === folded(path) || name.startsWith(folded(path) + "/"))
}
