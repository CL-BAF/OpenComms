import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test, type TestContext } from "node:test"
import { guidedInit, onboardingCommand } from "../../../src/cli/onboarding.js"
import { commitDelivery, drainQueue, joinChannel, sendMessage } from "../../../src/core/engine.js"
import { StateStore } from "../../../src/core/store.js"
import { registerProjectMember } from "../../../src/integrations/member-registration.js"
import { loadMemberPin } from "../../../src/mcp/identity.js"

const id = "desktop-reviewer"
const host = "claude-desktop"
const scope = ["--id", id, "--channel", "review"]

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "oc-desktop-init-"))
  const project = join(root, "project")
  const bin = join(root, "empty")
  mkdirSync(project)
  mkdirSync(bin)
  // No real host locations or credentials during local file inspection.
  const saved = process.env
  process.env = { PATH: bin, APPDATA: bin, HOME: root, USERPROFILE: root, OPENCOMMS_CONFIG_DIR: bin }
  const network = t.mock.method(globalThis, "fetch", async () => {
    throw new Error("Setup must stay local")
  })
  t.after(() => {
    process.env = saved
    rmSync(root, { recursive: true, force: true })
    assert.equal(network.mock.callCount(), 0)
  })
  const init = (...args: string[]) => onboardingCommand("init", ["--json", "--host", host, ...args], project)
  return { project, init, layout: join(project, "opencomms-claude-desktop") }
}

test("Desktop init stages only a local MCPB layout and a separate member-only pin", async (t) => {
  const { project, init, layout } = fixture(t)
  const args = [...scope, "--install", "--role", "Reviewer", "--create-channel"]
  const response = await init(...args)
  assert.equal(response.code, 0)
  const data = JSON.parse(response.output)
  assert.deepEqual(data.registration, { binding: "member_only", configuration: "manual" })
  assert.equal(data.pin, "member_only")
  assert.equal(data.membership, "absent")
  assert.equal(data.channel.members, 0)
  assert.equal(data.exchange, null)
  assert.match(data.challenge, /^[0-9a-f]{24}$/)
  const provider = data.providers.find((p: { id: string }) => p.id === host)
  assert.equal(provider.stages.configuration_validated, true)
  for (const key of [
    "runtime_reachable",
    "authentication_verified",
    "model_communication_verified",
    "capabilities_verified",
  ])
    assert.equal(provider.stages[key], null)
  const steps = data.guidance.join("\n")
  assert.match(steps, /opencomms pack claude-desktop/)
  assert.match(steps, /unsigned archive/)
  assert.match(steps, /mcpb validate opencomms-claude-desktop/)
  assert.match(steps, /mcpb pack opencomms-claude-desktop/)
  assert.match(steps, /absolute project directory/)
  assert.match(steps, /member ID desktop-reviewer/)
  assert.match(steps, /opencomms_join/)
  assert.match(steps, /opencomms_pull/)
  assert.match(steps, /init --verify/)
  assert.doesNotMatch(data.completed.join("\n"), /register this same ID again|Native binding|configuration installed/i)
  assert.deepEqual(readdirSync(layout).sort(), ["manifest.json", "server"])
  assert.deepEqual(readdirSync(join(layout, "server")), ["main.mjs"])
  const files = [
    join(layout, "manifest.json"),
    join(layout, "server", "main.mjs"),
    join(project, ".opencomms", "pins", id + ".json"),
  ]
  const read = () => files.map((file) => readFileSync(file))
  const before = read()
  assert.equal((await init(...args)).code, 0)
  const status = JSON.parse((await init(...scope, "--status")).output)
  assert.equal(status.pin, "member_only")
  assert.equal(status.membership, "absent")
  assert.equal(status.registration, null)
  assert.doesNotMatch(status.guidance.join("\n"), /install-member/)
  const verify = await init(...scope, "--verify", "--challenge", data.challenge)
  assert.equal(verify.code, 1)
  assert.equal(JSON.parse(verify.output).exchange, null)
  assert.deepEqual(read(), before)
  assert.deepEqual(new StateStore(project).load().channels.review?.members, [])
})

test("Desktop guided registration requires consent and leaves packing, import and tool approval to the user", async (t) => {
  const { project, layout } = fixture(t)
  async function guide(confirm: string) {
    const answers = [host, "yes", id, "Reviewer", "review", "yes", confirm]
    const prompts: string[] = []
    const result = await guidedInit(
      project,
      async (prompt) => {
        prompts.push(prompt)
        return answers.shift()!
      },
      true,
    )
    assert.equal(answers.length, 0)
    assert.match(prompts.join("\n"), /Member ID to register/)
    assert.doesNotMatch(prompts.join("\n"), /Bind to the native session/)
    return result
  }
  assert.equal((await guide("no")).code, 1)
  assert.deepEqual(readdirSync(project), [])
  const result = await guide("yes")
  assert.equal(result.code, 0)
  assert.match(result.output, /MCPB/)
  assert.match(result.output, /[Ii]mport/)
  assert.match(result.output, /approve/i)
  assert.match(result.output, /[Uu]nverified/)
  assert.equal(existsSync(join(layout, "server", "main.mjs")), true)
  assert.equal(loadMemberPin(project, id)?.host, host)
  assert.ok(!loadMemberPin(project, id)?.host_session_id)
})

