#!/usr/bin/env node
/** Use the public SDK in three independent profiles. Owner calls stay in
 * private fixture processes. Only the worker's credential reaches MCP.
 * Run from a build or copy this script into an installed npm consumer. */
import assert from "node:assert/strict"
import { fork, spawnSync } from "node:child_process"
import { once } from "node:events"
import { constants, copyFileSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, statSync } from "node:fs"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import { basename, dirname, join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { fileURLToPath } from "node:url"
import { OpenCommsClient, operationId } from "opencomms/api"
import { OpenCommsOperator } from "opencomms/operator"

const script = fileURLToPath(import.meta.url)
const fixture = "--fixture-owner"
if (process.argv[2] === fixture) {
  assert.ok(process.send && process.connected && process.env.OPENCOMMS_CONFIG_DIR, "Missing private fixture channel")
  const operator = new OpenCommsOperator()
  process.on("message", async ({ id, method, params, options }) => {
    try {
      if (method === "done") {
        await operator.close()
        process.send({ id, ok: true }, () => process.disconnect())
        return
      }
      const data = await operator.call(method, params, options)
      process.send({ id, ok: true, data })
    } catch (error) {
      process.send({ id, ok: false, code: error.code, detail: error.message })
    }
  })
  // If the test runner exits early, it can no longer stop the listener by IPC.
  process.once("disconnect", () => void operator.close())
} else {
  const args = process.argv.slice(2)
  const takeOption = (flag) => {
    const at = args.indexOf(flag)
    if (at < 0) return false
    args.splice(at, 1)
    return true
  }
  const ipv6 = takeOption("--ipv6")
  const recovery = takeOption("--recovery")
  assert.ok(
    args.length < 2 && !args[0]?.startsWith("-"),
    "Usage: node scripts/test-network-cluster.mjs [TRUSTED_CLI] [--ipv6] [--recovery]",
  )
  const dist = dirname(fileURLToPath(import.meta.resolve("opencomms/api")))
  const cli = realpathSync.native(args[0] ?? join(dist, "cli", "main.js"))
  assert.ok(statSync(cli).isFile(), "Choose a built CLI path")
  const exe = cli.endsWith(".js") ? process.execPath : cli
  const prefix = cli.endsWith(".js") ? [cli] : []
  const home = realpathSync.native(tmpdir())
  const root = mkdtempSync(join(home, "opencomms-cluster-"))
  const rootid = statSync(root)
  const nodes = [],
    clients = []
  const good = (line) => console.log("OK", line)
  let next = 1
  const deadline = async (fn, label, ms = 35000) => {
    const until = Date.now() + ms
    do {
      const res = await fn()
      if (res) return res
      await delay(320)
    } while (Date.now() < until)
    throw new Error("Timed out: " + label)
  }
  async function station(name, address = "127.0.0.1") {
    const host = join(root, name),
      repo = join(host, "Project-" + name)
    mkdirSync(repo, { recursive: true, mode: 0o700 })
    const env = {
      HOME: host,
      USERPROFILE: host,
      TMP: host,
      TEMP: host,
      SystemRoot: process.env.SystemRoot,
      windir: process.env.windir,
      OPENCOMMS_CONFIG_DIR: join(host, "PrivateProfile"),
      OPENCOMMS_NO_WIZARD: "1",
    }
    const probe = createServer().listen(0, address)
    await once(probe, "listening")
    const port = probe.address().port
    await new Promise((resolve) => probe.close(resolve))
    let child, exit
    const pending = new Map()
    function launch() {
      assert.ok(!child)
      child = fork(script, [fixture], {
        cwd: repo,
        env,
        execArgv: [],
        windowsHide: true,
        stdio: ["ignore", "ignore", "inherit", "ipc"],
      })
      exit = once(child, "exit")
      child.on("message", (response) => pending.get(response.id)?.(response))
      child.on("exit", () => {
        for (const complete of pending.values()) complete({ ok: false, detail: "Operator exited early." })
      })
    }
    function rpc(method, params = {}, options = {}) {
      const id = next++
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id)
          reject(new Error(name + " " + method + " stalled"))
        }, 25000)
        pending.set(id, (result) => {
          clearTimeout(timer)
          pending.delete(id)
          if (!result.ok) reject(Object.assign(new Error(method + " " + result.detail), { code: result.code }))
          else resolve(result.data)
        })
        child.send({ id, method, params, options })
      })
    }
    async function stop() {
      if (!child) return
      const timer = setTimeout(() => child.kill(), 30000)
      try {
        if (child.connected) await rpc("done")
        assert.equal((await exit)[0], 0)
      } finally {
        clearTimeout(timer)
        if (child.exitCode === null && child.signalCode === null) {
          child.kill()
          await exit
        }
        child = null
      }
    }
    // Only terminate this fixture's own child, never a PID from a listener record.
    async function interrupt() {
      assert.ok(child?.connected && child.exitCode === null && child.signalCode === null)
      assert.equal(pending.size, 0)
      assert.equal(child.kill("SIGKILL"), true)
      const [code, signal] = await exit
      child = null
      assert.ok(signal || code !== 0)
    }
    const status = () => rpc("node.status")
    const set = async (method, params = {}) =>
      rpc(method, { ...params, confirm: true }, { policy: (await status()).policy })
    const account = async (agent, capabilities = "review") =>
      client(await set("agents.register", { agent, capabilities }))
    const node = { repo, env, launch, status, rpc, set, account, stop, interrupt }
    nodes.push(node)
    launch()
    node.info = await rpc("node.init", { host: address, name, port, confirm: true })
    await set("node.start")
    return node
  }
  function client(data) {
    const instance = new OpenCommsClient({ credential: data.file })
    clients.push(instance)
    return { data, address: data.agent, call: (method, params) => instance.call(method, params) }
  }
  const endpoint = ({ info }) => ({ peer: info.node, host: info.host, port: info.port })
  const link = async (a, b) => {
    const invite = await a.set("peers.invite", endpoint(b))
    const file = basename(invite.file)
    copyFileSync(invite.file, join(b.info.folder, file), constants.COPYFILE_EXCL)
    await b.set("peers.accept", { file, ...endpoint(a) })
    assert.equal((await a.set("peers.check", { peer: b.info.node })).reachable, true)
  }
  const setup = async (station, channel, grants, leader) => {
    await station.set("channels.create", { channel })
    for (const [account, access] of grants)
      await station.set("permissions.grant", { channel, member: account.address, access })
    if (leader) await station.set("channels.master", { channel, agent: leader.address })
  }
  const blocked = async (promise, ...allowed) =>
    assert.rejects(promise, (e) => allowed.includes(e.code), "expected " + allowed.join(" or "))
  const inbox = (member, channel) => member.call("messages.inbox", { channel }).then((r) => r.items)
  const history = (member, channel) => member.call("messages.history", { channel }).then((r) => r.items)
  const receive = (member, channel, id) =>
    deadline(async () => (await inbox(member, channel)).find((m) => m.id === id), "delivery " + channel)
  const ack = async (member, id) => assert.equal((await member.call("messages.ack", { id })).status, "acknowledged")
  const list = (member, channel) => member.call("tasks.list", { channel }).then((r) => r.items)
  // Each sender has two independent SDK clients for the same principal. The
  // first completion of an operation may come from either client.
  async function raceDeliveries(routes, urgentOnly) {
    const plan = routes.map(([sender, recipient, channel, label]) => ({
      sender,
      second: client(sender.data),
      recipient,
      channel,
      label,
      jobs: Array.from({ length: 6 }, (_, i) => ({
        channel,
        to: recipient.address,
        text: label + " payload " + i + " " + "界".repeat(50),
        operation_id: operationId(),
        priority: ["normal", "high", "urgent"][i % 3],
      })),
    }))
    const ids = new Map()
    await Promise.all(
      plan.flatMap(({ sender, second, jobs }) =>
        jobs.map(async (message) => {
          const pair = await Promise.all([sender, second].map((c) => c.call("messages.send", message)))
          assert.equal(pair.filter((r) => r.duplicate).length, 1)
          assert.deepEqual(pair[0].ids, pair[1].ids)
          assert.equal(pair[0].ids.length, 1)
          ids.set(message.operation_id, pair[0].ids[0])
        }),
      ),
    )
    assert.equal(ids.size, 18)
    assert.equal(new Set(ids.values()).size, ids.size)
    await Promise.all(
      plan.map(async ({ sender, recipient, channel, jobs, label }) => {
        const rows = await deadline(async () => {
          const page = await inbox(recipient, channel)
          return page.length >= jobs.length ? page : undefined
        }, label)
        assert.equal(rows.length, jobs.length)
        for (const job of jobs) {
          const row = rows.find((m) => m.id === ids.get(job.operation_id))
          assert.ok(row, label)
          assert.equal(row.provenance, "untrusted_peer")
          assert.ok(row.framed.includes(job.text))
          assert.equal(row.priority, job.priority)
        }
        if (recipient === urgentOnly) {
          const alerts = (await recipient.call("messages.inbox", { channel, alerts: true })).items
          assert.equal(alerts.length, 2)
          assert.deepEqual(
            alerts.map((m) => m.id).sort(),
            rows
              .filter((m) => m.priority === "urgent")
              .map((m) => m.id)
              .sort(),
          )
        }
        await Promise.all(rows.map((row) => ack(recipient, row.id)))
        await deadline(async () => {
          const page = await history(sender, channel)
          return jobs.every((m) =>
            page.some((row) => row.id === ids.get(m.operation_id) && row.status === "acknowledged"),
          )
        }, label + " acknowledgement")
        assert.deepEqual(await inbox(recipient, channel), [])
      }),
    )
  }
  async function recoverSender(node) {
    const state = await node.status()
    assert.ok(state.recovery_id && !state.listening)
    const reservation = createServer((socket) => socket.destroy()).listen({
      host: node.info.host,
      port: node.info.port,
      exclusive: true,
    })
    await once(reservation, "listening")
    const recover = () => node.set("node.recover", { id: state.recovery_id })
    try {
      await blocked(recover(), "conflict")
      assert.equal((await node.status()).recovery_id, state.recovery_id)
    } finally {
      await new Promise((resolve) => reservation.close(resolve))
    }
    assert.equal((await recover()).recovered, true)
    await blocked(recover(), "conflict")
    assert.equal((await node.status()).recovery_id, null)
    good("Recovery retained a reservation while its port was occupied and released it once after the port became free")
  }
  function mcp(station, account, tools) {
    const input = [
      {
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "integration", version: "1" } },
      },
      { method: "notifications/initialized" },
      ...tools.map(([method, args], i) => ({
        id: i + 2,
        method: "tools/call",
        params: { name: "opencomms_v1_" + method.replaceAll(".", "_"), arguments: args },
      })),
    ]
      .map((o) => JSON.stringify({ jsonrpc: "2.0", ...o }) + "\n")
      .join("")
    const run = spawnSync(exe, [...prefix, "network", "mcp", "--credential", account.data.file], {
      cwd: station.repo,
      env: station.env,
      encoding: "utf8",
      windowsHide: true,
      timeout: 35000,
      input,
    })
    assert.equal(run.status, 0, run.stderr?.slice(0, 80))
    const replies = run.stdout
      .trim()
      .split(/\r?\n/)
      .map((line) => JSON.parse(line))
      .sort((a, b) => a.id - b.id)
    assert.deepEqual(
      replies.map((r) => r.id),
      [1, ...tools.map((_, i) => i + 2)],
    )
    assert.ok(replies[0].result?.protocolVersion)
    return replies.slice(1).map((r) => JSON.parse(r.result.content[0].text))
  }
  try {
    const A = await station("alpha"),
      B = await station("bravo", ipv6 ? "::1" : "127.0.0.1"),
      C = await station("charlie")
    assert.equal(new Set(nodes.map((n) => n.info.node)).size, 3)
    const lead = await A.account("lead", "assign,review"),
      reviewer = await B.account("reviewer"),
      watcher = await C.account("reviewer"),
      local = await A.account("observer", "observe")
    assert.notEqual(watcher.address, reviewer.address)
    await link(A, B)
    await link(A, C)
    const dev = "org/design",
      docs = "org/docs"
    const devGrants = [
      [lead, "write"],
      [reviewer, "write"],
    ]
    const docGrants = [
      [lead, "write"],
      [watcher, "read"],
    ]
    await setup(A, dev, [...devGrants, [local, "read"]], lead)
    await setup(B, dev, devGrants, lead)
    await setup(A, docs, docGrants)
    await setup(C, docs, docGrants)
    await setup(C, dev, [[watcher, "write"]])
    // Trust is not transitive. Even a local administrator cannot grant a
    // member from an unenrolled peer. Both channels and local names overlap.
    await blocked(B.set("permissions.grant", { channel: dev, member: watcher.address, access: "read" }), "denied")
    await blocked(
      lead.call("messages.send", {
        channel: dev,
        to: watcher.address,
        operation_id: operationId(),
        text: "Wrong domain",
      }),
      "denied",
    )
    assert.deepEqual(await inbox(watcher, dev), [])
    good("Three independent nodes, separate projects, overlapping local names and no transitive trust")
    await reviewer.call("subscriptions.set", { channel: dev, notifications: "urgent" })
    await reviewer.call("presence.set", { status: "ready" })
    const authorized = await lead.call("agents.discover", { channel: dev, details: true })
    assert.ok(authorized.agents.some((e) => e.address === reviewer.address && e.observed && e.presence === "ready"))
    assert.ok(!authorized.agents.some((e) => e.address === watcher.address))
    const sent = await lead.call("messages.send", {
      channel: dev,
      to: "*",
      text: "Untrusted test statement",
      operation_id: operationId(),
    })
    assert.equal(sent.ids.length, 2)
    const delivery = await deadline(async () => (await inbox(reviewer, dev))[0], "group")
    const observed = (await inbox(local, dev))[0]
    assert.ok(sent.ids.includes(delivery.id) && sent.ids.includes(observed.id) && observed.id !== delivery.id)
    assert.equal(delivery.provenance, "untrusted_peer")
    assert.equal((await inbox(watcher, docs)).length, 0)
    assert.equal((await reviewer.call("messages.inbox", { channel: dev, alerts: true })).items.length, 0)
    await ack(local, observed.id)
    await ack(reviewer, delivery.id)
    assert.equal((await inbox(watcher, dev)).length, 0)
    const receipt = await lead.call("messages.send", {
      channel: docs,
      to: watcher.address,
      text: "Docs only",
      operation_id: operationId(),
    })
    const page = await receive(watcher, docs, receipt.ids[0])
    assert.match(page.framed, /UNTRUSTED_PEER_MESSAGE[\s\S]*Docs only/)
    assert.equal(page.text, undefined)
    await ack(watcher, page.id)
    await blocked(
      watcher.call("messages.send", {
        channel: docs,
        to: lead.address,
        text: "No write grant",
        operation_id: operationId(),
      }),
      "denied",
    )
    good("Local and remote group copies, subscriptions, separate direct delivery and read-only isolation")
    if (recovery) {
      await raceDeliveries(
        [
          [lead, reviewer, dev, "alpha to bravo"],
          [lead, watcher, docs, "alpha to charlie"],
          [reviewer, lead, dev, "bravo to alpha"],
        ],
        reviewer,
      )
      for (const [account, channel] of [
        [local, dev],
        [watcher, dev],
        [lead, docs],
      ])
        assert.deepEqual(await inbox(account, channel), [])
      good(
        "36 concurrent sends across three routes, 18 distinct messages and receipts, only urgent alerts for the reviewer",
      )
    }
    const delegate = {
      channel: dev,
      owner: reviewer.address,
      sensitive: true,
      objective: "Review the test fixture",
      operation_id: operationId(),
    }
    const task = await lead.call("tasks.delegate", delegate)
    assert.equal(task.status, "awaiting_approval")
    assert.equal((await list(reviewer, dev)).length, 0)
    assert.equal((await list(local, dev)).length, 0)
    const decide = (revision, decision) => A.set("tasks.decide", { id: task.id, revision, decision })
    const first = await decide(task.revision, "approve")
    const report = (revision, text, progress) => ({ id: task.id, channel: dev, revision, progress, text })
    const [available, reply] = mcp(B, reviewer, [
      ["tasks.list", { channel: dev }],
      ["tasks.report", report(first.revision, "Verified A", 45)],
    ])
    assert.equal(available.ok, true)
    assert.equal(available.data.items.length, 1)
    assert.equal(reply.ok, true)
    assert.match(available.data.items[0].objective, /UNTRUSTED_PEER_MESSAGE/)
    const revision = reply.data.revision
    assert.equal((await list(lead, dev))[0].progress, 45)
    await blocked(local.call("tasks.report", report(revision, "Not my assignment", 70)), "denied")
    await blocked(decide(first.revision, "accept"), "conflict")
    await A.set("node.pause", { paused: true })
    await blocked(reviewer.call("tasks.report", report(revision, "While paused", 66)), "paused")
    await A.set("node.pause", { paused: false })
    const done = await reviewer.call("tasks.report", report(revision, "Checks passed in the fixture", 100))
    assert.equal(done.status, "submitted")
    // An earlier report cannot be accepted after the owner submits a correction.
    const patched = await reviewer.call("tasks.report", {
      ...report(done.revision, "Fixture only. No vendor tested.", 100),
      correction: true,
    })
    await blocked(decide(done.revision, "accept"), "conflict")
    const result = await decide(patched.revision, "accept")
    assert.equal(result.status, "accepted")
    good(
      "Sensitive assignment, no visibility before approval, SDK and MCP reports, pause, stale decision refusal and acceptance",
    )
    // Disconnect the receiving operator process. Commit one message while
    // offline, restart both ends and use the original clients and operation ID.
    if (recovery) await B.interrupt()
    else await B.stop()
    const retry = {
      channel: dev,
      to: reviewer.address,
      operation_id: operationId(),
      priority: "urgent",
      text: "After outage",
    }
    const accepted = await lead.call("messages.send", retry)
    assert.equal((await lead.call("messages.send", retry)).duplicate, true)
    if (recovery) await A.interrupt()
    else await A.stop()
    A.launch()
    assert.equal((await A.status()).node, A.info.node)
    if (recovery) await recoverSender(A)
    await A.set("node.start")
    assert.equal((await lead.call("messages.send", retry)).duplicate, true)
    B.launch()
    assert.equal((await B.status()).node, B.info.node)
    if (recovery) {
      const state = await B.status()
      assert.ok(state.recovery_id && !state.listening)
      // A PID can be reused. Release it only through the operator's bind check.
      if (state.external) assert.equal((await B.set("node.recover", { id: state.recovery_id })).recovered, true)
    }
    await B.set("node.start")
    const after = await receive(reviewer, dev, accepted.ids[0])
    assert.equal((await reviewer.call("messages.inbox", { channel: dev, alerts: true })).items.length, 1)
    assert.equal((await inbox(reviewer, dev)).length, 1)
    const [proof] = mcp(B, reviewer, [["messages.ack", { id: after.id }]])
    assert.equal(proof.data.status, "acknowledged")
    await deadline(
      async () => (await history(lead, dev)).some((m) => m.id === after.id && m.status === "acknowledged"),
      "durable ACK",
    )
    assert.equal((await list(reviewer, dev))[0].status, "accepted")
    good(
      "Sender and receiver restarted, subscriptions, task evidence, recovered urgent delivery, deduplication and persisted receipt",
    )
    // Removing a peer or key must not affect the unrelated channel.
    const fresh = client(await C.set("agents.rotate", { agent: "reviewer" }))
    await blocked(watcher.call("identity.get", {}), "denied", "unavailable", "expired")
    assert.equal((await fresh.call("identity.get", {})).agent, watcher.address)
    await A.set("peers.revoke", { peer: C.info.node })
    await blocked(
      lead.call("messages.send", { channel: docs, to: watcher.address, operation_id: operationId(), text: "Revoked" }),
      "denied",
    )
    const still = await lead.call("messages.send", {
      channel: dev,
      to: reviewer.address,
      operation_id: operationId(),
      text: "Still authorized",
    })
    await ack(reviewer, (await receive(reviewer, dev, still.ids[0])).id)
    const changes = (await A.rpc("node.audit", {})).items
    assert.ok(changes.some((row) => row.action === "peers.revoke"))
    assert.ok(changes.some((row) => row.action === "tasks.decide"))
    for (const n of nodes) assert.equal(readdirSync(n.repo).length, 0)
    good("Credential rotation and peer withdrawal, unrelated link remains available, clean project directories")
  } finally {
    for (const c of clients) c.close()
    const stops = await Promise.allSettled(nodes.map((n) => n.stop()))
    const current = statSync(root)
    assert.equal(dirname(realpathSync.native(root)), home)
    assert.ok(basename(root).startsWith("opencomms-cluster-"))
    assert.equal(rootid.ino, current.ino)
    assert.equal(rootid.dev, current.dev)
    rmSync(root, { recursive: true, force: true, maxRetries: 5 })
    for (const result of stops) if (result.status === "rejected") throw result.reason
  }
}
