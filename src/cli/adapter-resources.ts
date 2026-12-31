/** Standalone host adapters are embedded in SEA builds and shipped in npm dist. */
import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import { dirname } from "node:path"
import { isSea, getAsset } from "node:sea"
import { fileURLToPath } from "node:url"
import { resolvePackagedResource } from "./paths.js"

export type AdapterResource =
  "opencomms-mcp" | "claude-hook" | "gemini-hook" | "claude-desktop-manifest" | "opencomms-license"
export const INVALID_CHECKSUM_LIST =
  "OpenComms adapter checksums are missing or invalid. Rebuild or reinstall OpenComms."
const checksums = "opencomms-adapter-checksums"
type PackageLocation = Parameters<typeof resolvePackagedResource>[1]
const paths: Record<AdapterResource | typeof checksums, string[]> = {
  [checksums]: ["dist", "adapter-checksums.json"],
  "opencomms-license": ["LICENSE"],
  "opencomms-mcp": ["dist", "mcp", "main.js"],
  "claude-hook": ["dist", "adapters", "claude-code", "hook-cli.js"],
  "gemini-hook": ["dist", "adapters", "gemini-cli", "hook-cli.js"],
  "claude-desktop-manifest": ["dist", "adapters", "claude-desktop", "manifest.json"],
}

/** Explicit paths are test/packaging overrides; SEA never searches the caller's cwd. */
export function readAdapterResource(resource: AdapterResource, sourcePath?: string): string {
  const content = sourcePath ? readFileSync(sourcePath, "utf8") : loadResource(resource)
  if (!content.trim()) throw new Error(`Packaged ${resource} is empty. Rebuild or reinstall OpenComms.`)
  if (!sourcePath && resource !== "opencomms-license") verifyAdapterContents(resource, content)
  return content
}

/** Check the exact text being installed, including when a diagnostic ran earlier.
 * No checkout paths, file contents or JSON parser excerpts in the failure. */
export function verifyAdapterContents(
  resource: AdapterResource | "opencode-plugin-bundle",
  content: string,
  location?: PackageLocation,
) {
  let expected: unknown
  try {
    expected = JSON.parse(loadResource(checksums, location))[resource]
  } catch {
    throw new Error(INVALID_CHECKSUM_LIST)
  }
  if (typeof expected !== "string" || !/^[a-f0-9]{64}$/.test(expected)) throw new Error(INVALID_CHECKSUM_LIST)
  if (createHash("sha256").update(content).digest("hex") !== expected)
    throw new Error(`Packaged ${resource} does not match the OpenComms build. Rebuild or reinstall OpenComms.`)
}

function loadResource(resource: AdapterResource | typeof checksums, location?: PackageLocation): string {
  if (location?.sea ?? isSea()) {
    try {
      return getAsset(resource, "utf8")
    } catch {
      throw new Error(`Standalone OpenComms executable is missing the ${resource} asset; reinstall this build.`)
    }
  }
  let anchorDir: string | null = null
  try {
    anchorDir = dirname(fileURLToPath(import.meta.url))
  } catch {
    // Bundled CommonJS has no import.meta. Only SEA assets or a deliberate
    // explicit source path are valid there; cwd belongs to the target project.
  }
  const found = resolvePackagedResource(
    paths[resource],
    location ?? { sea: false, execPath: process.execPath, anchorDir },
  )
  if (!found.path || found.basis !== "repo")
    throw new Error(`Built ${resource} resource is missing; run npm run build or reinstall OpenComms.`)
  try {
    return readFileSync(found.path, "utf8")
  } catch {
    // The native error can include the installation path or a directory name.
    throw new Error(`Cannot read packaged ${resource}. Rebuild or reinstall OpenComms.`)
  }
}
