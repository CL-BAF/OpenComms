#!/usr/bin/env node
/**
 * Bundle a TypeScript entrypoint while feeding source files to esbuild from
 * Node. This avoids a Windows/esbuild 0.28 entry-path quirk seen when the
 * workspace is under a protected Desktop parent directory.
 */
import { createRequire, isBuiltin } from "node:module"
import { build } from "esbuild"
import { fileURLToPath } from "node:url"
import { existsSync, readFileSync, writeFileSync } from "node:fs"
import { dirname, extname, isAbsolute, join, resolve } from "node:path"

const value = (name, fallback) => {
  const index = process.argv.indexOf(name)
  return index >= 0 ? (process.argv[index + 1] ?? fallback) : fallback
}
const entry = resolve(value("--entry", ""))
const outfile = resolve(value("--outfile", ""))
const format = value("--format", "esm")
if (!entry || !outfile || !existsSync(entry)) throw new Error("bundle.mjs requires an existing --entry and --outfile")

const require = createRequire(import.meta.url)
const extensions = [".ts", ".tsx", ".js", ".mjs", ".cjs"]
const resolveFile = (candidate) => {
  if (existsSync(candidate)) return candidate
  const stem = candidate.replace(/\.(?:js|mjs|cjs)$/, "")
  for (const base of [candidate, stem]) {
    for (const extension of extensions) if (existsSync(base + extension)) return base + extension
  }
  return null
}

// These artifacts are installed away from node_modules. Resolve OpenCode's
// runtime helper and Zod at build time. Keep host APIs and the SDK type-only.
const opencode = fileURLToPath(import.meta.resolve("@opencode-ai/plugin"))
const zod = fileURLToPath(import.meta.resolve("zod"))
const toml = require.resolve("toml")
// The official Anthropic SDK, and the packages it needs at run time, travel inside the artifact.
const inPackages = (file) => /[\\/]node_modules[\\/]/.test(file || "")
const packageRoot = (file) => {
  for (let dir = dirname(resolve(file)); dir !== dirname(dir); dir = dirname(dir))
    if (/[\\/]node_modules([\\/]@[^\\/]+)?$/.test(dirname(dir)))
      return existsSync(join(dir, "package.json")) ? dir : null
  return null
}
const license = readFileSync(new URL("../LICENSE", import.meta.url), "utf8").replace(/\r\n/g, "\n")
if (!license.trim() || license.includes("*/")) throw new Error("Expected a nonempty LICENSE safe for a JS comment.")
const result = await build({
  metafile: true,
  write: false,
  stdin: {
    contents: readFileSync(entry, "utf8"),
    sourcefile: entry,
    resolveDir: dirname(entry),
    loader: extname(entry) === ".ts" ? "ts" : "js",
  },
  bundle: true,
  format,
  // The copied entrypoints travel outside the package. esbuild keeps a
  // leading executable shebang ahead of the licence comment.
  banner: { js: "/*!\n" + license + (license.endsWith("\n") ? "" : "\n") + "*/" },
  // Only the standalone CLI targets CommonJS. Its assets are embedded in
  // Node SEA, so it must never infer the source checkout from the executable.
  define: format === "cjs" ? { "import.meta.dirname": "undefined" } : undefined,
  platform: "node",
  outfile,
  logLevel: "warning",
  plugins: [
    {
      name: "opencomms-source-files",
      setup(buildApi) {
        buildApi.onResolve({ filter: /.*/ }, (args) => {
          if (args.path === "toml") return { path: toml }
          if (args.path === "@opencode-ai/plugin") return { path: opencode }
          if (args.path === "zod") return { path: zod }
          const bare = !args.path.startsWith("node:") && !args.path.startsWith(".") && !isAbsolute(args.path)
          // The SEA smoke test runs from an unrelated directory. Resolve package
          // imports from the actual importer, including under protected Windows
          // parents where esbuild cannot enumerate the path to the checkout.
          if (bare && /^@anthropic-ai\/sdk(\/|$)/.test(args.path))
            return { path: fileURLToPath(import.meta.resolve(args.path)) }
          if (bare && inPackages(args.importer)) {
            if (isBuiltin(args.path)) return { path: "node:" + args.path, external: true }
            return { path: createRequire(args.importer).resolve(args.path) }
          }
          if (args.path.startsWith("node:") || bare) {
            return { path: args.path, external: true }
          }
          const base = isAbsolute(args.path) ? args.path : join(args.resolveDir, args.path)
          const found = resolveFile(resolve(base))
          return found ? { path: found } : undefined
        })
        buildApi.onLoad({ filter: /\.(ts|tsx|js|mjs|cjs)$/ }, (args) => ({
          contents: readFileSync(args.path, "utf8"),
          loader: extname(args.path) === ".ts" ? "ts" : "js",
          resolveDir: dirname(args.path),
        }))
      },
    },
  ],
})

const [generated] = result.outputFiles
for (const output of Object.values(result.metafile.outputs)) {
  for (const ref of output.imports) {
    if (ref.external && !ref.path.startsWith("node:"))
      throw new Error("Unexpected runtime dependency in copied " + entry + ": " + ref.path)
  }
}
const inputs = new Set(Object.keys(result.metafile.inputs).map((input) => resolve(input)))
const notices = []
if (inputs.has(opencode))
  notices.push("OpenCode plugin tool helper\n" + license.replace(/^Copyright .*$/m, "Copyright (c) 2025 opencode"))
if (inputs.has(zod)) notices.push("Zod\n" + readFileSync(join(dirname(zod), "LICENSE"), "utf8"))
if (inputs.has(toml)) notices.push("toml\n" + readFileSync(join(dirname(toml), "LICENSE"), "utf8"))
const noted = new Set([opencode, zod, toml].map(packageRoot))
for (const root of new Set([...inputs].filter(inPackages).map(packageRoot))) {
  if (!root || noted.has(root)) continue
  noted.add(root)
  const meta = JSON.parse(readFileSync(join(root, "package.json"), "utf8"))
  const file = ["LICENSE", "LICENSE.md", "LICENSE.txt", "LICENSE-MIT"].map((f) => join(root, f)).find(existsSync)
  if (file) notices.push(meta.name + "\n" + readFileSync(file, "utf8"))
  else if (typeof meta.license === "string" && meta.license)
    // Some packages ship no licence file; record the declared licence and author instead.
    notices.push(
      `${meta.name} ${meta.version}\nLicense: ${meta.license}\nAuthor: ${typeof meta.author === "string" ? meta.author : (meta.author?.name ?? "unknown")}\nThe package ships no licence file.`,
    )
  else throw new Error("No licence for bundled package " + meta.name)
}
writeFileSync(
  outfile,
  generated.text + notices.map((text) => "\n/*!\n" + text.replace(/\r\n/g, "\n").trim() + "\n*/\n").join(""),
)
