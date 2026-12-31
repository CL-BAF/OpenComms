/** The shared setup contract: ordered steps for an existing session and an honest reading of its receiver.
 * The commands are run through the real CLI in a disposable project. No host or provider is started. */
import { test, type TestContext } from "node:test"
import assert from "node:assert/strict"
import { spawn, spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import {
  completeJoinStep,
  JOIN_HOSTS,
  joinCommandFor,
  joinCommandText,
  joinSessionPrompt,
  type JoinCommandResult,
} from "../../../src/cli/join-command.js"
import { validMemberId } from "../../../src/core/identity.js"
import { createSessionAsOperator, joinChannel, sendMessage } from "../../../src/core/engine.js"
import { StateStore } from "../../../src/core/store.js"
import type { Member, State } from "../../../src/core/types.js"
import { startGuiServer } from "../../../src/gui/server.js"
import { MAX_NOTICES, NOTICE_TTL_MS } from "../../../src/hosts/linked-push.js"
import { memberConnection, publicMember } from "../../../src/hosts/member-connection.js"
import { dispatchBridgeCommand } from "../../../src/orchestrator/bridge.js"

const main = fileURLToPath(new URL("../../../src/cli/main.js", import.meta.url))
const receiver = "a".repeat(32)

function setup(name: string, host?: string, role?: string): JoinCommandResult {
  const result = joinCommandFor(name, host, role)
  assert.ok(!("error" in result))
  return result
}

function project(t: TestContext) {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "session-setup-")))
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }))
  const store = new StateStore(dir)
  const state = store.load()
  assert.ok(createSessionAsOperator(state, { channel: "team", project_id: "local-project", worktree: dir }).ok)
  store.save(state)
  return { dir, store }
}

