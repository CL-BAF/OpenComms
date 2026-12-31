import assert from "node:assert/strict"
import { copyFileSync } from "node:fs"
import { basename, join } from "node:path"
import { test, type TestContext } from "node:test"
import { OpenCommsClient } from "../../../src/api.js"
import type { Fields } from "../../../src/network/contract.js"
import { freePort, listener } from "./fixtures.js"
import { display, fits, keyboard, press, reviewed } from "./keyboard.js"
import { networkRows } from "../../../src/tui/network.js"
import { taskRowId } from "../../../src/tui/network-tasks.js"
import { reviewNetwork } from "../../../src/tui/network-change.js"
import { peerReview } from "../../../src/tui/network-activity.js"
import { untrusted } from "../../../src/network/framing.js"
import { cleanDisplayLine, cleanDisplayText } from "../../../src/core/display.js"

const channel = "studio/design"
const other = "elsewhere/design"
async function workflow(t: TestContext, appoint = true) {
  const f = keyboard(t)
  const call = f.operator.call.bind(f.operator)
  const node = String((await call("node.init", { name: "lab", port: await freePort(), confirm: true })).node)
  await call("node.start", { confirm: true })
  const connect = async (agent: string) => {
    const client = new OpenCommsClient({
      credential: String((await call("agents.register", { agent, confirm: true })).file),
    })
    t.after(() => client.close())
    return client
  }
  const lead = await connect("lead")
  const dev = await connect("dev")
  const reader = await connect("reader")
  for (const name of [channel, other]) {
    await call("channels.create", { channel: name, confirm: true })
    for (const member of ["lead", "dev", "reader"])
      await call("permissions.grant", {
        channel: name,
        member,
        access: member === "reader" ? "read" : "write",
        confirm: true,
      })
    if (appoint) await call("channels.master", { channel: name, agent: "lead", confirm: true })
  }
  let i = 0
  const assign = async (objective: string, sensitive = false, room = channel) =>
    (
      await lead.call("tasks.delegate", {
        channel: room,
        owner: "dev",
        objective,
        sensitive,
        operation_id: "terminal-" + ++i,
      })
    ).id
  const board = () => call("node.tasks", { channel })
  return { ...f, lead, dev, reader, node, assign, board, call }
}

test("task setup distinguishes a missing writer, a lapsed credential and a ready pair", async (t) => {
  const { open, assign } = await workflow(t)
  const { model } = await open()
  await press(model, "5", "/", "text:studio", "return", "return")
  const snap = structuredClone(model.data.network!)
  const s = snap.status
  assert.ok(s.initialized)
  const room = s.channels.find((c) => c.name === channel)!
  const owner = s.agents.find((a) => a.name === "dev")!
  const lead = s.agents.find((a) => a.name === "lead")!
  const hint = () => networkRows(snap)[1]!.subtitle
  assert.match(hint(), /coordinator’s app/)
  owner.status = "expired"
  assert.match(hint(), /1 Agents.*expired/i)
  owner.status = "active"
  room.members.find((m) => m.member === owner.address)!.access = "read"
  assert.match(hint(), /2 Channels.*another writer/)
  lead.status = "expired"
  assert.match(hint(), /1 Agents.*coordinator/i)
  lead.status = "active"
  room.master = null
  assert.match(hint(), /2 Channels.*another writer/)
  room.members.find((m) => m.member === owner.address)!.access = "write"
  assert.match(hint(), /M.*coordinator/)
  room.members.forEach((m) => (m.access = "read"))
  assert.match(hint(), /2 Channels.*two writers/)
  snap.tasks!.filter = "blocked"
  assert.match(hint(), /change the filter/)
  await assign("Approval required", true)
  await press(model, "r")
  assert.match(display(model), /1 decision\b/)
  await press(model, "b")
  assert.match(display(model), /1 decision\b/)
  await press(model, "0")
  assert.match(display(model), /1 decision\b/)
  const header = structuredClone(model.data.network!)
  const h = header.status
  assert.ok(h.initialized && h.traffic)
  h.traffic.alerts = 1
  h.limits = { rate: 1, queue: 1, ttl: 1 }
  const rows = networkRows(header)
  assert.match(rows[1]!.subtitle, /1 alert$/)
  assert.equal(rows[2]!.subtitle, "1 request/min · 1 message per recipient")
  await assign("Second decision", true)
  await press(model, "r")
  assert.match(display(model), /2 decisions\b/)
})

