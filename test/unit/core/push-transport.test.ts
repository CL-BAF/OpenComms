/** Exercise the installed stdio and shell protocols with disposable project
 * bindings. No provider binary, network listener or account is involved. */
import { test, type TestContext } from "node:test"
import assert from "node:assert/strict"
import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process"
import { once } from "node:events"
import { appendFileSync, mkdtempSync, realpathSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { createInterface } from "node:readline"
import { setTimeout as wait } from "node:timers/promises"
import { createChannel, sendMessage } from "../../../src/core/engine.js"
import { StateStore } from "../../../src/core/store.js"
import { installClaudeCode, registerProjectMember } from "../../../src/adapters/claude-code/install.js"

const host = "claude-code"
const cli = resolve("dist/cli/main.js")
const native = "fixture-claude-session"
const member = "reviewer"

async function eventually<T>(predicate: () => T | undefined): Promise<T> {
  const deadline = Date.now() + 6000
  do {
    const value = predicate()
    if (value !== undefined) return value
    await wait(25)
  } while (Date.now() < deadline)
  throw new Error("No response from the linked connector")
}

function setup(t: TestContext) {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "ocm-push-")))
  const children: ChildProcessWithoutNullStreams[] = []
  t.after(async () => {
    for (const child of children) {
      if (child.exitCode === null && child.signalCode === null) {
        const done = once(child, "close")
        child.kill()
        await done
      }
    }
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
  })
  const install = installClaudeCode(dir)
  assert.equal(install.ok, true, install.warnings.join("; "))
  const bound = registerProjectMember(dir, { host, memberId: member, nativeSessionId: native })
  assert.ok(bound.ok)
  const env = {
    SYSTEMROOT: process.env.SYSTEMROOT,
    HOME: dir,
    USERPROFILE: dir,
    LOCALAPPDATA: dir,
    APPDATA: dir,
    TEMP: dir,
    TMP: dir,
    TMPDIR: dir,
    OPENCOMMS_NO_SPAWN: "1",
    OPENCOMMS_MEMBER_ID: member,
    CLAUDE_CODE_SESSION_ID: native,
    CLAUDE_PROJECT_DIR: dir,
  }
  const store = new StateStore(dir)
  const state = store.load()
  for (const channel of ["link", "history"]) {
    assert.ok(
      createChannel(state, {
        channel,
        role: "Lead",
        role_prompt: "Test only",
        session_id: "lead",
        worktree: dir,
        project_id: "local-project",
      }).ok,
    )
    state.channels[channel]!.delivery_cooldown_ms = 0
  }
  store.save(state)
  const send = async (text: string, channel = "link") => {
    const s = await store.update((state) => {
      const result = sendMessage(state, { channel, content: text, to: member }, "lead")
      assert.ok(result.ok, result.message)
    })
    return s.queues[member]!.at(-1)!
  }
  const invoke = (args: string[], input?: string) => {
    const result = spawnSync(process.execPath, args, {
      env,
      cwd: dir,
      input,
      encoding: "utf8",
      windowsHide: true,
      timeout: 8000,
    })
    assert.equal(result.status, 0, result.stderr + result.stdout)
    return JSON.parse(result.stdout)
  }
  const linked = (action: string, channel: string, ...args: string[]) =>
    invoke([cli, "linked", action, channel, "--host", host, ...args])
  const launch = (args: string[], extra: NodeJS.ProcessEnv = {}) => {
    const child = spawn(process.execPath, args, { cwd: dir, env: { ...env, ...extra }, windowsHide: true })
    children.push(child)
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
    let errors = ""
    child.stderr.on("data", (data) => {
      errors += data
    })
    const read = async () => {
      const line = await lines.next()
      assert.equal(line.done, false, errors)
      return JSON.parse(line.value)
    }
    const write = (request: object) => child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...request }) + "\n")
    return { child, read, write, errors: () => errors }
  }
  const mcp = (extra: NodeJS.ProcessEnv = {}) =>
    launch([join(dir, ".opencomms", "opencomms-mcp.mjs"), dir, "--host", host], extra)
  return { dir, store, send, invoke, linked, launch, mcp }
}

