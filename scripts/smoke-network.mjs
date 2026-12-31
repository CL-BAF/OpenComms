/** Verify a packaged CLI and stdio without a repository, host session or provider key. */
import assert from "node:assert/strict"
import { spawn, spawnSync } from "node:child_process"
import { once } from "node:events"
import { constants, copyFileSync, mkdirSync, readFileSync, readdirSync, realpathSync } from "node:fs"
import { createServer } from "node:net"
import { basename, join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { createInterface } from "node:readline"

async function station(executable, prefix, home, name, ipv6 = false) {
  const address = ipv6 ? "::1" : "127.0.0.1"
  const cwd = join(home, "Operator")
  mkdirSync(cwd, { mode: 0o700 })
  const env = {
    HOME: home,
    USERPROFILE: home,
    SystemRoot: process.env.SystemRoot,
    windir: process.env.SystemRoot,
    TMP: home,
    TEMP: home,
    OPENCOMMS_NO_WIZARD: "1",
    OPENCOMMS_CONFIG_DIR: join(home, "Private profile"),
  }
  const base = [...prefix, "network"]
  const options = { env, windowsHide: true, cwd }
  const cli = (...args) => {
    const r = spawnSync(executable, [...base, ...args, "--json"], { ...options, encoding: "utf8", timeout: 20000 })
    assert.equal(r.status, 0, r.error?.message ?? (r.stderr || r.stdout.slice(0, 200)))
    const result = JSON.parse(r.stdout)
    assert.equal(result.ok, true)
    return result.data
  }
  const probe = createServer()
  probe.listen(0, address)
  await once(probe, "listening")
  const port = probe.address().port
  await new Promise((resolve) => probe.close(resolve))
  const info = cli("init", "--name", name, "--port", String(port), ...(ipv6 ? ["--host", address] : []), "--confirm")
  assert.equal(info.host, address)
  const serving = async (run) => {
    const child = spawn(executable, [...base, "serve", "--confirm", "--json"], options)
    const exit = once(child, "exit")
    const timer = setTimeout(() => child.kill(), 120000)
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
    let errors = ""
    child.stderr.on("data", (b) => {
      errors += String(b)
    })
    child.stdin.on("error", () => {})
    try {
      const ready = await lines.next()
      assert.ok(!ready.done, errors)
      assert.equal(JSON.parse(ready.value).data.listening, true)
      await run()
    } finally {
      child.stdin.end("stop\n")
      try {
        assert.equal((await exit)[0], 0, errors)
      } finally {
        clearTimeout(timer)
      }
    }
  }

  return { cli, info, options, cwd, serving }
}

async function eventually(check, label) {
  const deadline = Date.now() + 20000
  do {
    const result = check()
    if (result) return result
    await delay(250)
  } while (Date.now() < deadline)
  assert.fail("Missing " + label)
}

/** Two independently configured installations share only an explicitly transferred invitation. */
async function checkPeers(first, second, writer, channel) {
  const endpoint = ({ info }) => ["--peer", info.node, "--host", info.host, "--port", String(info.port)]
  const local = first.cli,
    remote = second.cli
  assert.notEqual(first.info.node, second.info.node)
  const invitation = local("peers.invite", ...endpoint(second), "--confirm")
  const file = basename(invitation.file)
  copyFileSync(invitation.file, join(second.info.folder, file), constants.COPYFILE_EXCL)
  remote("peers.accept", ...endpoint(first), "--file", file, "--confirm")
  remote("channels.create", "--channel", channel, "--confirm")
  const reviewer = remote("agents.register", "--agent", "reviewer", "--capabilities", "review", "--confirm")
  const grant = (run, member) =>
    run("permissions.grant", "--member", member, "--channel", channel, "--access", "read", "--confirm")
  const from = ["--credential", writer.file, "--channel", channel]
  const to = ["--credential", reviewer.file, "--channel", channel]
  const entry = () =>
    local("agents.discover", ...from, "--details", "true").agents.find((a) => a.address === reviewer.agent)
  await second.serving(async () => {
    const probe = local("peers.check", "--peer", second.info.node, "--confirm")
    assert.equal(probe.reachable, true)
    assert.equal(probe.version, 1)
    grant(local, reviewer.agent)
    grant(remote, reviewer.agent)
    remote("presence.set", "--credential", reviewer.file, "--status", "ready")
    assert.equal(entry().observed, false, "the other node must also grant access")
    remote("permissions.grant", "--channel", channel, "--member", writer.agent, "--access", "write", "--confirm")
    const active = entry()
    assert.equal(active.observed, true)
    assert.equal(active.presence, "ready")
    assert.deepEqual(active.capabilities, ["review"])
  })
  const missing = entry()
  assert.equal(missing.observed, false)
  assert.deepEqual(missing.capabilities, [])
  const send = () =>
    local(
      "messages.send",
      ...from,
      "--to",
      reviewer.agent,
      "--operation-id",
      "network-restart",
      "--text",
      "After restart",
    )
  const message = send()
  const retry = send()
  assert.equal(retry.duplicate, true)
  assert.deepEqual(retry.ids, message.ids)
  const status = () => local("messages.history", ...from).items.find((row) => row.id === message.ids[0])?.status
  assert.equal(status(), "queued")
  await second.serving(async () => {
    const incoming = await eventually(() => {
      const { items } = remote("messages.inbox", ...to)
      return items.length && items
    }, "automatic delivery")
    assert.equal(incoming.length, 1)
    assert.equal(incoming[0].id, message.ids[0])
    assert.equal(incoming[0].from, writer.agent)
    assert.equal(incoming[0].provenance, "untrusted_peer")
    remote("messages.ack", "--credential", reviewer.file, "--id", incoming[0].id)
    await eventually(() => status() === "acknowledged", "peer acknowledgement")
    assert.equal(entry().observed, true)
  })
}

export async function smokeNetwork(executable, prefix, root, peer = { executable, prefix }) {
  const home = realpathSync.native(root)
  const host = join(home, "MCP client")
  mkdirSync(host, { mode: 0o700 })
  const first = await station(executable, prefix, home, "package")
  const { cli, cwd, options } = first
  const channel = "package/checks"
  cli("channels.create", "--channel", channel, "--confirm")
  const register = (agent) => {
    const grant = cli("agents.register", "--agent", agent, "--confirm")
    cli("permissions.grant", "--channel", channel, "--member", agent, "--access", "write", "--confirm")
    return grant
  }
  const writer = register("writer"),
    reader = register("reader")
  await first.serving(async () => {
    const send = () =>
      cli(
        "messages.send",
        "--credential",
        writer.file,
        "--channel",
        channel,
        "--to",
        reader.agent,
        "--text",
        "Test data",
        "--operation-id",
        "smoke-network",
      )
    const message = send()
    cli("presence.set", "--credential", writer.file, "--status", "busy")
    const input = [
      {
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "smoke", version: "1" } },
      },
      { method: "notifications/initialized" },
      { id: 2, method: "tools/call", params: { name: "opencomms_v1_messages_inbox", arguments: { channel } } },
      { id: 3, method: "tools/call", params: { name: "opencomms_v1_messages_ack", arguments: { id: message.ids[0] } } },
      {
        id: 4,
        method: "tools/call",
        params: { name: "opencomms_v1_agents_discover", arguments: { channel, details: true } },
      },
    ]
      .map((item) => JSON.stringify({ jsonrpc: "2.0", ...item }) + "\n")
      .join("")
    const profile = cli("profiles.export", "--client", "stdio", "--agent", "reader")
    const settings = JSON.parse(profile.content)
    assert.equal(realpathSync.native(settings.command), realpathSync.native(executable))
    assert.equal(settings.args.at(prefix.length), "network")
    assert.equal(settings.args.at(prefix.length + 1), "mcp")
    assert.ok(settings.args.includes(reader.file))
    if (prefix.length) assert.equal(realpathSync.native(settings.args[0]), realpathSync.native(prefix[0]))
    const result = spawnSync(settings.command, settings.args, {
      ...options,
      cwd: host,
      input,
      encoding: "utf8",
      timeout: 20000,
    })
    assert.equal(result.status, 0, result.error?.message ?? result.stderr)
    assert.ok(!result.stdout.includes(JSON.parse(readFileSync(reader.file, "utf8")).key))
    const frames = result.stdout
      .trim()
      .split(/\r?\n/)
      .map((v) => JSON.parse(v))
    assert.deepEqual(
      frames.map((f) => f.id),
      [1, 2, 3, 4],
    )
    const data = (i) => JSON.parse(frames[i].result.content[0].text).data
    assert.equal(data(1).items[0].id, message.ids[0])
    assert.equal(data(1).items[0].from, writer.agent)
    assert.match(data(1).items[0].framed, /UNTRUSTED_PEER_MESSAGE/)
    assert.equal(data(2).status, "acknowledged")
    assert.deepEqual(
      data(3),
      cli("agents.discover", "--credential", reader.file, "--channel", channel, "--details", "true"),
    )
    assert.equal(data(3).agents.find((a) => a.address === writer.agent)?.presence, "busy")
    assert.ok(data(3).agents.every((a) => a.observed === true))
    assert.equal(send().duplicate, true)
    assert.equal(
      cli("messages.history", "--channel", channel, "--credential", writer.file).items[0].status,
      "acknowledged",
    )
    const other = join(home, "Second computer")
    mkdirSync(other, { mode: 0o700 })
    const second = await station(peer.executable, peer.prefix, other, "peer", peer.ipv6)
    await checkPeers(first, second, writer, channel)
    assert.deepEqual(readdirSync(second.cwd), [])
    assert.deepEqual(readdirSync(cwd), [])
    assert.deepEqual(readdirSync(host), [])
  })
}
