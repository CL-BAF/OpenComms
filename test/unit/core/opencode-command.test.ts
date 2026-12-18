/** The OpenCode plugin registers the /OpenComms command and keeps role instructions in one system entry. */
import { test, type TestContext } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { type Config } from "@opencode-ai/plugin"
import { OpenCommsPlugin } from "../../../src/plugin.js"
import { StateStore } from "../../../src/core/store.js"
import { createChannel, joinChannel } from "../../../src/core/engine.js"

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

async function joinedFixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "oc-opencode-command-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const store = new StateStore(dir)
  const shared = { channel: "work", project_id: "p", worktree: dir, role_prompt: "fixture" }
  const linked = {
    ...shared,
    session_id: "linked",
    role: "Worker",
    host: "opencode",
    surface: "cli",
    delivery_mode: "push",
    host_session_id: "linked",
  } as const
  const initial = store.load()
  assert.ok(createChannel(initial, { ...shared, session_id: "lead", role: "Lead" }).ok)
  assert.ok(joinChannel(initial, linked).ok)
  store.save(initial)
  const hooks = await OpenCommsPlugin({
    client: { session: {} },
    project: { id: "p" },
    directory: dir,
    worktree: dir,
  } as never)
  const system = async (sessionID: string, entries: string[] = []) => {
    const output = { system: entries }
    await hooks["experimental.chat.system.transform"]!({ sessionID } as never, output)
    return output.system
  }
  return { system, store, shared }
}

test("system transform appends the role to the last system entry", async (t) => {
  const f = await joinedFixture(t)
  const system = await f.system("linked", ["base"])
  assert.equal(system.length, 1)
  assert.ok(system[0]!.startsWith("base"), "the existing entry stays the beginning of the text")
  assert.ok(system[0]!.includes("## OpenComms role instructions"))
})

test("system transform pushes the role as one entry when system is empty", async (t) => {
  const f = await joinedFixture(t)
  const system = await f.system("linked")
  assert.equal(system.length, 1)
  assert.ok(system[0]!.includes("## OpenComms role instructions"))
})

test("system transform keeps two existing entries with the role in the second", async (t) => {
  const f = await joinedFixture(t)
  const system = await f.system("linked", ["one", "two"])
  assert.equal(system.length, 2)
  assert.equal(system[0]!, "one")
  assert.ok(system[1]!.startsWith("two"))
  assert.ok(system[1]!.includes("## OpenComms role instructions"))
})

test("system transform leaves output.system unchanged for a non-member", async (t) => {
  const f = await joinedFixture(t)
  const system = await f.system("stranger", ["base"])
  assert.deepEqual(system, ["base"])
})

test("system transform joins role blocks for all visible routes into one entry", async (t) => {
  const f = await joinedFixture(t)
  const state = f.store.load()
  assert.ok(createChannel(state, { ...f.shared, channel: "two", session_id: "lead", role: "Lead" }).ok)
  assert.ok(
    joinChannel(state, {
      ...f.shared,
      channel: "two",
      session_id: "linked",
      role: "Reviewer",
      host: "opencode",
      surface: "cli",
      delivery_mode: "push",
      host_session_id: "linked",
    }).ok,
  )
  f.store.save(state)
  const system = await f.system("linked", ["base"])
  assert.equal(system.length, 1)
  assert.ok(system[0]!.startsWith("base"))
  assert.equal(system[0]!.split("## OpenComms role instructions").length - 1, 2)
  assert.ok(system[0]!.includes('You are the Worker on OpenComms channel "work"'))
  assert.ok(system[0]!.includes('You are the Reviewer on OpenComms channel "two"'))
})

async function commandFixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "oc-opencode-command-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const store = new StateStore(dir)
  const hooks = await OpenCommsPlugin({
    client: {
      session: {
        async get() {
          return { data: { id: "linked", directory: dir, projectID: "p" } }
        },
      },
    },
    project: { id: "p" },
    directory: dir,
    worktree: dir,
  } as never)
  const command = async (args: string) => {
    const result = { parts: [] }
    await hooks["command.execute.before"]!(
      { command: "OpenComms", arguments: args, sessionID: "linked" } as never,
      result,
    )
    return result.parts as Array<Record<string, unknown>>
  }
  return { store, command }
}

test("(1) command result parts carry no id, sessionID or messageID after a successful Create", async (t) => {
  const f = await commandFixture(t)
  const parts = await f.command("Create Channel=probe As=Builder RolePrompt=Hello")
  assert.ok(f.store.load().channels.probe, "the channel must be created")
  assert.equal(parts.length, 1, "exactly one part must be pushed")
  for (const part of parts) {
    assert.equal(part.id, undefined, "part must have no id property")
    assert.equal(part.sessionID, undefined, "part must have no sessionID property")
    assert.equal(part.messageID, undefined, "part must have no messageID property")
  }
  assert.ok((parts[0]!.text as string).startsWith("OpenComms: "), "the text must start with 'OpenComms: '")
})

test("(2) arguments wrapped in one outer pair of quotes still create the channel", async (t) => {
  const f = await commandFixture(t)
  const parts = await f.command('"Create Channel=probe As=Builder RolePrompt=Hello"')
  assert.ok(f.store.load().channels.probe, "the channel must be created")
  assert.ok((parts[0]!.text as string).startsWith("OpenComms: "), "a result must be pushed")
})

test("(3) RolePrompt with inner quotes is stored verbatim when arguments are unquoted", async (t) => {
  const f = await commandFixture(t)
  await f.command('Create Channel=probe As=Builder RolePrompt="two words"')
  const member = f.store.load().channels.probe!.members.find((m) => m.session_id === "linked")
  assert.equal(member?.role_prompt, "two words", "inner quotes must be parsed, not stripped by the outer-quote rule")
})