test(
  "installed Claude stdio advertises opt-in channel events and wakes an idle reader with no peer text",
  { timeout: 15000 },
  async (t) => {
    const f = setup(t)
    const server = f.mcp({ OPENCOMMS_CLAUDE_CHANNEL: "1" })
    server.write({ method: "initialize", id: 1, params: { protocolVersion: "2025-11-25" } })
    const init = await server.read()
    assert.deepEqual(init.result.capabilities.experimental, { "claude/channel": {} })
    assert.match(init.result.instructions, /opencomms_pull/)
    server.write({ method: "notifications/initialized" })
    server.write({
      method: "tools/call",
      id: 2,
      params: {
        name: "opencomms_join",
        arguments: { channel: "link", role: "Reviewer", role_prompt: "Check the wake", push: true },
      },
    })
    const response = await server.read()
    assert.equal(response.result.isError, false, JSON.stringify(response))
    assert.equal(f.store.load().channels.link!.members[1]!.delivery_mode, "push")
    const messageId = await f.send("Private peer payload")
    // No further requests to the server until the unsolicited event arrives.
    const event = await server.read()
    assert.equal(event.method, "notifications/claude/channel")
    assert.equal(event.id, undefined)
    assert.equal(event.params.meta.channel, "link")
    assert.match(event.params.meta.wake_id, /^[0-9a-f]{32}$/)
    assert.doesNotMatch(JSON.stringify(event), /Private peer payload|fixture-claude-session/)
    assert.equal(f.store.load().messages[messageId]!.delivery_status, "pending")
    server.write({ method: "tools/call", id: 3, params: { name: "opencomms_pull", arguments: event.params.meta } })
    const delivered = await server.read()
    assert.equal(delivered.result.isError, false, JSON.stringify(delivered))
    assert.match(delivered.result.content[0].text, /Private peer payload/)
    server.write({ method: "tools/call", id: 4, params: { name: "opencomms_pull", arguments: event.params.meta } })
    assert.equal((await server.read()).result.isError, true)
    assert.equal(f.store.load().messages[messageId]!.delivery_method, "push")
    const done = once(server.child, "close")
    server.child.stdin.end()
    assert.deepEqual(await done, [0, null])
  },
)

test(
  "MCP initialization alone or a missing or conflicting native binding cannot enable push",
  { timeout: 15000 },
  async (t) => {
    const f = setup(t)
    for (const extra of [
      {},
      { OPENCOMMS_CLAUDE_CHANNEL: "1", CLAUDE_CODE_SESSION_ID: "other" },
      { OPENCOMMS_CLAUDE_CHANNEL: "1", CLAUDE_CODE_SESSION_ID: undefined },
    ]) {
      const server = f.mcp(extra)
      server.write({ method: "initialize", id: 1, params: { protocolVersion: "2025-11-25" } })
      assert.deepEqual((await server.read()).result.capabilities, { tools: {} })
      server.write({ method: "notifications/initialized" })
      server.write({
        method: "tools/call",
        id: 2,
        params: {
          name: "opencomms_join",
          arguments: { channel: "link", role: "Reviewer", role_prompt: "Test", push: true },
        },
      })
      assert.equal((await server.read()).result.isError, true)
      const done = once(server.child, "close")
      server.child.stdin.end()
      assert.deepEqual(await done, [0, null])
    }
    assert.equal(f.store.load().channels.link!.members.length, 1)
  },
)

test(
  "Claude Monitor emits one short event, hook delivery stays scoped and unwatch leaves the member in place",
  { timeout: 15000 },
  async (t) => {
    const f = setup(t)
    for (const channel of ["history", "link"])
      f.linked("join", channel, "--role", "Reviewer", "--role-prompt", "Fixture role")
    const initial = f.store.load().channels.link!.members[1]!
    const watcher = f.launch([cli, "linked", "watch", "link", "--host", host])
    await eventually(() => (f.store.load().channels.link!.members[1]?.delivery_mode === "push" ? true : undefined))
    assert.equal(f.store.load().channels.history!.members[1]!.delivery_mode, "pull")
    const id = await f.send("Current peer payload")
    const event = await watcher.read()
    assert.equal(event.channel, "link")
    assert.match(event.content, /linked pull link --host claude-code --wake-id/)
    assert.doesNotMatch(JSON.stringify(event), /Current peer payload/)
    const old = await f.send("Historical mail", "history")
    const hook = f.invoke(
      [join(f.dir, ".opencomms", "claude-code-hooks.mjs"), "auto", f.dir],
      JSON.stringify({ hook_event_name: "UserPromptSubmit", session_id: native, cwd: f.dir }),
    )
    assert.match(hook.hookSpecificOutput.additionalContext, /Historical mail/)
    assert.doesNotMatch(hook.hookSpecificOutput.additionalContext, /Current peer payload/)
    assert.equal(f.store.load().messages[old]!.delivery_method, "pull")
    const payload = f.linked("pull", "link", "--wake-id", event.wake_id)
    assert.deepEqual(payload.data.message_ids, [id])
    assert.equal(f.store.load().messages[id]!.delivery_method, "push")
    const done = once(watcher.child, "close")
    assert.equal(f.linked("unwatch", "link").delivery_mode, "pull")
    assert.deepEqual(await done, [0, null])
    assert.deepEqual(f.store.load().channels.link!.members[1], initial)
  },
)

