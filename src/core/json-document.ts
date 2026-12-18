/** Bounded object parsing for host configuration, pin registries and local control requests.
 * Decoded object keys must be unique, including escaped spellings. */
interface Token {
  text: string
  start: number
  end: number
  depth: number
}

/** Mask comments without changing source offsets. JSON.parse still validates the entire document. */
export function stripJsoncComments(raw: string): string {
  return raw.replace(/"(?:[^"\\]|\\[\s\S])*"|\/\/[^\r\n]*|\/\*[\s\S]*?(?:\*\/|$)/g, (match) => {
    if (match.startsWith('"')) return match
    if (match.startsWith("/*") && (match.length < 4 || !match.endsWith("*/"))) {
      throw new Error("Unterminated JSONC comment.")
    }
    return match.replace(/[^\n\r]/g, " ")
  })
}

export function parseJsonDocument(raw: string, file: string, jsonc = false) {
  if (Buffer.byteLength(raw) > 4 * 1024 * 1024) throw new Error(`${file} exceeds the 4 MiB configuration edit limit.`)
  const masked = (jsonc ? stripJsoncComments(raw) : raw).replace(/^\uFEFF/, " ")
  // Strings stay opaque. Token positions allow edits to just the OpenComms entry,
  // without converting URLs, number literals, comments or nested plugin options.
  const tokens: Token[] = []
  let depth = 0
  for (const match of masked.matchAll(/"(?:[^"\\]|\\[\s\S])*"|[a-zA-Z0-9.+-]+|[^\s]/g)) {
    if (tokens.length >= 100_000) throw new Error(`${file} is too complex to edit safely.`)
    const text = match[0]
    if (text === "}" || text === "]") depth--
    tokens.push({ text, start: match.index, end: match.index + text.length, depth })
    if (text === "{" || text === "[") depth++
  }
  const trailing = jsonc
    ? tokens.filter((token, index) => {
        if (token.text !== ",") return false
        const next = tokens[index + 1]?.text
        const prev = tokens[index - 1]?.text
        return (next === "}" || next === "]") && prev !== "," && prev !== "{" && prev !== "["
      })
    : []
  let text = masked
  if (trailing.length) {
    const chunks = []
    let start = 0
    for (const token of trailing) {
      chunks.push(masked.slice(start, token.start), " ")
      start = token.end
    }
    text = chunks.join("") + masked.slice(start)
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    throw new Error(`Could not parse ${file}. Fix its syntax and retry.`)
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error(`${file} must contain an object.`)
  const keys: Set<string>[] = []
  for (const [index, token] of tokens.entries()) {
    if (token.depth > 128) throw new Error(`${file} is too nested to edit safely.`)
    if (token.text === "{") keys.push(new Set())
    else if (token.text === "}") keys.pop()
    else if (tokens[index + 1]?.text === ":") {
      const name = JSON.parse(token.text)
      const seen = keys.at(-1)!
      if (seen.has(name)) throw new Error(`Duplicate JSON keys in ${file}. Resolve them before installing.`)
      seen.add(name)
    }
  }
  return { parsed: parsed as Record<string, unknown>, tokens }
}

/** Strict JSON for host files that are reserialized. Refuse numbers that would change on write. */
export function parseProjectJson(raw: string, file: string): Record<string, unknown> {
  const { parsed, tokens } = parseJsonDocument(raw, file)
  for (const token of tokens) {
    if (/^[-0-9]/.test(token.text) && JSON.stringify(Number(token.text)) !== token.text) {
      throw new Error(`Numeric formatting in ${file} would change on write. Review those settings manually.`)
    }
  }
  return parsed
}
