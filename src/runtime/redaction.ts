/**
 * Safe projection of known credential values (OC21-A12, X08).
 *
 * One component decides what leaves the runtime: events, stored conversation, provider requests, permission
 * records, notifications and durable files all pass through it. It knows exactly the values the credential store
 * has resolved or been given in this process, and nothing else: it does not guess, and it does not hide ordinary
 * content.
 *
 * The projection is applied to structured data BEFORE it is serialized, and only to text. Numbers, booleans, null,
 * the shape of an object, its keys, identifiers and policy or protocol fields are never rewritten. If a known value
 * would have to be rewritten inside one of those, the projection refuses (`RedactionConflict`) and the caller
 * withholds or rejects the whole thing, so nothing is silently corrupted or collapsed.
 *
 * The projection is a view. A private exact value (an operation's real target, a tool's real input) is kept apart
 * by its owner and is never replaced by a placeholder for authorization: a placeholder stands for every value
 * and would let two different resources collapse into one grant.
 */

export const PLACEHOLDER = "[REDACTED]"
/**
 * The mask used when the placeholder itself could collide with a known value: a run of one character that occurs in
 * no known value. Text made of the mask and the original text around it can then never contain a known value, whatever
 * those values are (a value that contains the placeholder, is part of it, or is completed by it with the text around).
 */
const BLOCK_CANDIDATES = ["█", ...Array.from({ length: 64 }, (_, i) => String.fromCharCode(0xe000 + i))]
const BLOCK_LENGTH = 3

/** A displayed projection is never input to a settings change or operator deployment.
 * Self-contained for the console. Include the collision-safe masks as well as the usual
 * placeholder. The separate [set] header protocol is resolved against stored identity. */
export function containsRedaction(value: unknown): boolean {
  try {
    const text = typeof value === "string" ? value : JSON.stringify(value)
    return !!text && (text.includes("[REDACTED]") || /([\u2588\ue000-\ue03f])\1\1/u.test(text))
  } catch {
    return true
  }
}

/**
 * The shortest credential value that can be protected everywhere. A shorter value cannot be told apart from ordinary
 * text, tool names, statuses or the hex digits of an identifier, so it could neither be kept out of structure nor
 * kept from corrupting normal output. The credential store refuses it, with an actionable message, instead of
 * accepting it and protecting it only in part. Every accepted value has the same protection.
 */
export const MIN_SECRET_LENGTH = 8

/** A known value sits where rewriting it would change an identifier, a key or a protocol or policy field. */
/**
 * Whether a would-be credential value is one of OpenComms's own schema words or a piece of one. Such a value could
 * never be kept out of fixed field names and states, so it is refused up front instead of being half protected.
 */
export function overlapsSchema(value: string): boolean {
  for (const word of SCHEMA_WORDS) if (word.includes(value)) return true
  return false
}

export class RedactionConflict extends Error {
  constructor() {
    super(
      "A protected credential value appears in an identifier or key of this data, so it was withheld without being changed. Stop using the matching credential (replace or remove it), then restart OpenComms: the memory of replaced values is kept in memory only and starts empty after a restart.",
    )
    this.name = "RedactionConflict"
  }
}

/** Fields whose text is an identifier or a protocol, policy or state word, never free content. */
const STRUCTURAL = new Set([
  "id",
  "role",
  "name",
  "tool",
  "type",
  "kind",
  "status",
  "level",
  "priority",
  "effect",
  "profile",
  "execution_mode",
  "category",
  "provider",
  "agent",
  "from",
  "to",
  "source",
  "decision",
  "reply_to",
  "schema_version",
  // Models, templates, workspaces, assignments and dependencies: values other code looks up or opens.
  "model",
  "template_id",
  "reasoning_effort",
  "permission_profile",
  "communication",
  "workspace",
  "project",
  "parent",
  "assignee",
  "created_by",
  "depends_on",
  "tools",
  "mcp_servers",
  "warned",
  "verifier",
  "actor",
])
/**
 * Words that belong to OpenComms's own fixed schema (field names, states, tool and event names). There is no
 * exemption for them: a known value is never allowed to appear in a name, an identifier, a target or a key, whether
 * that position is fixed or dynamic. Instead the credential store refuses any value that is one of these words or part
 * of one (see overlapsSchema), so a fixed word can never be a credential in the first place.
 */
