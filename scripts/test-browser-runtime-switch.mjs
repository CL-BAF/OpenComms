/** Real Chrome, real console server, a project selection answered late (OC21-A22-W).
 *
 * The console is a real one (two disposable projects, a real selection that really changes the project epoch). Only the
 * runtime answers are scripted, and the selection's reply is held for 1.1 s AFTER the real server accepted it, while the
 * old event long poll is answered with its real 409 (carrying the new epoch) before that reply arrives. The page must not
 * lock itself over its own selection, must keep a draft private to its project, and must still lock when another window
 * really did change the project. Build under test: OPENCOMMS_DIST_DIR (default ../dist). No model, provider or credential. */
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { pathToFileURL } from "node:url"
const dist = process.env.OPENCOMMS_DIST_DIR ? resolve(process.env.OPENCOMMS_DIST_DIR) : resolve("dist")
const load = (path) => import(pathToFileURL(join(dist, path)).href)
const { startGuiServer } = await load("gui/server.js")
const pkg = process.env.OPENCOMMS_PLAYWRIGHT_PATH
const { chromium } = await (pkg ? import(pathToFileURL(pkg).href) : import("playwright"))
const root = mkdtempSync(join(tmpdir(), "opencomms-runtime-switch-"))
let browser
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const SETTINGS = {
  master: { provider: "local", model: "m" },
  providers: [
    {
      id: "local",
      kind: "openai-compatible",
      base_url: "http://127.0.0.1:9/v1",
      credential: { source: "none" },
      default_model: "m",
    },
  ],
  defaults: {},
  runtime: {},
  ui: { side_panel: true },
}
const base = {
  configured: true,
  emergency_stopped: false,
  permissions: { pending: [] },
  settings: SETTINGS,
  settings_revision: "rev-1",
  templates: [{ id: "developer" }],
  queued_messages: 0,
  credentials: [],
  credential_backend: "scripted",
}
const idle = (project) => ({
  ...base,
  available: false,
  active: false,
  ready: false,
  passive: true,
  activation: "inactive",
  reason: "The native runtime is not running here.",
  project,
  master: { id: "master", name: "Master", model: "m", is_master: true, status: "idle" },
  agents: [],
})
const running = (project) => ({
  ...base,
  available: true,
  active: true,
  ready: true,
  passive: false,
  activation: "active",
  project,
  master: { id: "master", name: "Master", model: "m", is_master: true, status: "idle" },
  agents: [{ id: "master", name: "Master", model: "m", is_master: true, status: "idle" }],
  usage: {},
})
const ok = (data = {}, message = "ok") => ({ ok: true, message, data })

/** The two projects and one real console over them. */
async function world() {
  const a = join(root, "project-a-" + Math.random().toString(16).slice(2, 8))
  const b = join(root, "project-b-" + Math.random().toString(16).slice(2, 8))
  const c = join(root, "project-c-" + Math.random().toString(16).slice(2, 8))
  for (const dir of [a, b, c]) mkdirSync(dir)
  process.env.OPENCOMMS_CONFIG_DIR = join(root, "config-" + Math.random().toString(16).slice(2, 8))
  const server = await startGuiServer({ projectDir: a, hostname: "127.0.0.1", port: 0 })
  return { a, b, c, server, origin: "http://127.0.0.1:" + server.port }
}

/** One browser window onto the console. `state()` is what the runtime route answers; polls are held until released. */
async function windowOnto(w, options = {}) {
  const page = await browser.newPage({ viewport: { width: 1200, height: 800 } })
  page.setDefaultTimeout(15000)
  const errors = []
  page.on("pageerror", (e) => errors.push("pageerror: " + e.message))
  const held = []
  const writes = []
  const view = {
    state: options.idle ? idle : running,
    holdEvents: true,
    replyDelay: 0,
    gate: null,
  }
  const epochNow = () => w.server.bridgeDeps().projectEpoch
  await page.route("**/api/runtime**", async (route) => {
    const request = route.request()
    const url = new URL(request.url())
    const id = request.headers()["x-opencomms-operation-id"] ?? ""
    const respond = (status, body, epoch) =>
      route.fulfill({
        status,
        contentType: "application/json",
        headers: { "X-OpenComms-Request-Id": id, "X-OpenComms-Project": epoch ?? epochNow() },
        body: JSON.stringify(request.method() === "GET" ? body : { ...body, request_id: id }),
      })
    const project = await currentProject(w)
    if (url.pathname === "/api/runtime/events") {
      const sent = request.headers()["x-opencomms-project"]
      if (sent !== epochNow()) return respond(409, { ok: false, data: { reason: "workspace_changed" } })
      if (!view.holdEvents) return respond(200, ok({ events: [], seq: 0, reset: false }))
      held.push({ route, sent, respond })
      return
    }
    if (url.pathname === "/api/runtime/transcript") return respond(200, ok({ items: [] }))
    if (url.pathname === "/api/runtime/control") {
      writes.push("control")
      view.state = running
      return respond(200, ok({ open: true, activation: "active" }, "The native runtime is active."))
    }
    if (request.method() === "POST") {
      writes.push(url.pathname)
      return respond(200, ok({}))
    }
    return respond(200, ok(structuredClone(view.state(project))))
  })
  // The selection itself is real: the server accepts and changes its epoch. Its reply is then held.
  await page.route("**/api/workspace", async (route) => {
    const request = route.request()
    if (request.method() !== "POST") return route.continue()
    const response = await route.fetch()
    if (view.gate) await view.gate
    else if (view.replyDelay) await sleep(view.replyDelay)
    await route.fulfill({ response })
  })
  await page.goto(w.origin + "/#ticket=" + w.server.issueTicket())
  await page.waitForFunction(() => document.body.dataset.viewReady === "chat")
  return {
    page,
    errors,
    held,
    writes,
    view,
    epoch: epochNow,
    releaseHeld: async () => {
      const entries = held.splice(0)
      for (const entry of entries) await entry.respond(409, { ok: false, data: { reason: "workspace_changed" } })
      return entries.length
    },
    locked: async () =>
      (await page.locator("#accessDialog").count()) > 0 ? await page.locator("#accessDialog").innerText() : null,
    close: async () => page.close(),
  }
}
const currentProject = async (w) => w.server.bridgeDeps().projectDir ?? w.a

