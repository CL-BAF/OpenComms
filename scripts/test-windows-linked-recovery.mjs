// Windows linked-delivery recovery regression test (OC21-A32).
//
// node scripts/test-windows-linked-recovery.mjs
// node scripts/test-windows-linked-recovery.mjs --npm TRUSTED_INSTALLED_PACKAGE_ROOT
//
// Default to the standalone CLI with matching dist/ imports. In npm mode,
// load both the fixture helpers and the CLI from the installed package.
// The fixtures need a local Rust compiler on PATH. No provider or network.
//
// A foreground listener that is replaced retires the obsolete sent wake and
// issues its own fresh wake; there is no unwatch, no third listener, and no
// manual pickup between listeners. The declined fixture keeps the transport
// uncertain with no automatic resend.
import { spawn, spawnSync } from "node:child_process"
import { mkdtempSync, realpathSync, existsSync, readFileSync, rmSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { randomUUID } from "node:crypto"
import { setTimeout as wait } from "node:timers/promises"
import { fileURLToPath, pathToFileURL } from "node:url"
import { createInterface } from "node:readline"
import assert from "node:assert/strict"
const here = (n) => fileURLToPath(new URL(n, import.meta.url))
const args = process.argv.slice(2)
assert.ok(
  args.length === 0 || (args.length === 2 && args[0] === "--npm" && args[1] && !args[1].startsWith("-")),
  "Usage: node scripts/test-windows-linked-recovery.mjs [--npm TRUSTED_INSTALLED_PACKAGE_ROOT]",
)
assert.equal(process.platform, "win32", "Run the linked recovery fixture on Windows.")
const npmMode = args.length === 2
const root = npmMode ? realpathSync.native(args[1]) : here("..")
const cli = npmMode ? process.execPath : here("../dist-release/opencomms.exe")
const prefix = npmMode ? [join(root, "dist", "cli", "main.js")] : []
assert.ok(existsSync(prefix[0] ?? cli), "Build the selected CLI before checking linked recovery.")
const load = (file) => import(pathToFileURL(join(root, "dist", file)).href)
const { createSessionAsOperator } = await load("core/engine.js")
const { StateStore } = await load("core/store.js")
const { registerProjectMember } = await load("integrations/member-registration.js")
const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "cross-sdk-")))
const queueSource = here("../test/fixtures/linked-queue.rs")
const declinedSource = here("../test/fixtures/linked-declined.rs")
const queueBin = join(dir, "linked-queue.exe")
const declinedBin = join(dir, "linked-declined.exe")
function compileFixture(src, exe) {
  const r = spawnSync("rustc", ["--edition", "2021", src, "-o", exe], {
    cwd: dir,
    encoding: "utf8",
    timeout: 120000,
    windowsHide: true,
  })
  if (r.status !== 0) throw Error("rustc failed for " + src + " " + (r.stderr || "").slice(0, 500))
  assert(existsSync(exe))
}
const shared = {
  SYSTEMROOT: process.env.SYSTEMROOT,
  WINDIR: process.env.WINDIR,
  TEMP: dir,
  TMP: dir,
  HOME: dir,
  USERPROFILE: dir,
  LOCALAPPDATA: dir,
  APPDATA: dir,
  OPENCOMMS_CONFIG_DIR: join(dir, "config"),
  OPENCOMMS_NO_WIZARD: "1",
}
const channel = "review"
const notices = [[], []]
const store = new StateStore(dir)
const codex = { id: "fixture-coord", host: "codex", native: randomUUID(), i: 0 }
const claude = { id: "fixture-review", host: "claude-code", native: "claude-fixture-" + randomUUID(), i: 1 }
const route1 = join(dir, "fixture-notifications.txt")
const clients = [codex, claude]
const children = []
const allHolders = []
const run = (c, args, ok = true) => {
  const r = spawnSync(cli, [...prefix, ...args], {
    cwd: dir,
    env: c.env,
    encoding: "utf8",
    windowsHide: true,
    shell: false,
    timeout: 12000,
  })
  const out = r.stdout || ""
  if ((r.status === 0) !== ok)
    throw Error(
      "Unexpected " +
        args.slice(0, 2).join(" ") +
        " exit " +
        r.status +
        " " +
        out.slice(0, 260) +
        " " +
        (r.stderr || "").slice(0, 320),
    )
  return JSON.parse(out)
}
const refuse = (c, args) => {
  const r = spawnSync(cli, [...prefix, ...args], {
    cwd: dir,
    env: c.env,
    encoding: "utf8",
    windowsHide: true,
    shell: false,
    timeout: 12000,
  })
  const out = r.stdout || ""
  assert.equal(
    r.status,
    3,
    "expected refusal exit 3, got " + r.status + " " + out.slice(0, 260) + " " + (r.stderr || "").slice(0, 320),
  )
  const parsed = JSON.parse(out)
  assert.equal(parsed.ok, false)
  assert.equal(parsed.code, "operation_refused")
}
const action = (c, op, more = []) => ["linked", op, channel, "--host", c.host, ...more]
const linked = (c, op, ...more) => run(c, action(c, op, more))
const listen = (args, env, isClaude) => {
  const child = spawn(cli, [...prefix, ...args], {
    cwd: dir,
    env,
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
    shell: false,
  })
  const holder = { child, done: undefined, stderr: "", error: undefined, closed: false }
  children.push(holder)
  allHolders.push(holder)
  holder.done = new Promise((resolve) => {
    child.once("close", (code, signal) => {
      holder.closed = true
      resolve([code, signal])
    })
  })
  child.on("error", (e) => {
    holder.error = e
  })
  child.stderr.on("data", (s) => {
    holder.stderr += s
  })
  createInterface({ input: child.stdout }).on("line", (line) => {
    try {
      assert(isClaude)
      const row = JSON.parse(line)
      assert.equal(row.channel, channel)
      assert(!line.includes("OpenComms check ") && !line.includes("OpenComms reply "))
      assert(!line.includes(codex.native) && !line.includes(claude.native))
      assert(!line.includes("First private fixture") && !line.includes("Second private fixture"))
      notices[1].push(row.wake_id)
    } catch (e) {
      holder.error = e
    }
  })
  return holder
}
async function until(fn) {
  const until = Date.now() + 9000
  while (Date.now() < until) {
    for (const h of children) if (h.error) throw h.error
    if (fn()) return
    for (const h of children) if (h.child.exitCode !== null) throw Error("stopped " + h.stderr)
    await wait(25)
  }
  throw Error("condition timeout " + JSON.stringify(children.map((h) => h.stderr)))
}
function counts() {
  if (existsSync(route1)) {
    const lines = readFileSync(route1, "utf8").trimEnd().split(/\r?\n/).filter(Boolean)
    notices[0] = lines.map((line) => {
      const [id, data] = line.split("\t")
      assert.equal(id, codex.native)
      assert(!data.includes(claude.native) && !data.includes(codex.native))
      assert(!data.includes("First private fixture") && !data.includes("Second private fixture"))
      assert(data.includes("--host codex"))
      const wake = data.match(/wake_id="([0-9a-f]{32})"/)[1]
      assert(data.includes("--wake-id " + wake))
      return wake
    })
  }
  return notices.map((n) => n.length)
}
const headNotice = (to) => {
  const s = store.load()
  const head = s.queues[to.id]?.[0]
  const m = head === undefined ? undefined : s.messages[head]
  return m?.push_notice
}
let mainError
try {
  compileFixture(queueSource, queueBin)
  compileFixture(declinedSource, declinedBin)
  const state = store.load()
  assert(createSessionAsOperator(state, { channel, project_id: "local-project", worktree: dir }).ok)
  store.save(state)
  for (const c of clients) {
    assert(registerProjectMember(dir, { host: c.host, memberId: c.id, nativeSessionId: c.native }).ok)
    c.env = {
      ...shared,
      OPENCOMMS_NO_SPAWN: "1",
      OPENCOMMS_MEMBER_ID: c.id,
      ...(c === codex ? { CODEX_THREAD_ID: c.native } : { CLAUDE_CODE_SESSION_ID: c.native, CLAUDE_PROJECT_DIR: dir }),
    }
    linked(c, "join", "--role", c.id, "--role-prompt", "Inert audit fixture")
  }
  const status = (c) => run(c, ["init", "--status", "--channel", channel, "--host", c.host, "--id", c.id, "--json"])
  function launch(c, fail = false) {
    if (c === claude) return listen(action(claude, "watch"), claude.env, true)
    const pair = linked(codex, "pair")
    return listen(
      pair.command.split(" ").slice(1),
      { ...shared, OC_FIXTURE_CANARY: "fixture", OPENCOMMS_CODEX_QUEUE_BIN: fail ? declinedBin : queueBin },
      false,
    )
  }
  async function shutdown(h, crash = false) {
    if (crash) h.child.kill()
    const finished = await Promise.race([h.done, wait(4000, null, { ref: false })])
    assert(finished, "watcher failed to close")
    assert(h.closed, "close not confirmed before untracking")
    children.splice(children.indexOf(h), 1)
    return finished[0]
  }
  const expectWaiting = (c, n, state) => {
    const s = store.load()
    assert.equal(s.queues[c.id].length, n)
    for (const [i, id] of s.queues[c.id].entries()) {
      const m = s.messages[id]
      assert.equal(m.delivery_status, "pending")
      assert.equal(m.attempts, 0)
      assert.equal(m.push_notice?.state, i === 0 ? state : undefined)
    }
    return s.queues[c.id]
  }
  for (const to of clients) {
    const from = clients[1 - to.i]
    const h = launch(to)
    await until(() => h.stderr.includes("Listening"))
    linked(from, "send", "--to", to.id, "--content", "First private fixture")
    await until(() => counts()[to.i] === 1)
    await until(() => {
      const pn = headNotice(to)
      return pn?.state === "sent" && pn?.id === notices[to.i][0]
    })
    const first = notices[to.i][0]
    assert.equal(status(to).pending_notice.state, "sent")
    await shutdown(h, true)
    linked(from, "send", "--to", to.id, "--content", "Second private fixture")
    const target = expectWaiting(to, 2, "sent")
    const restarted = launch(to)
    await until(() => restarted.stderr.includes("Listening"))
    // The second listener is the foreground replacement: it retires the obsolete
    // sent wake and issues its own fresh wake, with no unwatch or third listener.
    await until(() => {
      const pn = headNotice(to)
      return counts()[to.i] === 2 && pn?.state === "sent" && pn?.id === notices[to.i][1]
    })
    const fresh = notices[to.i][1]
    assert.notEqual(first, fresh)
    assert.equal(status(to).pending_notice.state, "sent")
    expectWaiting(to, 2, "sent")
    // The old wake (issued by the replaced listener) is refused.
    refuse(to, action(to, "pull", ["--wake-id", first]))
    // The fresh wake picks up both queued messages in order, both bodies once.
    const got = linked(to, "pull", "--wake-id", fresh)
    assert.deepEqual(got.data.message_ids, target)
    assert.equal(got.data.messages.length, 2)
    assert(got.data.messages[0].framed.includes("First private fixture"))
    assert(!got.data.messages[0].framed.includes("Second private fixture"))
    assert(got.data.messages[1].framed.includes("Second private fixture"))
    assert(!got.data.messages[1].framed.includes("First private fixture"))
    await wait(1000)
    assert.equal(counts()[to.i], 2)
    expectWaiting(to, 0, undefined)
    for (const id of target) {
      const m = store.load().messages[id]
      assert.equal(m.delivery_status, "delivered")
      assert.equal(m.delivery_method, "push")
      assert.equal(m.attempts, 1)
    }
    // After settlement, the old and spent wakes are refused and nothing is duplicated.
    refuse(to, action(to, "pull", ["--wake-id", first]))
    refuse(to, action(to, "pull", ["--wake-id", fresh]))
    assert.equal(linked(to, "unwatch").delivery_mode, "pull")
    assert.equal(await shutdown(restarted), 0)
    console.log(
      JSON.stringify({
        host: to.host,
        pendingAfterRestart: 2,
        noticesAfterRestart: 1,
        secondListenerWake: "fresh",
        pickups: 2,
        oldNotice: "refused",
        spentNotice: "refused",
        ordered: true,
      }),
    )
  }
  const failed = launch(codex, true)
  await until(() => failed.stderr.includes("Listening"))
  linked(claude, "send", "--to", codex.id, "--content", "failure fixture pending")
  assert.equal(await shutdown(failed), 6)
  const [id] = expectWaiting(codex, 1, "uncertain")
  const cur = status(codex)
  assert.equal(cur.pending_notice.state, "uncertain")
  assert.equal(cur.configured_receiver, "watch")
  const retry = launch(codex)
  await until(() => retry.stderr.includes("Listening"))
  await wait(2100)
  assert.equal(counts()[0], 2)
  expectWaiting(codex, 1, "uncertain")
  const got = linked(codex, "pull")
  assert.deepEqual(got.data.message_ids, [id])
  const msg = store.load().messages[id]
  assert.equal(msg.delivery_status, "delivered")
  assert.equal(msg.delivery_method, "pull")
  assert.equal(msg.attempts, 1)
  assert.equal(linked(codex, "unwatch").delivery_mode, "pull")
  assert.equal(await shutdown(retry), 0)
  console.log(
    JSON.stringify({
      queueFailureExit: 6,
      configuredAfterExit: cur.configured_receiver,
      pending: cur.pending_notice.state,
      repeatedNotice: 0,
      fallback: msg.delivery_method,
      attempts: msg.attempts,
      ownedChildren: children.length,
    }),
  )
} catch (e) {
  mainError = e
} finally {
  for (const h of children) if (h.child.exitCode === null) h.child.kill()
  await Promise.allSettled(children.map((h) => Promise.race([h.done, wait(4000, null, { ref: false })])))
  const unconfirmed = allHolders.filter((h) => !h.closed)
  let cleanupError
  try {
    rmSync(dir, { recursive: true, force: true })
  } catch (e) {
    cleanupError = e
  }
  const primary = mainError || cleanupError || allHolders.find((h) => h.error)?.error
  const unconfirmedDetail =
    unconfirmed.length > 0
      ? " | unconfirmed close for " +
        unconfirmed.length +
        " child(ren): " +
        JSON.stringify(unconfirmed.map((h) => h.stderr))
      : ""
  if (primary) {
    primary.message = String(primary.message) + unconfirmedDetail
    throw primary
  }
  if (unconfirmed.length > 0)
    throw Error(
      "unconfirmed close for " +
        unconfirmed.length +
        " child(ren): " +
        JSON.stringify(unconfirmed.map((h) => h.stderr)),
    )
}