const SCHEMA_WORDS: ReadonlySet<string> = new Set([
  "acked_at",
  "acknowledged",
  "agent_deployed",
  "agent_id",
  "agent_name",
  "agent_removed",
  "agent_status",
  "anthropic",
  "approved",
  "arguments",
  "assignee",
  "assistant",
  "authentication",
  "autonomous",
  "base_url",
  "blocking",
  "budget_warning",
  "cached_input_tokens",
  "cancellation",
  "cancelled",
  "category",
  "communicate",
  "communication",
  "completed",
  "consequences",
  "content_filter",
  "control_pending",
  "context_length",
  "context_window",
  "created_at",
  "created_by",
  "credential",
  "criteria",
  "decision",
  "default_model",
  "defaults",
  "delivered",
  "delivered_at",
  "depends_on",
  "describe",
  "description",
  "descriptor",
  "displaced",
  "drop_reason",
  "edit_file",
  "effective_tools",
  "end_turn",
  "estimated",
  "executed",
  "execution_mode",
  "expires_at",
  "file_change",
  "file_changed",
  "git_diff",
  "git_status",
  "ignore_case",
  "important",
  "incomplete",
  "initializing",
  "input_per_mtok",
  "input_tokens",
  "instructions",
  "invalid_request",
  "is_error",
  "is_master",
  "last_context_tokens",
  "list_directory",
  "master_only",
  "max_agents",
  "max_concurrent_turns",
  "max_cost",
  "max_deploy_depth",
  "max_message_hops",
  "max_messages_per_turn",
  "max_output_tokens",
  "max_retries",
  "max_runtime_ms",
  "max_steps_per_turn",
  "max_tokens",
  "max_tool_calls",
  "mcp_servers",
  "message_status",
  "messages",
  "model_calls",
  "model_listing",
  "new_text",
  "not_found",
  "not_requested",
  "notification",
  "objective",
  "old_text",
  "operation",
  "operator",
  "orchestrate",
  "output_per_mtok",
  "output_tokens",
  "owned_by",
  "parameters",
  "permission",
  "permission_change",
  "active_only",
  "change_id",
  "change_requested",
  "change_failed",
  "policy_id",
  "policy_saved",
  "session_revoked",
  "stored_only",
  "storage_unverified",
  "unsaved_policy",
  "permission_decided",
  "permission_id",
  "permission_profile",
  "permission_requested",
  "persistent",
  "policy_revision",
  "priority",
  "progress",
  "properties",
  "protocol",
  "provider",
  "provider_health",
  "providers",
  "rate_limited",
  "read_file",
  "read_only",
  "reason_shortened",
  "reasoning",
  "reasoning_delta",
  "reasoning_effort",
  "reasoning_tokens",
  "recording_issue",
  "recursive",
  "replace_all",
  "reply_to",
  "request_id",
  "requested",
  "required",
  "requires_ack",
  "resources",
  "restart_count",
  "retry_after_ms",
  "retryable",
  "review_id",
  "review_nonce",
  "review_required",
  "rule_added",
  "run_command",
  "runtime_ms",
  "runtime_state",
  "schema_version",
  "search_files",
  "settings_changed",
  "show_reasoning",
  "side_panel",
  "standard",
  "status_detail",
  "streaming",
  "structured_output",
  "supervised",
  "supported",
  "task_changed",
  "temperature",
  "template",
  "template_id",
  "templates",
  "terminated",
  "text_delta",
  "timeout_ms",
  "tool_call",
  "tool_calls",
  "tool_failures",
  "tool_result",
  "tool_use",
  "tools_exact",
  "tools_mode",
  "turn_completed",
  "turn_started",
  "unavailable",
  "unsupported",
  "updated_at",
  "verification",
  "waiting_message",
  "waiting_permission",
  "worker_limits",
  "workspace",
  "write_file",
])
const structuralKey = (key: string): boolean => STRUCTURAL.has(key) || /_ids?$/.test(key)

/** The ways a value can appear in text that was produced by quoting or encoding it. */
function forms(secret: string): string[] {
  const out = new Set<string>([secret])
  const json = JSON.stringify(secret).slice(1, -1)
  if (json !== secret) out.add(json)
  try {
    const uri = encodeURIComponent(secret)
    if (uri !== secret) out.add(uri)
  } catch {
    /* a lone surrogate cannot be URI-encoded; the raw and JSON forms still apply */
  }
  return [...out].filter((form) => form.length >= MIN_SECRET_LENGTH)
}

