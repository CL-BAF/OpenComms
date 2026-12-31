import assert from "node:assert/strict"
import { test } from "node:test"
import { join } from "node:path"
import { Server } from "node:net"
import { spawnSync } from "node:child_process"
import fs, { readdirSync, linkSync, writeFileSync, readFileSync, mkdirSync, symlinkSync, utimesSync } from "node:fs"
import { syncBuiltinESMExports } from "node:module"
import { LOCK_STALE_MS } from "../../../src/core/project-lock.js"
import { initialState } from "../../../src/network/access.js"
import { createProtected, provisionDirectory } from "../../../src/network/private.js"
import { host, newId } from "../../../src/network/model.js"
import { NetworkNode } from "../../../src/network/node.js"
import { fixture, listener, sandbox } from "./fixtures.js"

const crash = `
  import fs from "node:fs"
  import {basename} from "node:path"
  import {syncBuiltinESMExports} from "node:module"
  const [,directory,file,stage,entry]=process.argv
  const link=fs.linkSync
  fs.linkSync=(temporary,target)=>{
    if(basename(target)!==file)return link(temporary,target)
    if(stage==="empty"||stage==="partial")fs.truncateSync(temporary,stage==="empty"?0:Math.floor(fs.statSync(temporary).size/2))
    if(stage==="after")link(temporary,target)
    process.exit(78)
  }
  syncBuiltinESMExports()
  const {NetworkNode}=await import(entry)
  await new NetworkNode({directory}).owner("node.init",{name:"interrupted",confirm:true})
`
for (const file of ["setup.json", "identity.json", "node.json"])
  for (const stage of ["before", "after", "empty", "partial"]) {
    test("recover a process exit " + stage + " publishing " + file, async (t) => {
      const { root } = sandbox(t)
      const directory = join(root, "network")
      const child = spawnSync(
        process.execPath,
        [
          "--input-type=module",
          "-e",
          crash,
          directory,
          file,
          stage,
          new URL("../../../src/network/node.js", import.meta.url).href,
        ],
        { windowsHide: true, encoding: "utf8", timeout: 30000 },
      )
      assert.equal(child.status, 78, child.stderr)
      const saved = readdirSync(directory)
      assert.ok(saved.some((x) => x.endsWith(".tmp")))
      const fragment = saved.find((x) => x.endsWith(".tmp"))!
      const bytes = readFileSync(join(directory, fragment))
      const n = new NetworkNode({ directory })
      const status = await n.owner("node.status")
      assert.deepEqual(readdirSync(directory), saved, "status is passive")
      if (file === "setup.json" && (stage === "empty" || stage === "partial")) {
        assert.equal(status.initialized, false)
        assert.equal(status.policy, "new")
        const ready = await n.owner("node.init", { name: "fresh", confirm: true }, "new")
        assert.equal(ready.name, "fresh")
        assert.equal(ready.listening, false)
        assert.deepEqual(readFileSync(join(directory, fragment + ".partial")), bytes)
        assert.equal((await new NetworkNode({ directory }).owner("node.status")).node, ready.node)
        return
      }
      assert.equal(status.pending_setup, true)
      const ready = await n.owner("node.recover", { id: status.recovery_id, confirm: true })
      assert.equal(ready.node, status.recovery_id)
      assert.equal(ready.name, "interrupted")
      assert.equal(ready.listening, false)
      assert.deepEqual(readdirSync(directory).sort(), ["identity.json", "node.json"])
      assert.equal((await new NetworkNode({ directory }).owner("node.status")).node, ready.node)
    })
  }

test("setup recovery survives an interrupted lock cleanup without changing the journal identity", async (t) => {
  const { root } = sandbox(t)
  const directory = join(root, "network")
  const child = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      crash,
      directory,
      "setup.json",
      "after",
      new URL("../../../src/network/node.js", import.meta.url).href,
    ],
    { windowsHide: true, encoding: "utf8", timeout: 30000 },
  )
  assert.equal(child.status, 78, child.stderr)
  const node = new NetworkNode({ directory })
  const status = await node.owner("node.status")
  assert.equal(status.pending_setup, true)
  const remove = fs.rmdirSync
  let claim = ""
  const mock = t.mock.method(fs, "rmdirSync", (...args: Parameters<typeof remove>) => {
    const path = String(args[0])
    if (claim || !path.startsWith(join(directory, ".state.lock.reap-"))) return remove(...args)
    claim = path
    throw Object.assign(new Error("Simulated busy directory"), { code: "EBUSY" })
  })
  syncBuiltinESMExports()
  try {
    const ready = await node.owner("node.recover", { id: status.recovery_id, confirm: true })
    assert.equal(ready.node, status.recovery_id)
    assert.equal(ready.name, "interrupted")
  } finally {
    mock.mock.restore()
    syncBuiltinESMExports()
  }
  assert.ok(claim)
  assert.deepEqual(readdirSync(claim), [])
  assert.equal((await new NetworkNode({ directory }).owner("node.status")).node, status.recovery_id)
})

