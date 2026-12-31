/**
 * Provider and MCP credentials. Secrets live in operating-system protected
 * storage (Windows DPAPI for the current user, the Secret Service on Linux,
 * the Keychain on macOS) or in environment variables. Settings and project
 * files only ever hold a credential's name.
 */
import { spawn } from "node:child_process"
import { readFileSync, readdirSync, unlinkSync } from "node:fs"
import { dirname, join } from "node:path"
import { credentialProgram } from "../core/system-programs.js"
import { documentRevision, ensurePrivateDirectory, writePrivateFile } from "../core/atomic-file.js"
import { workspaceConfigDir } from "../gui/workspace.js"
import { MIN_SECRET_LENGTH, overlapsSchema } from "./redaction.js"
import type { CredentialRef } from "./providers/types.js"

const NAME = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/
const MAX_SECRET = 16 * 1024

export class CredentialError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "CredentialError"
  }
}

export interface SecretBackend {
  readonly id: "windows-dpapi" | "secret-service" | "macos-keychain" | "memory"
  readonly description: string
  get(name: string): Promise<string | null>
  set(name: string, secret: string): Promise<void>
  delete(name: string): Promise<void>
  list(): Promise<string[]>
}

interface RunResult {
  code: number | null
  stdout: string
  stderr: string
}

/** Only desktop session and OS paths. In particular, --from-env must not
 * forward the rest of the operator's provider environment to a helper. */
export function credentialEnvironment(program: string, source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { PATH: dirname(program) }
  for (const [name, value] of Object.entries(source)) {
    if (
      value !== undefined &&
      /^(?:SystemRoot|WINDIR|HOME|USER|USERPROFILE|LOGNAME|APPDATA|LOCALAPPDATA|ProgramData|ProgramFiles|TEMP|TMP|TMPDIR|LANG|LC_ALL|LC_CTYPE|DBUS_SESSION_BUS_ADDRESS|XDG_RUNTIME_DIR|SECURITYSESSIONID)$/i.test(
        name,
      )
    )
      env[name] = value
  }
  return env
}

function run(
  command: "powershell.exe" | "secret-tool" | "security",
  args: string[],
  input: string,
  timeoutMs = 20_000,
): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const program = credentialProgram(command)
    const child = spawn(program, args, {
      cwd: dirname(program),
      env: credentialEnvironment(program),
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      timeout: timeoutMs,
    })
    let stdout = ""
    let stderr = ""
    child.stdout.setEncoding("utf8").on("data", (d: string) => (stdout += d))
    child.stderr.setEncoding("utf8").on("data", (d: string) => (stderr += d))
    child.on("error", (error) => reject(error))
    child.on("close", (code) => resolve({ code, stdout, stderr }))
    child.stdin.on("error", () => reject(new CredentialError("The system credential helper could not accept input.")))
    child.stdin.end(input)
  })
}

const POWERSHELL_PROTECT =
  "$ErrorActionPreference='Stop';Add-Type -AssemblyName System.Security;" +
  "$b=[Convert]::FromBase64String([Console]::In.ReadToEnd().Trim());" +
  "$p=[Security.Cryptography.ProtectedData]::Protect($b,$null,'CurrentUser');" +
  "[Console]::Out.Write([Convert]::ToBase64String($p))"
const POWERSHELL_UNPROTECT =
  "$ErrorActionPreference='Stop';Add-Type -AssemblyName System.Security;" +
  "$b=[Convert]::FromBase64String([Console]::In.ReadToEnd().Trim());" +
  "$p=[Security.Cryptography.ProtectedData]::Unprotect($b,$null,'CurrentUser');" +
  "[Console]::Out.Write([Convert]::ToBase64String($p))"

/** DPAPI ciphertext files under the user's OpenComms configuration directory.
 * Only the same Windows account can decrypt them. Plaintext crosses the
 * PowerShell boundary on stdin as base64, never in arguments. */
export class WindowsDpapiBackend implements SecretBackend {
  readonly id = "windows-dpapi" as const
  readonly description = "Windows DPAPI (current user)"
  constructor(private readonly dir = join(workspaceConfigDir(), "credentials")) {}

  private file(name: string) {
    return join(this.dir, name + ".dpapi")
  }

