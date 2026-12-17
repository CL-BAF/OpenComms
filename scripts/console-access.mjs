/** Local operator and isolated package checks. Never copy the key to argv or reports. */
import { lstatSync, readFileSync, readdirSync } from "node:fs"
import { basename, join } from "node:path"

export function consoleHeaders(file, port) {
  if (!/^\d{1,5}$/.test(String(port)) || !new RegExp("^console-" + port + "-[0-9]+\\.key$").test(basename(file)))
    throw new Error("Select the console access file for this exact port.")
  const info = lstatSync(file)
  if (
    !info.isFile() ||
    info.nlink !== 1 ||
    info.size > 64 ||
    (process.platform !== "win32" && (info.mode & 0o077) !== 0)
  )
    throw new Error("Expected a private console key file.")
  const key = readFileSync(file, "utf8").trim()
  if (!/^[A-Za-z0-9_-]{43}$/.test(key)) throw new Error("Invalid console key file.")
  return { Authorization: "Bearer " + key }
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
      if (names.length === 1) return consoleHeaders(join(folder, names[0]), port)
    } catch {
      /* The GUI may still be starting. */
    }
    await new Promise((done) => setTimeout(done, 100))
  }
  throw new Error("The isolated console did not provide its access file before the startup deadline.")
}
