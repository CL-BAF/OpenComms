import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, writeFileSync, readFileSync, rmSync, mkdirSync, symlinkSync, existsSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Writable } from "node:stream"
import { installClaudeCode, registerProjectMember } from "../../../src/adapters/claude-code/install.js"
import { flushHookOutput, hookFromInput } from "../../../src/adapters/claude-code/hooks.js"
import { uninstallClaudeCode } from "../../../src/integrations/adapters/claude-code.js"
import { createChannel, joinChannel, sendMessage } from "../../../src/core/engine.js"
import { StateStore } from "../../../src/core/store.js"
import { loadMemberPin, pinnedMember, saveMemberPin } from "../../../src/mcp/identity.js"
import { runCli } from "../../../src/cli/main.js"
import { scrubHostIdentityEnv } from "./host-env.js"

scrubHostIdentityEnv()

const temp = () => mkdtempSync(join(tmpdir(), "oc host fixture "))
const host = "claude-code"
const session = "fixture-active"
function seed(root: string) {
  const store = new StateStore(root)
  const state = store.load()
  const row = { role_prompt: "fixture", project_id: "p", worktree: root }
  for (const channel of ["a", "b"]) {
    assert.ok(createChannel(state, { ...row, session_id: "sender", role: "Sender", channel }).ok)
    assert.ok(
      joinChannel(state, {
        ...row,
        channel,
        session_id: "reader",
        role: "Reader",
        host,
        surface: "mcp",
        delivery_mode: "pull",
      }).ok,
    )
    assert.ok(sendMessage(state, { channel, content: "fixture " + channel }, "sender").ok)
  }
  store.save(state)
  assert.ok(saveMemberPin(root, "reader", host))
  return store
}
const invoke = (cwd: string, event = "SessionStart", id = session, projectDir = cwd) =>
  hookFromInput({ session_id: id, cwd, hook_event_name: event }, host, projectDir)
const capture = () =>
  new Writable({
    write(_data, _encoding, cb) {
      cb()
    },
  })

