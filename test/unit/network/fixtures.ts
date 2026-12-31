import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { join } from "node:path"
import type { TestContext } from "node:test"
import { NetworkNode } from "../../../src/network/node.js"
import { createServer } from "node:net"

/** Never touch the user's configuration or rely on a project pin. */
export function sandbox(t: TestContext) {
  const root = realpathSync.native(
    mkdtempSync(join(process.platform === "win32" ? homedir() : tmpdir(), "oc-network-test-")),
  )
  const nodes: Pick<NetworkNode, "close">[] = []
  t.after(async () => {
    try {
      for (const node of nodes) await node.close()
    } finally {
      rmSync(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 })
    }
  })
  const folder = (name: string) => {
    const path = join(root, name)
    mkdirSync(path, { recursive: true, mode: 0o700 })
    return path
  }
  return { root, folder, nodes }
}
export async function fixture(t: TestContext, name = "local", automatic = false) {
  const { root, folder, nodes } = sandbox(t)
  let now = Date.now()
  let elapsed = 0
  const options = { directory: join(root, "network"), clock: () => now, automatic, elapsed: () => elapsed }
  const node = new NetworkNode(options)
  nodes.push(node)
  const owner = (method: string, params: Record<string, unknown> = {}) =>
    node.owner(method, { confirm: true, ...params })
  const status = await owner("node.init", { name })
  const register = (agent: string, days = 30) => owner("agents.register", { agent, days })
  const add = (channel: string) => owner("channels.create", { channel })
  const grant = (channel: string, member: string, access = "write") =>
    owner("permissions.grant", { channel, member, access })
  return {
    options,
    root,
    nodes,
    folder,
    node,
    id: status.node as string,
    owner,
    register,
    add,
    grant,
    clock: options.clock,
    advance: (ms: number) => {
      now += ms
      elapsed += Math.max(0, ms)
    },
  }
}

export async function freePort() {
  const socket = createServer()
  await new Promise<void>((resolve, reject) => socket.once("error", reject).listen(0, "127.0.0.1", resolve))
  const address = socket.address()
  await new Promise<void>((resolve) => socket.close(() => resolve()))
  if (!address || typeof address === "string") throw new Error("No test port available")
  return address.port
}
export async function listener(t: TestContext, name = "local", automatic = false) {
  const f = await fixture(t, name, automatic)
  const port = await freePort()
  const host = "127.0.0.1"
  await f.owner("node.configure", { host, port })
  await f.owner("node.start")
  return { ...f, port, host, endpoint: { host, port, peer: f.id } }
}
