#!/usr/bin/env node
/** A private, unsigned inventory. It neither runs tests nor certifies what built a binary. */
import { execFileSync } from "node:child_process"
import { createHash, randomUUID } from "node:crypto"
import {
  closeSync,
  existsSync,
  fstatSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { hasCertificateTable } from "./build-exe.mjs"

const usage = [
  "Usage: node scripts/record-verification.mjs --out .verification/<new-name>.json --artifact <kind> [--artifact <kind> ...]",
  "Select exact files under dist-release: windows-cli, windows-installer, windows-desktop, linux-cli, linux-tar, linux-desktop, npm-package, desktop-extension.",
  "Requires a clean Git checkout of the release inputs. No signing, testing, publishing or checksum-file changes.",
].join("\n")
const inputs = [
  ".gitattributes",
  ".github/workflows",
  ".gitignore",
  ".prettierignore",
  ".prettierrc.json",
  "CHANGELOG.md",
  "LICENSE",
  "README.md",
  "package.json",
  "package-lock.json",
  "install.mjs",
  "sea-config.json",
  "tsconfig.json",
  "tsconfig.build.json",
  "tsconfig.test.json",
  "adapters",
  "assets",
  "desktop",
  "installer",
  "scripts",
  "src",
  "test",
  "docs/releases",
]
const names = (version) => ({
  "windows-cli": "opencomms.exe",
  "windows-installer": "OpenComms-Setup-" + version + ".exe",
  "windows-desktop": "OpenComms-GUI-Setup-" + version + ".exe",
  "linux-cli": "opencomms",
  "linux-tar": "opencomms-linux-" + version + "-x86_64.tar.gz",
  "linux-desktop": "OpenComms Tauri Desktop GUI_" + version + "_amd64.deb",
  "desktop-extension": "opencomms-desktop-" + version + ".mcpb",
  "npm-package": "opencomms-" + version + ".tgz",
})
class InventoryError extends Error {}
function requireCondition(ok, message) {
  if (!ok) throw new InventoryError(message)
}

function parse(args) {
  const selected = new Set()
  let output
  for (let i = 0; i < args.length; i += 2) {
    const option = args[i],
      value = args[i + 1]
    if (option === "--artifact" && Object.hasOwn(names(""), value) && !selected.has(value)) selected.add(value)
    else if (option === "--out" && value && !output) output = value.replaceAll("\\", "/")
    else throw new InventoryError(usage)
  }
  requireCondition(
    selected.size &&
      output?.startsWith(".verification/") &&
      /^\.verification\/[a-z0-9][a-z0-9_.-]{0,90}\.json$/i.test(output) &&
      !/^\.verification\/(?:con|prn|aux|nul|com[1-9]|lpt[1-9])\./i.test(output),
    usage,
  )
  return { output, selected: [...selected].sort() }
}

function readGit(root, args, input) {
  try {
    return execFileSync("git", ["--no-optional-locks", "--no-replace-objects", "-c", "core.fsmonitor=false", ...args], {
      cwd: root,
      windowsHide: true,
      stdio: "pipe",
      input,
      timeout: 30_000,
      maxBuffer: 64 * 1024 * 1024,
      env: { ...process.env, GIT_NO_LAZY_FETCH: "1", GIT_TERMINAL_PROMPT: "0" },
    })
  } catch {
    throw new InventoryError(
      "Cannot read the complete local Git snapshot. Check the checkout, Git and available objects.",
    )
  }
}

function cleanRevision(root, git) {
  const [checkout, revision] = git(root, ["rev-parse", "--show-toplevel", "HEAD"]).toString().trimEnd().split(/\r?\n/)
  requireCondition(
    /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(revision) && realpathSync.native(checkout) === root,
    "Run the tracked script in its own Git checkout.",
  )
  // A status scan may report untouched files on a read-only Windows index.
  // Compare tracked content to the captured revision and check the index too.
  const diff = ["--name-only", "--no-ext-diff", "--no-textconv", "-z", revision, "--", ...inputs]
  const changes =
    git(root, ["diff", ...diff]).length ||
    git(root, ["diff", "--cached", ...diff]).length ||
    git(root, ["ls-files", "--others", "--exclude-standard", "-z", "--", ...inputs]).length
  requireCondition(!changes, "Release inputs changed. Use a clean checkout and rebuild before recording.")
  return revision
}

// Hash committed blob bytes, never working-tree line endings, untracked files,
// ignored output trees, local configuration or logs from unrelated test runs.
function sourceSnapshot(root, git, revision) {
  const ignored = git(root, [
    "ls-files",
    "--cached",
    "--ignored",
    "--exclude-per-directory=.gitignore",
    "-z",
    "--",
    ...inputs,
  ])
  requireCondition(
    !ignored.length,
    "Release inputs contain tracked files ignored by project rules. Review before recording.",
  )
  const tree = git(root, ["ls-tree", "-rz", "--full-tree", revision, "--", ...inputs])
  const entries = new TextDecoder("utf8", { fatal: true })
    .decode(tree)
    .split("\0")
    .filter(Boolean)
    .map((line) => {
      const match = /^(100644|100755) blob ([a-f0-9]+)\t([^\x00-\x1f\\]+)$/.exec(line)
      requireCondition(match && match[2].length === revision.length, "Unexpected Git input or linked source.")
      const [, mode, oid, path] = match
      requireCondition(
        !/^(?:test\/output|desktop\/(?:dist-shell|src-tauri\/(?:target|gen)))(?:\/|$)/.test(path) &&
          !/(?:^|\/)(?:\.opencomms|\.env(?:\.[^/]*)?|node_modules|\.verification)(?:\/|$)/.test(path),
        "Unexpected generated or private path in the tracked release inputs.",
      )
      return { path, mode, oid }
    })
  const batch = git(root, ["cat-file", "--batch"], entries.map(({ oid }) => oid + "\n").join(""))
  let offset = 0,
    pkg
  const files = entries.map(({ path, mode, oid }) => {
    const end = batch.indexOf(10, offset)
    const header = end < 0 ? null : /^([a-f0-9]+) blob (\d+)$/.exec(batch.toString("ascii", offset, end))
    requireCondition(header && header[1] === oid, "Incomplete Git object inventory.")
    offset = end + 1 + Number(header[2])
    requireCondition(batch[offset] === 10, "Truncated Git object.")
    const bytes = batch.subarray(end + 1, offset)
    offset++
    // Verify the exact blob identity returned for the requested revision.
    const identity = createHash(oid.length === 40 ? "sha1" : "sha256")
      .update("blob " + bytes.length + "\0")
      .update(bytes)
      .digest("hex")
    requireCondition(identity === oid, "Git object content does not match the source revision.")
    if (path === "package.json") pkg = JSON.parse(bytes.toString("utf8"))
    return { path, mode, sha256: createHash("sha256").update(bytes).digest("hex") }
  })
  requireCondition(
    offset === batch.length && pkg?.name === "opencomms" && /^\d+\.\d+\.\d+$/.test(pkg.version),
    "Expected the public OpenComms release package.",
  )
  return {
    git_revision: revision,
    package_version: pkg.version,
    source: {
      algorithm: "SHA-256 of compact UTF-8 JSON for files in git ls-tree order, using Git blob bytes",
      sha256: createHash("sha256").update(JSON.stringify(files)).digest("hex"),
      files,
    },
  }
}

function directory(root, name) {
  const path = join(root, name)
  requireCondition(
    lstatSync(path).isDirectory() && realpathSync.native(path) === path,
    "Expected a direct local " + name + " directory.",
  )
  return path
}

function observe(root, kind, name) {
  const path = join(directory(root, "dist-release"), name)
  const file = lstatSync(path, { bigint: true, throwIfNoEntry: false })
  requireCondition(file, "Missing " + name + " in dist-release. Select the exact staged candidate.")
  const unchanged = (s) =>
    s.isFile() &&
    s.nlink === 1n &&
    // Match core/project-lock. Windows lstat can report dev=0 while fstat reports a volume ID.
    (process.platform === "win32" || s.dev === file.dev) &&
    s.ino === file.ino &&
    s.birthtimeNs === file.birthtimeNs &&
    s.size === file.size &&
    s.mtimeNs === file.mtimeNs &&
    s.ctimeNs === file.ctimeNs
  const message = "Expected a stable, nonempty, unlinked " + name + " in dist-release."
  requireCondition(unchanged(file) && file.size > 0n && realpathSync.native(path) === path, message)
  const fd = openSync(path, "r")
  try {
    requireCondition(unchanged(fstatSync(fd, { bigint: true })), message)
    const certificate = kind.startsWith("windows-") ? hasCertificateTable(path) : null
    const hash = createHash("sha256"),
      buffer = Buffer.alloc(1024 * 1024)
    let bytes = 0,
      n
    while ((n = readSync(fd, buffer)) > 0) {
      bytes += n
      requireCondition(BigInt(bytes) <= file.size, message)
      hash.update(buffer.subarray(0, n))
    }
    requireCondition(BigInt(bytes) === file.size && unchanged(lstatSync(path, { bigint: true })), message)
    return { kind, path: "dist-release/" + name, bytes, sha256: hash.digest("hex"), pe_certificate_table: certificate }
  } finally {
    closeSync(fd)
  }
}

// Publish only a fully flushed report. An existing report wins even in a race.
function writeNew(root, output, report) {
  mkdirSync(join(root, ".verification"), { recursive: true, mode: 0o700 })
  const temp = join(directory(root, ".verification"), ".inventory-" + randomUUID() + ".tmp")
  const fd = openSync(temp, "wx", 0o600)
  try {
    try {
      writeFileSync(fd, JSON.stringify(report, null, 2) + "\n", { flush: true })
    } finally {
      closeSync(fd)
    }
    try {
      linkSync(temp, join(root, output))
    } catch (error) {
      throw new InventoryError(
        error.code === "EEXIST"
          ? "Existing output preserved. Choose a new --out filename."
          : "Choose a writable .verification directory supporting hard links.",
      )
    }
  } finally {
    rmSync(temp, { force: true })
  }
}

export function recordInventory(root, args, git = readGit) {
  const { selected, output } = parse(args)
  root = realpathSync.native(root)
  const revision = cleanRevision(root, git)
  const snapshot = sourceSnapshot(root, git, revision)
  const catalog = names(snapshot.package_version)
  const artifacts = selected.map((kind) => observe(root, kind, catalog[kind]))
  requireCondition(
    cleanRevision(root, git) === revision,
    "Git revision changed during inventory. Restart from a clean checkout.",
  )
  const report = {
    inventory_schema_version: 1,
    recorded_at: new Date().toISOString(),
    inventory_signature: "unsigned",
    artifact_signature_verification: "not_performed",
    artifact_source_linkage: "unverified",
    test_evidence: "not_collected",
    ...snapshot,
    artifacts,
  }
  writeNew(root, output, report)
  return { output, report }
}

const script = fileURLToPath(import.meta.url)
if (
  process.argv[1] &&
  existsSync(process.argv[1]) &&
  realpathSync.native(process.argv[1]) === realpathSync.native(script)
) {
  const args = process.argv.slice(2)
  if (args.length === 1 && args[0] === "--help") console.log(usage)
  else {
    try {
      const { output, report } = recordInventory(dirname(dirname(script)), args)
      console.log("Recorded unsigned local inventory for " + report.git_revision + " at " + output)
      console.log("Source linkage, signatures and test results require separate verification.")
    } catch (error) {
      console.error(
        error instanceof InventoryError
          ? error.message
          : "Cannot record inventory. Check the selected release files and local directories.",
      )
      process.exitCode = 1
    }
  }
}