test("hooks bind all rows once and only commit after successful output", async () => {
  const root = temp()
  try {
    const store = seed(root)
    const result = await invoke(root)
    assert.match(result.hookSpecificOutput?.additionalContext ?? "", /fixture a/)
    assert.match(result.hookSpecificOutput?.additionalContext ?? "", /fixture b/)
    assert.ok(Object.values(store.load().channels).every((c) => c.members[1]?.host_session_id === session))
    assert.ok(Object.values(store.load().messages).every((m) => m.delivery_status === "in_flight"))
    await flushHookOutput(result, capture())
    assert.ok(Object.values(store.load().messages).every((m) => m.delivery_status === "delivered"))
    await invoke(root, "SessionEnd")
    assert.ok(Object.values(store.load().channels).every((c) => c.members[1]?.stale))
    await invoke(root, "UserPromptSubmit", "other")
    assert.ok(Object.values(store.load().channels).every((c) => c.members[1]?.stale))
    await invoke(root)
    assert.ok(Object.values(store.load().channels).every((c) => !c.members[1]?.stale))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
test("broken hook output leaves uncertainty and never replays at another boundary", async () => {
  const root = temp()
  try {
    const store = seed(root)
    const result = await invoke(root)
    await assert.rejects(
      flushHookOutput(
        result,
        new Writable({
          write(_data, _enc, cb) {
            cb(new Error("broken pipe"))
          },
        }),
      ),
      /broken pipe/,
    )
    assert.ok(Object.values(store.load().messages).every((m) => m.delivery_status === "uncertain"))
    assert.equal((await invoke(root, "Stop")).hookSpecificOutput, undefined)
    assert.deepEqual(store.load().delivered_to, {})
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
test("hook inputs cannot reselect another project, steal a bound member, or self-continue an active Stop hook", async () => {
  const root = temp(),
    other = temp()
  const before = process.env.OPENCOMMS_MEMBER_ID
  try {
    const store = seed(root)
    assert.deepEqual(await invoke(root, "SessionStart", session, other), {})
    assert.equal(store.load().channels.a!.members[1]!.host_session_id, null)
    const first = await invoke(root)
    await flushHookOutput(first, capture())
    process.env.OPENCOMMS_MEMBER_ID = "reader"
    await invoke(root, "SessionStart", "someone-else")
    assert.ok(Object.values(store.load().channels).every((c) => c.members[1]!.host_session_id === session))
    await store.update((s) => {
      s.channels.a!.cooldown_until = {}
      assert.ok(sendMessage(s, { channel: "a", content: "follow-up" }, "sender").ok)
    })
    const output = await hookFromInput(
      { session_id: session, cwd: root, hook_event_name: "Stop", stop_hook_active: true },
      host,
      root,
    )
    assert.deepEqual(output, {})
    assert.equal(store.load().queues.reader!.length, 1)
    const follow = await invoke(root, "UserPromptSubmit")
    assert.match(follow.hookSpecificOutput?.additionalContext ?? "", /follow-up/)
    await flushHookOutput(follow, capture())
  } finally {
    if (before === undefined) delete process.env.OPENCOMMS_MEMBER_ID
    else process.env.OPENCOMMS_MEMBER_ID = before
    rmSync(root, { recursive: true, force: true })
    rmSync(other, { recursive: true, force: true })
  }
})
test("fresh install and install-member replace only the placeholder and preserve separate IDs", () => {
  const root = temp()
  try {
    assert.ok(installClaudeCode(root).ok)
    assert.equal(existsSync(join(root, ".opencomms/state.json")), false)
    const result = runCli([
      "install-member",
      "--project",
      root,
      "--host",
      host,
      "--id",
      "me",
      "--role",
      "Engineer",
      "--session",
      session,
    ])
    assert.equal(result.code, 0, result.output)
    assert.equal(loadMemberPin(root, "me")?.host_session_id, session)
    const file = join(root, ".mcp.json")
    const config = JSON.parse(readFileSync(file, "utf8")).mcpServers.opencomms
    assert.equal(config.env.OPENCOMMS_NO_SPAWN, "1")
    assert.equal(config.env.OPENCOMMS_MEMBER_ID, "me")
    assert.equal(config.env.OPENCOMMS_MEMBER_ROLE, "Engineer")
    assert.equal(JSON.stringify(config).includes(session), false)
    assert.equal(registerProjectMember(root, { host }).ok, false)
    assert.equal(registerProjectMember(root, { host, memberId: "alt", nativeSessionId: session }).ok, false)
    assert.ok(registerProjectMember(root, { host, memberId: "alt" }).ok)
    assert.ok(installClaudeCode(root).ok)
    assert.deepEqual(JSON.parse(readFileSync(file, "utf8")).mcpServers.opencomms, config)
    assert.equal(registerProjectMember(root, { host: "codex", memberId: "me" }).ok, false)
    assert.equal(loadMemberPin(root, "me")?.host, host)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
test("custom, duplicate or malformed MCP sections are preserved and no partial pin is published", () => {
  const root = temp()
  try {
    const file = join(root, ".mcp.json")
    for (const raw of [
      '{"mcpServers":{"opencomms":{"command":"custom"}}}',
      '{"mcpServers":[]}',
      '{"mcpServers":{},"mcpServers":{}}',
    ]) {
      writeFileSync(file, raw)
      assert.equal(installClaudeCode(root).ok, false)
      assert.equal(registerProjectMember(root, { host, memberId: "first" }).ok, false)
      assert.equal(existsSync(join(root, ".opencomms/pins/first.json")), false)
      assert.equal(existsSync(join(root, ".claude/settings.json")), false)
      assert.equal(uninstallClaudeCode(root).ok, false)
      assert.equal(readFileSync(file, "utf8"), raw)
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
test("copied member pins explain the folder mismatch and do not reserve a new identity", (t) => {
  const root = temp(),
    copy = temp()
  t.after(() => {
    rmSync(root, { recursive: true, force: true })
    rmSync(copy, { recursive: true, force: true })
  })
  assert.ok(registerProjectMember(root, { host, memberId: "first", nativeSessionId: session }).ok)
  const file = join(".opencomms", "pins", "first.json")
  const original = readFileSync(join(root, file))
  mkdirSync(join(copy, ".opencomms", "pins"), { recursive: true })
  writeFileSync(join(copy, file), original)
  assert.equal(loadMemberPin(copy, "first"), null)
  for (const adapter of ["claude-code", "codex", "gemini-cli", "claude-desktop"]) {
    const result = runCli(["install-member", "--project", copy, "--host", adapter, "--id", "another"])
    assert.notEqual(result.code, 0)
    assert.match(result.output, /copied or moved/i)
    assert.match(result.output, /original folder/i)
    assert.ok(!result.output.includes(root) && !result.output.includes(session))
    assert.deepEqual(readFileSync(join(copy, file)), original)
    assert.equal(existsSync(join(copy, ".opencomms", "pins", "another.json")), false)
  }
  writeFileSync(join(copy, file), "{")
  const invalid = registerProjectMember(copy, { host, memberId: "another" })
  assert.equal(invalid.ok, false)
  if (!invalid.ok) {
    assert.match(invalid.reason, /pin registry is invalid or ambiguous/i)
    assert.doesNotMatch(invalid.reason, /copied or moved/i)
  }
})

test("pin registries reject directory redirects, reserved keys and placeholder identities", () => {
  const root = temp(),
    other = temp()
  try {
    mkdirSync(join(root, ".opencomms"))
    symlinkSync(other, join(root, ".opencomms/pins"), process.platform === "win32" ? "junction" : "dir")
    assert.equal(saveMemberPin(root, "member", host), false)
    assert.equal(registerProjectMember(root, { host, memberId: "member" }).ok, false)
    assert.equal(existsSync(join(other, "member.json")), false)
    for (const key of [
      "__proto__",
      "operator",
      "constructor",
      "<set by: opencomms install-member>",
      "..",
      "a/b",
      "con",
    ]) {
      assert.equal(pinnedMember({ OPENCOMMS_MEMBER_ID: key }), null)
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
    rmSync(other, { recursive: true, force: true })
  }
})
