/**
 * Exact task instructions for a worker (OC21-A41, stage S2a). Pure: nothing here reads a file, a clock or the runtime.
 *
 * A task's instructions can be larger than one message and larger than one tool result. The worker therefore gets a bounded header in
 * its dispatch and reads the instructions exactly through get_task, one page at a time. A page is a JSON object
 * { task_id, revision, digest, page, pages, cursor, chunk }. `chunk` is a slice of the canonical text of the whole authorised view,
 * cut at a code point boundary, and the chunks joined in order are that text. Every page is at most 64 KiB in UTF-8 bytes AND in code
 * units, so the runner never has to truncate it, and none holds a character that the runner removes from tool output (see canonical).
 * A valid task is never rejected because of its size: a larger one only has more pages.
 */
import { createHash } from "node:crypto"

/** The most one tool result may hold, in UTF-8 bytes and in UTF-16 code units. */
export const PAGE_LIMIT = 64 * 1024
/** Kept back from a page for everything around its chunk: the identifiers, the digest, the page numbers and the cursor. */
const ENVELOPE = 1_536
/** The most one chunk may cost, counted as the UTF-8 bytes of the chunk as it is written inside a JSON string. */
export const CHUNK_BYTES = PAGE_LIMIT - ENVELOPE

export const sha256 = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex")

/**
 * JSON text in which nothing a model reads can be altered by the runner. The runner removes U+007F to U+009F (and every other control
 * character except tab, line feed and carriage return) from tool output, and JSON.stringify leaves U+007F to U+009F as they are, so
 * they are written as escape sequences here. Every control character below U+0020 is already an escape sequence, and a lone
 * surrogate is written as one too, so the text is plain, well formed and exact.
 */
export function canonical(value: unknown): string {
  return JSON.stringify(value).replace(
    /[\u007f-\u009f]/g,
    (character) => "\\u" + character.charCodeAt(0).toString(16).padStart(4, "0"),
  )
}

/** The bytes a code point costs inside a JSON string. */
function cost(codePoint: number): number {
  if (codePoint === 0x22 || codePoint === 0x5c) return 2
  if (codePoint < 0x20 || (codePoint >= 0x7f && codePoint <= 0x9f)) return 6
  if (codePoint < 0x80) return 1
  if (codePoint < 0x800) return 2
  if (codePoint < 0x10000) return 3
  return 4
}

/** Cuts text into chunks that each fit CHUNK_BYTES, only between code points. Always at least one chunk, and always progress. */
export function cut(text: string): string[] {
  const chunks: string[] = []
  let start = 0
  let used = 0
  let at = 0
  while (at < text.length) {
    const codePoint = text.codePointAt(at)!
    const width = codePoint > 0xffff ? 2 : 1
    const bytes = cost(codePoint)
    if (used + bytes > CHUNK_BYTES && at > start) {
      chunks.push(text.slice(start, at))
      start = at
      used = 0
    }
    used += bytes
    at += width
  }
  chunks.push(text.slice(start))
  return chunks
}

/** What a cursor is bound to: the actor it was issued to, the task, the revision, the view it was cut from, and the next page. */
export interface Cursor {
  a: string
  t: string
  r: number
  d: string
  p: number
}

export const encodeCursor = (cursor: Cursor): string =>
  Buffer.from(JSON.stringify(cursor), "utf8").toString("base64url")

/** The cursor in `text`, or null for anything that is not exactly one: another shape, extra keys, a wrong type or an odd size. */
export function decodeCursor(text: string): Cursor | null {
  if (!/^[A-Za-z0-9_-]{1,1024}$/.test(text)) return null
  try {
    const parsed = JSON.parse(Buffer.from(text, "base64url").toString("utf8")) as Record<string, unknown>
    const keys = Object.keys(parsed).sort().join(",")
    if (keys !== "a,d,p,r,t") return null
    const { a, d, p, r, t } = parsed
    if (typeof a !== "string" || typeof t !== "string" || typeof d !== "string" || !/^[0-9a-f]{64}$/.test(d))
      return null
    if (!Number.isSafeInteger(p) || !Number.isSafeInteger(r) || (p as number) < 1 || (r as number) < 1) return null
    return { a, t, d, p: p as number, r: r as number }
  } catch {
    return null
  }
}

