/** Exercises only disposable projects and synthetic shell variables. A local
 * receipt proves the host transport path. No provider or model runs here. */
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, sep } from "node:path"
import { test, type TestContext } from "node:test"
import { fileURLToPath } from "node:url"
import { onboardingCommand } from "../../../src/cli/onboarding.js"
import { commitDelivery, drainQueue, joinChannel, sendMessage } from "../../../src/core/engine.js"
import { StateStore } from "../../../src/core/store.js"
import type { State } from "../../../src/core/types.js"
import { loadMemberPin } from "../../../src/mcp/identity.js"

const main = fileURLToPath(new URL("../../../src/cli/main.js", import.meta.url))
const guard = `
  import { syncBuiltinESMExports } from "node:module"
  import net from "node:net"
  import cp from "node:child_process"
  function deny() { throw Error("No external activity in the host fixture") }
  globalThis.fetch = deny
  net.Server.prototype.listen = deny
  for (const name of ["spawn", "spawnSync", "exec", "execSync", "execFile", "execFileSync", "fork"]) cp[name] = deny
  syncBuiltinESMExports()
`
const codex = { CODEX_THREAD_ID: "fixture-codex-thread", CODEX_SESSION_ID: "fixture-codex-root" }
const claude = { CLAUDE_CODE_SESSION_ID: "fixture-claude-session", CLAUDECODE: "1" }

function fixture(t: TestContext) {
  const base = mkdtempSync(join(realpathSync.native(tmpdir()), "oc-current-shell-"))
  t.after(() => rmSync(base, { recursive: true, force: true, maxRetries: 3 }))
  const project = () => mkdtempSync(join(base, "project "))
  function run(dir: string, env: Record<string, string>, ...args: string[]) {
    const r = spawnSync(
      process.execPath,
      ["--import", "data:text/javascript;base64," + Buffer.from(guard).toString("base64"), main, ...args],
      {
        cwd: dir,
        windowsHide: true,
        timeout: 15000,
        encoding: "utf8",
        env: {
          PATH: "",
          HOME: base,
          USERPROFILE: base,
          APPDATA: base,
          LOCALAPPDATA: base,
          TMP: base,
          TEMP: base,
          XDG_CONFIG_HOME: base,
          OPENCOMMS_CONFIG_DIR: join(base, "config"),
          OPENCOMMS_NO_WIZARD: "1",
          OPENCOMMS_NO_SPAWN: "1",
          ...env,
        },
      },
    )
    assert.ifError(r.error)
    assert.equal(r.stderr, "")
    assert.doesNotMatch(r.stdout, /fixture-(codex|claude)/)
    return { code: r.status, output: r.stdout }
  }
  return { project, run }
}

for (const command of ["init", "install-member"]) {
  test(command + " refuses an ambiguous --bind-current before any writes", (t) => {
    const { project, run } = fixture(t)
    const dir = project(),
      other = project()
    const cases: [string, Record<string, string>, string?][] = [
      ["codex", { ...codex, ...claude }],
      ["claude-code", { ...codex, ...claude }],
      ["claude-code", { ...claude, CODEX_SESSION_ID: codex.CODEX_SESSION_ID }],
      ["claude-code", { ...claude, CLAUDE_PROJECT_DIR: other }],
      ["claude-code", { ...claude, CLAUDE_PROJECT_DIR: "." }],
      ["codex", { ...codex, GEMINI_CLI: "1" }],
      ["codex", { CODEX_SESSION_ID: codex.CODEX_SESSION_ID }],
      ["codex", { ...codex, OPENCOMMS_MEMBER_ID: "unrelated" }],
      ["codex", codex, other],
    ]
    for (const [host, env, target] of cases) {
      const result = run(
        dir,
        env,
        command,
        "--host",
        host,
        "--id",
        "writer",
        "--project",
        target ?? dir,
        "--bind-current",
        ...(command === "init" ? ["--create-channel", "--channel", "review", "--json"] : []),
      )
      assert.ok(result.code === 1 || result.code === 2, result.output)
      assert.match(result.output, /--bind-current.*project root/i)
      assert.ok(!result.output.includes(other))
      if (command === "init") assert.equal(JSON.parse(result.output).ok, false)
      assert.deepEqual(readdirSync(dir), [])
      assert.deepEqual(readdirSync(other), [])
    }
  })
  test(command + " keeps explicit --session independent from current shell discovery", (t) => {
    const { project, run } = fixture(t)
    const dir = project(),
      other = project()
    const answer = run(
      dir,
      { ...codex, ...claude },
      command,
      "--project",
      other,
      "--host",
      "codex",
      "--id",
      "reviewer",
      "--session",
      "explicit-native",
    )
    assert.equal(answer.code, 0, answer.output)
    assert.equal(loadMemberPin(other, "reviewer")?.host_session_id, "explicit-native")
    assert.deepEqual(readdirSync(dir), [])
  })
}

