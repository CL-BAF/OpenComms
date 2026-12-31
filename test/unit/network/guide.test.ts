import { test } from "node:test"
import assert from "node:assert/strict"
import {
  networkGuide,
  networkChannelGuide,
  networkReview,
  networkListener,
  type NetworkSnapshot,
  type SetupReady,
} from "../../../src/gui/network-guide.js"
import { METHODS, validate } from "../../../src/network/contract.js"
import { networkPeerGuide, networkPeerReceipt } from "../../../src/gui/network-peers.js"
import {
  networkTaskAccess,
  networkTaskCapacity,
  networkTaskGuide,
  networkTaskLabel,
  networkTaskReceipt,
} from "../../../src/gui/network-tasks.js"
import { untrusted } from "../../../src/network/framing.js"
import type { NetworkTask } from "../../../src/network/responses.js"

const fresh = {
  version: 1,
  initialized: false,
  host: "127.0.0.1",
  port: 48831,
  policy: "new",
  folder: "private",
  clients: {},
} as const
const node = "a".repeat(32)
const current: SetupReady = {
  ...fresh,
  initialized: true,
  name: "studio",
  node,
  policy: node + "-1",
  listening: false,
  external: false,
  owned: false,
  recovery_id: null,
  routing_issue: false,
  limits: { rate: 120, queue: 100, ttl: 72 },
  notifications: "all",
  agents: [
    { name: "tester", address: "tester@" + node, expires: 101, status: "active", presence: "ready", capabilities: [] },
  ],
  channels: [],
  peers: [],
  staged: { files: [], truncated: false, unavailable: false },
  audit: [],
  audit_total: 0,
  paused: false,
}
const embed = <T extends Function>(fn: T): T => new Function("return " + fn.toString())()
test("the embedded operator hint counts only channels with this same local coordinator", () => {
  const master = "tester@" + node
  const channels = ["design/dev", "qa/spec", "team/other"].map((name, i) => ({
    name,
    master: i === 2 ? "other@" + node : master,
    members: [],
    limit: 8,
  }))
  const tasks = {
    capacity: 500,
    max_open_per_master: 125,
    total: 165,
    open: 165,
    alerts: 0,
    decisions: 0,
    blocked: 0,
    channels: channels.map(({ name }, i) => ({ channel: name, open: [100, 25, 40][i]!, decisions: 0, blocked: 0 })),
  }
  const status = { ...current, channels, tasks }
  for (const hint of [networkTaskCapacity, embed(networkTaskCapacity)]) {
    assert.match(hint(status, master), /125 open assignments/)
    assert.equal(hint(status, "other@" + node), "")
    assert.equal(hint(status, "tester@" + "b".repeat(32)), "")
    assert.equal(hint({ ...status, tasks: undefined }, master), "")
  }
})
test("setup and the coordinator picker agree on remote eligibility even when the peer is offline", () => {
  const home = "tester@" + node
  const peerId = "b".repeat(32)
  const other = "writer@" + peerId
  const s: SetupReady = {
    ...current,
    channels: [
      {
        name: "studio/dev",
        limit: 8,
        master: home,
        members: [home, other].map((member) => ({ member, access: "write", notifications: "all", since: 1 })),
      },
    ],
    peers: [
      {
        id: peerId,
        host: "127.0.0.1",
        port: 48832,
        status: "pending",
        expires: 1000,
        accept_by: 20,
        direction: "invited",
        invitation_file: null,
        last_contact: null,
        next_attempt: null,
        failures: 0,
        clock_delayed: 0,
      },
    ],
  }
  const room = s.channels[0]!,
    peer = s.peers[0]!
  const check = (section?: string) => {
    const allowed = networkTaskAccess(s, room)
    assert.deepEqual(allowed, embed(networkTaskAccess)(s, room))
    assert.equal(allowed.section, section)
    const choices =
      networkTaskGuide("appoint", s, room.name)
        ?.fields[0]?.options?.slice(1)
        .map(([address]) => address) ?? []
    assert.deepEqual(
      choices,
      allowed.writers.filter((a) => a !== room.master),
    )
    return allowed
  }
  assert.deepEqual(check("nodes").writers, [home])
  peer.accept_by = null
  peer.status = "expired"
  assert.deepEqual(check("nodes").writers, [home])
  room.master = other
  assert.match(check("nodes").note, /coordinator/)
  peer.status = "unreachable"
  assert.deepEqual(check().writers, [home, other])
  assert.match(check().note, /Remote coordinator/)
  room.master = home
  assert.match(check().short, /coordinator’s app/)
  peer.status = "expired"
  room.members[1]!.access = "read"
  assert.deepEqual(check("channels").writers, [home])
})

