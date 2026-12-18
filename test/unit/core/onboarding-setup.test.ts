import { test, type TestContext } from "node:test"
import assert from "node:assert/strict"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { basename, dirname, join } from "node:path"
import { tmpdir } from "node:os"
import { guidedInit, onboardingCommand } from "../../../src/cli/onboarding.js"
import { commitDelivery, drainQueue, joinChannel, sendMessage, sendOperatorMessage } from "../../../src/core/engine.js"
import { StateStore } from "../../../src/core/store.js"
import { loadMemberPin, pinPayload } from "../../../src/mcp/identity.js"

function setup(t: TestContext) {
  const parent = realpathSync.native(tmpdir())
  const dir = mkdtempSync(join(parent, "onboarding project "))
  t.after(() => {
    assert.equal(dirname(realpathSync.native(dir)), parent)
    assert.ok(basename(dir).startsWith("onboarding project "))
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
  })
  const init = (...args: string[]) => onboardingCommand("init", [...args, "--json"], dir)
  return { dir, init, store: new StateStore(dir) }
}

test("noninteractive discovery, status and unverified checks never enroll a member or create state", async (t) => {
  const { dir, init } = setup(t)
  const summary = await init("--project", dir)
  assert.equal(summary.code, 0)
  const data = JSON.parse(summary.output)
  assert.ok(data.providers.some((p: { id: string }) => p.id === "claude-code"))
  for (const p of data.providers) {
    assert.equal(p.runtime, "unknown")
    assert.equal(p.authentication, "unverified")
    assert.equal(p.model_communication, "unverified")
  }
  const resume = await init("--host", "codex", "--id", "writer", "--status")
  assert.equal(JSON.parse(resume.output).pin, "absent")
  assert.equal((await init("--verify", "--channel", "review", "--id", "writer")).code, 1)
  assert.equal((await onboardingCommand("init", ["--non-interactive"], dir)).code, 0)
  assert.deepEqual(readdirSync(dir), [])
})

test("malformed options and unsafe combinations fail before applying valid actions", async (t) => {
  const { dir, init } = setup(t)
  for (const args of [
    ["--install", "--host", "codex", "--id", "operator"],
    ["--install", "--host", "claude-code", "--host", "codex"],
    ["--install", "--host", "codex", "--channel", "../other"],
    ["--install", "--host", "codex", "--session", "private-input"],
    ["--install", "--host", "unknown"],
    ["--id", "writer", "--host", "opencode"],
    ["--channel", "none", "--create-channel", "--verify"],
    ["--channel", "none", "--create-channel", "--status"],
    ["--project", dirname(dir), "--create-channel", "--channel", "one"],
    ["--create-channel", "--channel", "one", "--unknown"],
    ["--install", "--host", "codex", "--id", "writer", "--bind-current", "--session", "private-input"],
  ]) {
    const r = await init(...args)
    assert.equal(r.code, 2)
    assert.ok(!r.output.includes("private-input"))
  }
  assert.deepEqual(readdirSync(dir), [])
})

test("guided setup collects consent before writes and leaves both sessions for the hosts to join", async (t) => {
  const { dir, store } = setup(t)
  const walk = async (confirmed: string) => {
    const answers = ["opencode", "n", "engineering", "yes", confirmed]
    const response = await guidedInit(dir, async () => answers.shift()!, true)
    assert.equal(answers.length, 0)
    return response
  }
  assert.equal((await walk("no")).code, 1)
  assert.deepEqual(readdirSync(dir), [])
  const first = await walk("yes")
  assert.equal(first.code, 0)
  assert.match(first.output, /OpenComms Join Channel=engineering/)
  const before = readFileSync(store.file)
  assert.deepEqual(store.load().channels.engineering?.members, [])
  assert.deepEqual(store.load().messages, {})
  assert.equal((await walk("yes")).code, 0)
  assert.deepEqual(readFileSync(store.file), before)
})

