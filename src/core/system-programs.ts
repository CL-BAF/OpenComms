import { realpathSync, statSync } from "node:fs"
import { join, resolve } from "node:path"

/** Never ask the process launcher to look in the current project for PowerShell. */
export function windowsPowerShell(): string {
  const root = process.env.SystemRoot || process.env.WINDIR
  if (process.platform !== "win32" || !root || !/^[a-z]:[\\/]/i.test(root))
    throw new Error("Windows PowerShell is unavailable.")
  const expected = resolve(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe")
  const actual = realpathSync.native(expected)
  if (actual.toLowerCase() !== expected.toLowerCase() || !statSync(actual).isFile())
    throw new Error("Windows PowerShell is unavailable.")
  return actual
}

/** Platform credential helpers must be installed outside the current project.
 * The credential service inherits its desktop session, never a project-specific executable search. */
export function credentialProgram(name: "powershell.exe" | "secret-tool" | "security"): string {
  if (name === "powershell.exe") return windowsPowerShell()
  if (name === "security" && process.platform === "darwin") return "/usr/bin/security"
  if (name === "secret-tool" && process.platform === "linux") {
    for (const dir of ["/usr/bin", "/bin", "/usr/local/bin"]) {
      const file = join(dir, "secret-tool")
      if (statSync(file, { throwIfNoEntry: false })?.isFile()) return realpathSync.native(file)
    }
  }
  throw new Error("The system credential helper is unavailable.")
}
