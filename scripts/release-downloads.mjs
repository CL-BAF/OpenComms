#!/usr/bin/env node
/** Exact inventory for a reviewed GitHub Release. No GitHub access or publication here. */
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs"
import { join, posix } from "node:path"
import { fileURLToPath } from "node:url"

function downloads(version) {
  assert.match(version, /^\d+\.\d+\.\d+$/, "Invalid release version.")
  return [
    ["OpenComms-GUI-Setup-" + version + ".exe", "Windows x64 GUI installer (.exe)"],
    ["opencomms-" + version + ".tgz", "Terminal command and SDK (.tgz)"],
    ["opencomms-linux-" + version + "-x86_64.tar.gz", "Linux x64 terminal command (.tar.gz)"],
    ["SHA256SUMS", "SHA-256 checksums"],
  ]
}

function inspect(dir, version, prepare) {
  const inventory = downloads(version)
  assert.ok(lstatSync(dir).isDirectory(), "Use an unlinked release directory.")
  const expected = prepare ? inventory.slice(0, -1) : inventory
  assert.deepEqual(readdirSync(dir).sort(), expected.map(([name]) => name).sort(), "Unexpected release inventory.")
  let checksums = ""
  return inventory.map(([name, label]) => {
    const file = join(dir, name)
    if (prepare && name === "SHA256SUMS") writeFileSync(file, checksums, { flag: "wx" })
    const stat = lstatSync(file)
    assert.ok(stat.isFile() && stat.nlink === 1 && stat.size > 0, "Invalid release file " + name)
    const bytes = readFileSync(file)
    const hash = createHash("sha256").update(bytes).digest("hex")
    if (name === "SHA256SUMS") assert.ok(bytes.equals(Buffer.from(checksums)), "Release checksums changed.")
    else checksums += hash + "  " + name + "\n"
    return { name, label, hash, size: bytes.length }
  })
}

/** GitHub CLI accepts a filename followed by # and a human-readable label. */
export function prepareDownloads(dir, version) {
  return inspect(dir, version, true).map(({ name, label }) => name + "#" + label)
}

/** Release pages have no checkout-relative base for documentation links. */
export function releaseNotes(version, commit) {
  const expected = downloads(version)
  assert.match(commit, /^[a-f0-9]{40}$/, "Expected a reviewed commit.")
  const root = fileURLToPath(new URL("../", import.meta.url))
  const notes = readFileSync(join(root, "docs/releases/v" + version + ".md"), "utf8").replaceAll("\r\n", "\n")
  for (const [file, label] of expected) {
    assert.ok(notes.includes("| " + label + " | `" + file + "` |"), "Missing download in release notes: " + file)
  }
  return documentationLinks(notes, "docs/releases", commit)
}

/** Keep bundled guides navigable offline. Source links use the exact release tag
 * in a terminal package or the reviewed commit on the release page. */
export function documentationLinks(markdown, directory, revision, included = new Set(), sources) {
  assert.match(revision, /^(?:[a-f0-9]{40}|v\d+\.\d+\.\d+)$/, "Invalid documentation revision.")
  const base = realpathSync.native(fileURLToPath(new URL("../", import.meta.url)))
  return markdown.replace(/\]\(([^)]+)\)/g, (link, target) => {
    if (/^(?:https:\/\/|#)/.test(target)) return link
    assert.match(target, /^(?!\/)[a-zA-Z0-9_./-]+(?:#[a-zA-Z0-9_-]+)?$/, "Invalid documentation link: " + target)
    const [path, fragment] = target.split("#")
    const file = posix.join(directory, path)
    const source = join(base, file)
    assert.ok(
      file !== ".." &&
        !file.startsWith("../") &&
        lstatSync(source, { throwIfNoEntry: false })?.isFile() &&
        realpathSync.native(source) === source,
      "Missing or linked documentation target: " + target,
    )
    if (included.has(file)) return link
    sources?.add(file)
    const anchor = fragment ? "#" + fragment : ""
    return "](https://github.com/CL-BAF/OpenComms/blob/" + revision + "/" + file + anchor + ")"
  })
}

/** Check the draft before retrieving each uploaded file by its numeric asset ID. */
export function verifyDraft(dir, version, commit, draft) {
  assert.match(commit, /^[a-f0-9]{40}$/, "Expected a reviewed commit.")
  assert.equal(draft.draft, true)
  assert.equal(draft.prerelease, false)
  assert.equal(draft.target_commitish, commit)
  assert.equal(draft.tag_name, "v" + version)
  assert.equal(draft.name, "OpenComms v" + version)
  assert.equal(
    draft.body?.replaceAll("\r\n", "\n").trimEnd(),
    releaseNotes(version, commit).trimEnd(),
    "Release notes changed.",
  )
  const local = inspect(dir, version, false)
  assert.ok(Array.isArray(draft.assets) && draft.assets.length === local.length, "Unexpected draft inventory.")
  const seen = new Set()
  return local.map(({ name, label, hash, size }) => {
    const asset = draft.assets.find((item) => item.name === name)
    assert.ok(asset && asset.state === "uploaded", "Missing upload " + name)
    assert.ok(Number.isSafeInteger(asset.id) && asset.id > 0 && !seen.has(asset.id), "Invalid asset ID.")
    seen.add(asset.id)
    assert.equal(asset.label, label, "Wrong release label for " + name)
    assert.equal(asset.size, size, "Size mismatch for " + name)
    if (asset.digest != null) assert.equal(asset.digest, "sha256:" + hash, "Digest mismatch for " + name)
    return hash + " " + name + " " + asset.id
  })
}

const entry = process.argv[1]
if (entry && existsSync(entry) && realpathSync.native(entry) === realpathSync.native(fileURLToPath(import.meta.url))) {
  const [mode, version, sha, ...rest] = process.argv.slice(2)
  if (mode === "prepare" && version && sha === undefined) {
    for (const spec of prepareDownloads(process.cwd(), version)) console.log(spec)
  } else if (mode === "notes" && version && sha && !rest.length) {
    process.stdout.write(releaseNotes(version, sha))
  } else if (mode === "verify" && version && sha && !rest.length) {
    const draft = JSON.parse(readFileSync(0, "utf8"))
    for (const row of verifyDraft(process.cwd(), version, sha, draft)) console.log(row)
  } else throw new Error("Expected prepare VERSION, notes VERSION SHA or verify VERSION SHA with draft JSON on stdin.")
}