test("explicit project installation preserves unrelated settings, never launches a host and leaves member pin separate", async (t) => {
  const { dir, store, init } = setup(t)
  if (
    !existsSync(join(process.cwd(), "dist", "adapters", "claude-code", "hook-cli.js")) ||
    !existsSync(join(process.cwd(), "dist", "mcp", "main.js"))
  )
    return t.skip("CLI bundles unavailable. Run the package build.")
  const settings = join(dir, ".claude", "settings.json")
  mkdirSync(dirname(settings))
  writeFileSync(settings, JSON.stringify({ permissions: { allow: ["fixture-marker"] } }))
  const args = [
    "--install",
    "--host",
    "claude-code",
    "--id",
    "reviewer",
    "--role",
    "Reviewer",
    "--session",
    "native-private-fixture",
    "--create-channel",
    "--channel",
    "work",
  ]
  const response = await init(...args)
  assert.equal(response.code, 0, response.output)
  assert.ok(!response.output.includes("native-private-fixture"))
  assert.equal(loadMemberPin(dir, "reviewer")?.host_session_id, "native-private-fixture")
  const mcp = readFileSync(join(dir, ".mcp.json"), "utf8")
  assert.ok(!mcp.includes("native-private-fixture"))
  assert.equal(JSON.parse(mcp).mcpServers.opencomms.env.OPENCOMMS_NO_SPAWN, "1")
  assert.deepEqual(JSON.parse(readFileSync(settings, "utf8")).permissions.allow, ["fixture-marker"])
  assert.equal(JSON.parse(response.output).registration.binding, "bound")
  assert.equal(store.load().channels.work!.members.length, 0)
  assert.equal((await init(...args)).code, 0)
  assert.equal(readFileSync(join(dir, ".mcp.json"), "utf8"), mcp)
  const conflict = await init("--host", "claude-code", "--id", "reviewer", "--session", "other")
  assert.equal(conflict.code, 1)
  assert.equal(loadMemberPin(dir, "reviewer")?.host_session_id, "native-private-fixture")
})

test("verification demands two host receipts, correct challenge, current identities and explicit reply linkage", async (t) => {
  const { dir, store, init } = setup(t)
  const created = await init("--channel", "verify", "--create-channel")
  const challenge = JSON.parse(created.output).challenge as string
  assert.match(challenge, /^[a-f0-9]{24}$/)
  const verification = [
    "--verify",
    "--channel",
    "verify",
    "--host",
    "codex",
    "--id",
    "writer",
    "--peer",
    "reviewer",
    "--challenge",
    challenge,
  ]
  const state = store.load()
  for (const [member, host] of [
    ["writer", "codex"],
    ["reviewer", "claude-code"],
  ] as const) {
    const joined = joinChannel(state, {
      channel: "verify",
      project_id: "cli-local-project",
      worktree: dir,
      role: member,
      role_prompt: "fixture",
      session_id: member,
      host,
      surface: "mcp",
      delivery_mode: "pull",
      host_session_id: member + "-native",
    })
    assert.ok(joined.ok, joined.message)
  }
  assert.ok(sendMessage(state, { channel: "verify", content: "OpenComms check " + challenge }, "writer").ok)
  store.save(state)
  assert.equal((await init(...verification)).code, 1)
  const [request] = drainQueue(state, "reviewer")
  assert.ok(request)
  commitDelivery(state, "reviewer", [request.message_id], "pull")
  assert.ok(
    sendMessage(
      state,
      { channel: "verify", content: "OpenComms reply " + challenge + " 01234abc", reply_to: request.message_id },
      "reviewer",
    ).ok,
  )
  const [reply] = drainQueue(state, "writer")
  assert.ok(reply)
  store.save(state)
  assert.equal((await init(...verification)).code, 1)
  commitDelivery(state, "writer", [reply.message_id], "pull")
  store.save(state)
  const before = readFileSync(store.file)
  const verified = await init(...verification)
  assert.equal(verified.code, 0, verified.output)
  assert.equal(JSON.parse(verified.output).exchange.reply_id, reply.message_id)
  assert.equal(JSON.parse(verified.output).exchange.challenge_matched, true)
  assert.deepEqual(readFileSync(store.file), before)
  assert.ok(!verified.output.includes("writer-native"))
  assert.equal((await init(...verification.slice(0, -1), "0".repeat(24))).code, 1)
  reply.reply_to = null
  store.save(state)
  assert.equal((await init(...verification)).code, 1)
  reply.reply_to = request.message_id
  state.channels.verify!.members[0]!.host_session_id = "different-native"
  store.save(state)
  assert.equal((await init(...verification)).code, 1)
  state.channels.verify!.members[0]!.host_session_id = "writer-native"
  store.save(state)
  mkdirSync(join(store.dir, "pins"))
  writeFileSync(join(store.dir, "pins", "writer.json"), pinPayload(dir, "writer", "codex", "other-native"))
  assert.equal((await init(...verification)).code, 1)
})