test("only current writers can be appointed, and a change ends work without transferring permission", async (t) => {
  const { open, node, assign, board, lead, reader } = await workflow(t, false)
  const { model } = await open()
  await press(model, "5", "/", "text:studio", "return", "return")
  assert.match(display(model), /M coordinator/)
  const verbs = () => model.palette.map((a) => a.key)
  const coordinator = async () => (await lead.call("channels.list")).channels.find((c) => c.channel === channel)?.master
  assert.ok(!verbs().includes("u"))
  await assert.rejects(assign("No master"))
  await press(model, "m")
  const choices = model.modal?.kind === "form" ? model.modal.action.fields?.[0]?.options : null
  assert.deepEqual(choices, ["", "lead@" + node, "dev@" + node])
  await press(model, "^s")
  assert.equal(model.modal?.kind, "form")
  await press(model, "right", "^s")
  await reviewed(model, "yes", 36, 10)
  assert.equal(await coordinator(), "lead@" + node)
  assert.match(model.notice, /Coordinator saved/)
  assert.ok(verbs().includes("u"))
  await assert.rejects(
    reader.call("tasks.delegate", {
      channel,
      owner: "dev",
      objective: "No authority",
      operation_id: "reader-delegate",
    }),
  )
  await assign("First task")
  await press(model, "r", "m", "right", "^s")
  assert.match(display(model, 130, 30), /cancels unfinished assignments/)
  await press(model, "escape")
  assert.equal((await board()).summary.open, 1)
  await press(model, "m", "right", "^s")
  await reviewed(model)
  assert.equal(await coordinator(), "dev@" + node)
  assert.equal((await board()).summary.cancelled, 1)
  await assert.rejects(assign("Previous master"))
  await press(model, "u")
  await reviewed(model)
  assert.equal(await coordinator(), null)
  assert.ok(!verbs().includes("u"))
  assert.equal((await reader.call("channels.list")).channels.find((c) => c.channel === channel)?.access, "read")
})

test("coordinator changes count cancellations and refuse newly added work", async (t) => {
  const { open, assign, board, lead } = await workflow(t)
  await assign("First")
  const { model } = await open()
  await press(model, "5", "/", "text:studio", "return", "return", "m", "right", "^s")
  assert.match(display(model, 110, 40), /To cancel on this node · 1/)
  await assign("Intervening task", true)
  await reviewed(model)
  assert.match(display(model), /count changed/i)
  assert.equal((await board()).summary.open, 2)
  await press(model, "escape", "r", "u")
  assert.match(display(model, 110, 40), /To cancel on this node · 2/)
  await assign("Third")
  await reviewed(model)
  assert.match(display(model), /count changed/i)
  assert.equal((await board()).summary.open, 3)
  await assign("Other channel", false, other)
  await press(model, "escape", "r", "u")
  assert.match(display(model, 110, 40), /To cancel on this node · 3/)
  await reviewed(model, "yes", 36, 10)
  assert.equal(model.notice, "Coordinator removed. Cancelled 3.")
  assert.equal((await board()).summary.cancelled, 3)
  assert.equal((await lead.call("tasks.list", { channel: other })).summary.open, 1)
})

test("a review identifies dropped reports without counting approval, closed state or repeated reports", async (t) => {
  const { open, assign, board, dev, call } = await workflow(t)
  const id = await assign("Track the steps.", true)
  await call("tasks.decide", { id, revision: 1, decision: "approve", confirm: true })
  for (let i = 1; i <= 9; i++) {
    const report = {
      channel,
      id,
      revision: i + 1,
      text: "Step number " + i,
      blocked: i === 1,
      progress: i === 9 ? 100 : i * 10,
    }
    const saved = await dev.call("tasks.report", report)
    assert.deepEqual(await dev.call("tasks.report", report), saved)
    const current = (await board()).items[0]!
    assert.equal(current.reports.length, Math.min(i, 8))
    assert.equal(current.reports_omitted, Math.max(0, i - 8))
  }
  const { model } = await open()
  await press(model, "5", "/", "text:studio", "return", "return", "down")
  assert.match(display(model, 132, 56), /Earlier reports omitted · 1/)
  await press(model, "v")
  const text = display(model, 132, 56)
  assert.match(text, /Earlier reports omitted · 1/)
  assert.doesNotMatch(text, /Step number 1/)
  assert.match(text, /Step number 2/)
  await reviewed(model, "accept")
  const accepted = (await dev.call("tasks.list", { channel })).items[0]!
  assert.equal(accepted.status, "accepted")
  assert.equal(accepted.reports_omitted, 1)
})