/** Only the double quotes used by the generated commands. Anything else would mean unsafe text got through. */
function words(command: string): string[] {
  assert.match(command, /^[A-Za-z0-9 _"<>.-]+$/)
  return [...command.matchAll(/"([^"]*)"|(\S+)/g)].map((m) => m[1] ?? m[2]!)
}

const clean = Object.fromEntries(
  Object.entries(process.env).filter(([key]) => !/^(CLAUDE|CODEX|OPENCOMMS|GEMINI)/.test(key)),
)

test("every host returns ordered steps and keeps its existing instruction", () => {
  for (const host of JOIN_HOSTS) {
    const plain = setup("Team", host)
    const { steps } = plain
    assert.ok(steps.length >= 1, host)
    assert.equal(new Set(steps.map((s) => s.id)).size, steps.length)
    assert.equal(plain.role, null)
    assert.equal(plain.role_issue, undefined)
    assert.ok(steps.every((s) => s.title && s.where && s.note))
    if (host !== "chatgpt") assert.match(plain.command, /<role>/)
    if (host !== "claude-code" && host !== "codex") {
      assert.deepEqual(
        steps.map((s) => s.id),
        ["join"],
      )
      assert.equal(steps[0]!.command ?? steps[0]!.note, plain.command)
    }
  }
  assert.deepEqual(
    setup("team", "claude-code").steps.map((s) => [s.id, s.kind]),
    [
      ["register", "session_shell"],
      ["join", "session_shell"],
      ["receive", "session_watch"],
      ["confirm", "session_shell"],
    ],
  )
  const codex = setup("team", "codex").steps
  assert.deepEqual(
    codex.map((s) => [s.id, s.kind]),
    [
      ["register", "session_shell"],
      ["join", "session_shell"],
      ["receive", "session_shell"],
      ["receive_terminal", "operator_terminal"],
      ["confirm", "session_shell"],
    ],
  )
  // The one-use code exists only in the output of the pairing step.
  assert.equal(codex.find((s) => s.id === "receive_terminal")!.command, null)
  assert.doesNotMatch(JSON.stringify(codex), /--pair/)
})

test("a valid role fills the commands and anything unsafe stays a placeholder", () => {
  const valid = setup("team", "claude-code", "  Code   Reviewer ")
  assert.equal(valid.role, "Code Reviewer")
  assert.equal(valid.command, 'opencomms_join(channel="team", role="Code Reviewer", role_prompt="...")')
  const step = valid.steps.find((s) => s.id === "join")!
  assert.match(step.command!, /--role "Code Reviewer"/)
  assert.deepEqual(step.needs_input, ["instructions"])
  assert.match(setup("team", "opencode", "Code Reviewer").command, /As="Code Reviewer" /)
  assert.match(setup("team", "opencode", "Builder").command, /As=Builder /)

  for (const role of ['x" --force "', "$(calc)", "`id`", "a;b", "a\nb|c", "$&", "%PATH%", "1st", "x".repeat(33)]) {
    for (const host of JOIN_HOSTS) {
      const result = setup("team", host, role)
      const plain = setup("team", host)
      assert.equal(result.role, null, role)
      assert.ok(result.role_issue, role)
      assert.equal(result.command, plain.command)
      assert.deepEqual(result.steps, plain.steps)
    }
  }
  // The native bridge sends the placeholder itself when no role was given.
  for (const role of ["<role>", "", "  ", undefined])
    assert.deepEqual(setup("team", "codex", role), setup("team", "codex"))
})

test("operator values complete a step only when they are inert in a shell, and the embedded copy agrees", () => {
  // The console embeds this function's source, so it has to work without anything around it.
  const embedded = new Function("return " + completeJoinStep.toString())() as typeof completeJoinStep
  const step = (id: string, host = "codex") => setup("team", host, "Reviewer").steps.find((s) => s.id === id)!
  const cases: Array<[Parameters<typeof completeJoinStep>, string[], string[], RegExp | null]> = [
    [[step("register"), {}], ["member_id"], [], /"<member-id>"/],
    [[step("register"), { member_id: " lead-2 " }], [], [], /--id "lead-2"/],
    [[step("register"), { member_id: "a b" }], ["member_id"], ["member_id"], /"<member-id>"/],
    [[step("join"), { instructions: "Review it.  Don't merge?" }], [], [], /--role-prompt "Review it. Don't merge\?"/],
    [[step("join", "cursor"), { instructions: "Review it" }], [], [], /role_prompt="Review it"/],
    [[step("join", "opencode"), { instructions: "Prüfe es" }], [], [], /RolePrompt="Prüfe es"/],
    [[step("receive_terminal"), {}], [], [], null],
    ...['say "hi"', "$(calc)", "`id`", "a\\b", "100%", "a & b", "a | b", "hi!", "a “quote”", "--role x", "<b>"].map(
      (instructions): [Parameters<typeof completeJoinStep>, string[], string[], RegExp] => [
        [step("join"), { instructions }],
        ["instructions"],
        ["instructions"],
        /"<instructions>"/,
      ],
    ),
  ]
  for (const [args, missing, invalid, command] of cases) {
    const result = completeJoinStep(...args)
    assert.deepEqual([result.missing, result.invalid], [missing, invalid], JSON.stringify(args[1]))
    if (command) assert.match(result.command!, command)
    else assert.equal(result.command, null)
    assert.deepEqual(embedded(...args), result)
  }
})

for (const host of ["claude-code", "codex"] as const)
  test(`the ${host} steps work in order through the real CLI and unedited placeholders are refused`, async (t) => {
    const { dir, store } = project(t)
    const native = host === "codex" ? "019b4762-82f8-7121-935a-c0bb45705c57" : "native-setup-session"
    const env = {
      ...clean,
      OPENCOMMS_CONFIG_DIR: join(dir, "config"),
      [host === "codex" ? "CODEX_THREAD_ID" : "CLAUDE_CODE_SESSION_ID"]: native,
    }
    const args = (command: string) => {
      const [program, ...rest] = words(command)
      assert.equal(program, "opencomms")
      return [main, ...rest]
    }
    const run = (command: string) =>
      spawnSync(process.execPath, args(command), {
        cwd: dir,
        env,
        encoding: "utf8",
        windowsHide: true,
        timeout: 30_000,
      })
    const fill = (command: string) =>
      command.replace("<member-id>", "setup-member").replace("<instructions>", "Review changes.")
    const { steps } = setup("team", host, "Reviewer")
    const step = (id: string) => steps.find((s) => s.id === id)!.command!
    const member = () => store.load().channels.team!.members.find((m) => m.session_id === "setup-member")
    const connection = () => memberConnection(store.load(), store.load().channels.team!, member()!)

    assert.notEqual(run(step("register")).status, 0)
    const placeholderRole = setup("team", host).steps.find((s) => s.id === "join")!.command!
    const registered = run(fill(step("register")))
    assert.equal(registered.status, 0, registered.stdout + registered.stderr)
    assert.notEqual(run(fill(placeholderRole)).status, 0)
    assert.equal(member(), undefined)
    const joined = run(fill(step("join")))
    assert.equal(joined.status, 0, joined.stdout + joined.stderr)
    assert.equal(member()!.role, "Reviewer")
    assert.equal(connection().state, "pull")

    if (host === "codex") {
      const paired = run(step("receive"))
      assert.equal(paired.status, 0, paired.stdout + paired.stderr)
      assert.match(JSON.parse(paired.stdout).command, /^opencomms codex-watch team --member setup-member --pair /)
      assert.deepEqual([connection().state, connection().receiver], ["pairing_pending", null])
    } else {
      const watch = spawn(process.execPath, args(step("receive")), { cwd: dir, env, windowsHide: true })
      try {
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error("watch did not start")), 20_000)
          watch.stderr.on("data", (chunk) => {
            if (!String(chunk).includes("Listening")) return
            clearTimeout(timer)
            resolve()
          })
        })
        assert.deepEqual([connection().state, connection().receiver], ["push_unobserved", "watch"])
      } finally {
        const closed = new Promise((resolve) => watch.once("close", resolve))
        watch.kill()
        await closed
      }
      // The mode outlives the listener, so the wording must never claim that anything is listening.
      assert.equal(connection().mode, "push")
      assert.doesNotMatch(connection().detail, /online|connected|listening/i)
    }
    const confirm = run(fill(step("confirm")))
    assert.equal(confirm.status, 0, confirm.stdout + confirm.stderr)
    assert.match(confirm.stdout, /OpenComms check [a-f0-9]{24}/)
  })