test("setup ignores only empty lock claim directories and status never removes one", async (t) => {
  const { root } = sandbox(t)
  const claim = ".state.lock.reap-96851486691042-1798572657888123000"
  for (const kind of ["empty", "invalid", "file", "occupied", "link"] as const) {
    const directory = join(root, kind)
    provisionDirectory(directory)
    const path = join(directory, kind === "invalid" ? claim + ".old" : claim)
    if (kind === "link") {
      const target = join(root, "outside")
      mkdirSync(target)
      symlinkSync(target, path, process.platform === "win32" ? "junction" : "dir")
    } else if (kind === "file") writeFileSync(path, "foreign", { mode: 0o600 })
    else {
      mkdirSync(path, { mode: 0o700 })
      if (kind === "occupied") writeFileSync(join(path, "keep"), "foreign", { mode: 0o600 })
    }
    const before = readdirSync(directory)
    const node = new NetworkNode({ directory })
    assert.equal((await node.owner("node.status")).initialized, false)
    assert.deepEqual(readdirSync(directory), before)
    const init = () => node.owner("node.init", { name: "test", confirm: true })
    if (kind === "empty") {
      assert.equal((await init()).initialized, true)
      assert.deepEqual(readdirSync(path), [])
    } else {
      await assert.rejects(init(), { code: "storage" })
      assert.deepEqual(readdirSync(directory), before)
      if (kind === "file") assert.equal(readFileSync(path, "utf8"), "foreign")
      if (kind === "occupied") assert.equal(readFileSync(join(path, "keep"), "utf8"), "foreign")
      if (kind === "link") assert.ok(fs.lstatSync(path).isSymbolicLink())
    }
  }
})

test("a recent incomplete writer lock gives retry advice without being removed early", async (t) => {
  const { root } = sandbox(t)
  const directory = join(root, "network")
  provisionDirectory(directory)
  const lock = join(directory, ".state.lock")
  writeFileSync(lock, "", { mode: 0o600 })
  const node = new NetworkNode({ directory })
  const init = () => node.owner("node.init", { name: "fresh", confirm: true })
  await assert.rejects(init(), { code: "storage", message: /another process.*profile.*retry/i })
  assert.deepEqual(readdirSync(directory), [".state.lock"])
  assert.equal(readFileSync(lock, "utf8"), "")
  const stale = new Date(Date.now() - LOCK_STALE_MS - 1000)
  utimesSync(lock, stale, stale)
  assert.equal((await init()).initialized, true)
})

test("an unrelated temporary file cannot be set aside as a partial first journal", async (t) => {
  const { root } = sandbox(t),
    directory = join(root, "network")
  provisionDirectory(directory)
  const file = join(directory, ".oc.123.1234567890abcdef12345678.tmp")
  writeFileSync(file, "unrelated", { mode: 0o600 })
  const n = new NetworkNode({ directory })
  await assert.rejects(n.owner("node.init", { name: "fresh", confirm: true }), { code: "storage" })
  assert.equal(readFileSync(file, "utf8"), "unrelated")
})
test("a foreign link or unrelated temporary record cannot be consumed by setup recovery", async (t) => {
  const { root } = sandbox(t),
    directory = join(root, "network")
  provisionDirectory(directory)
  const state = initialState({ name: "incomplete", confirm: true }, Date.now())
  createProtected(join(directory, "setup.json"), state)
  const temp = join(directory, ".oc.123.1234567890abcdef12345678.tmp")
  writeFileSync(temp, "unrelated", { mode: 0o600 })
  const n = new NetworkNode({ directory })
  await assert.rejects(n.owner("node.recover", { id: state.id, confirm: true }), { code: "storage" })
  assert.equal(readFileSync(temp, "utf8"), "unrelated")
  writeFileSync(temp, JSON.stringify(state.id))
  linkSync(temp, join(root, "foreign"))
  await assert.rejects(n.owner("node.recover", { id: state.id, confirm: true }), { code: "storage" })
  assert.equal(readFileSync(temp, "utf8"), JSON.stringify(state.id))
})

