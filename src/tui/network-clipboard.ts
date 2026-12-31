/** Clipboard access is explicit and local to the operator's terminal. No terminal escape
 * sequences, shell expansion, interpolation, credential reads or client installation. */
import { spawn } from "node:child_process"
import { dirname, win32 } from "node:path"

const windowsCopy = [
  "$ErrorActionPreference='Stop'",
  "[Console]::InputEncoding=[Text.UTF8Encoding]::new($false)",
  "Add-Type -AssemblyName System.Windows.Forms",
  "[System.Windows.Forms.Clipboard]::SetText([Console]::In.ReadToEnd())",
].join(";")
export type LocalClipboard = (value: string) => Promise<boolean>
export function clipboardProgram(platform: NodeJS.Platform, env: NodeJS.ProcessEnv) {
  if (env["SSH_CONNECTION"] || env["SSH_TTY"] || env["SSH_CLIENT"]) return null
  if (platform === "win32") {
    const root = env["SystemRoot"] || "C:\\Windows"
    if (!/^[a-z]:\\/i.test(root)) return null
    return {
      command: win32.join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
      args: ["-NoProfile", "-NonInteractive", "-STA", "-Command", windowsCopy],
      env: { SystemRoot: root, windir: root },
    }
  }
  if (platform === "darwin") return { command: "/usr/bin/pbcopy", args: [], env: { LANG: "en_US.UTF-8" } }
  if (platform === "linux") {
    const { XDG_RUNTIME_DIR, WAYLAND_DISPLAY, DISPLAY, XAUTHORITY, HOME } = env
    if (WAYLAND_DISPLAY && XDG_RUNTIME_DIR)
      return {
        command: "/usr/bin/wl-copy",
        args: ["--type", "text/plain;charset=utf-8"],
        env: { XDG_RUNTIME_DIR, WAYLAND_DISPLAY },
      }
    if (DISPLAY && /^(?:unix)?:\d+(?:\.\d+)?$/.test(DISPLAY))
      return {
        command: "/usr/bin/xclip",
        args: ["-selection", "clipboard"],
        env: { DISPLAY, XAUTHORITY, HOME },
      }
  }
  return null
}

export const copyConnection: LocalClipboard = async (value) => {
  const program = clipboardProgram(process.platform, process.env)
  if (!program) return false
  return new Promise<boolean>((resolve) => {
    const child = spawn(program.command, program.args, {
      cwd: dirname(program.command),
      env: program.env,
      stdio: ["pipe", "ignore", "ignore"],
      timeout: 5000,
      windowsHide: true,
      shell: false,
    })
    child.once("error", () => resolve(false))
    child.once("close", (code) => resolve(code === 0))
    child.stdin.once("error", () => resolve(false))
    child.stdin.end(value, "utf8")
  })
}
