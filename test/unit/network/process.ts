import assert from "node:assert/strict"
import { spawn, spawnSync } from "node:child_process"
import { createInterface } from "node:readline"
import { fileURLToPath } from "node:url"
import { dirname } from "node:path"
import { homedir, tmpdir } from "node:os"
import { once } from "node:events"
import type { TestContext } from "node:test"
import { sandbox } from "./fixtures.js"

const cli = fileURLToPath(new URL("../../../src/cli/main.js", import.meta.url))
/** The executable and every child get an isolated user profile root, no provider key or project configuration. */
export function terminals(t: TestContext) {
  const { folder, nodes, root } = sandbox(t)
  const alpha = folder("project one"),
    beta = folder("project two")
  const env = {
    PATH: dirname(process.execPath),
    SystemRoot: process.env.SystemRoot,
    windir: process.env.SystemRoot,
    TMP: tmpdir(),
    TEMP: tmpdir(),
    USERPROFILE: homedir(),
    HOME: homedir(),
    OPENCOMMS_NO_WIZARD: "1",
    OPENCOMMS_CONFIG_DIR: folder("private profile"),
  }
  const output = (cwd: string, argv: string[], input = "", expected = 0) => {
    const result = spawnSync(process.execPath, [cli, "network", ...argv], {
      cwd,
      env,
      input,
      encoding: "utf8",
      timeout: 25000,
      windowsHide: true,
    })
    assert.ifError(result.error)
    assert.equal(result.status, expected, result.stderr + " " + result.stdout.slice(0, 400))
    return result.stdout
  }
  const run = (cwd: string, argv: string[], input = "", expected = 0) => {
    const text = output(cwd, [...argv, "--json"], input, expected)
    assert.doesNotMatch(text, /[\u0085\u2028\u2029]/, "one JSON frame on Unicode line readers")
    return JSON.parse(text)
  }
  const first = (...argv: string[]) => run(alpha, argv).data
  const second = (...argv: string[]) => run(beta, argv).data
  function start(cwd: string, argv: string[], stop = "") {
    const child = spawn(process.execPath, [cli, "network", ...argv], { cwd, env, windowsHide: true, stdio: "pipe" })
    const output = createInterface({ input: child.stdout, terminal: false })[Symbol.asyncIterator]()
    const exit = once(child, "exit")
    let stopped = false
    let error = ""
    child.stderr.on("data", (chunk) => {
      error += chunk.toString()
    })
    child.stdin.on("error", () => {})
    const deadline = setTimeout(() => child.kill(), 60000)
    const read = async () => {
      const row = await output.next()
      assert.equal(row.done, false, "Expected a JSON line. " + error.slice(0, 300))
      assert.doesNotMatch(row.value, /[\u0085\u2028\u2029]/, "one JSON frame on Unicode line readers")
      return JSON.parse(row.value)
    }
    const close = async () => {
      if (stopped) return
      stopped = true
      child.stdin.end(stop)
      const [status] = await exit
      clearTimeout(deadline)
      assert.equal(status, 0, error.slice(0, 300))
    }
    nodes.push({ close })
    return { child, read, close }
  }
  return { root, alpha, beta, env, run, output, first, second, start }
}