  private async powershell(script: string, input: string): Promise<string> {
    const result = await run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], input)
    if (result.code !== 0) throw new CredentialError("Windows could not protect or read the credential.")
    return result.stdout.trim()
  }

  async get(name: string): Promise<string | null> {
    const file = this.file(name)
    if (documentRevision(file, 64 * 1024) === null) return null
    const cipher = readFileSync(file, "utf8").trim()
    const plain = await this.powershell(POWERSHELL_UNPROTECT, cipher)
    return Buffer.from(plain, "base64").toString("utf8")
  }

  async set(name: string, secret: string): Promise<void> {
    const cipher = await this.powershell(POWERSHELL_PROTECT, Buffer.from(secret, "utf8").toString("base64"))
    if (!/^[A-Za-z0-9+/=]+$/.test(cipher)) throw new CredentialError("Windows returned an unexpected protected value.")
    ensurePrivateDirectory(this.dir)
    writePrivateFile(this.file(name), cipher + "\n")
  }

  async delete(name: string): Promise<void> {
    if (documentRevision(this.file(name), 64 * 1024) !== null) unlinkSync(this.file(name))
  }

  async list(): Promise<string[]> {
    try {
      return readdirSync(this.dir)
        .filter((f) => f.endsWith(".dpapi"))
        .map((f) => f.slice(0, -6))
        .filter((n) => NAME.test(n))
        .sort()
    } catch {
      return []
    }
  }
}

/** libsecret's secret-tool. The secret is passed on stdin. */
export class SecretServiceBackend implements SecretBackend {
  constructor(private readonly invoke: typeof run = run) {}
  readonly id = "secret-service" as const
  readonly description = "Secret Service (secret-tool)"
  async get(name: string): Promise<string | null> {
    const result = await this.invoke("secret-tool", ["lookup", "service", "opencomms", "account", name], "")
    return result.code === 0 ? result.stdout : null
  }
  async set(name: string, secret: string): Promise<void> {
    const result = await this.invoke(
      "secret-tool",
      ["store", "--label=OpenComms " + name, "service", "opencomms", "account", name],
      secret,
    )
    if (result.code !== 0) throw new CredentialError("The Secret Service refused the credential.")
  }
  async delete(name: string): Promise<void> {
    const result = await this.invoke("secret-tool", ["clear", "service", "opencomms", "account", name], "")
    if (result.code !== 0)
      throw new CredentialError("The Secret Service could not confirm that the credential was deleted.")
  }
  async list(): Promise<string[]> {
    const result = await this.invoke("secret-tool", ["search", "--all", "service", "opencomms"], "")
    return [...result.stdout.matchAll(/^attribute\.account = (.+)$/gm)]
      .map((m) => m[1]!.trim())
      .filter((n) => NAME.test(n))
      .sort()
  }
}

/** macOS security -i reads one command from a private pipe. Use -X for
 * byte-exact data so the interactive parser never sees untrusted syntax. */
export class KeychainBackend implements SecretBackend {
  constructor(private readonly invoke: typeof run = run) {}
  readonly id = "macos-keychain" as const
  readonly description = "macOS Keychain"
  async get(name: string): Promise<string | null> {
    CredentialStore.checkName(name)
    const result = await this.invoke("security", ["find-generic-password", "-s", "opencomms", "-a", name, "-w"], "")
    return result.code === 0 ? result.stdout.replace(/\n$/, "") : null
  }
  async set(name: string, secret: string): Promise<void> {
    CredentialStore.checkName(name)
    // security.c has a 4096-byte command buffer. Keep space for a 128-byte
    // name, the fixed syntax, LF and NUL. Never split across two commands.
    if (!secret || /[\r\n\0\p{Cs}]/u.test(secret))
      throw new CredentialError("The Keychain needs a single valid text value.")
    if (Buffer.byteLength(secret, "utf8") > 1900)
      throw new CredentialError(
        "The Keychain writer accepts up to 1,900 UTF-8 bytes. Use an environment reference for a longer credential.",
      )
    const input = `add-generic-password -U -s opencomms -a ${name} -X ${Buffer.from(secret, "utf8").toString("hex")}\n`
    const result = await this.invoke("security", ["-i"], input)
    if (result.code !== 0) throw new CredentialError("The Keychain refused the credential.")
  }
  async delete(name: string): Promise<void> {
    CredentialStore.checkName(name)
    const result = await this.invoke("security", ["delete-generic-password", "-s", "opencomms", "-a", name], "")
    if (result.code !== 0) throw new CredentialError("The Keychain could not confirm that the credential was deleted.")
  }
  async list(): Promise<string[]> {
    return []
  }
}

/** For tests only. Never selected automatically. */
export class MemoryBackend implements SecretBackend {
  readonly id = "memory" as const
  readonly description = "In-memory (tests)"
  readonly values = new Map<string, string>()
  async get(name: string) {
    return this.values.get(name) ?? null
  }
  async set(name: string, secret: string) {
    this.values.set(name, secret)
  }
  async delete(name: string) {
    this.values.delete(name)
  }
  async list() {
    return [...this.values.keys()].sort()
  }
}