export interface Page {
  task_id: string
  revision: number
  digest: string
  page: number
  pages: number
  cursor: string | null
  chunk: string
}

/** One page as the text a tool returns. Throws only if the page could not fit, which the sizes above rule out. */
export function render(page: Page): string {
  const text = canonical(page)
  if (Buffer.byteLength(text, "utf8") > PAGE_LIMIT || text.length > PAGE_LIMIT)
    throw new Error("A task page exceeded the tool output limit.")
  return text
}

/** The revision of a task's instructions: a task saved without one, or with anything but a positive whole number, is revision 1. */
export const revisionOf = (task: { revision?: unknown }): number =>
  typeof task.revision === "number" && Number.isSafeInteger(task.revision) && task.revision >= 1 ? task.revision : 1

/** The digest of the instructions alone: what the dispatch header names, so that a worker can check what it read. */
export function instructionsDigest(task: {
  revision?: number
  title: string
  description: string
  criteria: string[]
  priority: string
}): string {
  return sha256(
    canonical({
      revision: revisionOf(task),
      title: task.title,
      description: task.description,
      criteria: task.criteria,
      priority: task.priority,
    }),
  )
}

/**
 * The dispatch for a task whose instructions do not fit one message: a bounded header that carries what the worker must never miss
 * (the task, the revision, a digest, how many criteria there are, the FINAL criterion and how to report) and how to read the rest.
 */
export function dispatchHeader(
  task: { id: string; title: string; description: string; criteria: string[]; revision?: number },
  digest: string,
  note: string,
): string {
  const revision = revisionOf(task)
  const total = task.title.length + task.description.length + task.criteria.reduce((sum, c) => sum + c.length, 0)
  // Text that came from a person is written as a JSON string literal: nothing in it is a control character the runner removes or a
  // data marker it rewrites, so the worker decodes exactly what was written. The complete view is always in get_task.
  // A long note is quoted only in part, cut between code points, and the notice says so: the whole note is in the view.
  const preview = shortened(note)
  return [
    `Task ${task.id}: ${literal(task.title)}`,
    `Revision ${revision}. Instructions digest ${digest.slice(0, 16)}.`,
    "",
    `The instructions are ${total} characters with ${task.criteria.length} completion criteria. They cannot be delivered in this message exactly as written (too long, or they contain characters that would be changed on the way), so text from the task is quoted below as JSON string literals.`,
    `Read the exact, complete instructions with get_task (task_id ${task.id}, revision ${revision}) and keep reading with the cursor it returns until it returns none.`,
    task.criteria.length ? `\nFinal completion criterion: ${literal(task.criteria[task.criteria.length - 1]!)}` : "",
    note ? `\nNote: ${literal(preview.text)}` : "",
    preview.cut
      ? `The note above is shortened (${note.length} characters in all). Its whole text is assignment.note in the get_task view.`
      : "",
    `\nReport with report_task (task_id ${task.id}).`,
  ].join("\n")
}

/** The most of a note a header quotes. */
const NOTE_SHOWN = 500

/** The first NOTE_SHOWN units of a note, never ending inside a surrogate pair. */
function shortened(note: string): { text: string; cut: boolean } {
  if (note.length <= NOTE_SHOWN) return { text: note, cut: false }
  let end = NOTE_SHOWN
  const last = note.charCodeAt(end - 1)
  if (last >= 0xd800 && last <= 0xdbff) end--
  return { text: note.slice(0, end), cut: true }
}

/** `text` as a JSON string literal that the runner's wrapper leaves exactly as written: no raw control, and no `<` for a marker. */
export const literal = (text: string): string => canonical(text).replace(/</g, "\\u003c")