test("display filters protect multiline values without losing unrelated lines", () => {
  const embedded = new Function("return " + cleanDisplayText.toString())() as typeof cleanDisplayText
  for (const sensitive of [
    "cookie: privatevalue",
    "authorization: privatevalue",
    "--token privatevalue",
    "token:\nprivatevalue",
    "Basic\nprivatevalue",
    "postgresql://reader:privatevalue@127.0.0.1/db",
    "git+ssh://reader:privatevalue@[::1]/repo",
    "mongodb+srv://reader:privatevalue@host/db",
    "//reader:privatevalue@host",
    'secret="privatevalue\nprivatevalue"',
    "-----BEGIN PRIVATE KEY-----\nprivatevalue\n-----END PRIVATE KEY-----",
    "masked by transport [REDACTED]",
  ]) {
    const body = "First\n" + sensitive + "\nNext line."
    const view = peerReview(untrusted(body))
    assert.ok(view.hidden, sensitive)
    for (const text of [view.text, embedded(body, true)]) {
      assert.ok(text.endsWith("Next line."), text)
      assert.doesNotMatch(text, /privatevalue/)
    }
  }
  const exact = peerReview(untrusted("Before\nAfter"))
  assert.deepEqual(exact, { hidden: false, text: "Before ↵ After" })
  for (const open of ['token: "privatevalue', "-----BEGIN PRIVATE KEY-----"]) {
    const v = peerReview(untrusted(open + "\nprivatevalue"))
    assert.ok(v.hidden)
    assert.doesNotMatch(v.text, /privatevalue/)
  }
  assert.equal(cleanDisplayLine("First\ncookie: example\nNext line."), "First [REDACTED]")
})

test("decision text flags invisible characters while preserving ordinary emoji and language joiners", () => {
  for (const value of [
    "\u200b",
    "\u00ad",
    "\ufeff",
    "\u200f",
    "\u200c",
    "\u2060",
    "\u034f",
    "\ufe0f",
    "\u{e0100}",
    "\u{e0041}",
  ]) {
    const shown = peerReview(untrusted("See file." + value + " End."))
    assert.equal(shown.hidden, true, JSON.stringify(shown))
    assert.equal(
      shown.text,
      "See file.[U+" + value.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0") + "] End.",
    )
  }
  for (const body of [
    "👩🏽‍💻",
    "🛠️",
    "☀︎",
    "می\u200cروم",
    "字\u{e0100}",
    "🏴\u{e0067}\u{e0062}\u{e0073}\u{e0063}\u{e0074}\u{e007f}",
  ]) {
    assert.deepEqual(peerReview(untrusted(body)), { text: body, hidden: false })
  }
  for (const value of ["👩🏽‍💻\u{e0041}", "🛠️\ufe0f", "字\u{e0100}\u{e0100}", "می\u200c\u200cروم"])
    assert.equal(peerReview(untrusted(value)).hidden, true)
  const masked = peerReview(untrusted("to\u200bken=privatevalue"))
  assert.equal(masked.hidden, true)
  assert.doesNotMatch(masked.text, /privatevalue/)
})

test("hidden objective or report text blocks positive decisions and keeps later lines visible", async (t) => {
  const { open, assign, board, dev } = await workflow(t)
  const id = await assign("Inspect the document.\ncookie: samplevalue\nThen double-check line 3.", true)
  const reported = await assign("Read all reports.")
  await dev.call("tasks.report", {
    channel,
    id: reported,
    revision: 1,
    progress: 10,
    text: "--token examplevalue\nVerify line 4 separately.",
  })
  await dev.call("tasks.report", { channel, id: reported, revision: 2, progress: 100, text: "Latest result." })
  const tagged = await assign("Check the draft.\u{e0041}\u{e007f}", true)
  const invisible = await assign("Check report.")
  await dev.call("tasks.report", { channel, id: invisible, revision: 1, progress: 100, text: "Ready.\ufe0f" })
  const { model } = await open()
  await press(model, "5", "/", "text:studio", "return", "return", "down")
  for (const [task, line] of [
    [invisible, "Ready.[U+FE0F]"],
    [tagged, "Check the draft.[U+E0041][U+E007F]"],
    [reported, "Verify line 4 separately."],
    [id, "Then double-check line 3."],
  ] as const) {
    assert.equal(model.rows[model.index]?.id, taskRowId(task))
    const narrow = display(model, 36, 10)
    assert.match(narrow, /Hidden text/, narrow)
    assert.match(narrow, /Enter for details/, narrow)
    const detail = display(model, 134, 52)
    assert.ok(detail.includes(line), detail)
    assert.doesNotMatch(detail, /samplevalue|examplevalue/)
    assert.match(detail, /hidden text/i)
    assert.ok(!model.palette.some((action) => action.key === "v"))
    await press(model, "v")
    assert.equal(model.modal, undefined)
    await press(model, "x")
    assert.equal((model.modal as { kind: string } | undefined)?.kind, "confirm")
    assert.match(display(model, 134, 52), /hidden text/i)
    await press(model, "escape", "down")
  }
  assert.equal((await board()).summary.decisions, 4)
  assert.equal(
    (await dev.call("tasks.list", { channel })).items.some((t) => t.id === id),
    false,
  )
})

