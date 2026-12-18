/** Operator-scoped one-shot approvals. Peer content is never interpreted as a decision. */
import { lstatSync, realpathSync } from "node:fs"
import { dirname, isAbsolute, relative, resolve } from "node:path"
import { randomBytes } from "node:crypto"
import type { PendingPermission, PermissionResponse } from "../runtime.js"
import { identifier, row, rpcId, type CodexRpc, type Row, type RpcId } from "./codex-transport.js"

interface Approval {
  native: RpcId
  turn: string
  item: string
  request: Row
  preview?: Patch
  timer: ReturnType<typeof setTimeout>
}
const command = "item/commandExecution/requestApproval"
const fileChange = "item/fileChange/requestApproval"
const safeText = (text: unknown): text is string =>
  typeof text === "string" &&
  !!text.trim() &&
  text.length <= 4096 &&
  !/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/.test(text) &&
  !/(?:authorization|bearer\s|password|api[_-]?key|token\b|private key|secret|sk-[a-zA-Z0-9_-]{12,}|OPENCOMMS_)/i.test(
    text,
  )

/** A decision must still refer to the exact regular files and directories in the preview. */
function patchTarget(root: string, path: string, kind: string): string | null {
  const target = resolve(root, path)
  const parent = dirname(target)
  if (
    !path ||
    isAbsolute(path) ||
    path.startsWith("..") ||
    /[:\r\n\t]|(^|[\\/])\.|[. ]([\\/]|$)/.test(path) ||
    realpathSync(parent) !== parent
  )
    return null
  const directory = lstatSync(parent, { bigint: true })
  if (!directory.isDirectory()) return null
  const file = lstatSync(target, { bigint: true, throwIfNoEntry: false })
  if (kind === "add" ? !!file : !file || !file.isFile() || file.nlink !== 1n) return null
  return [
    directory.dev,
    directory.ino,
    directory.birthtimeNs,
    file?.dev,
    file?.ino,
    file?.birthtimeNs,
    file?.ctimeNs,
    file?.mtimeNs,
    file?.size,
  ].join("/")
}
type Patch = { changes: Row[]; valid: () => boolean }
function patchPreview(worktree: string, changes: unknown): Patch | null {
  if (!Array.isArray(changes) || !changes.length || changes.length > 8) return null
  try {
    const root = realpathSync(worktree)
    const preview: Row[] = []
    const targets = new Map<string, { kind: string; version: string }>()
    for (const change of changes) {
      if (
        !row(change) ||
        !row(change.kind) ||
        typeof change.kind.type !== "string" ||
        !["add", "delete", "update"].includes(change.kind.type) ||
        change.kind.move_path != null ||
        change.kind.movePath != null ||
        !safeText(change.path) ||
        !safeText(change.diff)
      )
        return null
      const target = resolve(root, change.path)
      const path = relative(root, target)
      const version = patchTarget(root, path, change.kind.type)
      if (!version || targets.has(path) || /(^|[\\/])\.\.?([\\/]|$)/.test(change.path)) return null
      targets.set(path, { kind: change.kind.type, version })
      preview.push({ path, change: change.kind.type, diff: change.diff })
    }
    if (JSON.stringify(preview).length > 8000) return null
    return {
      changes: preview,
      valid() {
        try {
          if (realpathSync(worktree) !== root) return false
          for (const [path, target] of targets)
            if (patchTarget(root, path, target.kind) !== target.version) return false
          return true
        } catch {
          return false
        }
      },
    }
  } catch {
    return null
  }
}

export class CodexApprovals {
  private readonly pending = new Map<string, Approval>()
  private readonly patches = new Map<string, Patch | null>()
  constructor(
    private readonly rpc: CodexRpc,
    private readonly worktree: string,
    private readonly authorized: (turn: string) => boolean,
    private readonly notify: (kind: "permission_requested" | "permission_resolved") => void,
  ) {}

  /** Keep the overview independent of the detailed, operator-only permission API. */
  count(): number {
    return this.pending.size
  }

  observe(method: string, params: Row): void {
    if (method === "serverRequest/resolved" && rpcId(params.requestId)) {
      for (const [ref, entry] of this.pending) if (entry.native === params.requestId) this.forget(ref)
      return
    }
    if (method === "item/fileChange/patchUpdated") {
      const item = params.itemId
      if (!identifier(item)) {
        // The caller already matched the turn. No file preview can be trusted
        // when the host omits which one it revised.
        this.patches.clear()
        for (const [ref, entry] of [...this.pending]) if (entry.preview) this.forget(ref, true)
        return
      }
      if (!this.patches.get(item)) return
      // A revised patch is a new preview. Never transfer a decision handle to it,
      // even when every path and file timestamp is unchanged.
      this.patches.set(item, patchPreview(this.worktree, params.changes))
      for (const [ref, entry] of [...this.pending]) if (entry.item === item) this.forget(ref, true)
      return
    }
    if (!row(params.item) || !identifier(params.item.id)) return
    const item = params.item.id
    if (method === "item/started" && this.patches.has(item)) {
      // A reused item cannot keep the operator's prior diff or decision.
      this.patches.set(item, null)
      for (const [ref, entry] of this.pending) if (entry.item === item) this.forget(ref, true)
    } else if (method === "item/started" && params.item.type === "fileChange" && this.patches.size < 16) {
      this.patches.set(item, patchPreview(this.worktree, params.item.changes))
    }
    if (method === "item/completed") {
      this.patches.delete(item)
      for (const [ref, entry] of this.pending) if (entry.item === item) this.forget(ref)
    }
  }

