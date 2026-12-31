/** One registration path for source, npm and standalone OpenCode V1 installations. */
import { readFileSync } from "node:fs"
import { getAsset, isSea } from "node:sea"
import { pluginBundlePath } from "./paths.js"
import { verifyAdapterContents } from "./adapter-resources.js"
import {
  parseJsonDocument,
  prepareOwnedFiles,
  projectFile,
  readProjectFile,
  type ProjectFileChange,
} from "../integrations/owned-files.js"

export interface OpencodeInstallOutcome {
  ok: boolean
  lines: string[]
  pluginRelPath: string
  configPath?: string
  wrotePlugin: boolean
  pluginRegistered: boolean
  preExistingForeignPlugin: boolean
  changedFiles: string[]
}

export const PLUGIN_BUNDLE_PLACEHOLDER = "opencode-plugin-bundle"
export const OPENCODE_PLUGIN_REL = ".opencode/plugins/plugin.js"
const pluginEntry = JSON.stringify(OPENCODE_PLUGIN_REL)
const defaultConfig = JSON.stringify({ plugin: [OPENCODE_PLUGIN_REL] }, null, 2) + "\n"

interface BundleOptions {
  sea: boolean
  execPath: string
  anchorDir: string | null
}

export function readPluginBundle(opts: BundleOptions): string | null {
  if (opts.sea) {
    try {
      return getAsset(PLUGIN_BUNDLE_PLACEHOLDER, "utf8")
    } catch {
      return null
    }
  }
  if (!opts.anchorDir) return null
  const found = pluginBundlePath(opts)
  if (!found.path || found.basis !== "repo") return null
  try {
    return readFileSync(found.path, "utf8")
  } catch {
    return null
  }
}

export function pluginBundleOptions(): BundleOptions {
  const sea = isSea()
  return { sea, execPath: process.execPath, anchorDir: sea ? null : (import.meta.dirname ?? null) }
}

export { stripJsoncComments } from "../integrations/owned-files.js"

function parseConfig(raw: string, file: string) {
  const { parsed, tokens } = parseJsonDocument(raw, file, file.endsWith(".jsonc"))
  if (Object.hasOwn(parsed, "plugins")) {
    throw new Error(`${file} uses OpenCode V2 plugins. This build targets the V1 plugin API.`)
  }
  const keys = tokens.flatMap((token, index) =>
    token.depth === 1 && tokens[index + 1]?.text === ":" && JSON.parse(token.text) === "plugin" ? [index] : [],
  )
  const field = (parsed as Record<string, unknown>).plugin
  const entries = field === undefined ? [] : typeof field === "string" ? [field] : field
  if (
    !Array.isArray(entries) ||
    !entries.every((entry) =>
      typeof entry === "string"
        ? entry.trim().length > 0
        : Array.isArray(entry) &&
          entry.length === 2 &&
          typeof entry[0] === "string" &&
          entry[0].trim().length > 0 &&
          entry[1] &&
          typeof entry[1] === "object" &&
          !Array.isArray(entry[1]),
    )
  ) {
    throw new Error(`Invalid plugin setting in ${file}. Expected a plugin path or list of plugin entries.`)
  }
  const count = entries.length
  const registered = entries.filter((entry) => (Array.isArray(entry) ? entry[0] : entry) === OPENCODE_PLUGIN_REL)
  if (registered.length > 1) throw new Error(`Duplicate OpenComms registrations in ${file}. Keep just one and retry.`)
  const keyIndex = keys[0]
  const value = keyIndex === undefined ? undefined : tokens[keyIndex + 2]
  const key = keyIndex === undefined ? undefined : tokens[keyIndex]

  function edit(install: boolean, originalShape?: string): string {
    if (install === (registered.length === 1)) return raw
    if (install) {
      if (!value) {
        const first = tokens[0]!.end
        const comma = Object.keys(parsed as object).length ? "," : ""
        return raw.slice(0, first) + `"plugin":[${pluginEntry}]${comma}` + raw.slice(first)
      }
      if (typeof field === "string") {
        return raw.slice(0, value.start) + `[${pluginEntry},${value.text}]` + raw.slice(value.end)
      }
      return raw.slice(0, value.end) + pluginEntry + (count ? "," : "") + raw.slice(value.end)
    }
    if (!key || !value) throw new Error(`Cannot locate the OpenComms entry in ${file}.`)
    if (Array.isArray(registered[0])) {
      throw new Error(`Custom OpenComms options in ${file}. Save and remove that tuple manually before uninstalling.`)
    }
    // Remove JSON tokens only. Whitespace and comments between them belong to the user.
    const index =
      typeof field === "string"
        ? tokens.indexOf(value)
        : tokens.findIndex(
            (token) =>
              token.start > value.start &&
              token.depth === 2 &&
              token.text.startsWith('"') &&
              JSON.parse(token.text) === OPENCODE_PLUGIN_REL,
          )
    if (index < 0) throw new Error(`Cannot locate the OpenComms registration in ${file}.`)
    // Restore a wrapped single path only while our exact wrapper is intact.
    const close =
      value.text === "["
        ? tokens.findIndex((token) => token.start > value.start && token.depth === 1 && token.text === "]")
        : -1
    const next = tokens[index + 2]
    if (
      originalShape === "string" &&
      close >= 0 &&
      count === 2 &&
      next?.text.startsWith('"') &&
      raw.slice(value.start, tokens[close]!.end) === `[${pluginEntry},${next.text}]`
    ) {
      return raw.slice(0, value.start) + next.text + raw.slice(tokens[close]!.end)
    }
    const removeProperty = close >= 0 && count === 1 && (originalShape === "missing" || originalShape === "created")
    const first = typeof field === "string" || removeProperty ? tokens.indexOf(key) : index
    const last = removeProperty ? close : index
    const start = tokens[last + 1]?.text !== "," && tokens[first - 1]?.text === "," ? first - 1 : first
    const end = tokens[last + 1]?.text === "," ? last + 1 : last
    let edited = raw
    for (const token of tokens.slice(start, end + 1).reverse()) {
      edited = edited.slice(0, token.start) + edited.slice(token.end)
    }
    return edited
  }
  return {
    registered: registered.length === 1,
    shape: field === undefined ? "missing" : typeof field === "string" ? "string" : "array",
    edit,
  }
}