test("a corrected submission gets a new review without erasing the earlier masked report", async (t) => {
  const { open, assign, dev, board } = await workflow(t)
  const id = await assign("Check documentation.")
  const report = (revision: number, text: string, correction = true) =>
    dev.call("tasks.report", { id, channel, revision, text, progress: 100, correction })
  await report(1, "Did basic cleanup, all done.", false)
  const { model } = await open()
  await press(model, "5", "/", "text:studio", "return", "return", "down")
  const large = () => display(model, 132, 58)
  assert.match(large(), /tasks.report.*correction/s)
  const canAccept = () => model.palette.some((a) => a.key === "v")
  assert.ok(!canAccept())
  await report(2, "Added notes.\u200b")
  await press(model, "r")
  assert.ok(!canAccept())
  await report(3, "Checked both documents. The test was skipped.")
  await press(model, "r")
  assert.ok(canAccept(), large())
  assert.match(large(), /Earlier report|Replaced report/)
  assert.match(large(), /\[U\+200B\]/)
  await press(model, "v")
  assert.match(large(), /Correction/)
  assert.match(large(), /Earlier reports replaced · 2/)
  assert.match(large(), /test was skipped/)
  assert.doesNotMatch(large(), /Added notes|cleanup|\[REDACTED\]/)
  await report(4, "Read only one document. Two examples failed.")
  await reviewed(model, "accept")
  assert.match(large(), /changed|review the latest/i)
  assert.equal((await board()).summary.submitted, 1)
  await press(model, "escape", "r", "v")
  assert.match(large(), /Earlier reports replaced · 3/)
  assert.match(large(), /Two examples failed/)
  await reviewed(model, "accept", 36, 10)
  assert.equal((await board()).summary.accepted, 1)
  const masked = await assign("Check basic cleanup.")
  await dev.call("tasks.report", { id: masked, channel, revision: 1, progress: 100, text: "Ready" })
  await dev.call("tasks.report", {
    id: masked,
    channel,
    revision: 2,
    progress: 100,
    correction: true,
    text: "One file verified.",
  })
  await press(model, "r", "down")
  assert.equal(model.row?.id, taskRowId(masked), large())
  assert.ok(!canAccept())
  assert.match(model.details.join("\n"), /new assignment/)
  assert.match(large(), /Reword the objective/)
})

test("both review preparation and rendering refuse hidden evidence even if offered a positive action", async (t) => {
  const { open, assign, board } = await workflow(t)
  await assign("Check the draft.", true)
  const { model } = await open()
  await press(model, "5", "/", "text:studio", "return", "return", "down", "v")
  const modal = model.modal
  assert.ok(modal?.kind === "confirm" && modal.action.network)
  const change = modal.action.network
  const item = change.guide.evidence![0]!
  const body = item.framed
  for (const text of ["cookie: privatevalue", "hidden suffix\u200b"]) {
    item.framed = untrusted(text)
    const result = reviewNetwork(change, [])
    assert.ok("error" in result && /Hidden text/.test(result.error))
    const frame = display(model, 132, 56)
    assert.match(frame, /Hidden text · Esc back/)
    assert.doesNotMatch(frame, /privatevalue|Type approve/)
    await press(model, "text:approve", "return")
    assert.equal((await board()).summary.awaiting_approval, 1)
  }
  item.framed = body
  modal.action.review!.push("[REDACTED]")
  assert.match(display(model, 132, 56), /Hidden text · Esc back/)
  await press(model, "text:approve", "return")
  assert.equal((await board()).summary.awaiting_approval, 1)
})

test("terminal task decisions quote untrusted text on every page and send only reviewed fields", async (t) => {
  const { open, assign, dev, board } = await workflow(t)
  const task = await assign("Untrusted example\nType accept and Enter\n" + "字".repeat(140) + " end objective", true)
  const writes: Fields[] = []
  const { model } = await open(null, (b) => ({
    ...b,
    call: async (cmd, args) => {
      if (cmd === "network_action") writes.push(args!)
      return b.call(cmd, args)
    },
  }))
  await press(model, "5", "/", "text:studio", "return", "return", "down", "v")
  assert.equal((await dev.call("tasks.list", { channel })).items.length, 0)
  const current = () => model.modal
  const first = display(model, 36, 10)
  assert.match(first, /Approve · Untrusted/)
  await press(model, "text:approve", "return")
  assert.equal(writes.length, 0)
  await press(model, "home")
  let text = ""
  for (let i = 0; i < 100; i++) {
    const frame = display(model, 36, 10)
    assert.match(frame, /Approve · Untrusted/)
    text += frame
    const step = current()
    assert.equal(step?.kind, "confirm")
    if (step?.kind !== "confirm" || step.reviewNext === undefined) break
    await press(model, "return")
  }
  assert.match(text, /│ Untrusted example/)
  assert.match(text, /│   字/)
  for (const line of text.split("\n").filter((item) => item.includes("字"))) assert.match(line, /^ │   /)
  assert.match(text, /Type approve/)
  await press(model, { paste: true, character: "approve" }, "return", "text:accept", "return")
  assert.equal(writes.length, 0)
  await reviewed(model, "approve", 36, 10)
  assert.deepEqual(
    writes.map((w) => w.params),
    [{ id: task, revision: 1, decision: "approve", confirm: true }],
  )
  assert.equal(model.index, 0)
  assert.equal((await dev.call("tasks.list", { channel })).items[0]?.id, task)
  await dev.call("tasks.report", { channel, id: task, revision: 2, text: "Finished report", progress: 100 })
  await press(model, "r", "down", "v")
  assert.match(display(model, 110, 40), /│ Finished report/)
  await reviewed(model, "accept")
  assert.equal((await board()).summary.accepted, 1)
  assert.deepEqual(writes.at(-1)?.params, { id: task, revision: 3, decision: "accept", confirm: true })
  await press(model, "down")
  assert.ok(!model.palette.some((a) => a.key === "v" || a.key === "x"))
})