function linked(t: TestContext) {
  const { dir, store } = project(t)
  const state = store.load()
  for (const [id, host] of [
    ["reviewer", "claude-code"],
    ["lead", "codex"],
  ] as const)
    assert.ok(
      joinChannel(state, {
        channel: "team",
        role: id,
        role_prompt: "Fixture only",
        session_id: id,
        project_id: "local-project",
        worktree: dir,
        host,
        surface: "mcp",
        host_session_id: "native-" + id,
        delivery_mode: "pull",
      }).ok,
    )
  const channel = state.channels.team!
  const member = channel.members.find((m) => m.session_id === "reviewer")!
  const push = (value: string | undefined = receiver) => {
    member.delivery_mode = "push"
    member.endpoint_capabilities = { ...member.endpoint_capabilities, push: true }
    if (value) member.push_receiver = value
    else delete member.push_receiver
  }
  const send = () => {
    const sent = sendMessage(state, { channel: "team", content: "private message", to: "reviewer" }, "lead")
    assert.ok(sent.ok, sent.message)
    return state.messages[(sent.data as { message_ids: string[] }).message_ids[0]!]!
  }
  const read = (now?: number) => memberConnection(state, channel, member, now)
  return { state, channel, member, push, send, read }
}

test("connection distinguishes configuration, observation and a route that does not apply", (t) => {
  const f = linked(t)
  assert.deepEqual([f.read().state, f.read().receiver, f.read().notice], ["pull", null, null])
  f.member.push_pairing = "b".repeat(64)
  assert.deepEqual([f.read().state, f.read().pairing_pending], ["pairing_pending", true])
  delete f.member.push_pairing

  f.push()
  assert.deepEqual([f.read().state, f.read().receiver, f.read().last_observed_at], ["push_unobserved", "watch", null])
  f.member.push_seen = { at: 1234, receiver }
  assert.deepEqual([f.read().state, f.read().last_observed_at], ["push_observed", 1234])
  // An observation made by a receiver that was replaced says nothing about the current one.
  f.push("c".repeat(32))
  assert.deepEqual([f.read().state, f.read().last_observed_at], ["push_unobserved", null])
  delete f.member.push_receiver
  assert.equal(f.read().receiver, "mcp")

  f.member.stale = true
  const stale = f.read()
  assert.deepEqual([stale.state, stale.receiver, stale.last_observed_at], ["stale", null, null])
  f.member.stale = false

  const other = (fields: Partial<Member>) =>
    memberConnection(f.state, f.channel, { ...f.member, ...fields, push_seen: undefined, push_receiver: undefined })
  assert.deepEqual(
    [
      other({ host: "opencode", surface: "cli", delivery_mode: "push" }),
      other({ surface: "api", delivery_mode: "pull" }),
      other({ delivery_mode: "managed_thread" }),
      other({ delivery_mode: "unsupported" }),
    ].map((c) => [c.state, c.receiver]),
    [
      ["host_delivery", null],
      ["managed", null],
      ["managed", null],
      ["unsupported", null],
    ],
  )
})

