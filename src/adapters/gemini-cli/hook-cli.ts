import { realpathSync } from "node:fs"
import { relative, resolve } from "node:path"
import { readBoundedInput } from "../../core/transport.js"
import { flushHookOutput, hookFromInput, type ClaudeHookInput, type ClaudeHookOutput } from "../claude-code/hooks.js"

/** AfterAgent starts another turn. The shared dispatcher permits only SessionStart, BeforeAgent and SessionEnd. */
export async function runGeminiHook(input: ClaudeHookInput, projectDir = process.cwd()): Promise<ClaudeHookOutput> {
  return hookFromInput(input, "gemini-cli", projectDir)
}

/** The installed runner determines the project. Hook JSON cannot redirect a read or session binding. */
async function receive(script: string): Promise<ClaudeHookOutput> {
  const root = realpathSync.native(process.cwd())
  if (
    script.endsWith("gemini-cli-hooks.mjs") &&
    relative(resolve(root, ".opencomms/gemini-cli-hooks.mjs"), realpathSync.native(script)) !== ""
  )
    return {}
  const input = (await readBoundedInput(process.stdin)) as ClaudeHookInput
  return runGeminiHook(input, root)
}

const invoked = process.argv[1]?.replace(/\\/g, "/") ?? ""
if (/(?:^|\/)(gemini-cli-hooks|gemini-cli\/hook-cli)\.(mjs|js|ts)$/.test(invoked)) {
  // A broken output pipe may already have accepted part of the frame. Never emit a second JSON response.
  process.stderr.on("error", () => {})
  async function main() {
    const output = await receive(invoked).catch(() => ({}))
    await flushHookOutput(output)
  }
  void main().catch(() => {
    process.exitCode = 1
  })
}