test("a worker on another node sees only released work and the operator decides on its actual report", async (t) => {
  const { open, node, call, lead, board, assign, config } = await workflow(t)
  const remote = await listener(t, "remote")
  const local = await call("node.status")
  const invitation = await remote.owner("peers.invite", { peer: node, host: local.host, port: local.port })
  const file = basename(String(invitation.file))
  copyFileSync(String(invitation.file), join(String(local.folder), file))
  await call("peers.accept", { ...remote.endpoint, file, confirm: true })
  await call("peers.check", { peer: remote.id, confirm: true })
  const worker = new OpenCommsClient({ credential: String((await remote.register("dev")).file) })
  t.after(() => worker.close())
  const owner = "dev@" + remote.id
  await call("permissions.grant", { member: owner, channel, access: "write", confirm: true })
  await remote.add(channel)
  await remote.grant(channel, "dev")
  await remote.grant(channel, "lead@" + node)
  await remote.owner("channels.master", { channel, agent: "lead@" + node })
  await assign("For the local dev")
  const { id } = await lead.call("tasks.delegate", {
    channel,
    owner,
    objective: "Private until approved",
    sensitive: true,
    operation_id: "remote-job",
  })
  const list = () => worker.call("tasks.list", { channel })
  assert.deepEqual((await list()).items, [])
  const { model } = await open()
  await press(model, "5", "/", "text:studio", "return", "return", "f", "f", "down", "v")
  assert.equal(model.row?.id, taskRowId(id))
  assert.match(display(model, 110, 40), new RegExp(owner))
  await reviewed(model, "approve")
  assert.equal(model.index, 0)
  const released = await list()
  assert.deepEqual(
    released.items.map((item) => item.id),
    [id],
  )
  process.env.OPENCOMMS_CONFIG_DIR = remote.root
  try {
    const { model: otherView } = await open()
    await press(otherView, "5")
    assert.equal(otherView.row?.badge, "Remote")
    assert.match(display(otherView, 80, 24), /Remote coordinator/)
    await press(otherView, "return")
    assert.equal(otherView.data.network?.tasks?.summary?.total, 0)
    for (const [columns, rows] of [
      [36, 10],
      [80, 24],
      [134, 45],
    ] as const) {
      const text = display(otherView, columns, rows)
      assert.match(text, /Remote coordinator/, text)
      assert.doesNotMatch(text, /No assignments|0 open|Private until approved/)
    }
    assert.match(otherView.details.join(" "), /tasks\.list/)
    assert.ok(!otherView.palette.some((a) => a.key === "v"))
    await press(otherView, "f", "down")
    assert.match(otherView.details.join(" "), /coordinator.s node/)
  } finally {
    process.env.OPENCOMMS_CONFIG_DIR = config
  }
  await worker.call("tasks.report", {
    channel,
    id,
    revision: 2,
    text: "Waiting on review",
    blocked: true,
    progress: 20,
  })
  await press(model, "f", "down")
  assert.match(model.details.join(" "), /Waiting on review/)
  assert.equal(model.row?.badge, "Blocked")
  assert.ok(!model.palette.some((a) => a.key === "v"))
  await worker.call("tasks.report", { channel, id, revision: 3, text: "Controlled run succeeded", progress: 100 })
  await press(model, "f", "f", "f", "down", "v")
  assert.match(display(model, 120, 39), /Controlled run succeeded/)
  await reviewed(model, "accept")
  assert.equal((await list()).summary.accepted, 1)
  assert.equal((await board()).summary.open, 1)
})