  receive(method: string, params: Row, id: RpcId, scoped: boolean): void {
    if (method === "item/permissions/requestApproval") return this.rpc.answer(id, { permissions: {}, scope: "turn" })
    if (method === "mcpServer/elicitation/request") return this.rpc.answer(id, { action: "decline", content: null })
    if (method !== command && method !== fileChange) return this.rpc.decline(id)
    const decline = () => this.rpc.answer(id, { decision: "decline" })
    if (!scoped || !identifier(params.turnId) || !identifier(params.itemId) || !this.authorized(params.turnId))
      return decline()
    for (const [ref, entry] of this.pending)
      if (entry.native === id) {
        this.forget(ref)
        return decline()
      }
    if (this.pending.size >= 16) return decline()
    let request: Row
    let preview: Patch | undefined
    if (method === command) {
      if (
        (params.kind != null && params.kind !== "command") ||
        params.networkApprovalContext != null ||
        params.additionalPermissions != null ||
        params.environmentId != null ||
        params.proposedNetworkPolicyAmendments != null ||
        !safeText(params.command) ||
        /[\n\t]/.test(params.command) ||
        typeof params.cwd !== "string" ||
        !isAbsolute(params.cwd) ||
        resolve(params.cwd) !== resolve(this.worktree) ||
        (params.availableDecisions != null &&
          (!Array.isArray(params.availableDecisions) || !params.availableDecisions.includes("accept")))
      )
        return decline()
      request = { type: "commandExecution", command: params.command, cwd: ".", scope: "once" }
    } else {
      const patch = this.patches.get(params.itemId)
      if (params.grantRoot != null || !patch?.valid()) return decline()
      preview = patch
      request = { type: "fileChange", changes: patch.changes, scope: "once" }
    }
    // Host request IDs can repeat on reconnect. Expose only fresh local handles.
    const ref = "codex_" + randomBytes(12).toString("hex")
    const timer = setTimeout(() => this.forget(ref, true), 120_000)
    timer.unref()
    this.pending.set(ref, { native: id, turn: params.turnId, item: params.itemId, request, preview, timer })
    this.notify("permission_requested")
  }

  private forget(ref: string, decline = false) {
    const entry = this.pending.get(ref)
    if (!entry) return
    clearTimeout(entry.timer)
    this.pending.delete(ref)
    if (decline && this.rpc.alive) {
      try {
        this.rpc.answer(entry.native, { decision: "decline" })
      } catch {
        void this.rpc.close().catch(() => {})
      }
    }
    this.notify("permission_resolved")
  }

  /** The host clears requests on completion. Local expiry or cancellation needs a reply. */
  clear(mode: "resolved" | "decline" = "resolved"): void {
    this.patches.clear()
    for (const ref of this.pending.keys()) this.forget(ref, mode === "decline")
  }

  list(): PendingPermission[] {
    return Array.from(this.pending, ([permission_id, item]) => ({
      permission_id,
      request: structuredClone(item.request),
    }))
  }

  answer(ref: string, decision: PermissionResponse): { ok: boolean; message: string } {
    const entry = this.pending.get(ref)
    if (!entry || !this.authorized(entry.turn) || (decision !== "allow" && decision !== "deny"))
      return { ok: false, message: "This Codex permission request is unavailable. Refresh the managed turn." }
    try {
      // Never expose an observer callback between the authority check and the reply.
      if (
        decision === "allow" &&
        entry.request.type === "fileChange" &&
        (entry.preview !== this.patches.get(entry.item) || !entry.preview?.valid())
      ) {
        this.rpc.answer(entry.native, { decision: "decline" })
        return { ok: false, message: "Patch or targets changed after preview. Request a new patch for review." }
      }
      this.rpc.answer(entry.native, { decision: decision === "allow" ? "accept" : "decline" })
      return { ok: true, message: "One Codex permission decision sent. Check the host for the operation outcome." }
    } catch {
      return { ok: false, message: "Permission response is uncertain. Inspect the managed turn before retrying." }
    } finally {
      this.forget(ref)
    }
  }
}
