/** Read a stable, bounded UTF-8 document. Callers report only the format expected. */
import { readFileSync } from "node:fs"
import { documentRevision } from "../core/atomic-file.js"
import { parseJsonDocument } from "../core/json-document.js"

export const readCliText = (file: string) => {
  const before = documentRevision(file, 512 * 1024)
  if (!before) throw new Error()
  const result = new TextDecoder("utf-8", { fatal: true }).decode(readFileSync(file))
  if (documentRevision(file, 512 * 1024) !== before) throw new Error()
  return result
}

export function readTaskInput(file: string): unknown {
  const raw = readCliText(file)
  if (!raw.trimStart().startsWith("[")) return parseJsonDocument(raw, "task input").parsed
  // Evidence, artifact and acceptance files may be arrays. Preserve duplicate
  // key rejection within each object and refuse any trailing document.
  const wrapper = parseJsonDocument('{"items":' + raw + "}", "task array").parsed
  if (Object.keys(wrapper).length !== 1 || !Array.isArray(wrapper.items)) throw new Error("Expected a single array.")
  return wrapper.items
}