test("each notification health is reported without claiming delivery, and repeated reads are identical", (t) => {
  const f = linked(t)
  f.push()
  f.member.push_seen = { at: 1234, receiver }
  const message = f.send()
  const now = Date.now()
  assert.equal(f.read(now).notice, null)
  const issue = (state: "sending" | "sent" | "uncertain", at = now) => {
    message.push_notice = { id: "d".repeat(32), at, state, receiver }
    message.push_issues = 1
  }
  // The sentence is what an operator acts on, so each health needs its own and none may claim more than is recorded.
  const expected: Array<[() => void, string, string, RegExp]> = [
    [() => issue("sending"), "in_progress", "notice_sending", /is being handed to the receiver now/],
    [() => issue("sent"), "sent", "notice_waiting", /was sent.*still waiting/],
    [() => issue("sent", now - NOTICE_TTL_MS), "due", "notice_due", /unanswered and is due for renewal/],
    [() => issue("uncertain"), "uncertain", "notice_uncertain", /not known whether.*arrived/],
    [
      () => {
        delete message.push_notice
        message.push_issues = MAX_NOTICES
      },
      "blocked",
      "notice_held",
      /have stopped/,
    ],
  ]
  const sentences = new Set<string>()
  for (const [arrange, health, state, sentence] of expected) {
    arrange()
    const read = f.read(now)
    assert.deepEqual([read.notice?.health, read.state], [health, state])
    assert.match(read.detail, sentence)
    assert.doesNotMatch(read.detail, /delivered|online|connected/i)
    if (health === "in_progress") assert.doesNotMatch(read.detail, /was sent|issued/)
    sentences.add(read.label + read.detail)
    assert.equal(read.notice?.message_at, message.timestamp)
    assert.deepEqual(f.read(now + 5), read)
    assert.doesNotMatch(JSON.stringify(read), /private message|native-|[a-f0-9]{32}/)
  }
  assert.equal(sentences.size, expected.length)
})

test("receiver references are removed from a member before it reaches a client", (t) => {
  const f = linked(t)
  f.push()
  f.member.push_seen = { at: 1, receiver }
  f.member.push_pairing = "b".repeat(64)
  f.member.managed_handover = "e".repeat(32)
  const before: State = structuredClone(f.state)
  const shown = publicMember(f.member)
  assert.deepEqual(
    Object.keys(shown).filter((key) => key.startsWith("push_") || key === "managed_handover"),
    [],
  )
  assert.equal(shown.role, f.member.role)
  assert.deepEqual(f.state, before)
})