test("coordination guides keep peer text outside trusted decisions, use exact evidence and preserve cancellation", () => {
  const channel = "design/dev",
    master = "tester@" + node,
    owner = "writer@" + node
  const s: SetupReady = {
    ...current,
    agents: [...current.agents, { ...current.agents[0]!, name: "writer", address: owner }],
    channels: [
      {
        name: channel,
        limit: 8,
        master: null,
        members: [master, owner, "other@" + node].map((member) => ({
          member,
          access: member === owner ? "read" : "write",
          notifications: "all",
          since: 1,
        })),
      },
    ],
  }
  const room = s.channels[0]!
  const webGuide: typeof networkTaskGuide = new Function("networkTaskAccess", "return " + networkTaskGuide.toString())(
    embed(networkTaskAccess),
  )
  const guide = (action: string, task?: NetworkTask) => {
    const g = networkTaskGuide(action, s, channel, task)
    assert.deepEqual(webGuide(action, s, channel, task), g)
    return g
  }
  const approve = (g: NonNullable<ReturnType<typeof guide>>, values: Record<string, string> = {}) => {
    const review = networkReview(g, values, METHODS[g.method])
    assert.ok("params" in review)
    validate(g.method, { ...review.params, confirm: true })
    assert.doesNotMatch(JSON.stringify(review), /proposal|result text/)
    return review.params
  }
  const choose = guide("appoint")!
  assert.deepEqual(
    choose.fields[0]!.options?.map((x) => x[0]),
    ["", master],
  )
  for (const agent of ["", owner, "other@" + node])
    assert.ok("error" in networkReview(choose, { agent }, METHODS[choose.method]))
  assert.deepEqual(approve(choose, { agent: master }), { channel, agent: master })
  assert.equal(guide("clear-master"), null)
  room.master = master
  assert.equal(guide("appoint"), null)
  assert.deepEqual(approve(guide("clear-master")!), { channel, expected_open: 0 })
  room.members[1]!.access = "write"
  assert.equal(guide("appoint")?.danger, true)
  const task: NetworkTask = {
    channel,
    id: "f".repeat(32),
    owner,
    master,
    revision: 1,
    status: "awaiting_approval",
    provenance: "untrusted_peer",
    sensitive: true,
    progress: 0,
    objective: untrusted("proposal"),
    reports_omitted: 0,
    reports: [],
    created: 2,
    updated: 2,
    approved: null,
    accepted: null,
  }
  for (const change of [
    { sensitive: false },
    { channel: "other/room" },
    { master: owner },
    { revision: 0 },
    { approved: 4 },
  ]) {
    assert.equal(guide("approve-task", { ...task, ...change }), null)
  }
  const consent = guide("approve-task", task)!
  assert.equal(consent.evidence?.[0]?.framed, task.objective)
  const before = approve(consent)
  assert.deepEqual(before, { id: task.id, revision: 1, decision: "approve" })
  assert.equal(guide("accept-task", task), null)
  const ready: NetworkTask = {
    ...task,
    approved: 3,
    revision: 3,
    status: "submitted",
    progress: 100,
    reports: [{ at: 5, progress: 100, blocked: false, text: untrusted("result text") }],
  }
  assert.equal(guide("approve-task", ready), null)
  assert.equal(guide("accept-task", { ...ready, reports: [] }), null)
  const accept = guide("accept-task", ready)!
  assert.equal(accept.evidence?.[1]?.framed, ready.reports[0]?.text)
  assert.deepEqual(approve(accept), { id: task.id, revision: 3, decision: "accept" })
  const revised: NetworkTask = {
    ...ready,
    revision: 4,
    reports: [
      ...ready.reports,
      { at: 7, progress: 100, blocked: false, text: untrusted("corrected text"), correction: true },
    ],
  }
  const correction = guide("accept-task", revised)!
  assert.equal(correction.title, "Accept correction")
  assert.equal(correction.evidence?.length, 2)
  assert.equal(correction.evidence?.[1]?.framed, untrusted("corrected text"))
  assert.deepEqual(approve(correction), { id: task.id, revision: 4, decision: "accept" })
  assert.equal(guide("cancel-task", revised)?.evidence?.length, 3)
  for (const status of ["accepted", "cancelled"] as const)
    assert.equal(guide("cancel-task", { ...ready, status }), null)
  s.paused = true
  assert.equal(guide("accept-task", ready), null)
  assert.equal(guide("approve-task", task), null)
  assert.deepEqual(approve(guide("cancel-task", ready)!), { id: task.id, revision: 3, decision: "cancel" })
  s.paused = false
  s.agents[1]!.status = "expired"
  assert.equal(guide("accept-task", ready), null)
  assert.ok(guide("cancel-task", ready))
  for (const check of [networkTaskReceipt, embed(networkTaskReceipt)]) {
    const good = { id: task.id, revision: 2, status: "assigned" }
    assert.ok(check("tasks.decide", good, before))
    for (const change of [{ id: node }, { revision: 1 }, { revision: 3 }, { status: "accepted" }, { error: true }])
      assert.equal(check("tasks.decide", { ...good, ...change }, before), false)
    assert.ok(check("channels.master", { channel, master }, { channel, agent: master }))
    assert.ok(check("channels.master", { channel, master: null }, { channel }))
    assert.equal(check("channels.master", { channel, master }, { channel }), false)
    for (const count of [0, 2, 10]) {
      const params = { channel, expected_open: count }
      const result = { channel, master: null, cancelled: count }
      assert.ok(check("channels.master", result, params))
      assert.ok(!check("channels.master", { ...result, cancelled: count + 1 }, params))
      assert.ok(!check("channels.master", { channel, master: null }, params))
      assert.ok(!check("channels.master", result, { channel }))
    }
  }
  assert.equal(embed(networkTaskLabel)("submitted"), "Ready for review")
})
test("peer setup keeps identity separate from files, confirms endpoints and rejects incomplete receipts", () => {
  const id = "b".repeat(32),
    file = "invite-" + "c".repeat(32) + ".json"
  const s: SetupReady = {
    ...current,
    owned: true,
    listening: true,
    staged: { files: [file], truncated: false, unavailable: false },
  }
  const address = { peer: id, host: "127.0.0.1", port: "4455" }
  const make = (action: string, values: Record<string, string> = {}, target = "") => {
    const form = networkPeerGuide(action, s, target)
    assert.ok(form, action)
    assert.deepEqual(embed(networkPeerGuide)(action, s, target), form)
    const raw = { ...Object.fromEntries(form.fields.map((f) => [f.key, f.value])), ...values }
    const result = networkReview(form, raw, METHODS[form.method])
    assert.deepEqual(embed(networkReview)(form, raw, METHODS[form.method]), result)
    if ("params" in result) validate(form.method, { ...result.params, confirm: true })
    return result
  }
  for (const change of [
    { peer: "" },
    { peer: node },
    { port: String(s.port) },
    { host: "0.0.0.0/path" },
    { host: "0.0.0.0" },
    { host: "224.0.0.3" },
    { host: "::" },
    { host: "::ffff:127.0.0.1" },
    { host: "FF02::1" },
    { host: "localhost" },
    { host: ":::" },
  ])
    assert.ok("error" in make("invite", { ...address, ...change }))
  const invite = make("invite", address)
  assert.ok("params" in invite)
  for (const name of ["", "not-a-file", "invite-" + "d".repeat(32) + ".json", "../" + file])
    assert.ok("error" in make("accept", { ...address, file: name }))
  const accepted = make("accept", { ...address, file })
  assert.ok("params" in accepted)
  assert.equal(accepted.params.peer, id)
  assert.equal(accepted.params.file, file)
  const receipt = { peer: id, pending: true, accept_by: 1000, expires: 2000, file: s.folder + "/" + file }
  for (const valid of [networkPeerReceipt, embed(networkPeerReceipt)]) {
    assert.ok(valid("peers.invite", receipt, s, invite.params))
    for (const change of [
      { peer: node },
      { expires: 0 },
      { file: undefined },
      { file: "elsewhere/" + file },
      { file: s.folder + "/../" + file },
    ])
      assert.equal(valid("peers.invite", { ...receipt, ...change }, s, invite.params), false)
    assert.equal(valid("peers.accept", receipt, s, accepted.params), false)
    assert.ok(valid("peers.accept", { ...receipt, file: undefined, accepted: true }, s, accepted.params))
  }
  const p = {
    id,
    direction: "invited" as const,
    invitation_file: file,
    host: address.host,
    port: 4455,
    status: "pending",
    expires: 2000,
    accept_by: 1000,
    last_contact: null,
    next_attempt: null,
    failures: 0,
    clock_delayed: 0,
  }
  s.peers.push(p)
  assert.ok("error" in make("invite", address))
  const reissue = make("accept", { ...address, file })
  assert.ok("error" in reissue && reissue.error.includes("Disconnect node"))
  for (const action of ["check-peer", "edit-peer", "revoke-peer", "sync"]) assert.ok("params" in make(action, {}, id))
  const answer = { ...p, status: "connected", reachable: true, version: 1, accept_by: null, clock_offset_ms: -100 }
  for (const valid of [networkPeerReceipt, embed(networkPeerReceipt)]) {
    assert.ok(valid("peers.check", answer, s, address))
    for (const change of [
      { id: node },
      { port: s.port },
      { clock_offset_ms: "" },
      { expires: p.expires + 1 },
      { outcome: "unknown" },
      { status: "pending" },
      { version: 2 },
      { reachable: false },
    ])
      assert.equal(valid("peers.check", { ...answer, ...change }, s, address), false)
  }
  p.status = "expired"
  assert.equal(networkPeerGuide("check-peer", s, id), null)
  assert.equal(networkPeerGuide("edit-peer", s, id), null)
  assert.ok(networkPeerGuide("revoke-peer", s, id))
  assert.equal(networkPeerGuide("sync", { ...s, paused: true }), null)
})
test("the channel guide offers only eligible agents and shows the exact grant, access, withdrawal and alert choice", () => {
  const channel = "studio/dev"
  const address = current.agents[0]!.address
  const peer = "b".repeat(32)
  const remote = "tester@" + peer
  const s: SetupReady = {
    ...current,
    channels: [{ name: channel, limit: 3, master: null, members: [] }],
    peers: [
      {
        id: peer,
        direction: "invited",
        invitation_file: null,
        host: "127.0.0.1",
        port: 4455,
        status: "connected",
        expires: 8000,
        accept_by: null,
        last_contact: 30,
        next_attempt: 60,
        failures: 0,
        clock_delayed: 0,
      },
    ],
  }
  const run = (action: string, target = "", data: Record<string, string> = {}) => {
    const guide = networkChannelGuide(action, s, channel, target)
    assert.ok(guide, action)
    assert.deepEqual(embed(networkChannelGuide)(action, s, channel, target), guide)
    const raw = { ...Object.fromEntries(guide.fields.map((f) => [f.key, f.value])), ...data, confirm: "true" }
    const result = networkReview(guide, raw, METHODS[guide.method])
    assert.deepEqual(embed(networkReview)(guide, raw, METHODS[guide.method]), result)
    if ("params" in result) {
      validate(guide.method, { ...result.params, confirm: true })
      assert.equal(result.params.confirm, undefined)
      assert.equal(result.params.channel, action === "new-channel" ? data.channel : channel)
    }
    return result
  }
  assert.ok("params" in run("new-channel", "", { channel: "other/team" }))
  assert.ok("error" in run("new-channel", "", { channel }))
  assert.ok("error" in run("new-channel", "", { channel: "unscoped" }))
  assert.ok("error" in run("add-local"))
  const local = run("add-local", "", { member: address })
  assert.ok("params" in local && local.params.access === "read" && local.lines.some((l) => l.includes(address)))
  assert.ok("error" in run("add-local", "", { member: remote }))
  for (const member of [address, "tester", "name@" + "c".repeat(32), "BAD@" + peer])
    assert.ok("error" in run("add-remote", "", { member }))
  assert.ok("params" in run("add-remote", "", { member: remote, access: "write" }))
  const room = s.channels[0]!
  room.members.push(
    { member: address, access: "write", notifications: "all", since: 0 },
    { member: remote, access: "read", notifications: "all", since: 0 },
  )
  assert.equal(networkChannelGuide("add-local", s, channel), null)
  assert.ok("error" in run("add-remote", "", { member: remote }))
  for (const target of [address, remote]) {
    const change = run("change-access", target)
    assert.ok("params" in change && change.params.access === (target === address ? "read" : "write"))
    assert.ok("params" in run("remove-member", target))
  }
  assert.equal(networkChannelGuide("member-alerts", s, channel, remote), null)
  const alerts = run("member-alerts", address, { notifications: "urgent" })
  assert.ok("params" in alerts)
  assert.deepEqual(alerts.params, { channel, agent: "tester", expected: "all", notifications: "urgent" })
  for (const [status, accept_by] of [
    ["pending", 900],
    ["expired", null],
  ] as const) {
    Object.assign(s.peers[0]!, { status, accept_by })
    for (const action of ["add-remote", "change-access"])
      assert.equal(networkChannelGuide(action, s, channel, remote), null)
    assert.ok(networkChannelGuide("remove-member", s, channel, remote))
  }
})
test("terminal and embedded guides propose the same restricted operations and keep confirmation separate", () => {
  const cases: [NetworkSnapshot, string, string?, Record<string, string>?][] = [
    [fresh, "create", "", { name: " local " }],
    [{ ...fresh, pending_setup: true, name: "home", recovery_id: node }, "finish"],
    [current, "settings"],
    [current, "start"],
    [current, "pause"],
    [{ ...current, paused: true }, "resume"],
    [{ ...current, owned: true, listening: true }, "stop"],
    [{ ...current, recovery_id: node }, "recover"],
    [current, "register", "", { agent: "writer" }],
    [current, "rotate", "tester"],
    [current, "revoke", "tester"],
  ]
  for (const [state, key, target, values] of cases) {
    const plan = networkGuide(key, state, target)
    assert.ok(plan, key)
    assert.deepEqual(embed(networkGuide)(key, state, target), plan)
    const edits = {
      ...Object.fromEntries(plan.fields.map((f) => [f.key, f.value])),
      ...values,
      method: "ignored",
      confirm: "true",
    }
    const spec = METHODS[plan.method]
    const review = networkReview(plan, edits, spec)
    assert.deepEqual(embed(networkReview)(plan, edits, spec), review)
    assert.ok("params" in review)
    assert.equal(review.params.confirm, undefined)
    assert.equal(review.params.method, undefined)
    validate(plan.method, { ...review.params, confirm: true })
    if (state.initialized) assert.deepEqual(embed(networkListener)(state), networkListener(state))
  }
})
test("unavailable actions and unreviewed form values cannot become requests", () => {
  const external = { ...current, external: true, recovery_id: node }
  for (const key of ["start", "stop", "finish", "rotate", "revoke", "resume", "create"])
    assert.equal(networkGuide(key, external), null)
  assert.equal(networkListener(external).action, "")
  assert.deepEqual(
    networkGuide("settings", external)?.fields.map((f) => f.key),
    ["rate", "queue", "ttl", "notifications"],
  )
  const create = networkGuide("create", fresh)!
  for (const values of [
    { name: "A", port: "9000" },
    { name: "one", port: "" },
    { name: "two", port: "1e4" },
    { name: "three", port: "65536" },
    { name: "x\ny", port: "100" },
  ])
    assert.ok("error" in networkReview(create, values, METHODS[create.method]))
  assert.equal(networkGuide("create", { ...fresh, pending_setup: true, recovery_id: node }), null)
  assert.ok(networkGuide("start", { ...current, host: "::ffff:192.0.2.8" })?.caution)
})