export function platformBackend(
  platform = process.platform,
  locate: typeof credentialProgram = credentialProgram,
): SecretBackend | null {
  if (platform === "win32") return new WindowsDpapiBackend()
  if (platform === "linux") {
    // A headless installation may have no Secret Service client. State reads
    // and environment references still work, but protected-store operations
    // must fail explicitly instead of silently choosing a different store.
    try {
      locate("secret-tool")
    } catch {
      return null
    }
    return new SecretServiceBackend()
  }
  if (platform === "darwin") return new KeychainBackend()
  return null
}

/** The token of a reference that needs no credential. */
const NO_CREDENTIAL: symbol = Symbol("no credential")

export interface CredentialSummary {
  name: string
  backend: string
}

/** How many RETIRED values (replaced or deleted) are remembered for redaction. Active values are never evicted. */
export const RETIRED_SECRETS_LIMIT = 32

/**
 * Resolves credential references and remembers the values it has handed out, so output can be redacted.
 *
 * Two lists, both memory only and never written anywhere:
 * - ACTIVE: the value each credential reference currently resolves to (one per stored name or environment
 *   variable). A value in use, including one a request is sending right now, is always protected, however many
 *   other credentials are resolved afterwards.
 * - RETIRED: values that were replaced or deleted, so a rotated or removed value that leaked is still recognised.
 *   Only this history is bounded (the oldest is forgotten first).
 * A value nobody resolved or set in this process is not known. A value too short to be told apart from ordinary
 * text is refused (fail closed), never half-protected.
 */
export class CredentialStore {
  private readonly cache = new Map<string, string>()
  private readonly active = new Map<string, string>()
  /**
   * An opaque token for each ACTIVE reference, replaced whenever that reference's value changes and dropped when it stops resolving.
   * It says nothing about the value, is never exported or stored, and exists only for as many references as are active, so nothing
   * accumulates. Two readings of the same token mean the reference has not moved in this process.
   */
  private readonly markers = new Map<string, symbol>()
  private readonly retired: string[] = []
  /** Values a request is using right now, with how many. A held value is never forgotten, whatever happens to its name. */
  private readonly held = new Map<string, number>()
  private known: readonly string[] = []
  private inUse: readonly string[] = []

  /** Record what a reference resolves to now (or `null` when it no longer resolves to anything). */
  private track(key: string, value: string | null): void {
    const previous = this.active.get(key)
    if (previous === value || (previous === undefined && value === null)) return
    if (value === null) {
      this.active.delete(key)
      this.markers.delete(key)
    } else {
      this.active.set(key, value)
      this.markers.set(key, Symbol("credential"))
    }
    if (previous !== undefined && ![...this.active.values()].includes(previous)) {
      const at = this.retired.indexOf(previous)
      if (at >= 0) this.retired.splice(at, 1)
      this.retired.push(previous)
    }
    // A value that is active again is not also kept as history.
    for (const live of this.active.values()) {
      const at = this.retired.indexOf(live)
      if (at >= 0) this.retired.splice(at, 1)
    }
    this.rebuild()
  }

  /** Only retired history is bounded, and a value that is held by a running request is never the one dropped. */
  private rebuild(): void {
    while (this.retired.length > RETIRED_SECRETS_LIMIT) {
      const at = this.retired.findIndex((value) => !this.held.has(value))
      if (at < 0) break
      this.retired.splice(at, 1)
    }
    // New array objects on every change, so a holder can tell its earlier projection is out of date.
    this.inUse = Object.freeze([...new Set(this.active.values())])
    this.known = Object.freeze([...new Set([...this.active.values(), ...this.held.keys(), ...this.retired])])
  }

  /**
   * A running request holds the value it is sending with until it ends, however it ends. While held, the value is
   * protected even if its credential is rotated or deleted and more than the retired limit of other values have
   * been retired since. The returned function releases it (once; further calls do nothing).
   */
  hold(secret: string | null): () => void {
    if (!secret) return () => undefined
    this.held.set(secret, (this.held.get(secret) ?? 0) + 1)
    this.rebuild()
    let released = false
    return () => {
      if (released) return
      released = true
      const left = (this.held.get(secret) ?? 1) - 1
      if (left <= 0) this.held.delete(secret)
      else this.held.set(secret, left)
      this.rebuild()
    }
  }

  /** How many distinct values are held by running requests. For tests and diagnostics: it carries no value. */
  heldCount(): number {
    return this.held.size
  }

