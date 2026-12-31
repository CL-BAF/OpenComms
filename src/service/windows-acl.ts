/** All Windows permission inspections use the same read-only program, output parser and environment. */
import { execFile, execFileSync, spawn } from "node:child_process"
import { randomBytes } from "node:crypto"
import { dirname, join } from "node:path"
import { ServiceError } from "./protocol.js"

/** What a Windows inspection of a path reports, in typed security identifiers. */
export interface AclReport {
  /** The SID of the user running this process. */
  user: string
  /** `missing`: the helper no longer found the path (it went away between the listing and the check). */
  entries: Array<{
    path: string
    missing?: true
    reparse: boolean
    owner: string
    rules: Array<{ sid: string; type: string }>
  }>
}

const MAX_REPORT_BYTES = 1 << 20
const systemPowerShell = () =>
  join(process.env["SystemRoot"] || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe")

/** The fixed, read-only inspection program. It is a constant: nothing a user controls is ever part of it. */
const ACL_SCRIPT =
  "$ErrorActionPreference='Stop';" +
  "$user=[System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value;" +
  "$entries=@();foreach($p in (ConvertFrom-Json $env:OC_ACL_PATHS)){" +
  "if(-not (Test-Path -LiteralPath $p)){$entries+=[pscustomobject]@{path=$p;missing=$true};continue};" +
  "try{" +
  "$i=Get-Item -LiteralPath $p -Force;" +
  "$a=if($i.PSIsContainer){[System.IO.Directory]::GetAccessControl($p)}else{[System.IO.File]::GetAccessControl($p)};" +
  // FileInfo.Attributes can return -1 if a lock is retired after the ACL read.
  // All bits are then set, including ReparsePoint. GetAttributes throws for a
  // missing path so callers must confirm the disappearance and check survivors.
  "$flags=[System.IO.File]::GetAttributes($p);" +
  "$entries+=[pscustomobject]@{path=$i.FullName;reparse=[bool]($flags -band [System.IO.FileAttributes]::ReparsePoint);" +
  "owner=$a.GetOwner([System.Security.Principal.SecurityIdentifier]).Value;" +
  "rules=@($a.GetAccessRules($true,$true,[System.Security.Principal.SecurityIdentifier])|ForEach-Object{[pscustomobject]@{sid=$_.IdentityReference.Value;type=[string]$_.AccessControlType}})}" +
  "}catch [System.Management.Automation.ItemNotFoundException],[System.IO.FileNotFoundException],[System.IO.DirectoryNotFoundException]{" +
  "$entries+=[pscustomobject]@{path=$p;missing=$true}}};" +
  "[Console]::OutputEncoding=[System.Text.Encoding]::UTF8;" +
  "ConvertTo-Json -Compress -Depth 5 ([pscustomobject]@{user=$user;entries=$entries})"

/** Turn the helper's output into a typed report. Anything that is not exactly that throws. */
function parseAclOutput(out: string): AclReport {
  const parsed = JSON.parse(out) as { user: string; entries: unknown }
  const list = Array.isArray(parsed.entries) ? parsed.entries : [parsed.entries]
  const malformed = () => new ServiceError("unavailable", "The permissions inspection returned incomplete data.")
  if (typeof parsed.user !== "string") throw malformed()
  return {
    user: parsed.user,
    entries: list.map((entry) => {
      if (typeof entry?.path !== "string") throw malformed()
      if (entry.missing === true)
        return { path: entry.path, missing: true as const, reparse: false, owner: "", rules: [] }
      // An absent link flag must never be interpreted as proof that this is an ordinary path.
      if (entry.missing !== undefined || typeof entry.reparse !== "boolean" || typeof entry.owner !== "string")
        throw malformed()
      const rules: unknown[] = Array.isArray(entry.rules) ? entry.rules : [entry.rules]
      return {
        path: entry.path,
        reparse: entry.reparse,
        owner: entry.owner,
        rules: rules.map((item) => {
          const rule = item as { sid?: unknown; type?: unknown } | null
          if (typeof rule?.sid !== "string" || typeof rule.type !== "string") throw malformed()
          return { sid: rule.sid, type: rule.type }
        }),
      }
    }),
  }
}

/** The environment the helper gets: only what PowerShell needs to start, so no inherited secret reaches it. */
const helperEnvironment = (paths: string[]) => {
  const root = process.env["SystemRoot"] || "C:\\Windows"
  return { SystemRoot: root, windir: root, OC_ACL_PATHS: JSON.stringify(paths) }
}

/** The helper could not give an answer (it did not start, ran out of time, was stopped or failed): not a verdict either way. */
export class InspectionUnavailable extends Error {
  constructor(readonly why: "start" | "timeout" | "aborted" | "failed") {
    super("The permissions of the service folder could not be inspected in time.")
    this.name = "InspectionUnavailable"
  }
}

/**
 * The same read-only inspection, without blocking the caller: one child, the same fixed program and environment, no shell,
 * its output bounded and its error text dropped. It ends when the signal aborts (the child is killed) or after `timeoutMs`.
 * `settled` resolves once the child has actually ended, so a caller can account for one that did not.
 */
export function inspectWindowsAsync(
  paths: string[],
  options: { signal?: AbortSignal; timeoutMs: number },
): { report: Promise<AclReport>; settled: Promise<void> } {
  let finish: () => void = () => undefined
  const settled = new Promise<void>((resolve) => (finish = resolve))
  const report = new Promise<AclReport>((resolve, reject) => {
    if (options.signal?.aborted) {
      finish()
      return reject(new InspectionUnavailable("aborted"))
    }
    try {
      const child = execFile(
        systemPowerShell(),
        ["-NoProfile", "-NonInteractive", "-Command", ACL_SCRIPT],
        {
          env: helperEnvironment(paths),
          encoding: "utf8",
          timeout: options.timeoutMs,
          killSignal: "SIGKILL",
          windowsHide: true,
          maxBuffer: MAX_REPORT_BYTES,
          ...(options.signal ? { signal: options.signal } : {}),
        },
        (error, stdout) => {
          if (error) {
            const code = (error as NodeJS.ErrnoException).code
            const killed = (error as { killed?: boolean }).killed === true
            const aborted = options.signal?.aborted === true || (error as Error).name === "AbortError"
            return reject(
              new InspectionUnavailable(
                aborted
                  ? "aborted"
                  : killed || code === "ETIMEDOUT"
                    ? "timeout"
                    : code === "ENOENT"
                      ? "start"
                      : "failed",
              ),
            )
          }
          try {
            resolve(parseAclOutput(stdout))
          } catch {
            reject(new ServiceError("unavailable", "The permissions inspection returned something unreadable."))
          }
        },
      )
      // The child has ended only when it has CLOSED. An abort notice, an error callback or an exit event is not that.
      // A child that never started (no process id) has nothing that could still be running.
      if (child.pid === undefined) finish()
      else child.once("close", finish)
    } catch {
      finish()
      reject(new InspectionUnavailable("start"))
    }
  })
  return { report, settled }
}

/** Read-only inspection through .NET. The paths go in one variable of a minimal environment, never in a shell string. */
export function inspectWindows(paths: string[]): AclReport {
  try {
    // Only what PowerShell needs to start: no inherited secrets reach the helper. One retry: a helper that fails to
    // start under load is not a verdict, and a second failure is still refused (fail closed).
    const run = () =>
      execFileSync(systemPowerShell(), ["-NoProfile", "-NonInteractive", "-Command", ACL_SCRIPT], {
        env: helperEnvironment(paths),
        encoding: "utf8",
        timeout: 20_000,
        windowsHide: true,
        // The helper's own error text names private paths, so it is captured and dropped, never shown or reused.
        stdio: ["ignore", "pipe", "pipe"],
        maxBuffer: MAX_REPORT_BYTES,
      })
    let out: string
    try {
      out = run()
    } catch (error) {
      // Only a helper that failed to start or died is tried again. A timeout, a missing or forbidden helper, or a
      // helper that answered with an error is a stable answer, and waiting another 20 s would not change it.
      const code = (error as NodeJS.ErrnoException).code
      const stable = code === "ETIMEDOUT" || code === "ENOENT" || code === "EACCES" || code === "EPERM"
      if (stable || (error as { status?: unknown }).status === 1) throw error
      out = run()
    }
    return parseAclOutput(out)
  } catch {
    throw new ServiceError("unsupported_platform", "The permissions of the service folder could not be inspected here.")
  }
}

/** The same program for a series of questions, one per line. Nothing is carried from one answer to the next. */
const ACL_SESSION_SCRIPT =
  "$ErrorActionPreference='Stop';while($null -ne ($line=[Console]::In.ReadLine())){" +
  "$answer=$null;$mark,$env:OC_ACL_PATHS=$line -split ' ',2;$answer=&{" +
  ACL_SCRIPT +
  "};[Console]::Out.WriteLine($mark+' '+$answer)}"
const SESSION_START_MS = 20_000
const SESSION_ANSWER_MS = 2_000

/** Answers permission questions from one running helper, so that a caller holding a lease does not wait for a start. */
export interface AclSession {
  /** Resolves when the helper has answered once, or has failed and the one-off inspection will be used instead. */
  ready: Promise<void>
  /** False once the helper has stopped: every further answer would need a one-off inspection. */
  open(): boolean
  inspect(paths: string[]): Promise<AclReport>
  close(): void
}

/**
 * An answer counts only if it repeats the random mark of its question. A helper that ends, hangs or answers anything
 * else is stopped and gives no verdict: that question and all later ones go to the one-off inspection.
 */
export function openAclSession(): AclSession {
  const shell = systemPowerShell()
  const { SystemRoot, windir } = helperEnvironment([])
  const start = () =>
    spawn(shell, ["-NoProfile", "-NonInteractive", "-Command", ACL_SESSION_SCRIPT], {
      cwd: dirname(shell),
      env: { SystemRoot, windir },
      windowsHide: true,
      stdio: ["pipe", "pipe", "ignore"],
    })
  let child: ReturnType<typeof start>
  try {
    child = start()
  } catch {
    // Windows can refuse a start outright. The one-off inspection then succeeds or refuses on its own.
    return {
      ready: Promise.resolve(),
      open: () => false,
      inspect: async (paths) => inspectWindows(paths),
      close: () => undefined,
    }
  }
  const waiting: Array<{ mark: string; resolve: (report: AclReport) => void; reject: (error: Error) => void }> = []
  let open = true
  let text = ""
  const stop = () => {
    if (!open) return
    open = false
    child.stdin.destroy()
    child.stdout.destroy()
    if (child.pid && child.exitCode === null && !child.signalCode) child.kill("SIGKILL")
    for (const question of waiting.splice(0)) question.reject(new InspectionUnavailable("failed"))
  }
  child.on("error", stop)
  child.on("close", stop)
  child.stdin.on("error", stop)
  child.stdout.on("error", stop)
  child.stdout.setEncoding("utf8")
  child.stdout.on("data", (chunk: string) => {
    if (!open) return
    text += chunk
    for (let end = text.indexOf("\n"); open && end >= 0; end = text.indexOf("\n")) {
      const line = text.slice(0, end)
      text = text.slice(end + 1)
      const question = waiting[0]
      try {
        if (!question || !line.startsWith(question.mark + " ") || Buffer.byteLength(line) > MAX_REPORT_BYTES)
          return stop()
        const report = parseAclOutput(line.slice(question.mark.length + 1))
        waiting.shift()
        question.resolve(report)
      } catch {
        return stop()
      }
    }
    if (Buffer.byteLength(text) > MAX_REPORT_BYTES) stop()
  })
  const ask = (paths: string[], limit: number) =>
    new Promise<AclReport>((resolve, reject) => {
      if (!open) return reject(new InspectionUnavailable("failed"))
      const mark = randomBytes(16).toString("hex")
      const timer = setTimeout(stop, limit)
      const settle =
        <T>(done: (value: T) => void) =>
        (value: T) => {
          clearTimeout(timer)
          done(value)
        }
      waiting.push({ mark, resolve: settle(resolve), reject: settle(reject) })
      // ASCII only: the helper reads its input in the console's own code page.
      const question = JSON.stringify(paths).replace(
        /[\u007f-\uffff]/g,
        (c) => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"),
      )
      try {
        child.stdin.write(mark + " " + question + "\n")
      } catch {
        stop()
      }
    })
  return {
    // The first answer loads everything the program needs. What it says about this folder is not used.
    ready: ask([dirname(shell)], SESSION_START_MS).then(
      () => undefined,
      () => undefined,
    ),
    open: () => open,
    inspect: (paths) => ask(paths, SESSION_ANSWER_MS).catch(() => inspectWindows(paths)),
    // The helper ends when its input does, also if this process is killed.
    close: () => {
      if (!open) return
      if (waiting.length) return stop()
      open = false
      child.stdin.end()
      child.stdout.destroy()
      child.unref()
    },
  }
}
