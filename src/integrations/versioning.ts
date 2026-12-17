import { join, resolve } from "node:path"
import { createHash } from "node:crypto"
import { safeKey } from "../core/identity.js"
import { applyProjectChanges, readProjectFile, type ProjectFileChange } from "./owned-files.js"

export const CURRENT_INTEGRATION_SCHEMA_VERSION = 1

export const INTEGRATION_STATE_DIR = ".opencomms"
export const INTEGRATION_FILE_NAME = "integration.json"

export interface IntegrationMarker {
  version: string
  installed_at: number
  updated_at: number
  host_meta?: Record<string, unknown>
}

export interface IntegrationFile {
  schema_version: 1
  integrations: Record<string, IntegrationMarker>
}

export function integrationFilePath(projectDir: string): string {
  return join(resolve(projectDir), INTEGRATION_STATE_DIR, INTEGRATION_FILE_NAME)
}

export function emptyIntegrationFile(): IntegrationFile {
  return { schema_version: CURRENT_INTEGRATION_SCHEMA_VERSION, integrations: {} }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function isValidMarker(value: unknown): value is IntegrationMarker {
  if (!isRecord(value)) return false
  if (typeof value["version"] !== "string" || !value["version"]) return false
  if (typeof value["installed_at"] !== "number" || typeof value["updated_at"] !== "number") return false
  if (value["host_meta"] !== undefined && !isRecord(value["host_meta"])) return false
  return true
}

const markerPath = INTEGRATION_STATE_DIR + "/" + INTEGRATION_FILE_NAME
type MarkerOptions = { version: string; host_meta?: Record<string, unknown>; now?: number }

function parseMarkers(raw: string | null, forWrite = false): IntegrationFile | null {
  if (raw === null) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return null
  }
  if (!isRecord(parsed)) return null
  if (parsed.schema_version !== CURRENT_INTEGRATION_SCHEMA_VERSION) {
    if (forWrite && parsed.schema_version !== undefined)
      throw new Error(
        "Unknown integration.json schema. Use the matching OpenComms version before editing integrations.",
      )
    return null
  }
  if (!isRecord(parsed.integrations)) return null
  for (const [id, marker] of Object.entries(parsed.integrations)) {
    if (!safeKey(id) || !isValidMarker(marker)) return null
  }
  return {
    schema_version: CURRENT_INTEGRATION_SCHEMA_VERSION,
    integrations: parsed.integrations as Record<string, IntegrationMarker>,
  }
}

/** Missing, malformed and unsafe files are never evidence of an installation. */
export function readIntegrationMarkers(projectDir: string): IntegrationFile | null {
  try {
    return parseMarkers(readProjectFile(projectDir, markerPath))
  } catch {
    return null
  }
}

export const readIntegrationFile = readIntegrationMarkers

function markerChanges(projectDir: string, before: string | null, file: IntegrationFile): ProjectFileChange[] {
  const after = JSON.stringify(file, null, 2) + "\n"
  if (!parseMarkers(after)) throw new Error("Refusing to write invalid integration markers.")
  const changes: ProjectFileChange[] = []
  if (before !== null && !parseMarkers(before, true)) {
    // A repair must preserve the rejected file. Never replace a pre-existing backup with other contents.
    const hash = createHash("sha256").update(before).digest("hex")
    const path = `.opencomms/integration.rejected.${hash}.json`
    const existing = readProjectFile(projectDir, path)
    if (existing !== null && existing !== before)
      throw new Error("Conflicting integration.json recovery file. Inspect it before retrying.")
    changes.push({ path, before: existing, after: before })
  }
  return [...changes, { path: markerPath, before, after }]
}

/** A failed atomic publish must leave the previous file in place. */
export function writeIntegrationMarkers(projectDir: string, file: IntegrationFile): void {
  applyProjectChanges(projectDir, markerChanges(projectDir, readProjectFile(projectDir, markerPath), file))
}

export function getIntegrationMarker(projectDir: string, id: string): IntegrationMarker | null {
  const file = readIntegrationMarkers(projectDir)
  return file && Object.hasOwn(file.integrations, id) ? (file.integrations[id] ?? null) : null
}

/**
 * Adapter-facing alias: installed version string for one host, or null when
 * absent/malformed. Never throws (malformed marker file reads as absent so
 * callers fall back to the repair path).
 */
export function getInstalledVersion(projectDir: string, id: string): string | null {
  return getIntegrationMarker(projectDir, id)?.version ?? null
}

/**
 * Adapter-facing alias: stamp one host's marker at `version`, preserving all
 * other ids. Creates or repairs the file as needed.
 */
export function setInstalledVersion(
  projectDir: string,
  id: string,
  version: string,
  host_meta?: Record<string, unknown>,
): void {
  updateIntegrationMarker(projectDir, id, { version, ...(host_meta !== undefined ? { host_meta } : {}) })
}

/** Compose marker and artifact changes so an I/O failure can roll back both. Null options remove the marker. */
export function prepareIntegrationMarker(projectDir: string, id: string, opts: MarkerOptions | null) {
  if (!safeKey(id)) throw new Error("Invalid integration identifier.")
  const before = readProjectFile(projectDir, markerPath)
  const existing = parseMarkers(before, true)
  const previous = existing?.integrations[id]
  if (opts === null && !previous) return { file: existing, changes: [] as ProjectFileChange[] }
  const file = existing ?? emptyIntegrationFile()
  if (opts === null) delete file.integrations[id]
  else {
    const now = opts.now ?? Date.now()
    const host_meta = opts.host_meta ?? previous?.host_meta
    file.integrations[id] = {
      version: opts.version,
      installed_at: previous?.installed_at ?? now,
      updated_at: now,
      ...(host_meta !== undefined ? { host_meta } : {}),
    }
  }
  return { file, changes: markerChanges(projectDir, before, file) }
}

export function updateIntegrationMarker(projectDir: string, id: string, opts: MarkerOptions): IntegrationFile {
  const plan = prepareIntegrationMarker(projectDir, id, opts)
  applyProjectChanges(projectDir, plan.changes)
  return plan.file!
}

export function removeIntegrationMarker(projectDir: string, id: string): IntegrationFile | null {
  const plan = prepareIntegrationMarker(projectDir, id, null)
  applyProjectChanges(projectDir, plan.changes)
  return plan.file
}

function parseVersionParts(value: string): [number, number, number] {
  const core = value.trim().replace(/^v/, "").split("-")[0]?.split("+")[0] ?? ""
  const parts = core.split(".").map((p) => {
    const n = Number.parseInt(p, 10)
    return Number.isFinite(n) && n >= 0 ? n : 0
  })
  return [parts[0] ?? 0, parts[1] ?? 0, parts[2] ?? 0]
}

/**
 * Compare major/minor/patch, treating missing or non-numeric parts as zero.
 * Prerelease/build suffixes are ignored. Returns -1, 0 or 1.
 */
export function compareVersions(a: string, b: string): -1 | 0 | 1 {
  const [aMajor, aMinor, aPatch] = parseVersionParts(a)
  const [bMajor, bMinor, bPatch] = parseVersionParts(b)
  if (aMajor !== bMajor) return aMajor < bMajor ? -1 : 1
  if (aMinor !== bMinor) return aMinor < bMinor ? -1 : 1
  if (aPatch !== bPatch) return aPatch < bPatch ? -1 : 1
  return 0
}
