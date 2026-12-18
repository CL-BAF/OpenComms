/** The OpenCode plugin registers the /OpenComms command and never overrides user commands. */
import { test, type TestContext } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { type Config } from "@opencode-ai/plugin"
import { OpenCommsPlugin } from "../../../src/plugin.js"

async function plugin(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "oc-opencode-command-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return OpenCommsPlugin({
    client: { session: {} },
    project: { id: "p" },
    directory: dir,
    worktree: dir,
  } as never)
}

test("config adds the OpenComms command to an empty config", async (t) => {
  const hooks = await plugin(t)
  const input: Config = {}
  await hooks.config!(input)
  assert.ok(input.command?.OpenComms, "command.OpenComms must be registered")
  assert.match(input.command!.OpenComms.template, /\$ARGUMENTS/)
  assert.ok(input.command!.OpenComms.description?.length, "description must not be empty")
})

test("config leaves an existing user OpenComms command exactly unchanged", async (t) => {
  const hooks = await plugin(t)
  const userCommand = { template: "custom $ARGUMENTS", description: "mine" }
  const input: Config = { command: { OpenComms: userCommand } }
  await hooks.config!(input)
  assert.equal(input.command?.OpenComms, userCommand)
  assert.equal(input.command!.OpenComms.template, "custom $ARGUMENTS")
  assert.equal(input.command!.OpenComms.description, "mine")
})

test("config preserves other existing commands", async (t) => {
  const hooks = await plugin(t)
  const input: Config = { command: { Help: { template: "help $ARGUMENTS" } } }
  await hooks.config!(input)
  assert.deepEqual(input.command?.Help, { template: "help $ARGUMENTS" })
  assert.ok(input.command?.OpenComms, "the plugin command is still added")
})

test("calling config twice yields the same result", async (t) => {
  const hooks = await plugin(t)
  const input: Config = {}
  await hooks.config!(input)
  const once = JSON.parse(JSON.stringify(input))
  await hooks.config!(input)
  assert.deepEqual(input, once)
})