test("Codex threads sharing a root keep independent registrations and exact linked identities", (t) => {
  const { project, run } = fixture(t)
  const dir = project()
  const thread = { ...codex, OPENCOMMS_MEMBER_ID: "writer" }
  const root = { ...codex, OPENCOMMS_MEMBER_ID: "reviewer", CODEX_THREAD_ID: codex.CODEX_SESSION_ID }
  assert.equal(run(dir, thread, "install-member", "--host", "codex", "--bind-current").code, 1)
  assert.deepEqual(readdirSync(dir), [])
  const initialized = run(
    dir,
    thread,
    "init",
    "--channel",
    "review",
    "--create-channel",
    "--host",
    "codex",
    "--id",
    "writer",
    "--bind-current",
    "--json",
  )
  assert.equal(initialized.code, 0, initialized.output)
  const registered = run(dir, root, "install-member", "--host", "codex", "--name", "reviewer", "--bind-current")
  assert.equal(registered.code, 0, registered.output)
  assert.equal(loadMemberPin(dir, "writer")?.host_session_id, thread.CODEX_THREAD_ID)
  assert.equal(loadMemberPin(dir, "reviewer")?.host_session_id, root.CODEX_THREAD_ID)
  const joinReview = (env: Record<string, string>) =>
    run(
      dir,
      env,
      "linked",
      "join",
      "review",
      "--host",
      "codex",
      "--role",
      env.OPENCOMMS_MEMBER_ID!,
      "--role-prompt",
      "Synthetic example",
    )
  assert.equal(joinReview({ ...root, OPENCOMMS_MEMBER_ID: "writer" }).code, 4)
  assert.equal(joinReview(thread).code, 0)
  assert.equal(joinReview(root).code, 0)
  const { challenge, guidance } = JSON.parse(initialized.output)
  assert.match(guidance.join("\n"), /opencomms linked join review --host codex/)
  assert.match(guidance.join("\n"), /opencomms linked send review --host codex/)
  assert.match(guidance.join("\n"), /opencomms linked pull review --host codex/)
  assert.ok(
    guidance.some(
      (line: string) =>
        line.includes("--verify") &&
        line.includes("--host codex") &&
        line.includes("--id writer") &&
        line.includes("--peer") &&
        line.includes(challenge),
    ),
  )
  assert.match(registered.output, /opencomms linked/)
})

test("Claude Code accepts its exact project and member without requiring MCP reload", (t) => {
  const { project, run } = fixture(t)
  const dir = project()
  const env = { ...claude, CLAUDE_PROJECT_DIR: dir, OPENCOMMS_MEMBER_ID: "reviewer" }
  const registered = run(dir, env, "install-member", "--host", "claude-code", "--id", "reviewer", "--bind-current")
  assert.equal(registered.code, 0, registered.output)
  assert.equal(loadMemberPin(dir, "reviewer")?.host_session_id, claude.CLAUDE_CODE_SESSION_ID)
  const init = run(
    dir,
    env,
    "init",
    "--channel",
    "review",
    "--create-channel",
    "--host",
    "claude-code",
    "--id",
    "reviewer",
    "--json",
  )
  assert.equal(init.code, 0, init.output)
  const { guidance } = JSON.parse(init.output)
  assert.match(guidance.join("\n"), /opencomms linked join review --host claude-code/)
  assert.match(guidance.join("\n"), /opencomms_join/)
  assert.equal(
    run(
      dir,
      env,
      "linked",
      "join",
      "review",
      "--host",
      "claude-code",
      "--role",
      "Reviewer",
      "--role-prompt",
      "Synthetic example",
    ).code,
    0,
  )
})

