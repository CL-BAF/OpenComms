#!/usr/bin/env node
/** Cross-check two trusted local CLI builds with fresh identities. Only loopback sockets are used. */
import assert from "node:assert/strict"
import { mkdtempSync, realpathSync, rmSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, dirname, join } from "node:path"
import { smokeNetwork } from "./smoke-network.mjs"

const [a, b, flag] = process.argv.slice(2)
assert.ok(
  a &&
    b &&
    !a.startsWith("-") &&
    !b.startsWith("-") &&
    (process.argv.length === 4 || (process.argv.length === 5 && flag === "--ipv6")),
  "Usage: node scripts/test-network-pair.mjs FIRST_CLI SECOND_CLI [--ipv6]",
)

function build(file) {
  const path = realpathSync.native(file)
  assert.ok(statSync(path).isFile(), "Choose an installed CLI script or standalone executable.")
  return path.endsWith(".js") ? { executable: process.execPath, prefix: [path] } : { executable: path, prefix: [] }
}

const first = build(a)
const second = build(b)
const temp = realpathSync.native(tmpdir())
for (const [sender, receiver] of [
  [first, second],
  [second, first],
]) {
  const root = mkdtempSync(join(temp, "opencomms-pair-"))
  const original = statSync(root)
  try {
    await smokeNetwork(sender.executable, sender.prefix, root, { ...receiver, ipv6: flag === "--ipv6" })
    console.log(sender === first ? "A to B passed" : "B to A passed", flag ? "IPv4 and IPv6 loopback" : "IPv4 loopback")
  } finally {
    assert.equal(realpathSync.native(root), root)
    assert.equal(dirname(root), temp)
    assert.ok(basename(root).startsWith("opencomms-pair-"))
    const current = statSync(root)
    assert.equal(current.dev, original.dev)
    assert.equal(current.ino, original.ino)
    rmSync(root, { recursive: true, force: true, maxRetries: 4 })
  }
}
