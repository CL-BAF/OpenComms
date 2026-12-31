/** Emit only the public declarations and the types they reference. Keep the plugin's existing default export. */
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { readFileSync } from "node:fs"

const entry = fileURLToPath(import.meta.url)
const root = dirname(dirname(entry))
export const entries = { "./api": "api", "./operator": "operator", "./model": "integrations/network-model" }
export const declarations = [
  ...Object.values(entries),
  "integrations/network-adapter",
  "network/contract",
  "network/model",
  "network/responses",
]
async function build() {
  const { default: ts } = await import("typescript")
  const config = ts.readConfigFile(join(root, "tsconfig.build.json"), (p) => readFileSync(p, "utf8"))
  const report = (errors) => {
    if (errors.length)
      throw new Error(
        ts.formatDiagnostics(errors, {
          getCanonicalFileName: (name) => name,
          getCurrentDirectory: () => root,
          getNewLine: () => "\n",
        }),
      )
  }
  if (config.error) report([config.error])
  const parsed = ts.parseJsonConfigFileContent(config.config, ts.sys, root)
  report(parsed.errors)
  const src = join(root, "src")
  const files = declarations.map((name) => join(src, name + ".ts"))
  const program = ts.createProgram(files, {
    ...parsed.options,
    rootDir: src,
    declaration: true,
    emitDeclarationOnly: true,
  })
  report(ts.getPreEmitDiagnostics(program))
  for (const path of files) {
    const file = program.getSourceFile(path)
    if (!file) throw new Error("Missing public API source " + path)
    const result = program.emit(file, undefined, undefined, true)
    report(result.diagnostics)
    if (result.emitSkipped) throw new Error("Failed to emit declarations for " + path)
  }
}
if (process.argv[1] && resolve(process.argv[1]) === entry) await build()
