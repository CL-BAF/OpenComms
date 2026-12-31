import { execFileSync } from "node:child_process"
import { lstatSync, mkdirSync } from "node:fs"
import { basename, dirname, isAbsolute, resolve } from "node:path"
import { createPrivateFile, documentRevision } from "../core/atomic-file.js"
import { windowsPowerShell } from "../core/system-programs.js"
import { assertNoRedirect, readControl, verifyPrivate } from "../service/state.js"
import { CREDENTIAL, NetworkError, requireThat } from "./contract.js"
import { address, host, id, port, shape, time, token, type Checked } from "./model.js"

/** Set permissions at creation only. Never repair or relax an existing directory. */
const createWindowsFolder = [
  "$ErrorActionPreference='Stop'",
  "$acl=New-Object System.Security.AccessControl.DirectorySecurity",
  "$acl.SetAccessRuleProtection($true,$false)",
  "$owner=[Security.Principal.WindowsIdentity]::GetCurrent().User",
  "$acl.SetOwner($owner)",
  "$acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($owner,'FullControl','ContainerInherit,ObjectInherit','None','Allow'))",
  "[void][IO.Directory]::CreateDirectory($env:OC_NEW_DIRECTORY,$acl)",
].join(";")

export function provisionDirectory(dir: string) {
  assertNoRedirect(dir)
  if (!lstatSync(dir, { throwIfNoEntry: false })) {
    mkdirSync(dirname(dir), { recursive: true, mode: 0o700 })
    assertNoRedirect(dir)
    if (process.platform === "win32") {
      const root = process.env["SystemRoot"] || process.env["WINDIR"]
      const shell = windowsPowerShell()
      execFileSync(shell, ["-NoProfile", "-NonInteractive", "-Command", createWindowsFolder], {
        cwd: dirname(shell),
        env: { SystemRoot: root, windir: root, OC_NEW_DIRECTORY: dir },
        timeout: 20000,
        windowsHide: true,
        stdio: "ignore",
      })
    } else mkdirSync(dir, { recursive: true, mode: 0o700 })
  }
  verifyPrivate(dir)
}

/** Bound reads to the real size, even on a small profile with a large document ceiling. */
export function readJson(file: string, maximum = 4096): unknown {
  const size = lstatSync(file, { throwIfNoEntry: false })?.size
  requireThat(
    size !== undefined && size > 0 && size <= maximum,
    "storage",
    "A required private record is missing or oversized.",
  )
  const value = readControl(file, size)
  requireThat(value?.length === size, "storage", "A private record changed while being read.")
  return JSON.parse(new TextDecoder("utf8", { fatal: true }).decode(value))
}
export function readProtected(file: string): unknown {
  requireThat(isAbsolute(file) && resolve(file) === file, "invalid", "Use an absolute, normalized private file path.")
  const before = documentRevision(file, 4096)
  requireThat(before, "storage", "The private connection file was not found.")
  verifyPrivate(dirname(file), [basename(file)])
  const result = readJson(file)
  requireThat(before === documentRevision(file, 4096), "storage", "The private record changed. Try again.")
  return result
}
export function createProtected(file: string, record: unknown) {
  requireThat(createPrivateFile(file, JSON.stringify(record) + "\n"), "conflict", "A connection file already exists.")
}
export const secret = token(CREDENTIAL)
export const agentFile = shape({
  protocol: (v): v is "opencomms.agent.v1" => v === "opencomms.agent.v1",
  node: id,
  agent: address,
  host,
  port,
  selector: id,
  key: secret,
  expires: time,
})
export type AgentFile = Checked<typeof agentFile>
export const fileName = (selector: string) => "agent-" + selector + ".json"

export function readAgentFile(file: string): AgentFile {
  try {
    const value = readProtected(file)
    requireThat(agentFile(value) && value.agent.endsWith("@" + value.node), "denied", "Invalid agent credential.")
    return value
  } catch {
    throw new NetworkError(
      "denied",
      "Cannot read a valid private agent credential. Check the file, owner and access permissions." +
        (process.platform === "win32" ? " On Windows, use a private folder under the client's user profile." : ""),
    )
  }
}