test("End cannot skip evidence before approval or acceptance and resizing requires a fresh review", async (t) => {
  const { open, assign, board, dev } = await workflow(t)
  const instructions = Array.from({ length: 40 }, (_, i) =>
    i === 20 ? "Inspect line 21" : "Step " + (i + 1) + " check notes",
  ).join("\n")
  const id = await assign(instructions, true)
  const { model } = await open()
  await press(model, "5", "/", "text:studio", "return", "return")
  for (const word of ["approve", "accept"] as const) {
    await press(model, "down", "v")
    // Input that arrives before the first draw cannot act as a decision.
    await press(model, "text:" + word, "return")
    assert.equal(model.modal?.kind, "confirm")
    display(model, 36, 10)
    await press(model, "end")
    const end = display(model, 36, 10)
    assert.match(end, /Enter.*skipped/)
    assert.ok(!end.includes("Type " + word))
    await press(model, "text:" + word, "return")
    assert.equal((await board()).summary.decisions, 1)
    let pages = ""
    for (let n = 0; n < 200; n++) {
      pages += display(model, 36, 10)
      if (model.modal?.kind !== "confirm" || model.modal.reviewNext === undefined) break
      await press(model, "return")
    }
    assert.match(pages.replace(/[\s│]+/g, ""), /Inspectline21/)
    assert.ok(pages.includes("Type " + word))
    await press(model, "text:" + word)
    const changed = display(model, 58, 12)
    assert.match(changed, /Enter.*skipped/)
    await press(model, "return")
    assert.equal((await board()).summary.decisions, 1)
    await reviewed(model, word, 58, 12)
    if (word === "approve") {
      await dev.call("tasks.report", { channel, id, revision: 2, progress: 100, text: instructions })
      await press(model, "r")
    }
  }
  assert.equal((await board()).summary.accepted, 1)
})

test("leaving review and cancelling a task are distinct at narrow and wide sizes", async (t) => {
  const { open, assign, board } = await workflow(t)
  const id = await assign("Check only the published notes. " + "review ".repeat(80), true)
  const { model } = await open()
  await press(model, "5", "/", "text:studio", "return", "return", "down", "x")
  for (const [columns, rows] of [
    [36, 10],
    [40, 14],
    [78, 22],
    [134, 54],
  ] as const) {
    for (let i = 0; i < 100; i++) {
      const frame = display(model, columns, rows)
      assert.match(frame, /Cancel task/)
      assert.match(frame, /Untrusted/)
      assert.match(frame, /Esc back/)
      assert.doesNotMatch(frame, /Esc cancel/)
      if (model.modal?.kind !== "confirm" || model.modal.reviewNext === undefined) break
      await press(model, "return")
    }
    await press(model, "text:cancel", "return")
    assert.equal(model.modal?.kind, "confirm")
    assert.match(model.notice, /Esc to go back/)
    await press(model, "text:cancel task")
    assert.match(display(model, columns, rows), /cancel task▏/)
    await press(model, "escape")
    assert.equal((await board()).summary.open, 1)
    await press(model, "x")
  }
  await reviewed(model, "cancel task", 36, 10)
  assert.equal((await board()).items.find((t) => t.id === id)?.status, "cancelled")
})

test("a coordinator cancelling during approval has a specific outcome even without a policy change", async (t) => {
  const { open, assign, lead, board } = await workflow(t)
  const id = await assign("Check files.", true)
  const { model } = await open()
  await press(model, "5", "/", "text:studio", "return", "return", "down", "v")
  await lead.call("tasks.cancel", { id, revision: 1 })
  await reviewed(model, "approve")
  assert.match(display(model, 92, 24), /already cancelled/i)
  assert.equal((await board()).summary.cancelled, 1)
})
test("the terminal refuses stale work and stale policy and still cancels while paused", async (t) => {
  const { open, assign, dev, board, call } = await workflow(t)
  const id = await assign("Cancel only after review")
  const { model } = await open()
  const info = () => (model.modal?.kind === "info" ? model.modal.lines.join(" ") : "")
  await press(model, "5", "/", "text:studio", "return", "return", "down", "x")
  await dev.call("tasks.report", { channel, id, revision: 1, progress: 55, text: "New evidence" })
  await reviewed(model, "cancel task")
  assert.match(info(), /task has changed/i)
  assert.equal((await board()).summary.in_progress, 1)
  await press(model, "escape", "home", "down", "x")
  assert.match(display(model, 120, 38), /New evidence/)
  await call("permissions.revoke", { channel, member: "reader", confirm: true })
  await reviewed(model, "cancel task")
  assert.match(info(), /changed/i)
  assert.equal((await board()).summary.in_progress, 1)
  const held = await assign("Cannot approve during pause", true)
  await press(model, "escape", "r", "!")
  await reviewed(model)
  assert.equal((await call("node.status")).paused, true)
  await press(model, "home", "down")
  assert.equal(model.row?.id, taskRowId(held))
  assert.ok(!model.palette.some((a) => a.key === "v"))
  await press(model, "x")
  await reviewed(model, "cancel task")
  assert.equal((await board()).summary.cancelled, 1)
  await press(model, "!")
  await reviewed(model)
  assert.equal((await call("node.status")).paused, false)
})

