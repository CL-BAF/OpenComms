#!/usr/bin/env node
/** Network setup with disposable user profiles, real loopback nodes and a real SDK client.
 * Runs the browser UI over HTTP and again with a simulated native invocation of the named bridge. */
import assert from "node:assert/strict"
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  existsSync,
  copyFileSync,
  writeFileSync,
} from "node:fs"
import { createServer } from "node:net"
import { setTimeout as delay } from "node:timers/promises"
import { basename, dirname, join, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { checkHistory, checkCoordinator, checkRemoteWork } from "./check-network-activity.mjs"

const dist = resolve(process.argv[2] || join(import.meta.dirname, "../dist"))
const load = (name) => import(pathToFileURL(join(dist, name + ".js")).href)
const { chromium } = await (process.env.OPENCOMMS_PLAYWRIGHT_PATH
  ? import(pathToFileURL(process.env.OPENCOMMS_PLAYWRIGHT_PATH).href)
  : import("playwright"))
const { startGuiServer } = await load("gui/server")
const { dispatchBridgeCommand } = await load("orchestrator/bridge")
const { OpenCommsClient, operationId } = await load("api")
const { OpenCommsOperator } = await load("operator")
const { NetworkNode } = await load("network/node")
const { newId } = await load("network/model")
const { HOT_RECEIPTS, remember } = await load("network/receipts")
const evidence = resolve(import.meta.dirname, "../.verification")
const scratch = resolve(import.meta.dirname, "../test/output")
for (const dir of [evidence, scratch]) mkdirSync(dir, { recursive: true })
const browser = await chromium.launch({ channel: process.env.OPENCOMMS_BROWSER_CHANNEL || "chrome", headless: true })
const root = realpathSync.native(mkdtempSync(join(scratch, "oc-network-")))
process.env.USERPROFILE = root
process.env.HOME = root
async function freePort() {
  const probe = createServer()
  await new Promise((res, rej) => probe.once("error", rej).listen(0, "127.0.0.1", res))
  const { port } = probe.address()
  await new Promise((res) => probe.close(res))
  return port
}
async function eventually(check, label) {
  const deadline = performance.now() + 18000
  do {
    const result = await check()
    if (result) return result
    await delay(180)
  } while (performance.now() < deadline)
  assert.fail("No confirmation of " + label)
}

async function walkthrough(mode) {
  const native = mode === "invoke"
  const base = join(root, mode)
  const profile = join(base, "profile")
  const bootstrap = join(base, "bootstrap")
  for (const dir of [profile, bootstrap]) mkdirSync(dir, { recursive: true, mode: 0o700 })
  process.env.OPENCOMMS_CONFIG_DIR = profile
  const server = await startGuiServer({ hostname: "127.0.0.1", port: 0, bridgeStorageDir: bootstrap })
  const origin = "http://127.0.0.1:" + server.port
  const owner = new OpenCommsOperator()
  const peerNode = new NetworkNode({ directory: join(base, "second", "network") })
  const second = (method, params = {}) => peerNode.owner(method, { confirm: true, ...params })
  const status = () => owner.call("node.status")
  const page = await browser.newPage({ viewport: { width: 1280, height: 860 }, serviceWorkers: "block" })
  const clients = [],
    errors = [],
    writes = []
  let holdStatus, holdHistory
  page.setDefaultTimeout(12000)
  page.on("pageerror", (e) => errors.push(e.message))
  const el = (s) => page.locator(s)
  const click = (s) => el(s).click()
  const wait = (s) => el(s).waitFor()
  const button = (label) => page.getByRole("button", { name: label, exact: true })
  const submit = () => click("#modalForm [type=submit]")
  const field = (key, value) => el("#nf-" + key).fill(String(value))
  const closed = () => el("#modalForm").waitFor({ state: "detached" })
  const viewReady = () => page.waitForFunction(() => document.body.dataset.viewReady === "network")
  const review = async () => {
    await submit()
    await wait("#netBack")
  }
  const commit = async () => {
    // Long task reviews expose each successive page before the commit control.
    const next = el("#reviewNext")
    for (let n = 0; await next.isVisible(); n++) {
      assert.ok(n < 100, "The task review stopped advancing")
      await next.click()
    }
    await submit()
    await closed()
    await viewReady()
  }
  const copied = () => page.evaluate(() => window.fixtureCopies.at(-1))
  const fit = async (label) => {
    const outside = await page.evaluate(() => {
      const rows = []
      if (document.documentElement.scrollWidth > innerWidth) rows.push("page")
      for (const control of document.querySelectorAll(
        "#networkView button,#modalForm button,#modalForm input,#modalForm select,#modalForm textarea",
      )) {
        const box = control.getBoundingClientRect()
        if (box.width && (box.left < -0.5 || box.right > innerWidth + 0.5)) rows.push(control.id || control.textContent)
      }
      return rows
    })
    assert.deepEqual(outside, [], label)
  }
  const shot = async (label, width = 1280) => {
    await page.setViewportSize({ width, height: width <= 400 ? 790 : 860 })
    if (!(await el("#modalForm").count())) await page.evaluate(() => window.scrollTo({ top: 0, behavior: "instant" }))
    await fit(label + " at " + width)
    if (!native)
      await page.screenshot({
        path: join(evidence, "network-" + label + "-" + width + ".png"),
        fullPage: !(await el("#modalForm").count()),
      })
  }
  const viewport = () => page.setViewportSize({ width: 1280, height: 860 })
  try {
    await page.addInitScript(() => {
      window.fixtureCopies = []
      Object.defineProperty(navigator, "clipboard", {
        value: { writeText: async (text) => void window.fixtureCopies.push(text) },
      })
    })
    await page.route("**/*", async (route) => {
      const req = route.request(),
        url = new URL(req.url())
      if (url.origin !== origin) return route.abort()
      if (url.pathname.startsWith("/api/network")) {
        assert.equal(native, false)
        if (req.method() === "POST") writes.push(req.postDataJSON())
        else if (holdStatus && url.pathname === "/api/network") await holdStatus()
        else if (holdHistory && url.pathname === "/api/network/history")
          await holdHistory(url.searchParams.get("channel"))
      }
      return route.continue()
    })
    if (native) {
      await page.exposeFunction("__invokeFixture", async (cmd, args) => {
        if (cmd === "network_action") writes.push(args)
        if (cmd === "network_status" && holdStatus) await holdStatus()
        if (cmd === "network_history" && holdHistory) await holdHistory(args.channel)
        const id = operationId()
        const reply = await dispatchBridgeCommand(server.bridgeDeps(), { cmd, args, id })
        return { ...reply, id, request_id: id, operation: cmd }
      })
      await page.addInitScript(() => {
        window.__TAURI__ = {
          core: {
            invoke: (name, payload) =>
              window.__invokeFixture(name === "orchestrator_invoke" ? payload.cmd : name, payload?.args || {}),
          },
        }
      })
    }
    await page.goto(native ? origin : origin + "/#ticket=" + server.issueTicket())
    await wait("#openNetwork")
    await page.evaluate(() => {
      prefs.refresh = 0
    })
    await click("#openNetwork")
    await viewReady()
    await wait("#net-create")
    assert.equal((await status()).initialized, false)
    for (const width of [1280, 821, 360]) await shot("welcome", width)
    await viewport()
    // Enter setup and leave the review entirely from the keyboard. Neither
    // Enter on the form nor Escape from a confirmation may authorize a write.
    const focused = async (id) => assert.equal(await page.evaluate(() => document.activeElement.id), id)
    const press = (key) => page.keyboard.press(key)
    await el("#net-create").focus()
    await press("Enter")
    await focused("nf-name")
    await page.keyboard.type("draft")
    await press("Tab")
    await focused("nf-port")
    await press("Enter")
    await wait("#netBack")
    await focused("modalCancel")
    await press("Escape")
    await focused("modalKeep")
    await press("Shift+Tab")
    await focused("modalDiscard")
    await press("Tab")
    await focused("modalKeep")
    await press("Escape")
    await focused("modalCancel")
    await press("Escape")
    await press("Tab")
    await focused("modalDiscard")
    await press("Enter")
    await closed()
    await focused("net-create")
    assert.equal(writes.length, 0)
    assert.equal((await status()).initialized, false)
    await press("Enter")
    await field("name", "two spaces")
    await submit()
    await el(".form-error").filter({ hasText: "Node name" }).waitFor()
    await focused("nf-name")
    assert.equal(await el(".form-error").getAttribute("role"), "alert")
    const port = await freePort()
    await field("name", "studio")
    await field("port", port)
    await review()
    await click("#netBack")
    assert.equal(await el("#nf-port").inputValue(), String(port))
    await review()
    assert.equal(writes.length, 0)
    await commit()
    await wait("#net-start")
    const node = await status()
    assert.equal(node.name, "studio")
    assert.equal(node.host, "127.0.0.1")
    assert.equal(node.listening, false)
    assert.equal(node.external, false)
    assert.deepEqual(node.channels, [])
    await click("#net-start")
    await commit()
    await wait("#net-stop")
    assert.equal((await status()).external, true)
    const add = async (name) => {
      await click("#net-register")
      await field("agent", name)
      assert.equal(await el('label[for="nf-capabilities"]').textContent(), "Capabilities (optional)")
      await field("capabilities", name === "writer" ? "docs, testing" : "review")
      await review()
      await submit()
      await wait("#netClient")
      assert.equal(await el("#modalTitle").textContent(), "Connect " + name)
      await el("#netClient").selectOption("api")
      await wait("#netSettingsText")
      assert.match(await el("#netExport").innerText(), /Windows.*user profile/)
      assert.doesNotMatch(await el("#netSettingsText").inputValue(), /Windows.*user profile/)
      await click("#netCopySettings")
      await page.waitForFunction(
        (agent) =>
          window.fixtureCopies.some((x) => JSON.parse(x).credential?.includes("agent-")) &&
          document.querySelector(".net-expected")?.textContent.startsWith(agent + "@") &&
          !document.querySelector("#netCopySettings").disabled,
        name,
      )
      const options = JSON.parse(await copied())
      const secret = JSON.parse(readFileSync(options.credential, "utf8")).key
      assert.ok(!(await page.content()).includes(secret))
      const c = new OpenCommsClient(options)
      clients.push(c)
      assert.equal((await c.call("identity.get")).agent, name + "@" + node.node)
      assert.deepEqual((await c.call("channels.list")).channels, [])
      return c
    }
    const writer = await add("writer")
    await el("#netClient").selectOption("claude-code")
    await el("#netClient").selectOption("codex")
    await page.waitForFunction(
      () =>
        document.querySelector("#netSettingsText")?.value.startsWith("[mcp_servers.") &&
        !document.querySelector("#netCopySettings").disabled,
    )
    await shot("connect", 1280)
    await shot("connect", 360)
    await viewport()
    await el("#netCopySettings").focus()
    await page.keyboard.press("Enter")
    await page.waitForFunction(() => window.fixtureCopies.at(-1)?.startsWith("[mcp_servers."))
    assert.equal(
      await page.evaluate(() => document.activeElement.id),
      "netCopySettings",
      "Keep keyboard focus after copying",
    )
    assert.match(await copied(), /--credential/)
    await page.keyboard.press("Escape")
    await el("#netClient").waitFor({ state: "detached" })
    const reader = await add("reader")
    await click("#modalCancel")
    // Re-enter as the operator would, with automatic refresh enabled. No console write or
    // project event accompanies the separate SDK client's changes.
    await page.evaluate(async () => {
      prefs.refresh = 1500
      consoleLink.configureRefresh()
      await renderRoute("overview")
    })
    await click("#openNetwork")
    await viewReady()
    await click("#netIdentity-reader summary")
    await writer.call("presence.set", { status: "ready" })
    const writerTag = el('.net-agent[aria-label="writer"] .net-tag')
    await writerTag.filter({ hasText: "ready" }).waitFor({ timeout: 6500 })
    assert.equal(await el("#netIdentity-reader summary").evaluate((el) => document.activeElement === el), true)
    const copyReader = el("#netIdentity-reader [data-net-copy]")
    await copyReader.focus()
    await writer.call("presence.set", { status: "busy" })
    await writerTag.filter({ hasText: "busy" }).waitFor({ timeout: 6500 })
    assert.equal(await copyReader.evaluate((el) => document.activeElement === el), true)
    await page.evaluate(() => {
      prefs.refresh = 0
      consoleLink.configureRefresh()
    })
    await writer.call("presence.set", { status: "ready" })
    await page.evaluate(() => refreshCurrent(true))
    await writerTag.filter({ hasText: "ready" }).waitFor()
    assert.equal(await copyReader.evaluate((el) => document.activeElement === el), true)
    await shot("agents", 1280)
    await shot("agents", 360)
    await viewport()
    // Closing a disclosure while a read is pending must win over the older snapshot.
    const started = Promise.withResolvers(),
      release = Promise.withResolvers()
    holdStatus = async () => {
      started.resolve()
      await release.promise
    }
    const pending = page.evaluate(() => refreshCurrent(true))
    try {
      await Promise.race([started.promise, pending.then(() => assert.fail("The status read never started"))])
      await click("#netIdentity-reader summary")
    } finally {
      holdStatus = undefined
      release.resolve()
      await pending
    }
    assert.equal(await el("#netIdentity-reader").evaluate((el) => el.open), false)
    assert.equal(await el("#netIdentity-reader summary").evaluate((el) => document.activeElement === el), true)
    assert.ok(!existsSync(join(bootstrap, ".opencomms", "network")))
    assert.match(await el("#projectPath").textContent(), /Choose/)
    const channel = "studio/dev"
    const alice = "writer@" + node.node,
      bob = "reader@" + node.node
    const memberControl = (name, address) => el('[data-net-action="' + name + '"][data-target="' + address + '"]')
    await click("#netPanel-tasks")
    await el(".net-empty").filter({ hasText: "No channel yet" }).waitFor()
    await click("#netOpenMembership")
    await wait("#net-new-channel")
    await click("#net-new-channel")
    await field("channel", "studio")
    await submit()
    await el(".form-error").filter({ hasText: "domain/room" }).waitFor()
    await field("channel", channel)
    await review()
    await commit()
    await wait("#net-add-local")
    assert.equal((await writer.call("channels.list")).channels.length, 0)
    const addLocal = async (address, access) => {
      await click("#net-add-local")
      assert.equal(await el("#nf-access").inputValue(), "read")
      await el("#nf-member").selectOption(address)
      await el("#nf-access").selectOption(access)
      await review()
      assert.ok((await el(".net-summary").innerText()).includes(address))
      if (access === "write") {
        await shot("grant", 360)
        await viewport()
      }
      await commit()
      await memberControl("change-access", address).waitFor()
    }
    await addLocal(alice, "write")
    await addLocal(bob, "read")
    await click("#netPanel-tasks")
    await wait(".net-coordinator")
    assert.match(await el(".net-coordinator").innerText(), /another writer/)
    const checkAccess = await page.evaluate(
      ({ alice, bob }) => {
        const copy = structuredClone(netSnapshot)
        const room = copy.channels[0]
        room.master = alice
        const other = room.members.find((m) => m.member === bob)
        other.access = "write"
        const rendered = () => {
          const body = document.createElement("div")
          body.innerHTML = netCoordinator(copy, room)
          return {
            text: body.textContent,
            edit: !!body.querySelector("#netOpenMembership"),
            destination: body.querySelector("[data-net-tab]")?.dataset.netTab,
          }
        }
        const ready = rendered()
        copy.agents.find((a) => a.address === bob).status = "expired"
        const expired = rendered()
        copy.agents.find((a) => a.address === alice).status = "expired"
        return { ready, expired, master: rendered() }
      },
      { alice, bob },
    )
    assert.equal(checkAccess.ready.edit, false)
    assert.equal(checkAccess.ready.destination, undefined)
    assert.equal(checkAccess.expired.destination, "agents")
    assert.equal(checkAccess.master.destination, "agents")
    assert.match(checkAccess.expired.text, /expired.*Agents/i)
    assert.match(checkAccess.master.text, /coordinator.*Agents/i)
    await click("#netOpenMembership")
    await memberControl("change-access", bob).waitFor()
    await shot("channels", 1280)
    await shot("channels", 360)
    await viewport()
    assert.equal((await reader.call("channels.list")).channels[0].access, "read")
    const reply = { channel, to: alice, text: "Review received", operation_id: operationId() }
    await assert.rejects(reader.call("messages.send", reply), { code: "denied" })
    await memberControl("member-alerts", bob).click()
    await el("#nf-notifications").selectOption("off")
    await review()
    await reader.call("subscriptions.set", { channel, notifications: "high" })
    await submit()
    await el(".form-error").filter({ hasText: "Refresh" }).waitFor()
    await click("#modalCancel")
    await memberControl("member-alerts", bob).click()
    assert.equal(await el("#nf-notifications").inputValue(), "high")
    await el("#nf-notifications").selectOption("urgent")
    await review()
    await commit()
    await writer.call("messages.send", { channel, to: bob, operation_id: operationId(), text: "Review document" })
    assert.equal((await reader.call("messages.inbox", { alerts: true })).items.length, 0)
    assert.equal((await reader.call("messages.inbox")).items.length, 1)
    await writer.call("messages.send", {
      channel,
      to: "*",
      priority: "urgent",
      operation_id: operationId(),
      text: "Important decision",
    })
    assert.equal((await reader.call("messages.inbox", { alerts: true })).items.length, 1)
    await memberControl("change-access", bob).click()
    await commit()
    await reader.call("messages.send", reply)
    await memberControl("remove-member", bob).click()
    assert.ok((await el(".net-summary").innerText()).includes(bob))
    await commit()
    await assert.rejects(reader.call("messages.history", { channel }), { code: "denied" })
    await click("#netAuditSummary")
    for (const action of ["Message alerts updated", "Member removed", "Channel access set", "Channel created"]) {
      assert.ok((await el("#netAuditLog").innerText()).includes(action), action)
    }
    await shot("audit", 821)
    await shot("audit", 360)
    await viewport()
    await addLocal(bob, "write")
    assert.equal(
      (await reader.call("messages.history", { channel })).items.length,
      0,
      "rejoining never recovers access to earlier messages",
    )
    await click("#net-new-channel")
    await field("channel", channel)
    await submit()
    await el(".form-error").filter({ hasText: "already exists" }).waitFor()
    assert.equal(await el("#netBack").count(), 0)
    await field("channel", "private/dev")
    await review()
    await commit()
    assert.equal(await el("#netRoom").inputValue(), "private/dev")
    assert.equal(await el(".net-member").count(), 0)
    // Coordinator activity during a review must not delay emergency controls.
    for (const member of [alice, bob])
      await owner.call("permissions.grant", { channel: "private/dev", member, access: "write", confirm: true })
    await owner.call("channels.master", { channel: "private/dev", agent: alice, confirm: true })
    await page.evaluate(() => refreshCurrent(true))
    const cancelDuringReview = async () => {
      assert.ok(await el(".net-summary").isVisible())
      const task = await writer.call("tasks.delegate", {
        channel: "private/dev",
        owner: bob,
        objective: "Review only",
        operation_id: operationId(),
      })
      await writer.call("tasks.cancel", { id: task.id, revision: task.revision })
      await commit()
    }
    await click("#net-pause")
    await cancelDuringReview()
    assert.equal((await status()).paused, true)
    await click("#net-resume")
    await commit()
    await click("#net-stop")
    await cancelDuringReview()
    assert.equal((await status()).listening, false)
    await click("#net-start")
    await commit()
    await memberControl("remove-member", alice).click()
    await cancelDuringReview()
    await assert.rejects(writer.call("tasks.list", { channel: "private/dev" }), { code: "denied" })
    assert.equal((await status()).audit.filter((row) => row.action === "tasks.cancel").length, 3)
    const permissionLog = el("#netAudit")
    if (!(await permissionLog.evaluate((details) => details.open))) await click("#netAuditSummary")
    assert.match(await el("#netAuditLog").innerText(), /Member removed/)
    assert.doesNotMatch(await el("#netAuditLog").innerText(), /Task cancelled/)
    await click("#netEventsSummary")
    assert.equal((await el("#netEventsLog").innerText()).match(/Task cancelled/g)?.length, 3)
    await click("#netEventsSummary")
    await click("#netAuditSummary")
    await page.evaluate(() => {
      prefs.refresh = 1500
      consoleLink.configureRefresh()
    })
    await el("#netRoom").focus()
    await el("#netRoom").selectOption(channel)
    await memberControl("member-alerts", bob).waitFor()
    await owner.call("channels.create", { channel: "private/ops", confirm: true })
    await owner.call("channels.create", { channel: "private/next", confirm: true })
    await el('#netRoom option[value="private/next"]').waitFor({ state: "attached", timeout: 7200 })
    await el("#netRoom").focus()
    for (let index = 0; index < 3; index++) await page.keyboard.press("ArrowDown")
    await page.waitForFunction(
      () => document.querySelector("#netRoom")?.value === "private/next" && document.querySelector("#net-add-local"),
    )
    assert.equal(await el(".net-member").count(), 0)
    await owner.call("permissions.grant", { channel: "private/next", member: alice, access: "read", confirm: true })
    await memberControl("member-alerts", alice).waitFor({ timeout: 7200 })
    await page.evaluate(() => {
      prefs.refresh = 0
      consoleLink.configureRefresh()
    })
    await page.waitForFunction(() => !refreshQueued)
    // A read that started before the native dropdown opened must not dismiss that dropdown.
    const pickerStarted = Promise.withResolvers(),
      pickerRelease = Promise.withResolvers()
    holdStatus = async () => {
      pickerStarted.resolve()
      await pickerRelease.promise
    }
    const pickerRead = page.evaluate(() => refreshCurrent(true))
    try {
      await Promise.race([pickerStarted.promise, pickerRead.then(() => assert.fail("The picker read never started"))])
      await click("#netRoom")
      const isOpen = () => el("#netRoom").evaluate((select) => select.matches(":open"))
      assert.equal(await isOpen(), true)
      pickerRelease.resolve()
      assert.equal(await Promise.race([pickerRead.then(() => false), delay(350, true)]), true)
      assert.equal(await isOpen(), true)
    } finally {
      holdStatus = undefined
      pickerRelease.resolve()
      await page.keyboard.press("Escape")
      await pickerRead
    }
    await el("#netRoom").selectOption(channel)
    await memberControl("member-alerts", bob).waitFor()
    await click("#netPanel-peers")
    await wait("#net-invite")
    await click("#netFolderHeading")
    await click("#netDeliveryHeading")
    assert.match(await el("#netDelivery").innerText(), /Protected receipts/)
    await shot("node-setup", 1280)
    await shot("node-setup", 360)
    await viewport()
    await click("#net-sync")
    await commit()
    await click("#net-invite")
    await field("peer", node.node)
    await field("host", node.host)
    await submit()
    await el(".form-error").filter({ hasText: "different node" }).waitFor()
    await field("peer", "d".repeat(32))
    await submit()
    await el(".form-error").filter({ hasText: "belongs to this node" }).waitFor()
    await field("port", node.port === 65535 ? 65534 : node.port + 1)
    await review()
    await shot("invite", 360)
    await viewport()
    await click("#modalCancel")
    await click("#modalDiscard")
    await closed()
    assert.deepEqual((await status()).peers, [])
    // Take both sides of a transfer in separate runs. Nothing is staged outside these profiles.
    const other = await second("node.init", { name: "editorial", port: await freePort() })
    await second("node.start")
    const ourEndpoint = { peer: node.node, host: node.host, port: node.port }
    const fresh = () => page.evaluate(() => refreshCurrent(true))
    let invitation
    if (native) {
      const issued = await second("peers.invite", ourEndpoint)
      invitation = basename(issued.file)
      copyFileSync(issued.file, join(node.folder, invitation))
      await fresh()
      assert.ok((await el("#networkView").innerText()).includes("unverified invitation file"))
    }
    await click(native ? "#net-accept" : "#net-invite")
    await field("peer", other.node)
    await field("host", other.host)
    await field("port", other.port)
    if (native) {
      assert.equal(await el("#nf-file").inputValue(), "")
      await el("#nf-file").selectOption(invitation)
    }
    await review()
    await submit()
    await wait("#netPeerResult")
    if (!native) {
      invitation = (await status()).peers[0].invitation_file
      await click("#netPeerResult [data-net-copy]")
      assert.equal(await copied(), join(node.folder, invitation))
      await shot("transfer", 360)
      await viewport()
      copyFileSync(join(node.folder, invitation), join(other.folder, invitation))
      await second("peers.accept", { ...ourEndpoint, file: invitation })
    }
    const bundle = JSON.parse(readFileSync(join(other.folder, invitation), "utf8"))
    for (const { key } of [bundle.forward, bundle.reverse]) {
      assert.equal((await page.content()).includes(key), false, "private key in page")
      assert.equal(JSON.stringify(writes).includes(key), false, "private key in action")
      assert.equal(
        JSON.stringify(await page.evaluate(() => window.fixtureCopies)).includes(key),
        false,
        "private key in clipboard",
      )
    }
    await click("#modalCancel")
    await closed()
    assert.equal((await second("peers.check", { peer: node.node })).reachable, true)
    const checkPeer = async (online, duringReview) => {
      await fresh()
      await click("#net-check-peer-" + other.node)
      if (duringReview) await duringReview()
      await submit()
      await wait("#netPeerResult")
      assert.equal(await el("#modalTitle").innerText(), online ? "Connection verified" : "Connection not confirmed")
      if (online) assert.match(await el("#netPeerResult").innerText(), /OpenComms v1/)
      else
        assert.match(
          await el("#netPeerResult").innerText(),
          /No node with this identity.*access to the local link file.*whether they disconnected.*Disconnect node/s,
        )
      await click("#modalCancel")
      await closed()
    }
    const expandPeer = async () => {
      if (!(await el("#netPeer-" + other.node).evaluate((e) => e.open))) await click("#netPeerInfo-" + other.node)
    }
    await checkPeer(true)
    await expandPeer()
    await shot("connected", 1280)
    await shot("connected", 360)
    await viewport()
    assert.equal((await status()).peers[0].invitation_file, null)
    const target = "editor@" + other.node
    const message = { channel, to: target, text: "Cross-node draft", operation_id: operationId() }
    await assert.rejects(writer.call("messages.send", message), { code: "denied" })
    await second("node.stop")
    await checkPeer(false)
    const updated = await freePort()
    await second("node.configure", { port: updated })
    await second("node.start")
    await expandPeer()
    await click("#net-edit-peer-" + other.node)
    await field("port", updated)
    await review()
    await commit()
    assert.equal((await status()).peers[0].port, updated)
    await checkPeer(true)
    const registered = await second("agents.register", { agent: "editor" })
    const remote = new OpenCommsClient({ credential: registered.file })
    clients.push(remote)
    await second("channels.create", { channel })
    for (const member of [target, alice]) await second("permissions.grant", { channel, member, access: "write" })
    await click("#netPanel-channels")
    await click("#net-add-remote")
    await field("member", target)
    await el("#nf-access").selectOption("write")
    await review()
    await commit()
    await memberControl("remove-member", target).waitFor()
    const remoteMember = el('.net-member[aria-label="' + target + '"]')
    assert.match(await remoteMember.innerText(), /Remote node · connected/i)
    assert.match(await remoteMember.innerText(), /agents\.discover/)
    await remote.call("presence.set", { status: "busy" })
    const presence = async () =>
      (await writer.call("agents.discover", { channel, details: true })).agents.find((row) => row.address === target)
    assert.equal((await presence()).presence, "busy")
    assert.equal((await presence()).observed, true)
    const deliver = async (p, id) => {
      const inbox = await eventually(async () => {
        const { items } = await remote.call("messages.inbox")
        return items.length && items
      }, "remote delivery")
      assert.equal(inbox.length, 1)
      assert.equal(inbox[0].id, id)
      assert.equal(inbox[0].from, alice)
      assert.equal(inbox[0].provenance, "untrusted_peer")
      assert.ok(inbox[0].framed.includes(p.text))
      await remote.call("messages.ack", { id })
      await eventually(
        async () =>
          (await writer.call("messages.history", { channel })).items.some(
            (m) => m.id === id && m.status === "acknowledged",
          ),
        "acknowledgement at the sender",
      )
    }
    await deliver(message, (await writer.call("messages.send", message)).ids[0])
    await click("#netPanel-peers")
    await wait("#net-invite")
    await second("node.stop")
    const offline = { ...message, text: "Offline draft", operation_id: operationId() }
    assert.equal((await presence()).observed, false)
    const queued = await writer.call("messages.send", offline)
    const duplicate = await writer.call("messages.send", offline)
    assert.equal(duplicate.duplicate, true)
    assert.deepEqual(duplicate.ids, queued.ids)
    await checkPeer(false)
    assert.equal((await status()).traffic.queued, 1)
    await second("node.start")
    await checkPeer(true)
    await deliver(offline, queued.ids[0])
    assert.equal((await presence()).observed, true)
    assert.equal((await remote.call("messages.history", { channel })).items.length, 2)
    const activity = {
      page,
      el,
      click,
      wait,
      field,
      review,
      commit,
      submit,
      closed,
      shot,
      viewport,
      fresh,
      channel,
      alice,
      bob,
      target,
      reader,
      writer,
      remote,
      operationId,
      record: queued.ids[0],
      writes,
      blockHistory: (fn) => {
        holdHistory = fn
      },
    }
    await checkHistory(activity)
    await checkCoordinator(activity)
    await checkRemoteWork(activity, second, status)
    await click("#netPanel-peers")
    await wait("#net-invite")
    // The other administrator withdrew the link. No unauthenticated failure can prove why.
    await second("peers.revoke", { peer: node.node })
    const replacement = await second("peers.invite", ourEndpoint)
    const newFile = basename(replacement.file)
    copyFileSync(replacement.file, join(node.folder, newFile))
    await checkPeer(false)
    assert.match(await el(".net-peer").innerText(), /whether they disconnected/)
    if (!(await el("#net-sync").isVisible())) await click("#netDeliveryHeading")
    await click("#net-sync")
    await submit()
    await wait("#netPeerResult")
    assert.equal(await el("#modalTitle").innerText(), "Delivery needs attention")
    assert.match(await el("#netPeerResult").innerText(), /Nodes awaiting a connection · 1/)
    await click("#modalCancel")
    await closed()
    const openReplacement = async () => {
      await click("#net-accept")
      await field("peer", other.node)
      await field("host", other.host)
      await field("port", updated)
      await el("#nf-file").selectOption(newFile)
    }
    await openReplacement()
    await submit()
    await el(".form-error").filter({ hasText: "Disconnect node" }).waitFor()
    await click("#modalCancel")
    await click("#modalDiscard")
    await closed()
    await expandPeer()
    await click("#net-revoke-peer-" + other.node)
    assert.match(await el(".net-summary").innerText(), /removed on this node · 1/)
    await commit()
    assert.equal((await status()).peers.length, 0)
    assert.equal(
      (await status()).channels.flatMap((c) => c.members).some((m) => m.member === target),
      false,
    )
    await assert.rejects(writer.call("messages.send", { ...message, operation_id: operationId() }), { code: "denied" })
    await second("node.stop")
    await openReplacement()
    await review()
    await submit()
    await wait("#netPeerResult")
    await click("#modalCancel")
    await closed()
    // The other listener completes enrollment while the user reviews this same endpoint.
    await checkPeer(true, async () => {
      const pending = await status()
      assert.notEqual(pending.peers[0].accept_by, null)
      await second("node.start")
      assert.equal((await second("peers.check", { peer: node.node })).reachable, true)
      assert.notEqual((await status()).policy, pending.policy)
    })
    // Re-enrollment cannot revive the former channel grants.
    await assert.rejects(writer.call("messages.send", { ...message, operation_id: operationId() }), { code: "denied" })
    await click("#netPanel-agents")
    await wait("#netConnect-reader")
    const old = await status()
    await click("#net-settings")
    assert.equal(await el("#nf-host").count(), 0)
    await field("rate", 90)
    await review()
    await owner.call("node.configure", { queue: 40, confirm: true })
    await submit()
    await el(".form-error").filter({ hasText: "Refresh" }).waitFor()
    assert.equal((await status()).limits.rate, old.limits.rate)
    await click("#modalCancel")
    await wait("#net-settings")
    await click("#net-settings")
    await field("rate", 90)
    await review()
    await commit()
    assert.equal((await status()).limits.rate, 90)
    assert.equal((await status()).limits.queue, 40)
    await click("#netConnect-reader")
    await el("#netClient").selectOption("api")
    await wait("#netSettingsText")
    const before = await copied()
    await owner.call("agents.rotate", { agent: "reader", confirm: true })
    await el("#netCopySettings").focus()
    await page.keyboard.press("Enter")
    await el(".form-error").filter({ hasText: "Refresh" }).waitFor()
    assert.equal(
      await page.evaluate(() => document.activeElement.id),
      "netClient",
      "A refused copy returns focus to the client selector",
    )
    assert.equal(await copied(), before)
    assert.equal(await el("#netSettingsText").count(), 0)
    await click("#modalCancel")
    await page.evaluate(() => refreshCurrent(true))
    await assert.rejects(reader.call("identity.get"))
    await click("#netIdentity-reader summary")
    if (!(await el("#net-revoke-reader").isVisible())) await click("#netIdentity-reader summary")
    await click("#net-revoke-reader")
    await commit()
    assert.equal((await status()).agents.find((a) => a.name === "reader").status, "revoked")
    await click("#net-rotate-reader")
    await review()
    await submit()
    await wait("#netClient")
    await click("#modalCancel")
    await click("#net-pause")
    await commit()
    assert.equal((await status()).paused, true)
    await click("#net-resume")
    await commit()
    assert.equal((await status()).paused, false)
    await click("#net-stop")
    await commit()
    await wait("#net-start")
    await assert.rejects(writer.call("identity.get"))
    // Let the live operator discover an archive written by another process. The first
    // refresh checks one batch. The second must name the damaged file further down.
    await click("#netPanel-peers")
    await wait("#netDeliveryHeading")
    if (!(await el("#netDelivery").evaluate((panel) => panel.open))) await click("#netDeliveryHeading")
    const archive = new NetworkNode({ directory: join(profile, "network") })
    try {
      const files = await archive.store.transact((state) => {
        const now = Date.now()
        for (let i = 0; i < HOT_RECEIPTS + 100 && state.archives.length < 40; i++)
          remember(state, "writer@" + state.id, "health-check-" + i, "a".repeat(64), [newId()], now)
        assert.equal(state.archives.length, 40)
        return state.archives.map((entry) => "receipts-" + entry.file + ".json")
      })
      const filename = files[39]
      const path = join(profile, "network", filename)
      const original = readFileSync(path)
      writeFileSync(path, "[]")
      const health = async () => {
        await page.evaluate(() => refreshCurrent(true))
        return el("#netDelivery").innerText()
      }
      assert.match(await health(), /32 of 40.*More on next refresh/)
      const checked = await health()
      assert.match(checked, /40 of 40/)
      assert.ok(checked.includes(filename))
      assert.match(checked, /Could not verify 1 receipt file\./)
      const issue = el("#netDelivery .net-summary li").first()
      await viewport()
      const lines = await issue.evaluate((row) => {
        const range = document.createRange()
        range.selectNodeContents(row)
        return new Set([...range.getClientRects()].map((rect) => Math.round(rect.top))).size
      })
      assert.equal(lines, 1, "the receipt filename fits the desktop panel without wrapping")
      await page.setViewportSize({ width: 360, height: 790 })
      await fit("receipt issues on a narrow screen")
      assert.equal(await issue.innerText(), filename)
      await viewport()
      // With many damaged files the list scrolls. A refresh keeps the place and the keyboard focus in it.
      const intact = files.slice(0, 39).map((name) => join(profile, "network", name))
      const contents = intact.map((file) => readFileSync(file))
      for (const file of intact) writeFileSync(file, "[]")
      await health()
      assert.match(await health(), /Could not verify 40 receipt files\./)
      const list = el("#netDelivery .net-summary")
      const top = () => list.evaluate((pane) => pane.scrollTop)
      await list.evaluate((pane) => pane.scrollTo(0, 300))
      await health()
      assert.equal(await top(), 300, "a refresh keeps the place in the list of damaged files")
      await el("#netDeliveryHeading").focus()
      await press("Tab")
      await focused("netReceiptIssues")
      assert.equal(await page.evaluate(() => busy()), false, "reading the list does not hold back automatic refreshes")
      await press("End")
      await eventually(async () => (await top()) > 300, "keyboard scrolling in the list of damaged files")
      await health()
      await focused("netReceiptIssues")
      assert.ok((await top()) > 300)
      const selected = () => page.evaluate(() => document.getSelection().toString())
      const select = async (row, start, end) => {
        await list.evaluate(
          (box, [index, a, b]) => {
            const text = box.children[index].firstChild
            document.getSelection().setBaseAndExtent(text, a, text, b)
          },
          [row, start, end],
        )
      }
      await select(0, 18, 3)
      const part = await selected()
      assert.equal(part, files[0].slice(3, 18))
      await health()
      assert.equal(await selected(), part, "a refresh keeps the selected part of the filename")
      await focused("netReceiptIssues")
      assert.equal(await page.evaluate(() => document.getSelection().anchorOffset), 18)
      // A triple click selects the whole line and ends in front of the next element, also on the last line.
      for (const row of [1, 39]) {
        await list.locator("li").nth(row).click({ clickCount: 3 })
        assert.equal((await selected()).trim(), files[row])
        await health()
        assert.equal((await selected()).trim(), files[row], "a refresh keeps a filename selected with a triple click")
      }
      // A native drag can end without a mouse release in this window. Hold a real
      // press so :active stays set, then deliver just dragend before moving again.
      await list.evaluate((pane) => {
        pane.scrollIntoView({ block: "center" })
        document.getSelection().removeAllRanges()
      })
      const box = await list.boundingBox()
      assert.ok(box)
      await page.mouse.move(box.x + 24, box.y + 24)
      await page.mouse.down()
      const pendingRefresh = page.evaluate(() => refreshCurrent(true))
      try {
        await page.waitForFunction(() => refreshQueued)
        assert.equal(await Promise.race([pendingRefresh.then(() => false), delay(350, true)]), true)
        await list.dispatchEvent("dragend")
        await page.waitForFunction(() => !refreshQueued, undefined, { timeout: 8000 })
      } finally {
        await page.mouse.up()
      }
      await pendingRefresh
      // A repair above the selected file changes its index, not the text being copied.
      await select(1, 0, files[1].length)
      writeFileSync(intact[0], contents[0])
      await health()
      assert.equal(await issue.innerText(), files[1])
      assert.equal(await selected(), files[1])
      writeFileSync(intact[1], contents[1])
      await health()
      assert.equal(await selected(), "", "a repaired file must not move selection to a different filename")
      intact.forEach((file, i) => writeFileSync(file, contents[i]))
      writeFileSync(path, original)
      await health()
      const restored = await health()
      assert.match(restored, /40 of 40/)
      assert.ok(!restored.includes(filename))
    } finally {
      await archive.close()
    }
    assert.ok(writes.every((w) => w.params.confirm === true && w.policy))
    assert.deepEqual(errors, [])
    console.log("ok network setup over " + mode + " · " + writes.length + " explicit operator requests")
  } catch (error) {
    const detail = await page.evaluate(() => [
      document.querySelector("#modalTitle")?.textContent,
      document.querySelector(".form-error")?.textContent,
      document.querySelector("#view h2")?.textContent,
    ])
    console.error({ mode, detail, errors })
    throw error
  } finally {
    clients.forEach((c) => c.close())
    await page.close()
    await peerNode.close()
    await server.close()
    await owner.close()
  }
}
try {
  for (const mode of ["http", "invoke"]) await walkthrough(mode)
} finally {
  await browser.close()
  if (
    dirname(root) !== realpathSync.native(scratch) ||
    !basename(root).startsWith("oc-network-") ||
    realpathSync.native(root) !== root
  )
    throw new Error("Unexpected test directory")
  rmSync(root, { recursive: true, force: true, maxRetries: 5 })
}
