/** Exercise the actual command entry and storage using disposable fixture IDs.
 * No provider executable, credentials or existing conversation participates. */
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { randomBytes } from "node:crypto"

export function smokeLinked(executable, prefix, root) {
  const project = join(root, "Linked project")
  const config = join(root, "Linked config")
  mkdirSync(project)
  mkdirSync(config)
  const env = {
    SystemRoot: process.env.SystemRoot,
    TEMP: root,
    TMP: root,
    TMPDIR: root,
    PATH: "",
    HOME: config,
    USERPROFILE: config,
    APPDATA: config,
    LOCALAPPDATA: config,
    OPENCOMMS_CONFIG_DIR: config,
    OPENCOMMS_NO_SPAWN: "1",
  }
  const first = {
    host: "codex",
    member: "fixture-one",
    role: "Lead Engineer",
    context: { CODEX_THREAD_ID: "fixture-thread-1" },
  }
  const second = {
    host: "claude-code",
    member: "fixture-two",
    role: "Independent Reviewer",
    context: { CLAUDE_CODE_SESSION_ID: "fixture-session-2", CLAUDE_PROJECT_DIR: project },
  }
  const run = (actor, args, expected = 0) => {
    const result = spawnSync(executable, [...prefix, ...args], {
      cwd: project,
      env: { ...env, ...actor?.context },
      encoding: "utf8",
      timeout: 20_000,
      windowsHide: true,
    })
    assert.equal(
      result.status,
      expected,
      args.slice(0, 2).join(" ") + " " + (result.error?.message ?? result.stderr) + result.stdout,
    )
    if (args[0] !== "linked") return
    const wire = result.stdout.trim()
    assert.equal(wire.split("\n").length, 1)
    assert.doesNotMatch(wire, /fixture-thread-1|fixture-session-2/)
    const receipt = JSON.parse(wire)
    assert.equal(receipt.ok, expected === 0)
    return receipt
  }
  const linked = (actor, op, ...args) => run(actor, ["linked", op, "review", "--host", actor.host, ...args])
  const state = () => JSON.parse(readFileSync(join(project, ".opencomms", "state.json"), "utf8"))
  assert.match(run(null, ["linked", "--help"]).usage, /linked pull/)
  run(null, ["init", "--non-interactive", "--channel", "review", "--create-channel", "--json"])
  for (const actor of [first, second]) {
    run(actor, ["install-member", "--host", actor.host, "--id", actor.member, "--bind-current"])
    assert.equal(
      linked(actor, "join", "--role", actor.role, "--role-prompt", "Local CLI fixture.").member_id,
      actor.member,
    )
  }
  const nonce = randomBytes(16).toString("hex")
  const reply = randomBytes(16).toString("hex")
  const sent = linked(first, "send", "--to", second.member, "--content", nonce)
  const id = sent.data.message_ids[0]
  const before = state()
  assert.equal(before.messages[id].delivery_status, "pending")
  const args = ["linked", "pull", "review", "--host", second.host]
  assert.equal(run(second, [...args, "--project", project], 2).code, "invalid_request")
  assert.equal(run(null, args, 4).code, "identity_unverified")
  const inbox = linked(second, "inbox")
  assert.ok(inbox.data.messages[0].framed.includes(nonce))
  assert.deepEqual(state(), before)
  const received = linked(second, "pull")
  assert.equal(received.data.message_ids[0], id)
  assert.ok(received.data.messages[0].framed.includes(nonce))
  assert.equal(state().messages[id].delivery_status, "delivered")
  const answered = linked(second, "send", "--to", first.member, "--reply-to", id, "--content", reply)
  assert.equal(answered.data.correlation_id, sent.data.correlation_id)
  const read = linked(first, "pull")
  assert.ok(read.data.messages[0].framed.includes(reply))
  const messages = state().messages
  assert.equal(Object.keys(messages).length, 2)
  const response = messages[read.data.message_ids[0]]
  assert.equal(response.reply_to, id)
  assert.equal(response.delivery_status, "delivered")
  assert.equal(response.sender_session_id, second.member)
  assert.equal(response.recipient_session_id, first.member)
}
