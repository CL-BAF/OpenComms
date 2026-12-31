/** Per-agent conversation history, persisted as JSON lines under the
 * project's runtime directory. Each agent's history is separate; agents only
 * see what is delivered to them. */
import { createHash } from "node:crypto"
import { appendFileSync, existsSync, readFileSync, renameSync } from "node:fs"
import { join } from "node:path"
import { documentRevision, ensurePrivateDirectory, writePrivateFile } from "../core/atomic-file.js"
import type { WriteGuard } from "./ownership.js"
import type { Redactor } from "./redaction.js"
import type { ChatMessage } from "./providers/types.js"

export interface ConversationEntry {
  at: number
  message: ChatMessage
  /** Where a user-role entry came from: "user", an agent id, "runtime" or "summary". */
  source?: string
  message_id?: string
  /** On a compaction summary: the ids of the accepted messages it replaced, so "summarised" is never confused with "never added". */
  summarizes?: string[]
  /** On a summary: it covers every input delivered up to this time that an earlier summary (without a list) already covered. */
  summarizes_until?: number
}

const SAFE_ID = /^(agt|master)_[a-z0-9]{1,40}$|^master$/

export class ConversationStore {
  private readonly cache = new Map<string, ConversationEntry[]>()
  /** The list of known values the cached entries were last projected against. */
  private projectedAgainst: unknown = null

  /**
   * With a guard, each append and replacement is refused unless this instance still owns the project. With a
   * redactor, every entry is projected before it is stored, cached or exported (a known value never reaches the
   * history file, the next provider request or a compaction summary).
   */
  constructor(
    private readonly dir: string,
    private readonly guard?: WriteGuard,
    private readonly redactor?: Redactor,
  ) {}

  /** A projected copy of an entry. Provider blocks bound to exact text (signed thinking) are dropped, not altered. */
  private project(entry: ConversationEntry): ConversationEntry {
    const redactor = this.redactor
    if (!redactor?.active) return entry
    let source = entry
    const message = entry.message
    if (message.role === "assistant" && message.provider_content && redactor.deepHolds(message.provider_content)) {
      const { provider_content: _dropped, ...rest } = message
      source = { ...entry, message: rest }
    }
    return redactor.deepHolds(source) ? redactor.deep(source) : source
  }

  /** Entries cached before a value became known are projected when that happens. */
  private refresh(): void {
    const redactor = this.redactor
    if (!redactor?.active) return
    const token = redactor.token()
    if (this.projectedAgainst === token) return
    this.projectedAgainst = token
    for (const [agentId, entries] of this.cache)
      this.cache.set(
        agentId,
        entries.map((e) => this.project(e)),
      )
  }

  private file(agentId: string): string {
    if (!SAFE_ID.test(agentId)) throw new Error("Invalid agent id.")
    return join(this.dir, "agents", agentId, "conversation.jsonl")
  }

  load(agentId: string): ConversationEntry[] {
    this.refresh()
    const cached = this.cache.get(agentId)
    if (cached) return cached
    const file = this.file(agentId)
    const entries: ConversationEntry[] = []
    if (documentRevision(file, 512 * 1024 * 1024) !== null)
      for (const line of readFileSync(file, "utf8").split("\n")) {
        if (!line.trim()) continue
        try {
          const entry = JSON.parse(line) as ConversationEntry
          if (entry && entry.message && typeof entry.message.role === "string") entries.push(this.project(entry))
        } catch {
          // A torn final line after a crash is skipped; earlier lines stay valid.
        }
      }
    this.cache.set(agentId, entries)
    return entries
  }

  append(agentId: string, entry: ConversationEntry): void {
    const file = this.file(agentId)
    // Load before writing, or a first load would read this entry back and add it twice.
    const entries = this.load(agentId)
    const stored = this.project(entry)
    this.guarded(() => {
      ensurePrivateDirectory(join(file, ".."))
      appendFileSync(file, JSON.stringify(stored) + "\n", { mode: 0o600 })
    })
    entries.push(stored)
  }

  private guarded<T>(write: () => T): T {
    return this.guard ? this.guard.fenced(write) : write()
  }

  /** Rewrite the whole history, used by compaction. */
  replace(agentId: string, entries: ConversationEntry[]): void {
    const file = this.file(agentId)
    const stored = entries.map((e) => this.project(e))
    this.guarded(() => {
      ensurePrivateDirectory(join(file, ".."))
      writePrivateFile(file, stored.map((e) => JSON.stringify(e)).join("\n") + (stored.length ? "\n" : ""))
    })
    this.cache.set(agentId, stored)
  }

  messages(agentId: string): ChatMessage[] {
    return this.load(agentId).map((e) => e.message)
  }

  forget(agentId: string): void {
    this.cache.delete(agentId)
  }

  private readonly digests = new WeakMap<ConversationEntry[], { length: number; value: string }>()

  /** A digest of the exact stored content of an agent's history (recomputed only when the history changed). */
  digestOf(agentId: string): string {
    const entries = this.load(agentId)
    const known = this.digests.get(entries)
    if (known && known.length === entries.length) return known.value
    const value = createHash("sha256").update(JSON.stringify(entries)).digest("hex")
    this.digests.set(entries, { length: entries.length, value })
    return value
  }

  /** How many entries are stored and when the last one was written: a marker for "this history", without its content. */
  marker(agentId: string): { count: number; last: number } {
    const entries = this.load(agentId)
    return { count: entries.length, last: entries.at(-1)?.at ?? 0 }
  }

  /** The archive name an agent's history takes when it is set aside (never overwritten). */
  archiveName(agentId: string, epoch: string): string {
    if (!/^[a-z0-9]{6,40}$/.test(epoch)) throw new Error("Invalid archive name.")
    this.file(agentId) // validates the id
    return `conversation.${epoch}.jsonl`
  }

  /**
   * Set an agent's history aside under `name`, unchanged and read-only by convention, and leave it with none. A
   * rename: it either happened or it did not. The caller records the intent first and finishes or undoes it from that
   * record, so an interruption between the two is recoverable, not assumed away.
   */
  archive(agentId: string, name: string): void {
    const file = this.file(agentId)
    const target = join(join(file, ".."), name)
    this.guarded(() => {
      if (existsSync(target)) throw new Error("The archive already exists.")
      if (existsSync(file)) renameSync(file, target)
    })
    this.cache.delete(agentId)
  }

  /** Whether the live history file and a named archive exist (for reconciling an interrupted change). */
  presence(agentId: string, name: string): { live: boolean; archived: boolean } {
    const file = this.file(agentId)
    return { live: existsSync(file), archived: existsSync(join(join(file, ".."), name)) }
  }
}

/** Rough token estimate when a provider does not report usage: about four
 * characters per token for English text and code. Marked as an estimate. */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4)
}

export function messageText(message: ChatMessage): string {
  if (message.role === "assistant")
    return message.content + (message.tool_calls ?? []).map((c) => c.name + c.arguments).join("")
  return message.content
}