test(
  "re-arming Monitor retires its predecessor and an MCP channel cannot steal the next notification",
  { timeout: 15000 },
  async (t) => {
    const f = setup(t)
    f.linked("join", "link", "--role", "Reviewer", "--role-prompt", "Test")
    const args = [cli, "linked", "watch", "link", "--host", host]
    const first = f.launch(args)
    const firstId = await eventually(() => f.store.load().channels.link!.members[1]?.push_receiver)
    const server = f.mcp({ OPENCOMMS_CLAUDE_CHANNEL: "1" })
    server.write({ method: "initialize", id: 1, params: { protocolVersion: "2025-11-25" } })
    await server.read()
    server.write({ method: "notifications/initialized" })
    const retired = once(first.child, "close")
    const next = f.launch(args)
    assert.deepEqual(await retired, [0, null])
    assert.notEqual(f.store.load().channels.link!.members[1]?.push_receiver, firstId)
    const id = await f.send("Only the current Monitor should wake")
    const notice = await next.read()
    const result = f.linked("pull", "link", "--wake-id", notice.wake_id)
    assert.deepEqual(result.data.message_ids, [id])
    server.write({ method: "ping", id: 2 })
    assert.equal((await server.read()).id, 2)
    const done = once(next.child, "close")
    f.linked("unwatch", "link")
    assert.deepEqual(await done, [0, null])
    assert.equal(f.store.load().channels.link!.members[1]?.push_receiver, undefined)
    server.child.stdin.end()
  },
)

test(
  "Codex terminal pairing is single-use, bound to the approved membership and grants no shell access",
  { timeout: 15000 },
  async (t) => {
    const f = setup(t)
    const thread = "019b4762-82f8-7121-935a-c0bb45705c57"
    const id = "codex-receiver"
    assert.ok(registerProjectMember(f.dir, { host: "codex", memberId: id, nativeSessionId: thread }).ok)
    // No queue operation runs in this test. A native test executable is
    // supplied only to exercise configuration and pairing checks.
    const operator = {
      SYSTEMROOT: process.env.SYSTEMROOT,
      HOME: f.dir,
      USERPROFILE: f.dir,
      OPENCOMMS_CODEX_QUEUE_BIN: process.execPath,
    }
    const env = { ...operator, CODEX_THREAD_ID: thread }
    const run = (args: string[], asOwner = true, code = 0) => {
      const child = spawnSync(process.execPath, [cli, ...args], {
        cwd: f.dir,
        env: asOwner ? env : operator,
        encoding: "utf8",
        windowsHide: true,
        timeout: 3000,
      })
      assert.equal(child.status, code, child.stdout + child.stderr)
      assert.ok(!child.stdout.includes(thread))
      return child.stdout
    }
    const action = (verb: string, ...args: string[]) => ["linked", verb, "link", "--host", "codex", ...args]
    run(action("join", "--role", "Coordinator", "--role-prompt", "Fixture only"))
    run(action("pair"), false, 4)
    const pair = () =>
      JSON.parse(run(action("pair")))
        .command.split(" ")
        .slice(1)
    const first = pair()
    const status = () => run(["init", "--status", "--channel", "link", "--host", "codex", "--id", id, "--json"])
    const pending = status()
    assert.equal(JSON.parse(pending).pairing_pending, true)
    assert.equal(JSON.parse(pending).configured_receiver, undefined)
    assert.ok(!pending.includes(first.at(-1)))
    assert.equal(f.store.load().channels.link!.members[1]!.delivery_mode, "pull")
    run([...first, "--host", "other"], false, 2)
    run(
      first.map((arg: string) => (arg === "link" ? "history" : arg)),
      false,
      3,
    )
    run([...first.slice(0, -1), "f".repeat(32)], false, 3)
    appendFileSync(join(f.dir, ".opencomms", "pins", id + ".json"), " ")
    run(first, false, 3)
    const replaced = pair()
    run(action("unwatch"))
    run(replaced, false, 3)
    const fresh = pair()
    const client = f.launch([cli, ...fresh], {
      ...operator,
      CLAUDE_CODE_SESSION_ID: undefined,
      CLAUDE_PROJECT_DIR: undefined,
      OPENCOMMS_NO_SPAWN: undefined,
      OPENCOMMS_MEMBER_ID: undefined,
    })
    await eventually(() => (f.store.load().channels.link!.members[1]!.delivery_mode === "push" ? true : undefined))
    assert.equal(f.store.load().channels.link!.members[1]!.push_pairing, undefined)
    const running = status()
    assert.equal(JSON.parse(running).pairing_pending, undefined)
    assert.equal(JSON.parse(running).configured_receiver, "watch")
    assert.ok(!running.includes(f.store.load().channels.link!.members[1]!.push_receiver!))
    run(fresh, false, 3)
    run(action("pull"), false, 4)
    const done = once(client.child, "close")
    run(action("unwatch"))
    assert.deepEqual(await done, [0, null])
  },
)
