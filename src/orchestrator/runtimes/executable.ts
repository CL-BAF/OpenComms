import { accessSync, constants, realpathSync, statSync } from "node:fs"
import { delimiter, extname, isAbsolute, join } from "node:path"

/** Probe regular files only. In particular a Windows process must never
 * resolve an executable from the selected project as an implicit cwd entry. */
export function runtimeExecutable(name: string, env: NodeJS.ProcessEnv): string | null {
  const windows = process.platform === "win32"
  const bare = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(name)
  if (!isAbsolute(name) && !bare) return null
  const leaf = windows && !extname(name) ? name + ".exe" : name
  const options = bare
    ? (env.PATH ?? env.Path ?? "")
        .split(delimiter)
        .map((entry) => entry.replace(/^"(.*)"$/, "$1"))
        .filter((entry) => isAbsolute(entry))
        .map((dir) => join(dir, leaf))
    : [name]
  for (const path of options) {
    if (windows && (!/^[A-Za-z]:[\\/]/.test(path) || extname(path).toLowerCase() !== ".exe")) continue
    try {
      const resolved = realpathSync.native(path)
      if (windows && (!/^[A-Za-z]:[\\/]/.test(resolved) || extname(resolved).toLowerCase() !== ".exe")) continue
      if (!statSync(resolved).isFile()) continue
      accessSync(resolved, constants.X_OK)
      return resolved
    } catch {
      /* Inaccessible path or absent executable. */
    }
  }
  return null
}

export function managedEnvironment(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const child = { ...env }
  for (const key of Object.keys(child)) {
    if (
      /^(?:OPENCOMMS_|CODEX_(?:THREAD_ID|SESSION_ID|ORIGINATOR_OVERRIDE|INTERNAL_|SHELL|APP_SERVER_)|CLAUDE_CODE_SESSION_ID|CLAUDE_PROJECT_DIR|OPENCODE_SERVER_(?:USERNAME|PASSWORD))/i.test(
        key,
      )
    )
      delete child[key]
  }
  return child
}