test("both transports carry the role, the connection and no receiver references, for live and saved channels", async (t) => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "session-setup-gui-")))
  const dir = join(root, "project with spaces")
  mkdirSync(dir)
  const previous = process.env.OPENCOMMS_CONFIG_DIR
  process.env.OPENCOMMS_CONFIG_DIR = join(root, "config")
  const handle = await startGuiServer({ projectDir: dir, port: 0, hostname: "127.0.0.1" })
  t.after(async () => {
    await handle.close()
    if (previous === undefined) delete process.env.OPENCOMMS_CONFIG_DIR
    else process.env.OPENCOMMS_CONFIG_DIR = previous
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  })
  const core = handle.bridgeDeps()!
  type Reply = { ok: boolean; message: string; data?: any }
  const native = async (cmd: string, args: Record<string, unknown>): Promise<Reply> =>
    JSON.parse(JSON.stringify(await dispatchBridgeCommand(core, { id: "setup-" + cmd, cmd, args })))
  const http = async (path: string): Promise<Reply> =>
    (await (
      await fetch(`http://127.0.0.1:${handle.port}${path}`, {
        headers: { Authorization: "Bearer " + handle.token, "X-OpenComms-Project": core.projectEpoch! },
      })
    ).json()) as Reply

  const store = new StateStore(dir)
  await store.withLock(() => {
    const state = store.load()
    assert.ok(createSessionAsOperator(state, { channel: "work", project_id: "gui-local-project", worktree: dir }).ok)
    for (const [id, host] of [
      ["reviewer", "claude-code"],
      ["lead", "codex"],
    ] as const) {
      const joined = joinChannel(state, {
        channel: "work",
        role: id,
        role_prompt: "Fixture only",
        session_id: id,
        project_id: "gui-local-project",
        worktree: dir,
        host,
        surface: "mcp",
        host_session_id: "native-" + id,
        delivery_mode: "pull",
      })
      assert.ok(joined.ok, joined.message)
    }
    const [reviewer, lead] = state.channels.work!.members
    reviewer!.delivery_mode = "push"
    reviewer!.endpoint_capabilities = { ...reviewer!.endpoint_capabilities, push: true }
    reviewer!.push_receiver = receiver
    reviewer!.push_seen = { at: 1234, receiver }
    lead!.push_pairing = "b".repeat(64)
    assert.ok(sendMessage(state, { channel: "work", content: "private message", to: "reviewer" }, "lead").ok)
    store.save(state)
  })

  for (const role of ["Code Reviewer", "$(calc)", '"; x']) {
    const viaHttp = await http("/api/sessions/work/join-command?host=codex&role=" + encodeURIComponent(role))
    const viaNative = await native("session_join_command", { name: "work", host: "codex", role })
    assert.equal(viaHttp.ok, true, viaHttp.message)
    assert.deepEqual(viaHttp.data, viaNative.data)
    assert.deepEqual(viaHttp.data, JSON.parse(JSON.stringify(setup("work", "codex", role))))
  }
  assert.deepEqual((await http("/api/sessions/work/join-command?host=codex")).data, {
    ...setup("work", "codex"),
  })

  const id = store.load().channels.work!.id
  const hidden = /push_receiver|push_pairing|push_seen|managed_handover|a{32}|b{64}/
  const scoped = await http("/api/sessions/work/members?channel_id=" + id)
  const unscoped = await http("/api/sessions/work/members")
  const listed = await http("/api/sessions")
  for (const read of [scoped, unscoped, listed]) {
    assert.equal(read.ok, true, read.message)
    assert.doesNotMatch(JSON.stringify(read), hidden)
  }
  assert.deepEqual((await http("/api/sessions/work/members")).data, unscoped.data)
  assert.deepEqual((await native("session_members", { name: "work" })).data, unscoped.data)
  assert.deepEqual(
    scoped.data.agents.map((a: any) => [a.session_id, a.connection.state, a.connection.receiver]),
    [
      ["reviewer", "push_observed", "watch"],
      ["lead", "pairing_pending", null],
    ],
  )
  for (const [index, row] of listed.data.live[0].agents.entries()) {
    const { detail, ...summary } = scoped.data.agents[index].connection
    assert.ok(detail)
    assert.deepEqual(row.connection, summary)
  }

  const saved = await native("session_save", {
    name: "work",
    channel_id: id,
    expected_lifecycle: "active",
    expected_roster: scoped.data.roster_revision,
    summary: "Fixture",
    confirm: true,
  })
  assert.equal(saved.ok, true, saved.message)
  for (const path of ["/api/sessions/work/members", "/api/sessions/work/members?channel_id=" + id]) {
    const archived = await http(path)
    assert.equal(archived.data?.lifecycle, "saved", archived.message)
    assert.equal(archived.data.agents.length, 2)
    assert.doesNotMatch(JSON.stringify(archived), hidden)
  }
})