  private static assertProtectable(secret: string): void {
    if (secret.length < MIN_SECRET_LENGTH)
      throw new CredentialError(
        `This credential is only ${secret.length} character${secret.length === 1 ? "" : "s"} long. Values shorter than ${MIN_SECRET_LENGTH} characters cannot be told apart from ordinary text, so OpenComms cannot keep them out of events, history and files. Use a value of at least ${MIN_SECRET_LENGTH} characters (real provider keys are much longer), or, for a local server that needs no key, choose "no credential" for the provider.`,
      )
    if (overlapsSchema(secret))
      throw new CredentialError(
        "This value is the same as, or a piece of, a word OpenComms uses in its own saved data, so it cannot be kept out of that data. Choose a different value.",
      )
  }

  constructor(
    private readonly backend: SecretBackend | null = platformBackend(),
    private readonly env: NodeJS.ProcessEnv = process.env,
  ) {}

  get backendId(): string | null {
    return this.backend?.id ?? null
  }

  get backendDescription(): string {
    return this.backend?.description ?? "No protected storage is available on this system. Use environment variables."
  }

  static checkName(name: string): string {
    if (!NAME.test(name)) throw new CredentialError("Credential names use letters, digits and underscores.")
    return name
  }

  async resolve(ref: CredentialRef): Promise<string | null> {
    if (ref.source === "none") return null
    CredentialStore.checkName(ref.name)
    let secret: string | null
    if (ref.source === "env") secret = this.env[ref.name] ?? null
    else {
      if (!this.backend) throw new CredentialError(this.backendDescription)
      if (this.cache.has(ref.name)) secret = this.cache.get(ref.name)!
      else {
        secret = await this.backend.get(ref.name)
        if (secret !== null) this.cache.set(ref.name, secret)
      }
    }
    const key = `${ref.source}:${ref.name}`
    if (secret) {
      CredentialStore.assertProtectable(secret)
      this.track(key, secret)
    } else this.track(key, null)
    return secret || null
  }

  /**
   * Is `resolved` still what this exact reference resolves to, judged synchronously from this process's own state: the injected
   * environment, or the store cache that resolve, set and delete maintain? A boolean only. No value leaves, nothing is kept, no disk is
   * read, no call is made and no other reference is looked at, so an unrelated edit, or another reference that happens to hold the same
   * value, changes nothing. A reference that must hold a value and holds none is not current, and so is anything uncertain. A change this
   * process has not seen (a backend read racing a later set or delete, an external edit or refresh) is not visible here.
   */
  isCurrent(ref: CredentialRef, resolved: string | null): boolean {
    if (ref.source === "none") return resolved === null
    if (!resolved || !NAME.test(ref.name)) return false
    if (ref.source === "env") return (this.env[ref.name] || null) === resolved
    if (!this.backend) return false
    return this.cache.get(ref.name) === resolved
  }

  /**
   * The opaque token of an exact reference while it is active, or null when it is not known to be unchanged: not resolved in this
   * process, deleted, or an environment value that moved since it was read. A reference with no credential has a constant token. The
   * same token twice means the same value for that reference, and an unrelated edit does not change it.
   */
  marker(ref: CredentialRef): symbol | null {
    if (ref.source === "none") return NO_CREDENTIAL
    if (!NAME.test(ref.name)) return null
    const key = `${ref.source}:${ref.name}`
    const known = this.active.get(key)
    if (known === undefined) return null
    if (ref.source === "env" ? (this.env[ref.name] || null) !== known : this.cache.get(ref.name) !== known) return null
    return this.markers.get(key) ?? null
  }

  async set(name: string, secret: string): Promise<void> {
    CredentialStore.checkName(name)
    if (!this.backend) throw new CredentialError(this.backendDescription)
    if (typeof secret !== "string" || !secret.trim()) throw new CredentialError("The credential is empty.")
    if (secret.length > MAX_SECRET) throw new CredentialError("The credential is too long.")
    if (/[\r\n\u0000]/.test(secret)) throw new CredentialError("The credential contains line breaks.")
    CredentialStore.assertProtectable(secret)
    await this.backend.set(name, secret)
    this.cache.set(name, secret)
    this.track(`store:${name}`, secret)
  }

  async delete(name: string): Promise<void> {
    CredentialStore.checkName(name)
    if (!this.backend) throw new CredentialError(this.backendDescription)
    await this.backend.delete(name)
    this.cache.delete(name)
    this.track(`store:${name}`, null) // the value moves to the retired history, still recognised
  }

  /** Names only. Secrets are never returned to a client. */
  async list(): Promise<CredentialSummary[]> {
    if (!this.backend) return []
    return (await this.backend.list()).map((name) => ({ name, backend: this.backend!.id }))
  }

  /** The values known in this process, for output redaction. The same array object until the list changes. */
  knownSecrets(): readonly string[] {
    return this.known
  }

  /** The values in use right now (stored or environment credentials), without the retired history. */
  activeSecrets(): readonly string[] {
    return this.inUse
  }
}
