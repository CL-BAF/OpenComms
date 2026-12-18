/** Cross-host identity regression fixtures. No provider process or live session. */
import { test, type TestContext } from "node:test"
import assert from "node:assert/strict"
import { linkSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, dirname, join } from "node:path"
import { Writable } from "node:stream"
import { createChannel, joinChannel, sendMessage } from "../../../src/core/engine.js"
import { StateStore } from "../../../src/core/store.js"
import { flushHookOutput, hookFromInput } from "../../../src/adapters/claude-code/hooks.js"
import { runGeminiHook } from "../../../src/adapters/gemini-cli/hook-cli.js"
import { registerProjectMember } from "../../../src/integrations/member-registration.js"
import {
  authorizeMember,
  loadMemberPin,
  matchesProjectPin,
  pinPayload,
  saveMemberPin,
} from "../../../src/mcp/identity.js"

type Host = "claude-code" | "gemini-cli" | "codex"
const member = "reader"
const native = "review-native"
const environment = { OPENCOMMS_MEMBER_ID: member }

function fixture(t: TestContext, host: Host) {
  const temp = realpathSync.native(tmpdir())
  const dir = mkdtempSync(join(temp, "oc-installer review-"))
  t.after(() => {
    const root = realpathSync.native(dir)
    assert.equal(dirname(root), temp)
    assert.ok(basename(root).startsWith("oc-installer review-"))
    rmSync(root, { recursive: true, force: true, maxRetries: 3 })
  })
  for (const key of ["CLAUDE_PROJECT_DIR", "CLAUDE_CODE_SESSION_ID", "CODEX_THREAD_ID", "OPENCOMMS_MEMBER_ID"]) {
    const previous = process.env[key]
    delete process.env[key]
    t.after(() => {
      if (previous === undefined) delete process.env[key]
      else process.env[key] = previous
    })
  }
  const store = new StateStore(dir)
  const state = store.load()
  const row = { channel: "room", worktree: dir, project_id: "fixture", role_prompt: "fixture" }
  assert.ok(createChannel(state, { ...row, session_id: "sender", role: "Sender" }).ok)
  assert.ok(
    joinChannel(state, {
      ...row,
      session_id: member,
      role: "Reader",
      host,
      surface: "mcp",
      delivery_mode: "pull",
    }).ok,
  )
  assert.ok(sendMessage(state, { channel: "room", content: "private fixture" }, "sender").ok)
  store.save(state)
  assert.ok(saveMemberPin(dir, member, host))
  const pin = join(dir, ".opencomms", "pins", member + ".json")
  const before = readFileSync(store.file)
  const hook = (session_id = native) => {
    const input = { cwd: dir, session_id, hook_event_name: "SessionStart" }
    return host === "gemini-cli" ? runGeminiHook(input, dir) : hookFromInput(input, host, dir)
  }
  const expectDenied = async (session_id = native) => {
    const result = await hook(session_id)
    assert.equal(result.hookSpecificOutput, undefined)
    assert.deepEqual(readFileSync(store.file), before, "rejected hook changed channel or delivery state")
  }
  return { store, dir, pin, hook, expectDenied }
}

for (const host of ["claude-code", "gemini-cli"] as const) {
  for (const source of ["per-member", "legacy"] as const) {
    test(host + " hook respects " + source + " native reservations even before their owner joins", async (t) => {
      const { dir, expectDenied } = fixture(t, host)
      const path = source === "legacy" ? "member-pin.json" : "pins/reserved.json"
      writeFileSync(join(dir, ".opencomms", path), pinPayload(dir, "reserved", host, native))
      await expectDenied()
      process.env.OPENCOMMS_MEMBER_ID = member
      await expectDenied()
    })
  }
  test(host + " hooks reject native IDs that cannot be registered by the operator", async (t) => {
    const { expectDenied } = fixture(t, host)
    for (const id of [" padded ", "-option", "embedded\nnewline"]) await expectDenied(id)
  })
}