test("the join-command output prints the shared steps and names each placeholder", () => {
  for (const host of JOIN_HOSTS) {
    const setup = joinCommandFor("work", host)
    assert.ok("steps" in setup)
    const run = spawnSync(process.execPath, [main, "join-command", "work", "--host", host], { encoding: "utf8" })
    assert.equal(run.status, 0, run.stderr)
    assert.equal(run.stdout.trimEnd(), joinCommandText(setup))
    if (setup.steps.length === 1) {
      assert.equal(joinCommandText(setup), `Run ${setup.where}:\n  ${setup.command}`)
      continue
    }
    let from = 0
    for (const [index, step] of setup.steps.entries()) {
      const at = run.stdout.indexOf(`${index + 1}. ${step.title}`, from)
      assert.ok(at >= from, step.title)
      from = at
      if (step.command !== null) assert.ok(run.stdout.includes("     " + step.command + "\n"), step.command)
    }
    assert.match(run.stdout, /Replace <member-id> before running this/)
    assert.match(run.stdout, /Replace .*<instructions>.* before running this/)
  }
})

test("a member ID is accepted only when the engine accepts it too", () => {
  const step = { command: "<member-id>", needs_input: ["member_id" as const] }
  const names = [
    ...Object.getOwnPropertyNames(Object.prototype),
    "prototype",
    "operator",
    "OPERATOR",
    "operator-node_a",
  ]
  for (const id of [...names, "operators", "operator-1", "node_a", "setup-one", "A1"]) {
    const accepted = completeJoinStep(step, { member_id: id }).command === id
    assert.equal(accepted, validMemberId(id) && /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(id), id)
  }
  assert.equal(completeJoinStep(step, { member_id: "setup-one" }).command, "setup-one")
  for (const id of names) assert.deepEqual(completeJoinStep(step, { member_id: id }).invalid, ["member_id"], id)
})

test("the session prompt carries every completed command and leaves the operator's step to the operator", () => {
  const values = { member_id: "setup-one", instructions: "Review changes" }
  for (const host of JOIN_HOSTS) {
    const setup = joinCommandFor("work", host, "Lead")
    assert.ok("steps" in setup)
    const rows = (given: typeof values | object) =>
      setup.steps.map((step) => ({ step, completed: completeJoinStep(step, given) }))
    assert.equal(joinSessionPrompt("work", host, rows({})), null, host)
    const prompt = joinSessionPrompt("work", host, rows(values))
    if (setup.steps.length === 1) {
      assert.equal(prompt, null, host)
      continue
    }
    assert.ok(prompt)
    let from = 0
    for (const { completed } of rows(values)) {
      if (completed.command === null) continue
      const at = prompt.indexOf("   " + completed.command + "\n", from)
      assert.ok(at > from, completed.command)
      from = at
    }
    assert.doesNotMatch(prompt, /<member-id>|<role>|<instructions>|role_prompt="\.\.\."/)
    assert.equal(/\(my step\)/.test(prompt), host === "codex")
    assert.equal(/Monitor line/.test(prompt), host === "claude-code")
    assert.match(prompt, /another conversation owns this member ID/)
    assert.match(prompt, /Keep any working notification receiver/)
    assert.equal(/If pairing is pending/.test(prompt), host === "codex")
    assert.doesNotMatch(prompt, /codex-watch|--pair /)
  }
})
