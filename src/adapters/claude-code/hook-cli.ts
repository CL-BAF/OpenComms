/** Hook stdin selects lifecycle dispatch; handlers await the asynchronous state lock. */

import { dirname, relative, resolve } from "node:path"
import { realpathSync } from "node:fs"
import { isAbsoluteProjectPath, sameWorktree } from "../../core/project-path.js"
import {
  flushHookOutput,
  type ClaudeHookOutput,
  hookAutomatic,
  hookSessionStart,
  hookUserPromptSubmit,
  hookStop,
  hookSessionEnd,
} from "./hooks.js"

export async function runHook(sub: string, projectDir?: string): Promise<ClaudeHookOutput> {
  switch (sub) {
    case "auto":
      return hookAutomatic(projectDir)
    case "session-start":
      return await hookSessionStart(projectDir)
    case "user-prompt-submit":
      return await hookUserPromptSubmit(projectDir)
    case "stop":
      return await hookStop(projectDir)
    case "session-end":
      return hookSessionEnd(projectDir)
    default:
      return {}
  }
}

const invoked = process.argv[1]?.replace(/\\/g, "/") ?? ""
if (/(?:^|\/)(?:claude-code-hooks|claude-code\/hook-cli)\.(mjs|js|ts)$/.test(invoked)) {
  async function main() {
    const installed = invoked.endsWith("claude-code-hooks.mjs")
    const root = realpathSync.native(installed ? dirname(dirname(invoked)) : process.cwd())
    if (installed && relative(resolve(root, ".opencomms/claude-code-hooks.mjs"), realpathSync.native(invoked)) !== "")
      return flushHookOutput({})
    const supplied = process.argv[3]
    if (
      supplied !== undefined &&
      (!isAbsoluteProjectPath(supplied) || !sameWorktree(root, realpathSync.native(supplied)))
    )
      return flushHookOutput({})
    const output = await runHook(process.argv[2] ?? "auto", root)
    await flushHookOutput(output)
  }
  void main().catch(() => {
    process.exitCode = 1
  })
}