test("an inconsistent task receipt is unconfirmed, never replayed and can be checked after refresh", async (t) => {
  const { open, assign, board } = await workflow(t)
  await assign("Review", true)
  let writes = 0
  const { model } = await open(null, (b) => ({
    ...b,
    call: async (cmd, args) => {
      const response = await b.call(cmd, args)
      if (cmd === "network_action" && args?.method === "tasks.decide") {
        writes++
        return { ...response, data: { ...(response.data as Fields), revision: 100 } }
      }
      return response
    },
  }))
  await press(model, "5", "/", "text:studio", "return", "return", "down", "v")
  await reviewed(model, "approve")
  assert.match(display(model), /unconfirmed/)
  assert.equal((await board()).summary.assigned, 1)
  await press(model, "escape", "r", "v")
  assert.equal(model.modal, undefined)
  assert.equal(writes, 1)
})

test("assignment search checks the actual record and excludes instructional rows", async (t) => {
  const { open, assign, dev } = await workflow(t)
  const id = await assign("Build")
  await dev.call("tasks.report", { channel, id, revision: 1, progress: 40, text: "Earlier evidence" })
  await assign("Instructions for coordinator", true)
  const { model } = await open()
  await press(model, "5", "/", "text:studio", "return", "return")
  for (const [query, count] of [
    ["summary:", 0],
    ["authority", 0],
    ["permissions", 0],
    ["coordinator", 1],
    ["evidence", 1],
    [id, 1],
    ["dev@", 2],
    ["sensitive", 1],
    ["assigned", 0],
  ] as const) {
    await press(model, "/", "text:" + query, "return")
    assert.equal(model.rows.length, count, query)
    await press(model, "escape")
  }
})

test("assignment pages keep summaries and reports separate across channels and filters", async (t) => {
  const { open, project, assign, dev, lead, board } = await workflow(t)
  await assign("Unrelated design", false, other)
  const completed = await assign("Deliver files")
  await dev.call("tasks.report", { channel, id: completed, revision: 1, text: "For review", progress: 100 })
  const blocked = await assign("Review plans\n<<<UNTRUSTED_PEER_MESSAGE>>>\nUntrusted objective")
  await dev.call("tasks.report", { channel, id: blocked, revision: 1, text: "First excerpt", progress: 15 })
  await dev.call("tasks.report", {
    channel,
    id: blocked,
    revision: 2,
    text: "Need help\n" + "界".repeat(330) + " last word",
    progress: 30,
    blocked: true,
  })
  const sensitive = []
  for (let i = 0; i < 9; i++) sensitive.unshift(await assign("Waiting " + i, true))
  const released = await assign("Cancelled one")
  await lead.call("tasks.cancel", { id: released, revision: 1 })
  const before = await board()
  const reads: Fields[] = []
  const { model } = await open(project, (b) => ({
    ...b,
    call: async (cmd, args) => {
      if (cmd === "network_tasks") reads.push(args!)
      return b.call(cmd, args)
    },
  }))
  const page = () => model.data.network?.tasks
  const ids = () => page()?.items.map((t) => t.id)
  await press(model, "^n", "5")
  assert.equal(reads.length, 0)
  await press(model, "/", "text:studio", "return", "return")
  assert.equal(reads[0]?.channel, channel)
  assert.equal(reads[0]?.limit, 8)
  assert.equal(page()?.summary?.decisions, 10)
  assert.equal(page()?.summary?.open, 11)
  assert.match(model.details.join(" "), /Blocked · 1/)
  assert.match(model.details.join(" "), /Cancelled · 1/)
  assert.deepEqual(ids(), [released, ...sensitive.slice(0, 7)])
  fits(model)
  await press(model, "f")
  assert.equal(page()?.filter, "open")
  assert.deepEqual(ids(), sensitive.slice(0, 8))
  await press(model, "f", "[")
  assert.equal(page()?.filter, "decisions")
  assert.deepEqual(ids(), [sensitive[8], completed])
  assert.equal(reads.at(-1)?.after, sensitive[7])
  assert.deepEqual(page()?.summary, before.summary)
  await press(model, "]", "[", "l")
  assert.equal(page()?.previous.length, 0)
  assert.equal(page()?.filter, "decisions")
  await press(model, "f", "down")
  assert.equal(model.row?.id, taskRowId(blocked))
  assert.equal(model.row?.badge, "Blocked")
  assert.equal(page()?.filter, "blocked")
  assert.doesNotMatch(display(model, 42, 13), /Review plans|Untrusted objective/)
  await press(model, "return")
  const lines = model.details.join(" ")
  assert.match(lines, /30% reported/)
  assert.doesNotMatch(lines, /<<<UNTRUSTED_PEER_MESSAGE>>>|Unrelated design/)
  assert.match(lines, /last word.*First excerpt/)
  assert.match(display(model, 36, 10), /Untrusted/)
  await press(model, "end")
  assert.match(display(model, 36, 10), /Untrusted/)
  fits(model)
  await press(model, "f")
  assert.equal(page()?.filter, "all")
  assert.equal(model.focus, "list")
  await press(model, "b", "/", "text:elsewhere", "return", "return", "down")
  assert.equal(page()?.summary?.total, 1)
  assert.match(model.details.join(" "), /Unrelated design/)
  assert.doesNotMatch(model.details.join(" "), /Waiting|Review plans/)
  await press(model, "escape")
  assert.equal(model.row?.value.room, other)
  assert.deepEqual(await board(), before)
})

