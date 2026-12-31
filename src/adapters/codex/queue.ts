/** A pinned queue client can signal an existing Codex UUID. It cannot
 * select a model, submit peer content, resume a thread or start a worker. */
import { execFile } from "node:child_process"
import { CODEX_APP_SERVER_BIN, nativeExecutable } from "../../orchestrator/runtimes/codex-transport.js"
import { wakeText, type Notify } from "../../hosts/linked-push.js"

export const CODEX_QUEUE_BIN = "OPENCOMMS_CODEX_QUEUE_BIN"
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i
export const isQueueThread = (value: string) => uuid.test(value)

type QueueClient = (file: string, args: string[], cwd: string, env: NodeJS.ProcessEnv) => Promise<void>

const runQueue: QueueClient = (file, args, cwd, env) =>
  new Promise((resolve, reject) => {
    execFile(
      file,
      args,
      { cwd, env, windowsHide: true, shell: false, timeout: 15_000, maxBuffer: 64 * 1024 },
      (error) => (error ? reject(new Error("Codex queue handover unconfirmed.")) : resolve()),
    ).stdin?.end()
  })

export function codexQueue(
  project: string,
  thread: string,
  env: NodeJS.ProcessEnv,
  run: QueueClient = runQueue,
): Notify | undefined {
  if (env.OPENCOMMS_NO_SPAWN === "1" || !isQueueThread(thread)) return
  // Accept an operator-selected native executable only. Never use a PATH
  // shim, shell command, project setting from a peer, or legacy spawn hook.
  const file = nativeExecutable({ [CODEX_APP_SERVER_BIN]: env[CODEX_QUEUE_BIN] })
  if (!file) return
  const childEnv: NodeJS.ProcessEnv = {}
  for (const [key, value] of Object.entries(env)) {
    if (
      /^(HOME|USERPROFILE|APPDATA|LOCALAPPDATA|TEMP|TMP|SystemRoot|WINDIR|XDG_RUNTIME_DIR|XDG_CONFIG_HOME|CODEX_HOME|LANG)$/i.test(
        key,
      )
    )
      childEnv[key] = value
  }
  return async (notice) => {
    if (env.OPENCOMMS_NO_SPAWN === "1" || nativeExecutable({ [CODEX_APP_SERVER_BIN]: env[CODEX_QUEUE_BIN] }) !== file)
      throw new Error("Codex queue executable changed.")
    await run(file, ["queue", "--thread", thread, "--message", wakeText(notice, "codex")], project, childEnv)
  }
}