async function exchange(t: TestContext, peer: "claude-code" | "opencode") {
  const { project, run } = fixture(t)
  const dir = project()
  const init = (...args: string[]) => onboardingCommand("init", ["--channel", "review", "--json", ...args], dir)
  const setup = await init("--create-channel")
  assert.equal(setup.code, 0, setup.output)
  const challenge = JSON.parse(setup.output).challenge
  const store = new StateStore(dir)
  const state = store.load()
  for (const [id, host] of [
    ["writer", "codex"],
    ["reader", peer],
  ] as const) {
    const opencode = host === "opencode"
    const joined = joinChannel(state, {
      session_id: id,
      channel: "review",
      project_id: "cli-local-project",
      worktree: dir,
      host,
      role: id,
      role_prompt: "Synthetic roundtrip",
      surface: opencode ? "cli" : "mcp",
      delivery_mode: opencode ? "push" : "pull",
      host_session_id: opencode ? id : id + "-native",
    })
    assert.ok(joined.ok, joined.message)
  }
  const send = (from: string, to: string, content: string, reply_to?: string) => {
    const sent = sendMessage(state, { channel: "review", to, content, reply_to }, from)
    assert.ok(sent.ok, sent.message)
    const [msg] = drainQueue(state, to)
    assert.ok(msg)
    commitDelivery(state, to, [msg.message_id], to === "reader" && peer === "opencode" ? "push" : "pull")
    return msg.message_id
  }
  const request = send("writer", "reader", "OpenComms check " + challenge)
  const reply = send("reader", "writer", "OpenComms reply " + challenge + " 1234abcd", request)
  store.save(state)
  const snapshot = readFileSync(store.file, "utf8")
  async function verify(change?: (s: State) => void) {
    const raw = JSON.parse(snapshot)
    change?.(raw)
    const bytes = JSON.stringify(raw)
    writeFileSync(store.file, bytes)
    const result = await init(
      "--verify",
      "--challenge",
      challenge,
      "--host",
      "codex",
      "--id",
      "writer",
      "--peer",
      "reader",
    )
    assert.equal(readFileSync(store.file, "utf8"), bytes)
    return { code: result.code, ...JSON.parse(result.output) }
  }
  return { request, reply, verify, challenge, dir, run, snapshot, file: store.file }
}

test("status and verification require a matching absolute worktree even when called from the project", async (t) => {
  const { challenge, dir, run, file, snapshot } = await exchange(t, "claude-code")
  const scope = ["init", "--json", "--host", "codex", "--id", "writer", "--channel", "review"]
  const check = (worktree: string, expected: number) => {
    const copy = JSON.parse(snapshot)
    copy.channels.review.worktree = worktree
    const bytes = JSON.stringify(copy)
    writeFileSync(file, bytes)
    const status = run(dir, {}, ...scope, "--status")
    const verified = run(dir, {}, ...scope, "--verify", "--peer", "reader", "--challenge", challenge)
    assert.equal(status.code, expected, status.output)
    assert.equal(verified.code, expected, verified.output)
    assert.equal(!!JSON.parse(status.output).challenge, expected === 0)
    assert.equal(!!JSON.parse(verified.output).exchange?.challenge_matched, expected === 0)
    assert.equal(readFileSync(file, "utf8"), bytes)
  }
  check(dir + sep + "." + sep, 0)
  if (process.platform === "win32") {
    check(dir.toUpperCase(), 0)
    if (/^[a-z]:/i.test(dir)) check(dir.slice(2), 1)
  }
  check(".", 1)
  check("", 1)
  check(dir, 0)
})

test("receipt timestamps must be ordered and older records may omit the attempt start", async (t) => {
  const { verify, request, reply } = await exchange(t, "claude-code")
  const before = await verify()
  for (const id of [request, reply]) {
    assert.equal(
      (await verify((s) => (s.messages[id]!.delivery_started_at = s.messages[id]!.delivered_at! + 1))).code,
      1,
    )
    assert.equal((await verify((s) => (s.messages[id]!.delivery_started_at = s.messages[id]!.timestamp - 1))).code, 1)
    assert.equal((await verify((s) => delete s.messages[id]!.delivery_started_at)).code, 0)
    assert.equal((await verify((s) => (s.messages[id]!.delivery_started_at = s.messages[id]!.delivered_at!))).code, 0)
    assert.deepEqual((await verify()).exchange, before.exchange)
  }
})

