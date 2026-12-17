#!/usr/bin/env node
/** Format and parse the embedded assets too. Prettier skips untagged string contents. */
import { format, resolveConfig } from "prettier"
import { readdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { Script } from "node:vm"

const root = fileURLToPath(new URL("../src/gui/", import.meta.url))
const files = [
  ...readdirSync(join(root, "client"))
    .filter((name) => name.endsWith(".ts"))
    .map((name) => join("client", name)),
  "transport.ts",
  "workflows.ts",
  "team-workflows.ts",
]
const write = process.argv.includes("--write")
for (const file of files) {
  const path = join(root, file)
  const source = readFileSync(path, "utf8").replaceAll("\r\n", "\n")
  const start = source.indexOf("String.raw" + String.fromCharCode(96))
  const end = source.lastIndexOf(String.fromCharCode(96))
  if (start < 0 || end <= start) throw new Error("Missing embedded asset in " + file)
  const from = start + "String.raw".length + 1
  const raw = source.slice(from, end)
  const css = /[\\/]((theme|layout|palette)(-.+)?)\.ts$/.test(file)
  const formatted = await format(raw, {
    ...(await resolveConfig(path)),
    parser: css ? "css" : "babel",
    endOfLine: "lf",
  })
  if (formatted.includes(String.fromCharCode(96)) || formatted.includes("$" + "{"))
    throw new Error("Template interpolation in " + file)
  if (!css) new Script(formatted, { filename: file })
  const result = source.slice(0, from) + "\n" + formatted + source.slice(end)
  if (result !== source) {
    if (write) writeFileSync(path, result)
    else {
      console.error("Format embedded console asset " + file + " with npm run format:console")
      process.exitCode = 1
    }
  }
}
