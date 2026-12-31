/** Claude Desktop MCPB layout. User approval, installation and model checks happen in Desktop. */
import { existsSync, lstatSync, readdirSync } from "node:fs"
import { createHash } from "node:crypto"
import { createPrivateFile } from "../../core/atomic-file.js"
import { FALLBACK_VERSION } from "../../version-constants.js"
import { desktopArchive } from "./archive.js"
import { basename, dirname, join, parse, relative, resolve } from "node:path"
import { readAdapterResource } from "../../cli/adapter-resources.js"
import { applyProjectChanges, prepareOwnedFiles, projectFile, readProjectFile } from "../../integrations/owned-files.js"

export const DESKTOP_BUNDLE_DIR = "opencomms-claude-desktop"
const serverEntry = "server/main.mjs"
const manifestFile = "manifest.json"
const args = ["${__dirname}/server/main.mjs", "${user_config.project_dir}", "--host", "claude-desktop"]

export interface DesktopPackageResult {
  ok: boolean
  bundleDir: string | null
  manifestValid: boolean
  warnings: string[]
  capabilities: Record<string, string>
  changedFiles: string[]
}

export const DESKTOP_CAPABILITIES: Record<string, string> = {
  installation: "PARTIAL (local layout and unsigned archive, install manually in Claude Desktop)",
  delivery: "PULL ONLY (tool calls, no push into conversations)",
  sessionIdentity: "UNSUPPORTED",
  existingConversationPush: "UNSUPPORTED",
  roleInjection: "UNSUPPORTED",
  lifecycle: "UNSUPPORTED",
  memberIdentity: "PARTIAL (one explicit OpenComms member per extension instance)",
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

/** Validate the OpenComms-specific entrypoint and privileges in addition to essential MCPB 0.3 fields. */
function parseManifest(content: string) {
  let manifest: unknown
  try {
    manifest = JSON.parse(content)
  } catch {
    throw new Error("Invalid MCPB manifest JSON.")
  }
  if (
    !isRecord(manifest) ||
    manifest.manifest_version !== "0.3" ||
    manifest.name !== "opencomms" ||
    typeof manifest.description !== "string" ||
    !manifest.description.trim() ||
    typeof manifest.version !== "string" ||
    !/^\d+\.\d+\.\d+(?:[-+][\w.+-]+)?$/.test(manifest.version) ||
    !isRecord(manifest.author) ||
    typeof manifest.author.name !== "string" ||
    !manifest.author.name.trim()
  ) {
    throw new Error("Invalid OpenComms MCPB manifest metadata.")
  }
  const server = manifest.server
  if (
    !isRecord(server) ||
    server.type !== "node" ||
    server.entry_point !== serverEntry ||
    !isRecord(server.mcp_config)
  ) {
    throw new Error("Invalid MCPB server entry point.")
  }
  const config = server.mcp_config
  if (
    config.command !== "node" ||
    JSON.stringify(config.args) !== JSON.stringify(args) ||
    Object.keys(config).some((key) => !["command", "args", "env"].includes(key))
  ) {
    throw new Error("Unexpected OpenComms Desktop command, arguments or launch options.")
  }
  const env = config.env
  if (
    !isRecord(env) ||
    env.OPENCOMMS_MEMBER_ID !== "${user_config.member_id}" ||
    (env.OPENCOMMS_MEMBER_ROLE !== undefined && env.OPENCOMMS_MEMBER_ROLE !== "${user_config.member_role}") ||
    (env.OPENCOMMS_NO_SPAWN !== undefined && env.OPENCOMMS_NO_SPAWN !== "1") ||
    Object.keys(env).some(
      (key) => !["OPENCOMMS_MEMBER_ID", "OPENCOMMS_MEMBER_ROLE", "OPENCOMMS_NO_SPAWN"].includes(key),
    )
  ) {
    throw new Error("Unexpected OpenComms Desktop environment or member pin.")
  }
  const settings = manifest.user_config
  if (
    !isRecord(settings) ||
    !isRecord(settings.member_id) ||
    settings.member_id.type !== "string" ||
    settings.member_id.required !== true ||
    !isRecord(settings.project_dir) ||
    settings.project_dir.type !== "directory" ||
    settings.project_dir.required !== true
  ) {
    throw new Error("Desktop requires an explicit project directory and member ID.")
  }
  return { manifest, env }
}

export function validateDesktopManifest(manifestPath: string): { ok: true } | { ok: false; reason: string } {
  try {
    const raw = readProjectFile(dirname(manifestPath), basename(manifestPath))
    if (raw === null) throw new Error("Manifest not found.")
    parseManifest(raw)
    return { ok: true }
  } catch (error) {
    return { ok: false, reason: (error as Error).message }
  }
}

export function readDesktopManifest() {
  const source = readAdapterResource("claude-desktop-manifest")
  return { source, ...parseManifest(source) }
}

function resources(): Record<string, string> {
  const { source, manifest, env } = readDesktopManifest()
  const server = readAdapterResource("opencomms-mcp")
  // Older build trees may lack this default. A Desktop tool call must never launch another host.
  const patched = env.OPENCOMMS_NO_SPAWN !== "1"
  env.OPENCOMMS_NO_SPAWN = "1"
  return { [manifestFile]: patched ? JSON.stringify(manifest, null, 2) + "\n" : source, [serverEntry]: server }
}

function checkBundleContents(projectDir: string, folder: string) {
  for (const [file, allowed] of [
    [manifestFile, [manifestFile, "server"]],
    [serverEntry, ["main.mjs"]],
  ] as const) {
    const directory = dirname(projectFile(projectDir, `${folder}/${file}`))
    if (
      existsSync(directory) &&
      readdirSync(directory).some((name) => !(allowed as readonly string[]).includes(name))
    ) {
      throw new Error(
        "The bundle contains additional files. Use a clean output directory to avoid packaging private data.",
      )
    }
  }
}

export function prepareDesktopBundle(projectDir: string, action: "detect" | "install" | "uninstall" = "install") {
  let source = action === "detect" ? undefined : resources()
  const mapped = [manifestFile, serverEntry].map(
    (path) => [DESKTOP_BUNDLE_DIR + "/" + path, () => (source ??= resources())[path]!] as const,
  )
  const plan = prepareOwnedFiles(projectDir, "claude-desktop", Object.fromEntries(mapped))
  if (action === "install" || (action === "detect" && plan.missing.length < mapped.length)) {
    checkBundleContents(projectDir, DESKTOP_BUNDLE_DIR)
  }
  return plan
}

/** Bind the operator-reviewed files to this exact build. Construct the
 * archive only from the two matched resources, never a directory traversal.
 * Neither a later file change nor an extra file can enter the output. */
export function packDesktopBundle(projectDir: string) {
  const version = FALLBACK_VERSION
  const file = "opencomms-desktop-" + version + ".mcpb"
  const fail = (message: string) => ({ ok: false as const, message })
  let source: Record<string, string>
  try {
    source = resources()
  } catch {
    return fail(
      "The packaged Claude Desktop files could not be verified. Rebuild or reinstall OpenComms before packing.",
    )
  }
  let bytes: Buffer
  try {
    const manifest = source[manifestFile]!
    const server = source[serverEntry]!
    if (parseManifest(manifest).manifest.version !== version)
      return fail("Desktop resource version mismatch. Inspect this OpenComms installation before packing.")
    checkBundleContents(projectDir, DESKTOP_BUNDLE_DIR)
    for (const name of [manifestFile, serverEntry]) {
      const saved = readProjectFile(projectDir, DESKTOP_BUNDLE_DIR + "/" + name)
      if (saved === null)
        return fail("Prepare the project files with opencomms install claude-desktop, then review them before packing.")
      if (saved !== source[name])
        return fail(
          "Preserve the changed Desktop files and inspect their version with opencomms doctor before packing.",
        )
    }
    bytes = desktopArchive(manifest, server)
  } catch {
    return fail(
      "Inspect the project and Desktop layout. Use only the original manifest and server files from this OpenComms build.",
    )
  }
  const sha256 = createHash("sha256").update(bytes).digest("hex")
  const occupied = () => fail(file + " already exists. Inspect and preserve it before packing another copy.")
  try {
    if (!createPrivateFile(projectFile(projectDir, file), bytes)) return occupied()
  } catch {
    // During exclusive publication the other writer may still have two
    // links. Keep projectFile's refusal and only refine this diagnostic.
    try {
      if (lstatSync(join(projectDir, file), { throwIfNoEntry: false })) return occupied()
    } catch {
      // Access to the destination could not be confirmed.
    }
    return fail(
      "Could not safely create the Desktop archive. Inspect the project and target file before retrying on a filesystem supporting hard links.",
    )
  }
  return {
    ok: true as const,
    message: "Created an unsigned local extension. Review it before manual installation in Claude Desktop.",
    file,
    version,
    bytes: bytes.length,
    sha256,
    signed: false as const,
  }
}

/** An explicit standalone export is independent of the project and must never acquire sidecar files. */
function exportBundle(directory: string) {
  const root = parse(directory).root
  const folder = relative(root, directory)
  checkBundleContents(root, folder)
  const changes = Object.entries(resources()).map(([file, after]) => {
    const path = `${folder}/${file}`
    const before = readProjectFile(root, path)
    if (before !== null && before !== after)
      throw new Error(`Preserved existing ${file}. Select a clean output directory.`)
    return { path, before, after }
  })
  return applyProjectChanges(root, changes).map((path) => relative(directory, join(root, path)).replace(/\\/g, "/"))
}

export function buildDesktopBundle(opts: { projectDir: string; outDir?: string }): DesktopPackageResult {
  const bundleDir = resolve(opts.outDir ?? join(opts.projectDir, DESKTOP_BUNDLE_DIR))
  try {
    const changedFiles =
      opts.outDir === undefined ? prepareDesktopBundle(opts.projectDir).install() : exportBundle(bundleDir)
    return {
      ok: true,
      bundleDir,
      changedFiles,
      manifestValid: true,
      warnings: [
        "Bundle layout verified. Review the project files before running opencomms pack claude-desktop or using a trusted MCPB packer.",
        "Install the extension in Claude Desktop, choose a project and a unique member ID, then verify a pull.",
      ],
      capabilities: DESKTOP_CAPABILITIES,
    }
  } catch (error) {
    return {
      ok: false,
      bundleDir: null,
      manifestValid: false,
      warnings: [(error as Error).message],
      capabilities: DESKTOP_CAPABILITIES,
      changedFiles: [],
    }
  }
}