test("Desktop layout and registration are independent choices, with actionable missing steps", async (t) => {
  const { project, init, layout } = fixture(t)
  const before = JSON.parse((await init("--status")).output)
  assert.match(before.guidance.join("\n"), /opencomms install claude-desktop/)
  assert.deepEqual(readdirSync(project), [])
  const staged = JSON.parse((await init("--install")).output)
  assert.equal(staged.registration, null)
  assert.match(staged.guidance.join("\n"), /install-member --host claude-desktop --id/)
  assert.equal(loadMemberPin(project, id), null)
  const note = join(layout, "private-note.txt")
  writeFileSync(note, "preserve this note")
  const status = JSON.parse((await init("--status")).output)
  assert.match(status.guidance.join("\n"), /opencomms doctor/)
  assert.doesNotMatch(status.guidance.join("\n"), /mcpb pack|opencomms pack/)
  assert.equal((await init("--install", "--id", id)).code, 1)
  assert.equal(readFileSync(note, "utf8"), "preserve this note")
  assert.equal(loadMemberPin(project, id), null)
})

test("Desktop member-only registration never asks to reinstall or re-register the same ID", async (t) => {
  const { init, layout } = fixture(t)
  const r = await init("--id", id)
  assert.equal(r.code, 0)
  const data = JSON.parse(r.output)
  assert.equal(data.pin, "member_only")
  assert.equal(existsSync(layout), false)
  assert.match(data.guidance.join("\n"), /opencomms install claude-desktop/)
  assert.doesNotMatch(
    [...data.completed, ...data.guidance].join("\n"),
    /register this same ID again|install-member|Native binding/i,
  )
})

test("Desktop rejects native identities and conflicting hosts before staging or changing existing files", async (t) => {
  const { project, init, layout } = fixture(t)
  for (const native of [["--session", "private-fixture"], ["--bind-current"]]) {
    const r = await init("--id", id, "--install", ...native)
    assert.equal(r.code, 2)
    assert.match(r.output, /member-only/)
    assert.doesNotMatch(r.output, /private-fixture/)
  }
  assert.deepEqual(readdirSync(project), [])
  assert.ok(registerProjectMember(project, { host: "codex", memberId: id }).ok)
  const prior = loadMemberPin(project, id)
  assert.equal((await init("--id", id, "--install")).code, 1)
  const conflict = await init("--id", id, "--status")
  assert.equal(conflict.code, 1)
  assert.equal(JSON.parse(conflict.output).pin, "conflict")
  assert.doesNotMatch(
    JSON.parse(conflict.output).guidance.join("\n"),
    /install-member|mcpb pack|opencomms pack|opencomms_join/,
  )
  assert.deepEqual(loadMemberPin(project, id), prior)
  assert.equal(existsSync(layout), false)
})

test("Desktop as sender can verify two local handovers without claiming native or model identity", async (t) => {
  const { project, init } = fixture(t)
  assert.equal((await init(...scope, "--create-channel")).code, 0)
  const peer = "reviewer"
  assert.ok(registerProjectMember(project, { host: "cursor", memberId: peer }).ok)
  const store = new StateStore(project)
  const state = store.load()
  for (const [session_id, client] of [
    [id, host],
    [peer, "cursor"],
  ] as const) {
    assert.ok(
      joinChannel(state, {
        channel: "review",
        project_id: "cli-local-project",
        worktree: project,
        role: session_id,
        role_prompt: "Fixture",
        session_id,
        host: client,
        surface: "mcp",
        delivery_mode: "pull",
        host_session_id: null,
      }).ok,
    )
  }
  store.save(state)
  const status = JSON.parse((await init("--status", ...scope)).output)
  assert.equal(status.membership, "joined")
  assert.match(status.challenge, /^[0-9a-f]{24}$/)
  const verify = ["--verify", ...scope, "--peer", peer, "--challenge", status.challenge]
  assert.ok(sendMessage(state, { channel: "review", content: "OpenComms check " + status.challenge }, id).ok)
  const [request] = drainQueue(state, peer)
  assert.ok(request)
  commitDelivery(state, peer, [request.message_id], "pull")
  assert.ok(
    sendMessage(
      state,
      {
        channel: "review",
        content: "OpenComms reply " + status.challenge + " 1234abcd",
        reply_to: request.message_id,
      },
      peer,
    ).ok,
  )
  const [reply] = drainQueue(state, id)
  assert.ok(reply)
  store.save(state)
  assert.equal((await init(...verify)).code, 1)
  commitDelivery(state, id, [reply.message_id], "pull")
  store.save(state)
  const before = readFileSync(store.file)
  const response = await init(...verify)
  assert.equal(response.code, 0)
  const data = JSON.parse(response.output)
  assert.equal(data.exchange.reply_id, reply.message_id)
  assert.equal(data.exchange.native_ids_recorded, false)
  assert.equal(data.exchange.challenge_matched, true)
  assert.match(data.guidance.join("\n"), /Model authorship.*unverified/)
  assert.deepEqual(readFileSync(store.file), before)
})