export function requiredPluginBundle(opts: BundleOptions = pluginBundleOptions()): string {
  const contents = readPluginBundle(opts)
  if (!contents?.trim()) {
    throw new Error(
      opts.sea
        ? "Standalone OpenComms is missing its embedded plugin. Reinstall the executable."
        : "dist/plugin.bundled.js missing or unreadable. Run npm run build or reinstall OpenComms.",
    )
  }
  verifyAdapterContents(PLUGIN_BUNDLE_PLACEHOLDER, contents, opts)
  return contents
}

export function prepareOpencodeInstall(target: string, opts: BundleOptions = pluginBundleOptions()) {
  const json = readProjectFile(target, "opencode.json")
  const jsonc = readProjectFile(target, "opencode.jsonc")
  if (json !== null && jsonc !== null)
    throw new Error("Both opencode.json and opencode.jsonc exist. Choose a single project config first.")
  const file = jsonc === null ? "opencode.json" : "opencode.jsonc"
  const raw = json ?? jsonc
  const config = parseConfig(raw ?? "{}", file)
  const plan = prepareOwnedFiles(target, "opencode", { [OPENCODE_PLUGIN_REL]: () => requiredPluginBundle(opts) })
  // Store only the original setting's shape, never a copy of host configuration.
  const shape = raw === null ? "created" : config.registered ? (plan.variant ?? config.shape) : config.shape
  const configEdit = (install: boolean) => {
    if (config.registered === install) return []
    if (!install && shape === "created" && raw === defaultConfig) return [{ path: file, before: raw, after: null }]
    const after = raw === null ? defaultConfig : config.edit(install, shape)
    if (parseConfig(after, file).registered !== install) throw new Error(`Could not safely edit ${file}.`)
    return [{ path: file, before: raw, after }]
  }
  return {
    ...plan,
    registered: config.registered,
    configPath: projectFile(target, file),
    install: (extra: ProjectFileChange[] = []) => plan.install([...configEdit(true), ...extra], shape),
    uninstall: (extra: ProjectFileChange[] = []) => plan.uninstall([...configEdit(false), ...extra]),
  }
}

export function opencodeInstallReport(
  opts: BundleOptions & { targetProject: string },
  extra: ProjectFileChange[] = [],
): OpencodeInstallOutcome {
  const result: OpencodeInstallOutcome = {
    ok: false,
    lines: [],
    pluginRelPath: OPENCODE_PLUGIN_REL,
    wrotePlugin: false,
    pluginRegistered: false,
    preExistingForeignPlugin: false,
    changedFiles: [],
  }
  try {
    const plan = prepareOpencodeInstall(opts.targetProject, opts)
    result.configPath = plan.configPath
    result.pluginRegistered = plan.registered
    result.preExistingForeignPlugin = plan.modified.length > 0
    result.changedFiles = plan.install(extra)
    result.wrotePlugin = result.changedFiles.includes(OPENCODE_PLUGIN_REL)
    result.pluginRegistered = true
    result.ok = true
    result.lines = [
      result.wrotePlugin ? `Wrote ${OPENCODE_PLUGIN_REL}.` : "OpenComms plugin already current.",
      `Registered for OpenCode V1 in ${plan.configPath}. Verify it in a trusted OpenCode session.`,
    ]
  } catch (error) {
    result.lines = [(error as Error).message]
  }
  return result
}