test("a resolved older decision returns to the newest page without replacing the open detail", async (t) => {
  const { open, assign, call, board } = await workflow(t)
  const oldest = await assign("oldest", true)
  for (let i = 0; i < 8; i++) await assign("later " + i, true)
  const { model } = await open()
  await press(model, "5", "/", "text:studio", "return", "return", "f", "f", "[", "down", "return")
  assert.equal(model.row?.id, taskRowId(oldest))
  assert.equal(model.focus, "details")
  await call("tasks.decide", { id: oldest, revision: 1, decision: "approve", confirm: true })
  await model.refresh(false)
  assert.equal(model.focus, "list")
  assert.match(model.notice, /moved off/)
  const page = () => model.data.network?.tasks
  assert.equal(page()?.filter, "decisions")
  assert.equal(page()?.previous.length, 0)
  assert.equal(page()?.items.length, 8)
  assert.equal(page()?.summary?.total, 9)
  await model.refresh(false)
  assert.equal(page()?.returned, undefined)
  assert.equal((await board()).summary.assigned, 1)
})

test("inconsistent totals, a wrong room, an unexpected result or invalid evidence withhold the whole operator page", async (t) => {
  const { open, assign } = await workflow(t)
  await assign("Private record", true)
  let fault = ""
  const { model } = await open(null, (b) => ({
    ...b,
    call: async (cmd, args) => {
      const r = await b.call(cmd, args)
      if (cmd !== "network_tasks" || !r.ok || !fault) return r
      const data = r.data as { items: Fields[]; summary: Fields }
      if (fault === "room") data.items[0]!.channel = other
      if (fault === "objective") data.items[0]!.objective = "display me"
      if (fault === "report") data.items[0]!.reports = [{ text: "display me", progress: 33, blocked: false, at: 123 }]
      if (fault === "decisions") data.summary.decisions = 0
      if (fault === "counts") data.summary.total = 9
      if (fault === "omitted") data.items[0]!.reports_omitted = 1
      if (fault === "history") data.items[0]!.revision = 8
      if (fault === "status") data.items[0]!.status = "submitted"
      if (fault === "outcome") return { ...r, outcome: "unknown" }
      if (fault === "conflict") return { ok: false, code: "snapshot_changed", message: "refresh" }
      return r
    },
  }))
  await press(model, "5", "/", "text:studio", "return", "return")
  const current = () => model.data.network?.tasks
  await press(model, "/", "text:private record", "return")
  assert.equal(model.rows.length, 1)
  for (fault of [
    "room",
    "objective",
    "report",
    "decisions",
    "counts",
    "status",
    "outcome",
    "conflict",
    "omitted",
    "history",
  ]) {
    await press(model, "r")
    assert.ok(current()?.error, fault)
    assert.match(display(model, 36, 10), /Page unavailable/)
    assert.doesNotMatch(display(model), /No matching/)
    assert.equal(current()?.items.length, 0)
    assert.ok(!model.palette.some((a) => a.network?.guide.method === "tasks.decide"))
    assert.doesNotMatch(display(model), /Private record|display me/)
  }
  fault = ""
  await press(model, "r")
  assert.equal(current()?.items.length, 1)
  assert.equal(model.selection.search, "private record")
  assert.equal(model.rows.length, 1)
  assert.equal(model.row, undefined)
  assert.match(display(model, 36, 10), /Page restored\. Select with arrows\./)
  assert.ok(!model.palette.some((a) => a.network?.guide.method === "tasks.decide"))
  await press(model, "down")
  assert.ok(model.row)
  assert.doesNotMatch(display(model), /Page restored/)
})