/** Every form of every value, longest first, so a value containing another is replaced whole. */
const expand = (values: readonly string[]): string[] =>
  [...new Set(values.filter((secret) => secret.length >= MIN_SECRET_LENGTH).flatMap((secret) => forms(secret)))].sort(
    (a, b) => b.length - a.length,
  )

export class Redactor {
  private cachedFor: readonly string[] | null = null
  private cached: string[] = []
  private block: string | null = null

  /**
   * `known` returns every value to project out of text: in use, in flight and retired alike (a rotated or deleted
   * value can stay valid elsewhere). It should return the same array object until the values change.
   */
  constructor(private readonly known: () => readonly string[]) {}

  private all(): string[] {
    const current = this.known()
    if (this.cachedFor !== current) {
      this.cachedFor = current
      this.cached = expand(current)
      const used = new Set(this.cached.flatMap((form) => [...form]))
      const free = BLOCK_CANDIDATES.find((candidate) => !used.has(candidate))
      this.block = free === undefined ? null : free.repeat(BLOCK_LENGTH)
    }
    return this.cached
  }

  /** Whether this text, in a position that must keep its spelling, holds a known value. No spelling is exempt. */
  private collides(value: string): boolean {
    return this.holds(value)
  }

  /** Changes whenever the known values change, so a holder can tell its earlier projection is out of date. */
  token(): unknown {
    return this.known()
  }

  get active(): boolean {
    return this.all().length > 0
  }

  /** The longest form: how much of a streamed tail must be held back. */
  private get reach(): number {
    return this.all()[0]?.length ?? 0
  }

  /**
   * Where known values occur, overlapping occurrences merged into one span (a value never half-survives). Occurrences
   * are merged as they are found, one running span per form, so repetitive text never materializes every overlapping
   * match: what is kept is the merged spans only.
   */
  private spans(value: string): Array<[number, number]> {
    const found: Array<[number, number]> = []
    for (const form of this.all()) {
      let run: [number, number] | null = null
      for (let at = value.indexOf(form); at >= 0; at = value.indexOf(form, at + 1)) {
        if (run && at < run[1]) run[1] = at + form.length
        else {
          if (run) found.push(run)
          run = [at, at + form.length]
        }
      }
      if (run) found.push(run)
    }
    found.sort((x, y) => x[0] - y[0] || y[1] - x[1])
    const merged: Array<[number, number]> = []
    for (const [start, end] of found) {
      const last = merged[merged.length - 1]
      if (last && start < last[1]) last[1] = Math.max(last[1], end)
      else merged.push([start, end])
    }
    return merged
  }

  private static replaceSpans(value: string, spans: Array<[number, number]>, mask: string): string {
    let out = ""
    let from = 0
    for (const [start, end] of spans) {
      out += value.slice(from, start) + mask
      from = end
    }
    return out + value.slice(from)
  }

  /** The block mask, or a refusal if every candidate character is used by a known value (never silently unsafe). */
  private blockMask(): string {
    this.all()
    if (this.block === null) throw new RedactionConflict()
    return this.block
  }

  /**
   * The projection of free text. Known values become the placeholder, unless the result (the placeholder with the
   * text around it) would itself contain a known value: then the whole text is masked with a run of a character no
   * known value contains, so a mask can never be, or complete, a protected value.
   */
  text(value: string): string {
    if (!value) return value
    const spans = this.spans(value)
    if (!spans.length) return value
    const out = Redactor.replaceSpans(value, spans, PLACEHOLDER)
    return this.holds(out) ? Redactor.replaceSpans(value, spans, this.blockMask()) : out
  }

  /**
   * The projection of a field that has a hard bound it must keep (a record the runtime has to read back). The ordinary projection
   * when it fits, so the usual style is kept whenever it can be. Otherwise the SAME exact spans of known values are replaced by
   * the collision safe block (3 characters, and a span is at least 8, so the result is never longer than the text that was
   * admitted). Nothing else changes: unprotected text, literal placeholders, controls and Unicode are kept as they are, and nothing
   * is ever cut. Text with no known value is returned as it is, even over `max`: a field that was never admissible is the caller's
   * to refuse. If every block character is used by a known value this raises the same conflict `text` would, never an unsafe mask.
   */
  textWithin(value: string, max: number): string {
    const ordinary = this.text(value)
    if (ordinary.length <= max) return ordinary
    const spans = this.spans(value)
    return spans.length ? Redactor.replaceSpans(value, spans, this.blockMask()) : ordinary
  }

