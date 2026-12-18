/** Source-only script client. Keep the protocol in sync with src/cli/console-client.ts.
 * Release checks can run against a copied binary without dist installed. */
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto"
import { lstatSync, readFileSync, readdirSync, realpathSync, statSync } from "node:fs"
import { basename, dirname, join, relative, resolve } from "node:path"

const privateKeyError = "Use the running console's private access file for this exact port."
function keyRevision(file) {
  const info = lstatSync(file, { bigint: true })
  if (
    !info.isFile() ||
    info.nlink !== 1n ||
    info.size > 64n ||
    (process.platform !== "win32" && ((info.mode & 0o077n) !== 0n || info.uid !== BigInt(process.getuid())))
  )
    throw new Error(privateKeyError)
  return [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join("/")
}

function readKey(file, port) {
  try {
    const folder = dirname(file)
    if (
      !lstatSync(folder).isDirectory() ||
      !lstatSync(dirname(folder)).isDirectory() ||
      !new RegExp("^console-" + port + "-[0-9]+\\.key$").test(basename(file))
    )
      throw new Error(privateKeyError)
    const revision = keyRevision(file)
    const key = readFileSync(file, "utf8").trim()
    if (!/^[A-Za-z0-9_-]{43}$/.test(key) || keyRevision(file) !== revision) throw new Error(privateKeyError)
    return key
  } catch {
    throw new Error(privateKeyError)
  }
}

/** Always prove possession before sending credentials. A smoke check may
 * open the workspace picker without a selection. Evaluation never may. */
export async function openConsole(file, address, { project = process.cwd(), timeoutMs = 10000 } = {}) {
  if (typeof address !== "string" || !/^http:\/\/(127\.0\.0\.1|localhost|\[::1\])(?::[1-9]\d{0,4})?\/?$/.test(address))
    throw new Error("Use a loopback HTTP console origin without credentials or a path.")
  let base
  try {
    base = new URL(address)
  } catch {
    throw new Error("Use the exact local console port.")
  }
  let requested = null
  if (project !== null) {
    try {
      if (!project.trim()) throw new Error()
      requested = realpathSync.native(resolve(project))
      if (!statSync(requested).isDirectory()) throw new Error()
    } catch {
      throw new Error("Select an existing project directory with --project.")
    }
  }
  const key = readKey(file, base.port || "80")
  const nonce = randomBytes(32).toString("hex")
  const proof = await fetch(base.origin + "/", {
    headers: { "X-OpenComms-Challenge": nonce },
    signal: AbortSignal.timeout(Math.min(timeoutMs, 3500)),
    redirect: "error",
  })
  await proof.body?.cancel()
  const mac = proof.headers.get("X-OpenComms-Proof") ?? ""
  const expected = createHmac("sha256", key)
    .update("opencomms-console-v1:" + nonce)
    .digest()
  if (proof.status !== 204 || !/^[a-f0-9]{64}$/.test(mac) || !timingSafeEqual(expected, Buffer.from(mac, "hex")))
    throw new Error("Cannot verify the running console. Check the port and private access file.")
  const headers = { Authorization: "Bearer " + key }
  const workspace = await fetch(base.origin + "/api/workspace", {
    headers,
    signal: AbortSignal.timeout(Math.min(timeoutMs, 5000)),
    redirect: "error",
  })
  const body = await workspace.json().catch(() => null)
  const { current_project: selected, project_epoch: epoch } = body?.data ?? {}
  if (
    workspace.status !== 200 ||
    body?.ok !== true ||
    typeof epoch !== "string" ||
    !epoch ||
    workspace.headers.get("X-OpenComms-Project") !== epoch
  )
    throw new Error("Cannot verify the console's active project. Reopen the current console and check its version.")
  if (requested && (typeof selected !== "string" || !selected || relative(requested, selected) !== ""))
    throw new Error("Select the intended project in the console and run from its root or pass --project.")
  return { origin: base.origin, headers: { ...headers, "X-OpenComms-Project": epoch } }
}

/** Only call from smoke tests using a fresh isolated OPENCOMMS_CONFIG_DIR. */
export async function smokeConsoleHeaders(config, port, timeoutMs = 15000) {
  const end = Date.now() + timeoutMs
  const folder = join(config, "sessions")
  while (Date.now() < end) {
    try {
      const names = readdirSync(folder).filter(
        (name) => name.startsWith("console-" + port + "-") && name.endsWith(".key"),
      )
      if (names.length === 1) {
        const result = await openConsole(join(folder, names[0]), "http://127.0.0.1:" + port, {
          project: null,
          timeoutMs: Math.max(1, end - Date.now()),
        })
        return result.headers
      }
    } catch {
      /* The GUI may still be starting. */
    }
    await new Promise((done) => setTimeout(done, 100))
  }
  throw new Error("The isolated console did not provide its access file before the startup deadline.")
}