test("a legacy reservation blocks a competing Codex registration and MCP pin", (t) => {
  const { dir, pin } = fixture(t, "codex")
  const before = readFileSync(pin)
  writeFileSync(join(dir, ".opencomms/member-pin.json"), pinPayload(dir, "reserved", "codex", native))
  const result = registerProjectMember(dir, { memberId: member, host: "codex", nativeSessionId: native })
  assert.equal(result.ok, false)
  assert.deepEqual(readFileSync(pin), before)
  assert.equal(matchesProjectPin(dir, member, "codex", native), false)
})

test("MCP uses the same reservation check for unbound Codex pins and scopes native IDs to the host", (t) => {
  const { dir } = fixture(t, "codex")
  assert.ok(registerProjectMember(dir, { memberId: "reserved", host: "codex", nativeSessionId: native }).ok)
  assert.equal(matchesProjectPin(dir, member, "codex", native), false)
  assert.equal(matchesProjectPin(dir, "reserved", "codex", native), true)
  assert.ok(registerProjectMember(dir, { memberId: "otherHost", host: "claude-code", nativeSessionId: native }).ok)
})

test("malformed Claude environment cannot silently fall back to hook input", async (t) => {
  const { expectDenied } = fixture(t, "claude-code")
  process.env.CLAUDE_CODE_SESSION_ID = "invalid\nid"
  await expectDenied()
})

for (const host of ["claude-code", "codex"] as const) {
  test(host + " malformed native environment is distinct from missing member-only identity", (t) => {
    const { store, dir } = fixture(t, host)
    const state = store.load()
    const variable = host === "codex" ? "CODEX_THREAD_ID" : "CLAUDE_CODE_SESSION_ID"
    assert.equal(authorizeMember(state, environment, host, dir).ok, true)
    assert.equal(authorizeMember(state, { ...environment, [variable]: "invalid\nid" }, host, dir).ok, false)
  })
}

for (const type of ["hardlinked", "ambiguous", "invalid UTF-8"] as const) {
  test(type + " member pin prevents host selection and hook delivery", async (t) => {
    const { dir, pin, expectDenied } = fixture(t, "claude-code")
    if (type === "hardlinked") linkSync(pin, join(dir, "another-file.json"))
    if (type === "ambiguous") writeFileSync(pin, '{"host":"codex","ho\\u0073t":"claude-code","member_id":"reader"}')
    if (type === "invalid UTF-8")
      writeFileSync(
        pin,
        Buffer.concat([
          Buffer.from('{"host":"claude-code","member_id":"reader","detail":"'),
          Buffer.from([0xff]),
          Buffer.from('"}'),
        ]),
      )
    await expectDenied()
    assert.equal(loadMemberPin(dir, member), null)
    assert.equal(matchesProjectPin(dir, member, "claude-code", native), false)
  })
}

test("Gemini registration after SessionStart preserves member-only MCP access and the hook identity", async (t) => {
  const host = "gemini-cli"
  const { dir, store, hook } = fixture(t, host)
  const result = await hook()
  assert.match(result.hookSpecificOutput?.additionalContext ?? "", /private fixture/)
  await flushHookOutput(
    result,
    new Writable({
      write(_chunk, _encoding, done) {
        done()
      },
    }),
  )
  assert.equal(authorizeMember(store.load(), environment, host, dir).ok, true)
  const registered = registerProjectMember(dir, { memberId: member, host })
  assert.equal(registered.ok, true)
  assert.equal(authorizeMember(store.load(), environment, host, dir).ok, true)
  assert.equal(store.load().channels.room?.members[1]?.host_session_id, native)
})

test("an explicit Gemini hook ID either remains compatible with MCP or is refused without changes", (t) => {
  const host = "gemini-cli"
  const { dir, pin, store } = fixture(t, host)
  const previous = readFileSync(pin)
  const state = readFileSync(store.file)
  const result = registerProjectMember(dir, { memberId: member, host, nativeSessionId: native })
  if (!result.ok) {
    assert.deepEqual(readFileSync(pin), previous)
    assert.deepEqual(readFileSync(store.file), state)
  }
  assert.equal(authorizeMember(store.load(), environment, host, dir).ok, true)
})