test("a scoped status check issues a fresh challenge without changing the pin, queue or project", async (t) => {
  const { project, run } = fixture(t)
  const dir = project(),
    other = project()
  const created = run(
    dir,
    codex,
    "init",
    "--host",
    "codex",
    "--id",
    "writer",
    "--channel",
    "review",
    "--create-channel",
    "--bind-current",
    "--json",
  )
  assert.equal(created.code, 0, created.output)
  const scope = ["--host", "codex", "--id", "writer", "--channel", "review"]
  const snapshot = () =>
    readdirSync(dir, { recursive: true, encoding: "utf8" })
      .sort()
      .map((name) => {
        const path = join(dir, name)
        const stat = statSync(path)
        return [name, stat.mtimeMs, stat.isFile() ? readFileSync(path) : null]
      })
  const status = async (args = scope, code = 0) => {
    const previous = snapshot()
    const res = await onboardingCommand("init", ["--status", "--json", ...args], dir)
    assert.equal(res.code, code, res.output)
    assert.ok(!res.output.includes(other))
    assert.ok(!res.output.includes(codex.CODEX_THREAD_ID))
    assert.deepEqual(snapshot(), previous)
    return JSON.parse(res.output)
  }
  assert.equal((await status()).challenge, undefined)
  const joined = run(
    dir,
    codex,
    "linked",
    "join",
    "review",
    "--host",
    "codex",
    "--role",
    "Writer",
    "--role-prompt",
    "Example",
  )
  assert.equal(joined.code, 0, joined.output)
  const first = await status(),
    second = await status()
  assert.match(first.challenge, /^[a-f0-9]{24}$/)
  assert.notEqual(first.challenge, second.challenge)
  assert.equal(first.registration, null)
  assert.deepEqual(first.completed, [])
  assert.equal(first.exchange, null)
  assert.match(first.guidance.join("\n"), /opencomms linked send review --host codex/)
  assert.ok(
    first.guidance.includes(
      "opencomms init --verify --channel review --host codex --id writer --peer PEER_ID --challenge " + first.challenge,
    ),
  )
  assert.equal((await status(scope.slice(2))).challenge, undefined)
  assert.equal((await status(["--host", "codex", "--channel", "review"])).challenge, undefined)
  assert.equal((await status(["--host", "codex", "--id", "writer"])).challenge, undefined)
  assert.equal((await status(["--host", "claude-code", ...scope.slice(2)], 1)).challenge, undefined)
  assert.equal((await status([...scope, "--bind-current"], 2)).challenge, undefined)
  const file = new StateStore(dir).file
  const original = readFileSync(file, "utf8")
  const check = async (alter: (s: State) => void, code = 0) => {
    const state = JSON.parse(original)
    alter(state)
    writeFileSync(file, JSON.stringify(state))
    const result = await status(scope, code)
    assert.equal(result.challenge, undefined)
    assert.ok(!result.guidance?.join("\n").includes("opencomms linked send"))
  }
  await check((s) => (s.channels.review!.paused = true))
  await check((s) => (s.coordination_stopped = true))
  await check((s) => (s.channels.review!.members[0]!.stale = true))
  await check((s) => (s.channels.review!.members[0]!.delivery_mode = "spawn_push"))
  await check((s) => (s.channels.review!.members[0]!.host_session_id = "a-different-native"), 1)
  await check((s) => delete s.project_binding)
  await check((s) => (s.channels.review!.worktree = other), 1)
  writeFileSync(file, original)
  const pinPath = join(dir, ".opencomms", "pins", "writer.json")
  const legacy = JSON.parse(readFileSync(pinPath, "utf8"))
  delete legacy.project_binding
  writeFileSync(pinPath, JSON.stringify(legacy))
  const instructions = (await status()).guidance.join("\n")
  assert.match(instructions, /opencomms_send/)
  assert.doesNotMatch(instructions, /opencomms linked/)
})

test("verification requires an unambiguous matching receipt on both legs in the bound project", async (t) => {
  const { request, reply, verify } = await exchange(t, "claude-code")
  const before = await verify()
  assert.equal(before.code, 0)
  assert.equal(before.exchange.challenge_matched, true)
  const wrong: Record<string, (s: State) => void> = {
    extraReceiver: (s) => s.delivered_to[reply]!.push("other"),
    stillQueued: (s) => (s.queues.writer = [reply]),
    root: (s) => (s.messages[request]!.root_message_id = reply),
    hops: (s) => (s.messages[request]!.hop_count = 1),
    pushToMcp: (s) => (s.messages[request]!.delivery_method = "push"),
    owner: (s) => (s.messages[reply]!.delivery_owner_pid = process.pid),
    project: (s) => delete s.project_binding,
  }
  for (const [name, mutate] of Object.entries(wrong)) {
    const result = await verify(mutate)
    assert.equal(result.code, 1, name)
    assert.equal(result.ok, false, name)
    assert.equal(result.exchange, null, name)
  }
  assert.deepEqual((await verify()).exchange, before.exchange)
  assert.match(before.guidance.join("\n"), /model.*unverified/i)
})

test("an accepted OpenCode push and a Codex pull prove a local exchange only", async (t) => {
  const { request, verify } = await exchange(t, "opencode")
  assert.equal((await verify()).exchange.challenge_matched, true)
  assert.equal((await verify((s) => (s.messages[request]!.delivery_method = "pull"))).code, 1)
})

test("unbound install-member results lead back to the selected identity check without guessing a host ID", (t) => {
  const { project, run } = fixture(t)
  for (const host of ["codex", "claude-code"]) {
    const dir = project()
    const response = run(dir, {}, "install-member", "--host", host, "--id", "case-kept")
    assert.equal(response.code, 0, response.output)
    assert.ok(response.output.includes("opencomms init --status --host " + host + " --id case-kept"))
    assert.equal(loadMemberPin(dir, "case-kept")?.host_session_id, undefined)
  }
})