test("operator messages are never accepted as host exchange evidence", async (t) => {
  const { dir, store, init } = setup(t)
  assert.equal((await init("--channel", "sample", "--create-channel")).code, 0)
  const state = store.load()
  assert.ok(
    joinChannel(state, {
      channel: "sample",
      project_id: "local-project",
      worktree: dir,
      session_id: "recipient",
      role: "Reviewer",
      role_prompt: "fixture",
    }).ok,
  )
  assert.ok(sendOperatorMessage(state, { channel: "sample", content: "fixture", to: "recipient" }).ok)
  const [message] = drainQueue(state, "recipient")
  assert.ok(message)
  commitDelivery(state, "recipient", [message.message_id])
  store.save(state)
  assert.equal((await init("--channel", "sample", "--verify")).code, 1)
})

for (const [host, variable] of [
  ["codex", "CODEX_THREAD_ID"],
  ["claude-code", "CLAUDE_CODE_SESSION_ID"],
] as const) {
  test(
    "init guides unbound " + host + " registration only after the local checks and before an explicit binding",
    async (t) => {
      const { dir, init } = setup(t)
      const chosen = ["--host", host, "--id", "reviewer"]
      const status = async () => JSON.parse((await init("--status", ...chosen)).output)
      assert.doesNotMatch((await status()).guidance.join(" "), /--bind-current/)
      const installed = await init("--host", host, "--install")
      assert.equal(installed.code, 0, installed.output)
      const first = (await status()).guidance.join(" ")
      assert.ok(first.includes("opencomms install-member --host " + host))
      assert.match(first, /--bind-current/)
      assert.ok(first.includes(variable))
      assert.equal(loadMemberPin(dir, "reviewer"), null)
      const registered = await init(...chosen)
      assert.equal(registered.code, 0, registered.output)
      const unbound = await status()
      assert.equal(unbound.pin, "unbound")
      assert.match(unbound.guidance.join(" "), /same member ID and add --bind-current/)
      assert.match(unbound.guidance.join(" "), /Never guess an ID/)
      const plain = await onboardingCommand("init", ["--status", ...chosen], dir)
      assert.equal(plain.code, 0)
      assert.ok(plain.output.includes(variable))
      assert.equal(loadMemberPin(dir, "reviewer")?.host_session_id, undefined)
      const bound = await init(...chosen, "--session", "synthetic-host-session")
      assert.equal(bound.code, 0, bound.output)
      assert.equal((await status()).pin, "bound")
      assert.doesNotMatch((await status()).guidance.join(" "), /--bind-current|synthetic-host-session/)
    },
  )
}
test("init acknowledges member-only Gemini MCP registration and keeps hook correlation separate", async (t) => {
  const { init } = setup(t)
  const result = await init("--host", "gemini-cli", "--install", "--id", "reviewer")
  assert.equal(result.code, 0, result.output)
  const data = JSON.parse(result.output)
  assert.equal(data.pin, "member_only")
  assert.equal(data.registration.binding, data.pin)
  assert.match(data.completed.join(" "), /hook/i)
  assert.doesNotMatch(data.guidance.join(" "), /--bind-current|Native binding/)
})