  /**
   * The projection of the next piece of a stream whose earlier output (the last of it, `before`) has already left.
   * The piece is projected as text; then, if `before` and the piece together contain a known value (a rotated-in
   * value, or a placeholder that completes one), the part of the piece inside that value is masked with the safe
   * block, so the whole stream never spells a known value.
   */
  continuation(piece: string, before: string): string {
    const out = this.text(piece)
    if (!out || !before) return out
    const joined = before + out
    if (!this.holds(joined)) return out
    const spans = this.spans(joined).filter(([, end]) => end > before.length)
    const clipped: Array<[number, number]> = spans.map(([start, end]) => [Math.max(start, before.length), end])
    return Redactor.replaceSpans(
      joined.slice(before.length),
      clipped.map(([a, b]) => [a - before.length, b - before.length]),
      this.blockMask(),
    )
  }

  /** Whether projecting would change this text, i.e. it holds a known value. */
  holds(value: string): boolean {
    return !!value && this.all().some((form) => value.includes(form))
  }

  /**
   * The projection of JSON-like data. Free text is projected. A known value inside a key, or inside a field that
   * is an identifier or a protocol or policy word, is a conflict, never a rewrite. Anything deeper than `depth`
   * is a conflict too.
   */
  deep<T>(value: T, key = "", depth = 0, free = false): T {
    if (!this.active) return value
    if (typeof value === "string") {
      // An identifier or a protocol or policy word is never rewritten. A value in use inside one is a conflict.
      if (!free && structuralKey(key)) {
        if (this.collides(value)) throw new RedactionConflict()
        return value
      }
      return this.text(value) as unknown as T
    }
    if (value === null || typeof value !== "object") return value
    if (depth > 24) throw new RedactionConflict()
    if (Array.isArray(value)) return value.map((item) => this.deep(item, key, depth + 1, free)) as unknown as T
    const out: Record<string, unknown> = {}
    for (const [name, item] of Object.entries(value as Record<string, unknown>)) {
      if (this.collides(name)) throw new RedactionConflict()
      // Defined as an own property, never assigned: a key such as __proto__ must not change the prototype or vanish.
      Object.defineProperty(out, name, {
        value: this.deep(item, name, depth + 1, free),
        enumerable: true,
        writable: true,
        configurable: true,
      })
    }
    return out as T
  }

  /**
   * The projection of data whose VALUES are all free content (a tool's arguments: the names are the tool's
   * parameters, their values are whatever the model sent). Keys are still never rewritten or merged.
   */
  content<T>(value: T): T {
    return this.deep(value, "", 0, true)
  }

  /** Whether JSON-like data holds a known value anywhere, without building a projection. */
  deepHolds(value: unknown, depth = 0): boolean {
    if (!this.active) return false
    if (typeof value === "string") return this.holds(value)
    if (value === null || typeof value !== "object") return false
    if (depth > 24) return true
    if (Array.isArray(value)) return value.some((item) => this.deepHolds(item, depth + 1))
    return Object.entries(value as Record<string, unknown>).some(
      ([key, item]) => this.holds(key) || this.deepHolds(item, depth + 1),
    )
  }

  /** A projection for text that arrives in fragments. */
  stream(): StreamRedactor {
    return new StreamRedactor(
      this,
      () => this.reach,
      (text) => this.startsAnyForm(text),
    )
  }

  /** Whether `tail` could still be the beginning of a known value. */
  private startsAnyForm(tail: string): boolean {
    return this.all().some((form) => form.length > tail.length && form.startsWith(tail))
  }
}

/**
 * Fragments of text are projected as they arrive. Only a tail that could still grow into a known value is held
 * back (never more than the longest value minus one), and it is released the moment it cannot, or at the end.
 * A stream that ends without a clean final event never releases that tail: it is dropped, not guessed at.
 */
/** A separate copy of a short piece of a long string, so the long string can be released. */
const own = (piece: string): string => Buffer.from(piece, "utf16le").toString("utf16le")