/** The project dialog, as an operator uses it. */
async function choose(h, path) {
  await h.page.locator("#projectBtn").click()
  await h.page.locator("#projectPathInput").fill(path)
  await h.page.locator("#modalForm [type=submit]").click()
}

try {
  browser = await chromium.launch({ channel: process.env.OPENCOMMS_BROWSER_CHANNEL || "chrome", headless: true })

  // 1. A selection acknowledged 1.1 s after the real server accepted it, with the old poll's real 409 arriving first.
  for (const variant of ["running master", "idle master started explicitly"]) {
    const w = await world()
    const h = await windowOnto(w, { idle: variant !== "running master" })
    try {
      if (variant !== "running master") {
        await h.page.locator("#rtStart").click()
        await h.page.locator("#modalForm [type=submit]").click()
        for (let waited = 0; h.writes.length === 0 && waited < 5000; waited += 20) await sleep(20)
        await h.page.locator("#rtIdle").waitFor({ state: "detached" })
        assert.deepEqual(h.writes, ["control"], "one explicit Start")
      }
      await h.page.locator("#rtInput").waitFor()
      await h.page.locator("#rtInput").fill("draft kept for project A")
      await sleep(400)
      assert.ok(h.held.length >= 1, "an old long poll is being held")
      const before = h.epoch()
      h.view.replyDelay = 1100
      await choose(h, w.b)
      // The real server accepted: its epoch moved while the reply is still on hold. The old poll gets its real 409 now.
      for (let waited = 0; h.epoch() === before && waited < 5000; waited += 20) await sleep(20)
      assert.notEqual(h.epoch(), before, "the server accepted the selection")
      assert.ok((await h.releaseHeld()) >= 1, "the old poll received its 409")
      await sleep(300)
      assert.equal(await h.locked(), null, variant + ": no lock while the acknowledged reply is on hold")
      await h.page.waitForFunction(
        (path) => document.querySelector("#projectPath")?.textContent?.includes(path),
        w.b.split(/[\\/]/).pop(),
      )
      assert.equal(await h.locked(), null, variant + ": no lock after the selection")
      assert.equal(await h.page.locator("#rtInput").inputValue(), "", "the new project does not show A's draft")
      // And back: A's own draft is kept, privately, and still there.
      h.view.replyDelay = 0
      await choose(h, w.a)
      await h.page.waitForFunction(
        (path) => document.querySelector("#projectPath")?.textContent?.includes(path),
        w.a.split(/[\\/]/).pop(),
      )
      assert.equal(await h.locked(), null)
      assert.equal(await h.page.locator("#rtInput").inputValue(), "draft kept for project A")
      assert.deepEqual(h.errors, [], variant + ": page errors")
      console.log("ok", variant)
    } finally {
      await h.close()
      await w.server.close()
    }
  }

  // 2. Another window that did not choose is still denied, even after A -> B -> A finished before its stale send.
  {
    const w = await world()
    const first = await windowOnto(w)
    const second = await windowOnto(w)
    try {
      await choose(first, w.b)
      await first.page.waitForFunction(
        (path) => document.querySelector("#projectPath")?.textContent?.includes(path),
        w.b.split(/[\\/]/).pop(),
      )
      await choose(first, w.a)
      await first.page.waitForFunction(
        (path) => document.querySelector("#projectPath")?.textContent?.includes(path),
        w.a.split(/[\\/]/).pop(),
      )
      assert.equal(await first.locked(), null)
      // The second window acts from its old epoch.
      await second.page
        .locator('[data-nav="runtime-agents"]')
        .click()
        .catch(() => undefined)
      await second.page.locator("#accessDialog").waitFor()
      assert.match(await second.locked(), /Another window selected a different project/)
      console.log("ok second window denied")
    } finally {
      await first.close()
      await second.close()
      await w.server.close()
    }
  }

  // 3. A real foreign change while the first reply is held: the first window adopts only what its reply acknowledged and
  //    then blocks, because the project has moved on (a second, fresh window chose C in between).
  {
    const w = await world()
    const first = await windowOnto(w)
    try {
      let release
      first.view.gate = new Promise((resolve) => (release = resolve))
      const before = first.epoch()
      await choose(first, w.b)
      for (let waited = 0; first.epoch() === before && waited < 5000; waited += 20) await sleep(20)
      assert.notEqual(first.epoch(), before)
      const other = await windowOnto(w)
      try {
        await choose(other, w.c)
        await other.page.waitForFunction(
          (path) => document.querySelector("#projectPath")?.textContent?.includes(path),
          w.c.split(/[\\/]/).pop(),
        )
      } finally {
        await other.close()
      }
      release()
      await first.page.locator("#accessDialog").waitFor()
      assert.match(await first.locked(), /Another window selected a different project/)
      console.log("ok foreign change blocks")
    } finally {
      await first.close()
      await w.server.close()
    }
  }
  console.log("browser switch checks passed")
} finally {
  await browser?.close()
  rmSync(root, { recursive: true, force: true })
}
