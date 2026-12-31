import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { test } from "node:test"
import { BRIDGE_COMMANDS } from "../../../src/orchestrator/bridge.js"
import { parseNetwork } from "../../../src/cli/network.js"
import { ACTION_ROUTES } from "../../../src/gui/contracts.js"
import { NETWORK_CLIENTS } from "../../../src/integrations/network-profiles.js"
import { AGENT_METHODS, OWNER_METHODS, isAgentMethod, isOwnerMethod, validate } from "../../../src/network/contract.js"

test("the operator inventory documents each shared route and bridge-only command", () => {
  const audit = readFileSync("docs/GUI_ACTION_AUDIT.md", "utf8")
  const inventory = audit.split("## Operator actions")[1]!.split("\n## ")[0]!
  const columns = inventory
    .split(/\r?\n/)
    .filter((line) => line.startsWith("| "))
    .map((line) => line.split("|")[2]!)
  const shared = new Set<string>(ACTION_ROUTES.map(({ command }) => command))
  const quoted = (command: string) => String.fromCharCode(96) + command + String.fromCharCode(96)
  for (const command of shared)
    assert.ok(
      columns.some((col) => col.includes(quoted(command))),
      command,
    )
  for (const command of BRIDGE_COMMANDS)
    if (!shared.has(command)) assert.ok(audit.split("## Operator actions")[0]!.includes(quoted(command)), command)
})

test("v1 reference covers each agent field, operator operation, console route and client profile", () => {
  const api = readFileSync("docs/NETWORK_API.md", "utf8")
  const entries = api.split(/\r?\n/).filter((row) => row.startsWith("| "))
  const code = (name: string) => String.fromCharCode(96) + name + String.fromCharCode(96)
  for (const [method, spec] of Object.entries(AGENT_METHODS)) {
    const row = entries.find((line) => line.startsWith("| " + code(method) + " |"))
    assert.ok(row, method)
    const input = row.split("|")[2]!
    for (const name of Object.keys(spec.fields)) assert.ok(input.includes(code(name)), method + " " + name)
  }
  for (const method of Object.keys(OWNER_METHODS))
    assert.ok(
      entries.some((line) => line.includes(code(method))),
      method,
    )
  const consoleDoc = readFileSync("docs/orchestrator-api.md", "utf8").split(/\r?\n/)
  for (const { command, method, path } of ACTION_ROUTES) {
    if (command.startsWith("network_"))
      assert.ok(
        consoleDoc.some((line) => line.includes(code(method + " " + path)) && line.includes(code(command))),
        command,
      )
  }
  const matrix = readFileSync("docs/NETWORK_ADAPTERS.md", "utf8").split(/\r?\n/)
  for (const name of Object.keys(NETWORK_CLIENTS))
    assert.ok(
      matrix.some((row) => row.startsWith("| ") && row.split("|")[1]?.includes(code(name))),
      name,
    )
})

test("the single- and two-node guide uses current CLI options and v1 method schemas", async () => {
  const doc = readFileSync("docs/NETWORK_SETUP.md", "utf8")
  const aliases = new Map([
    ["init", "node.init"],
    ["status", "node.status"],
    ["serve", "node.start"],
  ])
  const files = { WRITER_FILE: resolve("private writer.json"), REVIEWER_FILE: resolve("private reviewer.json") }
  const samples: Record<string, string> = {
    ...files,
    A_NODE_ID: "a".repeat(32),
    B_NODE_ID: "b".repeat(32),
    MESSAGE_ID: "c".repeat(32),
    INVITATION_FILE: "invite-" + "d".repeat(32) + ".json",
  }
  const methods = new Set<string>()
  for (const line of doc.split(/\r?\n/)) {
    if (!line.startsWith("opencomms network ")) continue
    const [verb, ...tokens] = line.slice("opencomms network ".length).match(/"[^"]+"|\S+/g) ?? []
    assert.ok(verb, line)
    if (verb === "help") continue
    const method = aliases.get(verb) ?? verb
    const args = tokens
      .filter((t) => t !== "--json")
      .map((t) => t.replace(/^"|"$/g, "").replace(/[A-Z_]+/g, (k) => samples[k] ?? k))
    assert.ok(isAgentMethod(method) || isOwnerMethod(method) || method === "watch", line)
    const parsed = await parseNetwork(method, args)
    if (method !== "watch") validate(method, parsed.params)
    if (isOwnerMethod(method)) assert.equal(parsed.client, undefined, line)
    else assert.ok(Object.values(files).includes(parsed.client!.credential), line)
    methods.add(method)
  }
  for (const name of [
    "node.init",
    "node.start",
    "agents.register",
    "channels.create",
    "permissions.grant",
    "peers.invite",
    "peers.accept",
    "peers.check",
    "messages.send",
    "messages.inbox",
    "messages.ack",
    "messages.history",
    "watch",
  ])
    assert.ok(methods.has(name), name)
})
