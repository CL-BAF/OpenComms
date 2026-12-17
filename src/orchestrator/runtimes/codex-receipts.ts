/**
 * The operator's private receipt establishes which native threads were
 * returned by this adapter. A project file or a matching cwd alone cannot
 * grant authority over a Codex conversation.
 */
import { createHash, randomBytes } from "node:crypto"
import { lstatSync, realpathSync } from "node:fs"
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path"
import { projectBinding } from "../../core/document.js"
import { checkPrivateDirectory, ensurePrivateDirectory, writePrivateFile } from "../../core/atomic-file.js"
import { withProjectLockSync, processIsGone } from "../../core/project-lock.js"
import { workspaceConfigDir } from "../../gui/workspace.js"
import type { AgentRecord } from "../state.js"
import { RuntimeUnavailable, readRuntimeReceipt, type RuntimeOwnership } from "../runtime.js"
import { row } from "./codex-transport.js"

const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex")
const hash = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{64}$/.test(value)

interface Receipt {
  version: 1
  binding: string | null
  session: string | null
  owner: { pid: number; child?: number; nonce: string } | null
}
const refused = () =>
  new RuntimeUnavailable(
    "No matching private managed Codex receipt. Inspect the original coordinator and workspace.",
    "unsupported",
  )

/** Validate even a new profile whose nearest existing parent is a junction. */
function requirePrivateProfile(project: string, profile: string): void {
  let parent = profile
  while (!lstatSync(parent, { throwIfNoEntry: false })) {
    const next = dirname(parent)
    if (next === parent) throw refused()
    parent = next
  }
  const root = resolve(realpathSync(parent), relative(parent, profile))
  const path = relative(realpathSync(project), root)
  if (!isAbsolute(path) && path !== ".." && !path.startsWith(".." + sep))
    throw new RuntimeUnavailable(
      "Select a private OpenComms configuration directory outside the project.",
      "unsupported",
    )
}

export class CodexReceipt {
  private readonly root: string
  private readonly dir: string
  private readonly path: string
  private readonly nonce = randomBytes(16).toString("hex")
  private readonly scope: string

  constructor(
    project: string,
    private readonly agent: AgentRecord,
    env: NodeJS.ProcessEnv,
  ) {
    this.root = env.OPENCOMMS_CONFIG_DIR ? resolve(env.OPENCOMMS_CONFIG_DIR) : workspaceConfigDir()
    this.dir = join(this.root, "codex-managed")
    requirePrivateProfile(project, this.dir)
    this.scope = digest([projectBinding(project), agent.node_id, agent.id])
    this.path = join(this.dir, this.scope + ".json")
  }

  private binding(threadId: string): string {
    return digest([
      this.scope,
      projectBinding(this.agent.worktree),
      this.agent.member_id,
      this.agent.role,
      this.agent.role_prompt,
      this.agent.model,
      threadId,
    ])
  }

  private read(): Receipt | null {
    try {
      checkPrivateDirectory(this.root)
      checkPrivateDirectory(this.dir)
      const data = readRuntimeReceipt(this.path)
      if (data === null) return null
      if (
        !row(data) ||
        data.version !== 1 ||
        !((data.binding === null && data.session === null) || (hash(data.binding) && hash(data.session))) ||
        !(
          data.owner === null ||
          (row(data.owner) &&
            Number.isSafeInteger(data.owner.pid) &&
            Number(data.owner.pid) > 0 &&
            Number(data.owner.pid) <= 0x7fffffff &&
            (data.owner.child === undefined ||
              (Number.isSafeInteger(data.owner.child) &&
                Number(data.owner.child) > 0 &&
                Number(data.owner.child) <= 0x7fffffff)) &&
            typeof data.owner.nonce === "string" &&
            /^[a-f0-9]{32}$/.test(data.owner.nonce))
        )
      )
        throw refused()
      return data as unknown as Receipt
    } catch {
      throw refused()
    }
  }

  private owned(receipt: Receipt | null): receipt is Receipt {
    return !!receipt && receipt.owner?.pid === process.pid && receipt.owner.nonce === this.nonce
  }

  private live(owner: Receipt["owner"]): boolean {
    return !!owner && (!processIsGone(owner.pid) || (!!owner.child && !processIsGone(owner.child)))
  }

  ownership(): RuntimeOwnership {
    const receipt = this.read()
    if (this.agent.host_session_id && receipt?.binding !== this.binding(this.agent.host_session_id)) return "unknown"
    if (!receipt || !this.live(receipt.owner)) return "vacant"
    return this.owned(receipt) ? "local" : "other"
  }

  trackChild(pid?: number): void {
    if (!pid) return
    withProjectLockSync(this.dir, () => {
      const prior = this.read()
      if (!this.owned(prior) || !prior.owner) throw refused()
      prior.owner.child = pid
      writePrivateFile(this.path, JSON.stringify(prior))
    })
  }

  /** Reserve a single process owner before any launch. Never call a provider inside this lock. */
  claim(existing: boolean): void {
    if ((existing || this.agent.host_session_id) && !this.matches(this.agent.host_session_id)) throw refused()
    ensurePrivateDirectory(this.root)
    ensurePrivateDirectory(this.dir)
    withProjectLockSync(this.dir, () => {
      const prior = this.read()
      if (this.live(prior?.owner ?? null))
        throw new RuntimeUnavailable(
          "Another coordinator owns this managed Codex process. Stop it before resuming here.",
        )
      if (
        (existing || this.agent.host_session_id || prior?.binding) &&
        (!this.agent.host_session_id || prior?.binding !== this.binding(this.agent.host_session_id))
      )
        throw refused()
      const next: Receipt = {
        version: 1,
        binding: prior?.binding ?? null,
        session: prior?.session ?? null,
        owner: { pid: process.pid, nonce: this.nonce },
      }
      writePrivateFile(this.path, JSON.stringify(next))
    })
  }

  /** Only bind a fresh thread after the coordinator journals its final member and host IDs. */
  bindFresh(threadId: string, sessionId: string): void {
    withProjectLockSync(this.dir, () => {
      const prior = this.read()
      if (!this.owned(prior) || this.agent.host_session_id === threadId) throw refused()
      prior.binding = this.binding(threadId)
      prior.session = digest(sessionId)
      writePrivateFile(this.path, JSON.stringify(prior))
    })
  }

  matches(threadId: string | null, sessionId?: string, owned = false): boolean {
    if (!threadId) return false
    const saved = this.read()
    return (
      !!saved &&
      (!owned || this.owned(saved)) &&
      saved.binding === this.binding(threadId) &&
      (sessionId === undefined || saved.session === digest(sessionId))
    )
  }

  release(): void {
    withProjectLockSync(this.dir, () => {
      const prior = this.read()
      if (!this.owned(prior)) throw refused()
      prior.owner = null
      writePrivateFile(this.path, JSON.stringify(prior))
    })
  }
}
