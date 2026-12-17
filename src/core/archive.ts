/**
 * Saved sessions preserve received metadata, roster and bounded message history.
 * Archives share state.json's local trust boundary. Resumed prompts use compact
 * context; full messages remain available through explicit archive reads.
 */

import { existsSync, readFileSync, readdirSync, unlinkSync } from "node:fs"
import { dirname, join } from "node:path"
import { checkPrivateDirectory, documentRevision, ensurePrivateDirectory, writePrivateFile } from "./atomic-file.js"
import { projectBinding } from "./document.js"
import { isValidMember, isValidEnvelope } from "./store.js"
import { MAX_PERSISTED_MESSAGES } from "./engine.js"
import type { Member, MessageEnvelope, SessionLifecycle } from "./types.js"

export const ARCHIVES_DIR = "archives"
export const ARCHIVE_SCHEMA = 1

export interface SessionArchive {
  schema: number
  project_binding?: string
  channel_id: string
  name: string
  parent_channel_id: string | null
  description: string | null
  summary: string
  members: Member[]
  budgets: { max_runtime_ms: number | null; max_delivered_messages: number | null } | null
  created_at: number
  saved_at: number
  saved_by: string | null
  saved_by_role: string | null
  message_count: number
  messages: MessageEnvelope[]
  final_state_note: string | null
}

export interface ArchiveSummary {
  channel_id: string
  name: string
  description: string | null
  summary: string
  saved_at: number
  saved_by_role: string | null
  member_count: number
  message_count: number
  parent_channel_id: string | null
}

export class ArchiveStore {
  readonly dir: string
  private readonly binding: string

  constructor(projectDir: string) {
    this.dir = join(projectDir, ".opencomms", ARCHIVES_DIR)
    this.binding = projectBinding(projectDir)
  }

  private fileFor(channelId: string): string {
    checkPrivateDirectory(dirname(this.dir))
    checkPrivateDirectory(this.dir)
    // channel ids are engine-minted (chn_<hex>) — validated before use.
    if (!/^chn_[A-Za-z0-9_-]{1,64}$/.test(channelId)) throw new Error(`invalid archive id: ${channelId.slice(0, 12)}`)
    return join(this.dir, `${channelId}.json`)
  }

  /**
   * Build the archive record for a channel from the live state. Accepts the
   * live Channel shape ({id}) or the engine's archive_inputs shape
   * ({channel_id}) so buildSessionArchive output feeds in directly.
   */
  fromChannel(
    channel: {
      id?: string
      channel_id?: string
      name: string
      parent_channel_id?: string | null
      description?: string | null
      members: Member[]
      budgets?: { max_runtime_ms: number | null; max_delivered_messages: number | null } | null
      created_at?: number
    },
    messages: MessageEnvelope[],
    savedBy: string | null,
    savedByRole: string | null,
    summary: string | null,
  ): SessionArchive {
    const channelId = channel.id ?? channel.channel_id ?? ""
    if (!channelId) throw new Error("archive source has no channel id")
    const sorted = [...messages].sort((a, b) => a.timestamp - b.timestamp)
    const newest = sorted.slice(-MAX_PERSISTED_MESSAGES)
    const lastContent = newest.at(-1)?.content ?? ""
    return {
      schema: ARCHIVE_SCHEMA,
      project_binding: this.binding,
      channel_id: channelId,
      name: channel.name,
      parent_channel_id: channel.parent_channel_id ?? null,
      description: channel.description ?? null,
      summary: (summary ?? "").trim().slice(0, 2000),
      members: channel.members.map((m) => ({ ...m })),
      budgets: channel.budgets ?? null,
      created_at: channel.created_at ?? Date.now(),
      saved_at: Date.now(),
      saved_by: savedBy,
      saved_by_role: savedByRole,
      message_count: newest.length,
      messages: newest,
      final_state_note: lastContent ? lastContent.slice(0, 400) : null,
    }
  }

  /** Atomic write (temp + rename, same discipline as state.json). */
  save(archive: SessionArchive): void {
    const file = this.fileFor(archive.channel_id)
    if (!this.valid(archive, file)) throw new Error("Archive rejected. Existing state is unchanged.")
    ensurePrivateDirectory(dirname(this.dir))
    ensurePrivateDirectory(this.dir)
    if (documentRevision(file) !== null && !this.read(file))
      throw new Error("Existing archive is invalid. Back it up before recovery.")
    writePrivateFile(file, JSON.stringify(archive))
  }