for (const stage of ["journal", "anchor"])
  test("resume first setup after " + stage + " without generating a different identity", async (t) => {
    const { root } = sandbox(t)
    const directory = join(root, "network")
    provisionDirectory(directory)
    const state = initialState({ name: "incomplete", confirm: true }, Date.now())
    createProtected(join(directory, "setup.json"), state)
    if (stage === "anchor") createProtected(join(directory, "identity.json"), state.id)
    const n = new NetworkNode({ directory })
    assert.equal((await n.owner("node.status")).pending_setup, true)
    await assert.rejects(n.owner("node.init", { name: "other", confirm: true }), { code: "conflict" })
    await assert.rejects(n.owner("node.recover", { id: newId(), confirm: true }), { code: "conflict" })
    const ready = await n.owner("node.recover", { id: state.id, confirm: true })
    assert.equal(ready.node, state.id)
    assert.equal(ready.listening, false)
    assert.equal((await new NetworkNode({ directory }).owner("node.status")).name, state.name)
  })

test("listener and peer endpoint validators require a specific address", () => {
  for (const value of [
    "0.0.0.0",
    "::",
    "0:0:0:0:0:0:0:0",
    "::0.0.0.0",
    "::ffff:0.0.0.0",
    "::ffff:0:0",
    "255.255.255.255",
    "224.0.0.1",
    "ff02::1",
    "::ffff:127.0.0.1",
    "fe80::1%eth1",
    "localhost",
    "localhost:443",
  ]) {
    assert.equal(host(value), false, value)
  }
  for (const value of ["127.0.0.1", "::1", "0:0:0:0:0:0:0:1", "192.168.1.4", "2001:db8::1", "fd55::3"])
    assert.equal(host(value), true, value)
})
test("a removed interface permits confirmed recovery while other bind errors keep the stale record", async (t) => {
  const f = await fixture(t)
  await f.owner("node.configure", { host: "192.0.2.10" })
  const id = newId()
  await f.node.store.transact((s) => {
    s.listener = { id, pid: process.pid, started: 1 }
  })
  let code = "EACCES"
  const listen = t.mock.method(Server.prototype, "listen", function (this: Server) {
    process.nextTick(() => this.emit("error", Object.assign(new Error("bind"), { code })))
    return this
  })
  try {
    for (code of ["EACCES", "EADDRINUSE", "EINVAL"]) {
      await assert.rejects(f.owner("node.recover", { id }), { code: "conflict" })
      assert.equal(f.node.store.snapshot().listener?.id, id)
    }
    code = "EADDRNOTAVAIL"
    const recovered = await f.owner("node.recover", { id })
    assert.equal(recovered.address_missing, true)
    assert.equal(f.node.store.snapshot().listener, null)
    await f.owner("node.configure", { host: "127.0.0.1" })
    await f.node.store.transact((s) => {
      s.listener = { id, pid: process.pid, started: 1 }
    })
    await assert.rejects(
      f.owner("node.recover", { id }),
      { code: "conflict" },
      "a reported address error alone is insufficient",
    )
    assert.equal(f.node.store.snapshot().listener?.id, id)
  } finally {
    listen.mock.restore()
  }
  assert.equal(f.node.store.snapshot().host, "127.0.0.1")
})
test("recovery refuses an occupied endpoint but tolerates a stale record with a reused process ID", async (t) => {
  const f = await listener(t)
  const other = new NetworkNode(f.options)
  f.nodes.push(other)
  const current = await other.owner("node.status")
  assert.equal(current.external, true)
  assert.equal(current.listening, false)
  await assert.rejects(other.owner("node.recover", { id: current.recovery_id, confirm: true }), { code: "conflict" })
  assert.equal((await f.node.owner("node.status")).listening, true)
  await f.owner("node.stop")
  const id = newId()
  await f.node.store.transact((s) => {
    s.listener = { id, started: 1, pid: process.pid }
  })
  await assert.rejects(f.owner("node.start"), { code: "conflict" })
  await assert.rejects(f.owner("node.recover", { id: current.recovery_id }), { code: "conflict" })
  const recovered = await f.owner("node.recover", { id })
  assert.equal(recovered.recovered, true)
  assert.equal(f.node.store.snapshot().listener, null)
  assert.equal((await f.owner("node.start")).listening, true)
})