/**
 * How much of what a stream has already emitted is kept to check later pieces against: the longest form a stored value
 * can take. A value may be 16 KiB, and its URI form is up to nine characters per character (a three-byte character),
 * its JSON form up to six. Kept as a rolling window, never the whole stream.
 */
export const STREAM_HISTORY = 16 * 1024 * 9

export class StreamRedactor {
  private pending = ""
  /**
   * The end of what has already been emitted, kept as raw UTF-16 code units in one fixed-size ring (never more than
   * STREAM_HISTORY of them, grown only as needed). Holding code units rather than strings means no earlier fragment,
   * and no parent of a sliced string, is kept alive by the history. A rotated-in value longer than the window, after
   * more than the window has been emitted, cannot be guarded and is a conflict (withheld), never a guess.
   */
  private ring = new Uint16Array(0)
  private start = 0
  private count = 0
  private truncated = false

  constructor(
    private readonly redactor: Redactor,
    private readonly reach: () => number,
    private readonly couldGrow: (tail: string) => boolean,
  ) {}

  /** How many code units and bytes of history are actually stored (for tests and diagnostics). */
  get retained(): { units: number; bytes: number } {
    return { units: this.count, bytes: this.ring.byteLength }
  }

  private grow(capacity: number): void {
    if (this.ring.length >= capacity) return
    const next = new Uint16Array(Math.min(STREAM_HISTORY, Math.max(capacity, this.ring.length * 2, 256)))
    for (let i = 0; i < this.count; i++) next[i] = this.ring[(this.start + i) % this.ring.length]!
    this.ring = next
    this.start = 0
  }

  /** The last `count` characters emitted, rebuilt from the ring. */
  private tail(count: number): string {
    const take = Math.min(count, this.count)
    if (take <= 0) return ""
    let out = ""
    for (let from = this.count - take; from < this.count; from += 8192) {
      const units: number[] = []
      for (let i = from; i < Math.min(this.count, from + 8192); i++)
        units.push(this.ring[(this.start + i) % this.ring.length]!)
      out += String.fromCharCode(...units)
    }
    return out
  }

  private remember(out: string): void {
    const n = out.length
    if (!n) return
    if (n >= STREAM_HISTORY) {
      this.grow(STREAM_HISTORY)
      this.start = 0
      this.count = STREAM_HISTORY
      for (let i = 0; i < STREAM_HISTORY; i++) this.ring[i] = out.charCodeAt(n - STREAM_HISTORY + i)
      this.truncated = true
      return
    }
    this.grow(Math.min(STREAM_HISTORY, this.count + n))
    const capacity = this.ring.length
    for (let i = 0; i < n; i++) this.ring[(this.start + this.count + i) % capacity] = out.charCodeAt(i)
    const total = this.count + n
    if (total > capacity) {
      this.start = (this.start + (total - capacity)) % capacity
      this.count = capacity
      this.truncated = true
    } else this.count = total
  }

  /** Check a piece against the end of what already left (only as far back as the longest known value reaches). */
  private settle(piece: string): string {
    const need = Math.max(0, this.reach() - 1)
    if (need > this.count && this.truncated) throw new RedactionConflict()
    const out = this.redactor.continuation(piece, this.tail(need))
    this.remember(out)
    return out
  }

  push(fragment: string): string {
    if (!this.redactor.active) {
      const out = this.pending + fragment
      this.pending = ""
      return this.settle(out)
    }
    const joined = this.pending + fragment
    const projected = this.redactor.text(joined)
    // Hold the longest suffix that is still a proper beginning of a known value.
    let hold = 0
    for (let length = Math.min(this.reach() - 1, projected.length); length > 0; length--) {
      const tail = projected.slice(-length)
      // The tail must be unaltered raw text, or the held part and the projected part would not line up.
      if (joined.endsWith(tail) && this.couldGrow(tail)) {
        hold = length
        break
      }
    }
    // The held part is raw text that has not matched yet; the part before it is final.
    // The held tail is copied out, so it never keeps the whole fragment it was cut from alive.
    this.pending = hold ? own(joined.slice(joined.length - hold)) : ""
    return this.settle(hold ? projected.slice(0, projected.length - hold) : projected)
  }

  /** The end of the stream: whatever is still held cannot become a known value any more. */
  flush(): string {
    const rest = this.redactor.text(this.pending)
    this.pending = ""
    return this.settle(rest)
  }
}