  private valid(archive: SessionArchive, file: string): boolean {
    return (
      archive?.schema === ARCHIVE_SCHEMA &&
      (archive.project_binding === undefined || archive.project_binding === this.binding) &&
      typeof archive.channel_id === "string" &&
      this.fileFor(archive.channel_id) === file &&
      typeof archive.name === "string" &&
      /^[a-z0-9][a-z0-9_-]{0,63}$/.test(archive.name) &&
      typeof archive.summary === "string" &&
      archive.summary.length <= 2000 &&
      Number.isFinite(archive.saved_at) &&
      Math.abs(archive.saved_at) <= 8.64e15 &&
      Array.isArray(archive.members) &&
      archive.members.every((m) => isValidMember(m)) &&
      Array.isArray(archive.messages) &&
      archive.message_count === archive.messages.length &&
      archive.messages.length <= MAX_PERSISTED_MESSAGES &&
      archive.messages.every((m) => m && m.channel_id === archive.channel_id && isValidEnvelope(m, m.message_id))
    )
  }

  /** Parse + structurally validate one archive file; null when absent/broken. */
  private read(file: string): SessionArchive | null {
    try {
      if (documentRevision(file) === null) return null
      const parsed = JSON.parse(readFileSync(file, "utf8")) as SessionArchive
      return this.valid(parsed, file) ? parsed : null
    } catch {
      return null
    }
  }

  get(channelId: string): SessionArchive | null {
    try {
      return this.read(this.fileFor(channelId))
    } catch {
      return null
    }
  }

  /** Latest archive for a session NAME (resumes may reuse names). */
  findByName(name: string): SessionArchive | null {
    const all = this.list()
      .filter((a) => a.name === name.trim().toLowerCase())
      .sort((a, b) => b.saved_at - a.saved_at)
    return all.length > 0 ? this.get(all[0]!.channel_id) : null
  }

  list(memberId?: string, accept?: (member: Member) => boolean): ArchiveSummary[] {
    checkPrivateDirectory(dirname(this.dir))
    checkPrivateDirectory(this.dir)
    if (!existsSync(this.dir)) return []
    let entries: string[] = []
    try {
      entries = readdirSync(this.dir).filter((f) => f.endsWith(".json") && !f.startsWith("."))
    } catch {
      return []
    }
    const out: ArchiveSummary[] = []
    for (const entry of entries) {
      const archive = this.read(join(this.dir, entry))
      if (
        !archive ||
        (memberId !== undefined && !archive.members.some((m) => m.session_id === memberId && (!accept || accept(m))))
      )
        continue
      out.push({
        channel_id: archive.channel_id,
        name: archive.name,
        description: archive.description,
        summary: archive.summary,
        saved_at: archive.saved_at,
        saved_by_role: archive.saved_by_role,
        member_count: archive.members.length,
        message_count: archive.message_count,
        parent_channel_id: archive.parent_channel_id,
      })
    }
    return out.sort((a, b) => b.saved_at - a.saved_at)
  }

  delete(channelId: string): boolean {
    try {
      const file = this.fileFor(channelId)
      if (!this.read(file)) return false
      unlinkSync(file)
      return true
    } catch {
      return false
    }
  }
}

/**
 * COMPACT archived context for resumed sessions and join hints: purpose,
 * decisions/work summary, roster, and HOW to read more — NEVER the full
 * transcript. Future agents query the archive when they need depth.
 */
export function buildArchiveContext(archive: SessionArchive, forChannelName: string): string {
  const roles = archive.members.map((m) => `${m.role} (${m.host})`).join(", ")
  const lines = [
    `[OpenComms archived context — session "${archive.name}" → resumed as "${forChannelName}"]`,
    `Saved: ${new Date(archive.saved_at).toISOString()} | Messages archived: ${archive.message_count}`,
    archive.description ? `Purpose: ${archive.description}` : "Purpose: (no description was recorded)",
    archive.summary ? `Summary of prior work:\n${archive.summary}` : "Summary: (none recorded)",
    `Final roster: ${roles}`,
    archive.final_state_note ? `Last state note: ${archive.final_state_note}` : "",
    `FULL ARCHIVED HISTORY is NOT included here. Read it on demand via the opencomms_archive tool (mode="summary" for the brief view, mode="messages" for the full record) referencing session "${archive.name}".`,
  ]
  return lines.filter((l) => l !== "").join("\n")
}

/** Mechanical fallback summary when the agent did not supply one. */
export function mechanicalSummary(archive: SessionArchive): string {
  const roles = archive.members.map((m) => m.role).join(", ")
  return `Session "${archive.name}" archived. ${archive.description ?? "No description recorded."} Participants: ${roles}. ${archive.message_count} message(s) preserved in this archive.`
}

export function lifecycleLabel(l: SessionLifecycle): string {
  return l === "active" ? "Active" : l === "saved" ? "Saved" : "Deleted"
}
