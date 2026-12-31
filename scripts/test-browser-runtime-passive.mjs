/** Real Chrome, real console page, a SCRIPTED runtime (OC21-A22-G).
 *
 * The runtime console must follow what the runtime reports: a project that is not running is shown as such (setup,
 * start, busy, stopped, unreadable, backlog), looking at it never starts anything, Start is an operator's deliberate
 * request that is confirmed against the current target and sent exactly once, and nothing that belongs to another
 * project is shown in this one. The page is served by a real console, but every runtime answer is scripted here, on
 * both transports (HTTP interception and the desktop invoke bridge). No model, provider or credential is involved. */
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import { startGuiServer } from "../dist/gui/server.js"
import { dispatchBridgeCommand } from "../dist/orchestrator/bridge.js"
const pkg = process.env.OPENCOMMS_PLAYWRIGHT_PATH
const { chromium } = await (pkg ? import(pathToFileURL(pkg).href) : import("playwright"))
const root = mkdtempSync(join(tmpdir(), "opencomms-runtime-passive-"))
let browser
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const TARGET = "C:\\work\\scripted-target-project"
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
const UNSET = { ...SETTINGS, master: { provider: null, model: null }, providers: [] }
const idle = (extra = {}) => ({
  available: false,
  active: false,
  ready: false,
  passive: true,
  activation: "inactive",
  reason: "The native runtime is not running here.",
  project: TARGET,
  configured: false,
  emergency_stopped: false,
  agents: [],
  permissions: { pending: [] },
  settings: SETTINGS,
  settings_revision: "rev-1",
  templates: [{ id: "developer" }],
  queued_messages: 0,
  credentials: [],
  credential_backend: "not checked",
  ...extra,
})
const running = (extra = {}) => ({
  available: true,
  active: true,
  ready: true,
  passive: false,
  activation: "active",
  project: TARGET,
  configured: true,
  emergency_stopped: false,
  master: { id: "master", name: "Master", model: "m", is_master: true, status: "idle" },
  agents: [{ id: "master", name: "Master", model: "m", is_master: true, status: "idle" }],
  permissions: { pending: [] },
  settings: SETTINGS,
  settings_revision: "rev-1",
  templates: [{ id: "developer" }],
  credentials: ["STORED_NAME"],
  credential_backend: "scripted",
  usage: {},
  ...extra,
})
const ok = (data = {}, message = "ok") => ({ ok: true, message, data })
const fail = (message, data) => ({ ok: false, message, code: "execution_failed", ...(data ? { data } : {}) })

const ROUTES = {
  "GET /api/runtime": "runtime_state",
  "GET /api/runtime/transcript": "runtime_transcript",
  "GET /api/runtime/events": "runtime_events",
  "POST /api/runtime/chat": "runtime_chat",
  "POST /api/runtime/control": "runtime_control",
  "POST /api/runtime/settings": "runtime_settings",
  "POST /api/runtime/credentials": "runtime_credential",
  "POST /api/runtime/providers": "runtime_provider",
  "POST /api/runtime/agents": "runtime_agent",
  "POST /api/runtime/tasks": "runtime_task",
  "POST /api/runtime/permissions": "runtime_permission",
}

/** One scripted project. `answer` may be a promise (held) so a reply can be delayed. */
function scripted(world) {
  const log = { writes: [], reads: 0 }
  const reply = async (cmd, args) => {
    if (cmd === "runtime_state") {
      log.reads++
      return ok(structuredClone(world.state))
    }
    if (cmd === "runtime_transcript")
      return world.transcript ? ok({ items: world.transcript }) : fail("No agent master.")
    if (cmd === "runtime_events") return ok({ events: [], seq: 0, reset: false })
    if (!/^runtime_(chat|control|settings|credential|provider|agent|task|permission)$/.test(cmd))
      return fail("not scripted: " + cmd)
    log.writes.push(cmd + (args?.action ? ":" + args.action : ""))
    const handler = world[cmd] ?? (() => ok({}))
    return handler(args, log, world)
  }
  return { reply, log }
}
const writesOf = (log, prefix) => log.writes.filter((w) => w === prefix || w.startsWith(prefix + ":")).length

async function openPage(native, world) {
  const mode = native ? "native-contract" : "browser"
  const project = join(root, mode + "-" + Math.random().toString(16).slice(2, 8))
  mkdirSync(project)
  process.env.OPENCOMMS_CONFIG_DIR = join(root, "config-" + mode)
  const server = await startGuiServer({ projectDir: project, hostname: "127.0.0.1", port: 0 })
  const origin = "http://127.0.0.1:" + server.port
  const script = scripted(world)
  const page = await browser.newPage({ viewport: { width: 1200, height: 800 } })
  page.setDefaultTimeout(15000)
  const errors = []
  page.on("pageerror", (e) => errors.push("pageerror: " + e.message))
  if (native) {
    await page.exposeFunction("__fixture", async (cmd, args) => {
      const id = crypto.randomUUID()
      if (cmd.startsWith("runtime_")) {
        const result = await script.reply(cmd, args)
        return { ...result, id, request_id: id, operation: cmd }
      }
      const result = await dispatchBridgeCommand(
        { ...server.bridgeDeps(), getCoreDeps: server.bridgeDeps, write() {}, error() {} },
        { id, cmd, args },
      )
      return { ...result, id, request_id: id, operation: cmd }
    })
    await page.addInitScript(() => {
      window.__TAURI__ = {
        core: {
          invoke: (cmd, payload) =>
            window.__fixture(cmd === "orchestrator_invoke" ? payload.cmd : cmd, payload?.args || {}),
        },
      }
    })
  } else {
    await page.route("**/api/runtime**", async (route) => {
      const request = route.request()
      const url = new URL(request.url())
      const cmd = ROUTES[request.method() + " " + url.pathname]
      if (!cmd) return route.continue()
      const args = request.method() === "GET" ? Object.fromEntries(url.searchParams) : (request.postDataJSON() ?? {})
      const result = await script.reply(cmd, args)
      const id = request.headers()["x-opencomms-operation-id"]
      await route.fulfill({
        status: result.ok ? 200 : 400,
        contentType: "application/json",
        headers: { "X-OpenComms-Request-Id": id ?? "" },
        body: JSON.stringify(request.method() === "GET" ? result : { ...result, request_id: id }),
      })
    })
  }
  await page.goto(native ? origin : origin + "/#ticket=" + server.issueTicket())
  const ready = (route) => page.waitForFunction((r) => document.body.dataset.viewReady === r, route)
  await ready("chat")
  const nav = async (route) => {
    await page.locator('[data-nav="' + route + '"]').click()
    await ready(route)
  }
  const close = async () => {
    await page.close()
    await server.close()
  }
  return { page, nav, close, errors, log: script.log, world, ready }
}

const text = (page, selector = "#view") => page.locator(selector).innerText()
const toast = (page, pattern) => page.locator("#toastRoot .toast").filter({ hasText: pattern }).first().waitFor()

async function each(name, build, run) {
  for (const native of [false, true]) {
    const world = build()
    const h = await openPage(native, world)
    try {
      await run(h, native)
      assert.deepEqual(h.errors, [], name + ": page errors")
    } finally {
      await h.close()
    }
  }
  console.log("ok", name)
}

try {
  browser = await chromium.launch({ channel: process.env.OPENCOMMS_BROWSER_CHANNEL || "chrome", headless: true })

  await each(
    "chat shows the notification level and treats its title as plain text",
    () => ({
      state: running({
        notifications: [
          { level: "warning", title: "Master is blocked", at: Date.now() },
          { level: "error", title: "Unable to save <draft> & notes", at: Date.now() },
          { level: "success", title: "<b>review done</b>", at: Date.now() },
        ],
      }),
    }),
    async ({ page, log }) => {
      const side = page.locator("#rtSide")
      if (!(await side.isVisible())) await page.locator("#rtSideToggle").click()
      const rows = side
        .locator(".panel-block")
        .filter({ hasText: "Notifications" })
        .locator(".mini-row > span:first-child")
      await rows.first().waitFor()
      assert.deepEqual(await rows.allTextContents(), [
        "Master is blocked",
        "Unable to save <draft> & notes",
        "<b>review done</b>",
      ])
      assert.deepEqual(await rows.evaluateAll((items) => items.map((el) => el.className)), ["warn", "bad", "good"])
      assert.equal(await rows.locator("*").count(), 0)
      assert.deepEqual(log.writes, [])
    },
  )

  await each(
    "a withheld state keeps drafts and stop controls, never setup, deployment or empty counts",
    () => ({
      state: running(),
      runtime_control: (args, log, world) => {
        assert.equal(args.action, "emergency_stop")
        world.state.emergency_stopped = true
        return ok({}, "Paused.")
      },
    }),
    async ({ page, log, world, nav }) => {
      const hidden = () =>
        running({
          withheld: "PRIVATE-MARKER",
          emergency_stopped: undefined,
          startup_revision: "1",
          startup_pending: true,
          queued_messages: 2,
          ready: false,
        })
      const view = page.locator("#rtWithheld")
      const check = async () => {
        await view.waitFor()
        const copy = await text(page)
        assert.match(copy, /Runtime details withheld/)
        assert.match(copy, /Stop status unknown/)
        assert.doesNotMatch(copy, /PRIVATE-MARKER|not configured|0 tokens|No master|No pending|Start a conversation/)
        assert.equal(await page.locator("#rtSetup,#rtInput,#rtDeploy,#rtStart,#rtMasterForm,#rtAddRule").count(), 0)
      }
      await page.locator("#rtInput").fill("kept draft")
      world.state = hidden()
      await page.evaluate(() => rtRefreshSide())
      await check()
      for (const width of [320, 768, 1200]) {
        await page.setViewportSize({ width, height: 780 })
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
        assert.ok(await page.locator("#rtHiddenStop").isVisible())
      }
      await page.locator("#rtHiddenStop").click()
      await page.locator("#rtStopPrompt").waitFor()
      await page.locator("#modalCancel").click()
      assert.deepEqual(log.writes, [])
      world.state = running()
      await page.locator("#rtHiddenRefresh").click()
      assert.equal(await page.locator("#rtInput").inputValue(), "kept draft")
      await nav("runtime-settings")
      await page.locator("#rtMasterInstructions").fill("kept notes")
      world.state = hidden()
      await page.evaluate(() => display("runtime-settings"))
      await check()
      world.state = running()
      await page.locator("#rtSettingsRetry").click()
      assert.equal(await page.locator("#rtMasterInstructions").inputValue(), "kept notes")
      world.state = hidden()
      for (const route of ["runtime-agents", "runtime-usage", "runtime-permissions", "runtime-settings", "chat"]) {
        await nav(route)
        await check()
      }
      assert.deepEqual(log.writes, [])
      await page.locator("#rtHiddenStop").click()
      await page.locator("#modalForm [type=submit]").click()
      await view.filter({ hasText: "Emergency stop active" }).waitFor()
      assert.deepEqual(log.writes, ["runtime_control:emergency_stop"])
      await page.locator("#rtHiddenStop").click()
      await page.locator("#rtStopPrompt").waitFor()
      await page.evaluate(() => {
        ++projectEpoch
        projectResets.forEach((reset) => reset())
      })
      await page.locator("#rtStopPrompt").waitFor({ state: "hidden" })
      assert.deepEqual(log.writes, ["runtime_control:emergency_stop"])
    },
  )

  await each(
    "setup: a project with nothing configured shows the setup card and starts nothing",
    () => ({ state: idle({ settings: UNSET }) }),
    async ({ page, nav, log }) => {
      await page.locator("#rtSetup").waitFor()
      assert.match(await text(page), /Start a conversation/)
      assert.match(await text(page), /not running/i)
      assert.equal(await page.locator("#rtStart").count(), 0)
      await nav("runtime-agents")
      await nav("runtime-settings")
      await nav("chat")
      assert.deepEqual(log.writes, [], "looking started or changed nothing")
    },
  )

  await each(
    "idle: the target and status are shown, reading starts nothing, and a stored credential list is unknown, not empty",
    () => ({ state: idle({ configured: true }) }),
    async ({ page, nav, log }) => {
      await page.locator("#rtIdle").waitFor()
      const banner = await text(page, "#rtIdle")
      assert.match(banner, /Not running/)
      assert.ok(banner.includes(TARGET), "the target is named")
      for (const route of ["runtime-agents", "runtime-usage", "runtime-settings", "chat"]) await nav(route)
      assert.deepEqual(log.writes, [], "no read or navigation sent a write")
      await nav("runtime-settings")
      await page.locator("#rtCredUnknown").waitFor()
      assert.doesNotMatch(await text(page), /No stored credentials/)
      assert.equal(writesOf(log, "runtime_credential"), 0)
    },
  )

  await each(
    "history: stored history is shown without starting, and an empty one says so",
    () => ({
      state: idle({ configured: true, master: { id: "master", model: "m" } }),
      transcript: [
        { kind: "user", text: "stored question", at: 1 },
        { kind: "assistant", text: "stored answer", at: 2 },
      ],
    }),
    async ({ page, log, world, nav }) => {
      await page.locator(".chat-stream").filter({ hasText: "stored answer" }).waitFor()
      assert.deepEqual(log.writes, [])
      world.state = idle({ configured: true })
      world.transcript = null
      await nav("runtime-usage")
      await nav("chat")
      await page.locator(".chat-stream").filter({ hasText: "No conversation yet" }).waitFor()
      assert.deepEqual(log.writes, [])
    },
  )

  await each(
    "start: a confirmed Start re-reads the target, sends exactly one request, and the chat becomes the running one",
    () => ({
      state: idle({ configured: true }),
      runtime_control: (args, log, world) => {
        world.state = running()
        return ok({ open: true, activation: "active" }, "The native runtime is active.")
      },
    }),
    async ({ page, log }) => {
      await page.locator("#rtStart").click()
      await page.locator("#modalTitle").filter({ hasText: "Start the native runtime?" }).waitFor()
      const prompt = await text(page, "#rtStartPrompt")
      assert.ok(prompt.includes(TARGET) && /Nothing is waiting/.test(prompt))
      await page.locator("#modalCancel").click()
      assert.deepEqual(log.writes, [], "a closed prompt sent nothing")
      const readsBefore = log.reads
      await page.locator("#rtStart").click()
      await page.locator("#modalForm [type=submit]").click()
      await page.locator("#rtIdle").waitFor({ state: "detached" })
      assert.deepEqual(log.writes, ["runtime_control:activate"], "exactly one request")
      assert.ok(log.reads > readsBefore, "the target was read again before it was sent")
      await page.locator("#rtInput").waitFor()
      await sleep(600)
      assert.equal(writesOf(log, "runtime_control"), 1, "never repeated")
    },
  )

  await each(
    "interrupted startup cannot retry through an emergency stop",
    () => ({
      state: running({
        ready: false,
        startup_pending: true,
        startup_revision: "one",
        queued_messages: 2,
        emergency_stopped: true,
      }),
    }),
    async ({ page, log }) => {
      assert.match(await text(page, "#rtIdle"), /Resume the stopped/)
      assert.equal(await page.locator("#rtStart").count(), 0)
      assert.equal(await page.locator("#rtSend").isDisabled(), true)
      assert.deepEqual(log.writes, [])
    },
  )
  await each(
    "interrupted startup shows the saved queue, refuses stale retries and restarts exactly once",
    () => ({
      state: running({ ready: false, startup_pending: true, startup_revision: "one", queued_messages: 2 }),
      runtime_control: (args, log, world) => {
        assert.equal(args.expected_startup, "two")
        world.state = running()
        return ok({ open: true, activation: "active" })
      },
    }),
    async ({ page, log, world }) => {
      await page.locator("#rtStart").waitFor()
      assert.match(await text(page, "#rtIdle"), /startup incomplete/i)
      assert.equal(await page.locator("#rtSend").isDisabled(), true)
      await page.locator("#rtStart").click()
      assert.match(await text(page, "#rtStartPrompt"), /2 queued messages/)
      world.state = { ...world.state, startup_revision: "two" }
      await page.locator("#modalForm [type=submit]").click()
      await toast(page, /Nothing was started/)
      assert.deepEqual(log.writes, [])
      await page.locator("#rtStart").click()
      await page.locator("#modalForm [type=submit]").click()
      await page.locator("#rtIdle").waitFor({ state: "detached" })
      assert.deepEqual(log.writes, ["runtime_control:activate"])
    },
  )

  await each(
    "backlog: stored messages are named, sending is blocked with the draft kept, and a changed count stops a confirmed Start",
    () => ({
      state: idle({ configured: true, queued_messages: 3 }),
    }),
    async ({ page, log, world }) => {
      const banner = await text(page, "#rtIdle")
      assert.match(banner, /3 stored messages from an earlier run will be delivered/)
      assert.equal(await page.locator("#rtSend").isDisabled(), true)
      await page.locator("#rtInput").fill("keep this draft")
      await page.locator("#rtInput").press("Enter")
      await toast(page, /Start the native runtime first/)
      assert.equal(await page.locator("#rtInput").inputValue(), "keep this draft")
      assert.equal(writesOf(log, "runtime_chat"), 0)
      await page.locator("#rtStart").click()
      assert.match(await text(page, "#rtStartPrompt"), /3 stored messages from an earlier run/)
      world.state = idle({ configured: true, queued_messages: 4 }) // changed behind the prompt
      await page.locator("#modalForm [type=submit]").click()
      await toast(page, /changed\. Nothing was started/)
      assert.deepEqual(log.writes, [], "nothing was sent for a prompt that no longer described the project")
      // A count that is not known is said so.
      world.state = idle({ configured: true, queued_unknown: true })
      await page.evaluate(() => renderRoute("chat"))
      await page
        .locator("#rtIdle")
        .filter({ hasText: /count is not known/ })
        .waitFor()
    },
  )

  await each(
    "refusal: a refused Start is reported once and never repeated",
    () => ({
      state: idle({ configured: true }),
      runtime_control: () => fail("Another process holds this project."),
    }),
    async ({ page, log }) => {
      await page.locator("#rtStart").click()
      await page.locator("#modalForm [type=submit]").click()
      await toast(page, /holds this project/)
      await sleep(800)
      assert.equal(writesOf(log, "runtime_control"), 1, "no retry")
      assert.equal(await page.locator("#rtStart").count(), 1, "still idle and still offered")
    },
  )

  for (const [label, state, pattern] of [
    [
      "held elsewhere",
      idle({
        configured: true,
        activation: "owned_elsewhere",
        reason: "Another OpenComms process owns this project's native runtime.",
      }),
      /holds this project|owns this project/,
    ],
    [
      "unreadable",
      idle({
        configured: true,
        activation: "unreadable",
        reason: "The native runtime state cannot be read safely. It was left untouched.",
      }),
      /cannot be read safely/,
    ],
    ["stopped", idle({ configured: true, emergency_stopped: true, project_stop: true }), /project is stopped/],
    [
      "settings unavailable",
      idle({ settings: undefined, settings_unavailable: "The runtime settings cannot be read safely." }),
      /cannot be read safely/,
    ],
  ]) {
    await each(
      "status: " + label + " is shown with its reason and offers no Start or composer",
      () => ({ state }),
      async ({ page, log }) => {
        await page.locator("#rtStatus").waitFor()
        assert.match(await text(page, "#rtStatus"), pattern)
        assert.equal(await page.locator("#rtStart").count(), 0)
        assert.equal(await page.locator("#rtInput").count(), 0)
        assert.deepEqual(log.writes, [])
      },
    )
  }

  await each(
    "settings unavailable: the settings view says so instead of an empty form",
    () => ({
      state: idle({ settings: undefined, settings_unavailable: "The runtime settings cannot be read safely." }),
    }),
    async ({ nav, page }) => {
      await nav("runtime-settings")
      assert.match(await text(page), /Runtime settings unavailable/)
      assert.equal(await page.locator("#rtProviderForm").count(), 0)
    },
  )

  await each(
    "a running runtime lists its credentials, and an empty list is an empty list",
    () => ({
      state: running({ credentials: [] }),
      transcript: [],
    }),
    async ({ nav, page }) => {
      await nav("runtime-settings")
      assert.match(await text(page), /No stored credentials/)
      assert.equal(await page.locator("#rtCredUnknown").count(), 0)
    },
  )

  await each(
    "activation_required on a send keeps the draft, says nothing was started and shows the backlog",
    () => ({
      state: idle({ configured: true }),
      runtime_chat: (args, log, world) => {
        world.state = idle({ configured: true, queued_messages: 2 })
        return fail("This project has 2 stored messages waiting to be delivered.", {
          reason: "activation_required",
          queued: 2,
        })
      },
    }),
    async ({ page, log }) => {
      await page.locator("#rtInput").fill("first words")
      await page.locator("#rtInput").press("Enter")
      await toast(page, /Nothing was started/)
      await page
        .locator("#rtIdle")
        .filter({ hasText: /2 stored messages/ })
        .waitFor()
      assert.equal(await page.locator("#rtInput").inputValue(), "first words")
      assert.equal(writesOf(log, "runtime_chat"), 1)
      assert.equal(writesOf(log, "runtime_control"), 0)
    },
  )

  await each(
    "a late reply for another project is not shown here, and each project keeps its own draft",
    () => {
      let release
      const held = new Promise((resolve) => (release = resolve))
      const world = {
        state: running(),
        transcript: [],
        held,
        release: () => release(),
        runtime_chat: async () => {
          await held
          return fail("PRIVATE-REFUSAL-OF-A")
        },
      }
      return world
    },
    async ({ page, log, world }) => {
      const original = await page.evaluate(() => app.workspace.current_project)
      await page.locator("#rtInput").fill("draft of A")
      const sending = page.locator("#rtInput").press("Enter")
      while (writesOf(log, "runtime_chat") === 0) await sleep(25)
      // The operator is now looking at another project (what a project switch does to the page).
      await page.evaluate(async () => {
        app.workspace = Object.assign({}, app.workspace, { current_project: "C:\\work\\project-b" })
        ++projectEpoch
        projectResets.forEach((reset) => reset())
        await renderRoute("chat")
      })
      await page.locator("#rtInput").waitFor()
      assert.equal(await page.locator("#rtInput").inputValue(), "", "A's draft is not drawn in B")
      await page.locator("#rtInput").fill("draft of B")
      world.release()
      await sending
      await sleep(300)
      const shown = await page.evaluate(() => document.body.innerText)
      assert.doesNotMatch(shown, /PRIVATE-REFUSAL-OF-A/, "A's refusal text never reached B")
      assert.equal(await page.locator("#rtInput").inputValue(), "draft of B")
      // Back in A, its own draft is still there (kept in memory for A, never shown elsewhere).
      await page.evaluate(async (project) => {
        app.workspace = Object.assign({}, app.workspace, { current_project: project })
        ++projectEpoch
        projectResets.forEach((reset) => reset())
        await renderRoute("chat")
      }, original)
      await page.locator("#rtInput").waitFor()
      assert.equal(await page.locator("#rtInput").inputValue(), "draft of A")
    },
  )

  const switchProject = async (page, project) => {
    const moved = await page.evaluate(async (target) => {
      const before = app.workspace.current_project
      app.workspace = Object.assign({}, app.workspace, { current_project: target })
      ++projectEpoch
      projectResets.forEach((reset) => reset())
      await renderRoute("chat")
      return { before, after: app.workspace.current_project }
    }, project)
    // A switch is only a switch between two distinct absolute projects.
    assert.notEqual(moved.before, moved.after, "the fixture really changed project")
    assert.equal(moved.after, project)
    assert.ok(/^[A-Za-z]:[\\/]/.test(project) || project.startsWith("/"), "an absolute path: " + project)
  }

  await each(
    "drafts: a project's draft returns once, edits and clearing are never overruled, and a sent draft does not come back",
    () => ({ state: running(), transcript: [] }),
    async ({ page, nav }) => {
      const original = await page.evaluate(() => app.workspace.current_project)
      await page.locator("#rtInput").fill("alpha")
      await switchProject(page, "C:\\work\\project-b")
      assert.equal(await page.locator("#rtInput").inputValue(), "", "A's draft is not drawn in B")
      await page.locator("#rtInput").fill("beta")
      await switchProject(page, original)
      assert.equal(await page.locator("#rtInput").inputValue(), "alpha", "A's own draft came back")
      await page.locator("#rtInput").fill("alpha edited")
      await nav("runtime-settings")
      await nav("chat")
      assert.equal(await page.locator("#rtInput").inputValue(), "alpha edited")
      await page.locator("#rtInput").fill("")
      await nav("runtime-settings")
      await nav("chat")
      assert.equal(await page.locator("#rtInput").inputValue(), "")
      await switchProject(page, "C:\\work\\project-b")
      assert.equal(await page.locator("#rtInput").inputValue(), "beta")
    },
  )

  await each(
    "sending: only the sent snapshot is settled, newer text survives, and one send is in flight at a time",
    () => {
      let release
      const held = new Promise((resolve) => (release = resolve))
      return {
        state: running(),
        transcript: [],
        release: () => release(),
        runtime_chat: async () => (await held, ok({ message_id: "m1" })),
      }
    },
    async ({ page, log, world, nav }) => {
      await page.locator("#rtInput").fill("first")
      const sending = page.locator("#rtInput").press("Enter")
      while (writesOf(log, "runtime_chat") === 0) await sleep(25)
      await page.locator("#rtInput").pressSequentially("later")
      await page.locator("#rtInput").press("Enter")
      await sleep(200)
      assert.equal(writesOf(log, "runtime_chat"), 1, "one send in flight")
      world.release()
      await sending
      await sleep(300)
      assert.equal(
        await page.locator("#rtInput").inputValue(),
        "later",
        "the newer text survived and the sent text left",
      )
      await nav("runtime-settings")
      await nav("chat")
      assert.equal(await page.locator("#rtInput").inputValue(), "later")
    },
  )

  await each(
    "provider advice: shown as text on every width, kept through redraws, and only the wide table scrolls",
    () => {
      const providers = [
        SETTINGS.providers[0],
        { ...SETTINGS.providers[0], id: "address", base_url: "http://127.0.0.1:9/" + "long-path/".repeat(8) },
      ]
      const base = { latency_ms: 4, models: ["m-one"], error: null }
      return {
        state: idle({ configured: true, settings: { ...SETTINGS, providers } }),
        runtime_provider: ({ provider_id }) =>
          provider_id === "local"
            ? ok({ ...base, ok: true, advice: "The server does not list <b>m</b>.\u2028Use a listed one." })
            : ok({ ...base, ok: false, models: [], error: "HTTP 404. Try http://127.0.0.1:9/v1 instead." }),
      }
    },
    async ({ page, nav, log }) => {
      const redraw = () => page.evaluate(() => display("runtime-settings"))
      const result = (id) => page.locator("#rt-ptest-result-" + id)
      await nav("runtime-settings")
      await page.locator('[data-rt-ptest="local"]').click()
      await page.locator('[data-rt-ptest="address"]').click()
      await redraw()
      await result("local").filter({ hasText: "does not list <b>m</b>. Use a listed one." }).waitFor()
      assert.match(await result("local").innerText(), /Answered in 4 ms/, "advice does not replace the result")
      assert.equal(await result("local").locator("b").count(), 0, "a model name is text")
      await result("address").filter({ hasText: "Try http://127.0.0.1:9/v1 instead." }).waitFor()
      assert.equal(writesOf(log, "runtime_provider"), 2)
      for (const width of [1200, 768, 360, 320]) {
        await page.setViewportSize({ width, height: 800 })
        const wider = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)
        assert.ok(wider <= 0, "the page is " + wider + " px wider than " + width)
        // Wherever the table is scrolled to, the whole result is in view, and no button label is broken up.
        for (const side of ["left", "right"]) {
          const problems = await page.evaluate((side) => {
            const box = document.querySelector("[data-rt-ptest]").closest(".table-wrap")
            box.scrollLeft = side === "left" ? 0 : box.scrollWidth
            const seen = box.getBoundingClientRect()
            const cut = [...box.querySelectorAll('[id^="rt-ptest-result-"] > p')].filter((line) => {
              const r = line.getBoundingClientRect()
              return r.left < seen.left || r.right > seen.right + 1 || line.scrollWidth > line.clientWidth
            })
            const broken = [...box.querySelectorAll("button")].filter((button) => {
              const label = document.createRange()
              label.selectNodeContents(button)
              return label.getClientRects().length !== 1
            })
            return cut.map((line) => line.innerText).concat(broken.map((button) => button.innerText))
          }, side)
          assert.deepEqual(problems, [], side + " at " + width)
        }
      }
    },
  )

  await each(
    "settings: the context window accepts whole numbers from 1,024 through 10,000,000",
    () => ({ state: idle({ configured: true, settings: { ...SETTINGS, defaults: { context_window: 32768 } } }) }),
    async ({ page, nav, log, world }) => {
      let sent
      world.runtime_settings = (args) => ((sent = args), ok({ settings: SETTINGS, settings_revision: "rev-2" }))
      await nav("runtime-settings")
      const field = page.locator('#rtDefaultsForm input[name="context_window"]')
      const save = page.locator('#rtDefaultsForm button[type="submit"]')
      for (const valid of ["1024", "1025", "10000000"]) {
        await field.fill(valid)
        assert.equal(await field.evaluate((input) => input.checkValidity()), true, valid)
      }
      for (const refused of ["1023", "64000.5", "10000001"]) {
        await field.fill(refused)
        await save.click()
        assert.equal(await field.evaluate((input) => input.checkValidity()), false, refused)
      }
      assert.equal(writesOf(log, "runtime_settings"), 0)
      await field.fill("64000")
      await save.click()
      const end = Date.now() + 5000
      while (!sent && Date.now() < end) await sleep(25)
      assert.equal(sent?.defaults?.context_window, 64000)
    },
  )

  const stored = {
    defaults: {
      context_window: 32768,
      worker_limits: {
        max_tokens: 1500,
        max_cost: null,
        max_tool_calls: 7,
        max_runtime_ms: 90000,
        max_steps_per_turn: 40,
      },
    },
    runtime: {
      max_agents: 8,
      max_concurrent_turns: 4,
      max_deploy_depth: 2,
      max_message_hops: 12,
      max_messages_per_turn: 10,
    },
  }
  await each(
    "settings: stored limits never block their form, and every number field has the range of the settings file",
    () => ({ state: idle({ configured: true, settings: { ...SETTINGS, ...stored } }) }),
    async ({ page, nav, world }) => {
      let sent
      world.runtime_settings = (args) => ((sent = args), ok({ settings: SETTINGS, settings_revision: "rev-2" }))
      await nav("runtime-settings")
      const blocked = await page.evaluate(() =>
        [...document.querySelectorAll("#rtDefaultsForm input, #rtLimitsForm input")]
          .filter((input) => !input.checkValidity())
          .map((input) => input.name),
      )
      assert.deepEqual(blocked, [])
      const field = (name) =>
        page.locator(
          ["#rtDefaultsForm", "#rtLimitsForm", "#rtProviderForm"].map((f) => f + " [name=" + name + "]").join(),
        )
      assert.equal(await field("max_cost").inputValue(), "")
      const ranges = await page.evaluate(() => rtSettingRanges)
      assert.equal(Object.keys(ranges).length, 12)
      for (const [name, [min, max, step]] of Object.entries(ranges)) {
        const was = await field(name).inputValue()
        const takes = []
        for (const value of [min, max, min - 1, max + 1, min + 0.25]) {
          await field(name).fill(String(value))
          takes.push(await field(name).evaluate((input) => input.checkValidity()))
        }
        assert.deepEqual(takes, [true, true, false, false, step === "any"], name)
        await field(name).fill(was)
      }
      await field("max_cost").fill("0.25")
      await page.locator('#rtDefaultsForm button[type="submit"]').click()
      const end = Date.now() + 5000
      while (!sent && Date.now() < end) await sleep(25)
      assert.deepEqual(sent?.defaults, { worker_limits: { max_cost: 0.25 } })
    },
  )

  await each(
    "deploy: waiting work needs an explicit start even when a master is already configured",
    () => ({ state: idle({ queued_messages: 2, templates: [{ id: "developer", name: "Developer", tools: [] }] }) }),
    async ({ page, nav, log, world }) => {
      await nav("runtime-agents")
      assert.equal(await page.locator("#rtDeploy").count(), 0)
      assert.match(await text(page), /2 stored messages/)
      await page.locator("#rtGoChat").click()
      await page.locator("#rtStart").waitFor()
      for (const [patch, expected] of [
        [{ queued_unknown: true }, /count is not known/],
        [{ activation: "owned_elsewhere" }, /Another OpenComms/],
        [{ activation: "unreadable" }, /cannot be read/],
        [{ project_stop: true }, /project is stopped/],
      ]) {
        world.state = idle({ configured: true, ...patch })
        await nav("runtime-agents")
        assert.equal(await page.locator("#rtDeploy").count(), 0)
        await page.keyboard.press("Control+k")
        await page.locator("#commandSearch").fill("Runtime: deploy agent")
        await page.keyboard.press("Enter")
        await page.locator("#toastRoot .toast").filter({ hasText: expected }).first().waitFor()
        assert.equal(await page.locator("#rtTpl").count(), 0)
        await nav("chat")
      }
      assert.deepEqual(log.writes, [])
    },
  )
  await each(
    "deploy: use the same limits in minutes and preserve a sub-minute choice at review",
    () => ({
      state: running({
        templates: [
          {
            id: "developer",
            name: "Developer",
            tools: ["read_file"],
            role: "Developer",
            instructions: "Review",
            permission_profile: "standard",
          },
        ],
      }),
    }),
    async ({ page, nav, log }) => {
      await nav("runtime-agents")
      await page.locator("#rtDeploy").click()
      const field = (name) => page.locator("#modalForm [name=" + name + "]")
      await field("name").fill("minute-check")
      for (const [minutes, accepted] of [
        [0, false],
        [0.01, false],
        [1 / 60, true],
        [43200, true],
        [43201, false],
      ]) {
        await field("max_runtime_min").fill(String(minutes))
        assert.equal(
          await field("max_runtime_min").evaluate((input) => input.checkValidity()),
          accepted,
          String(minutes),
        )
      }
      for (const [key, value] of Object.entries({
        max_tokens: "1500",
        max_cost: "0.25",
        max_tool_calls: "7",
        max_runtime_min: "0.5",
      })) {
        await field(key).fill(value)
      }
      await page.locator("#modalForm [type=submit]").click()
      const payload = JSON.parse(await page.locator(".review-box").innerText())
      assert.deepEqual(payload.limits, { max_tokens: 1500, max_cost: 0.25, max_tool_calls: 7, max_runtime_ms: 30000 })
      assert.equal(writesOf(log, "runtime_agent"), 0)
    },
  )
  await each(
    "deploy: an incomplete template cannot open a deployment form",
    () => ({ state: running({ templates: [{ id: "developer" }] }) }),
    async ({ page, nav, log }) => {
      await nav("runtime-agents")
      await page.locator("#rtDeploy").click()
      await page.getByText(/did not return complete template settings/).waitFor()
      assert.equal(await page.locator("#modalForm").count(), 0)
      assert.equal(writesOf(log, "runtime_agent"), 0)
    },
  )
  await each(
    "desktop collects one delayed provider answer without repeating the provider request",
    () => {
      const token = crypto.randomUUID()
      let polls = 0
      let epoch
      return {
        state: idle({ configured: true }),
        runtime_provider: (args, _, world) => {
          if (args.action === "test") {
            epoch = args.__workspace_epoch
            if (world.native) return ok({ provider_check_pending: token })
          } else {
            assert.equal(args.action, "check_result")
            assert.equal(args.check_id, token)
            assert.equal(args.__workspace_epoch, epoch)
            assert.equal(args.provider_id, undefined)
            if (++polls === 1) return ok({ provider_check_pending: token })
          }
          return ok({ ok: true, latency_ms: 314, models: ["model-list"], error: null })
        },
      }
    },
    async ({ page, nav, world, log }, native) => {
      world.native = native
      await nav("runtime-settings")
      await page.locator('[data-rt-ptest="local"]').click()
      if (native) {
        await page.locator("#rt-ptest-result-local").filter({ hasText: "Checking" }).waitFor({ timeout: 2000 })
        assert.equal(await page.locator('[data-rt-ptest="local"]').isDisabled(), true)
      }
      await page.locator("#rt-ptest-result-local").filter({ hasText: "Answered in 314 ms" }).waitFor({ timeout: 4000 })
      const checks = log.writes.filter((w) => w.startsWith("runtime_provider:"))
      assert.deepEqual(
        checks,
        native
          ? ["runtime_provider:test", "runtime_provider:check_result", "runtime_provider:check_result"]
          : ["runtime_provider:test"],
      )
    },
  )

  // ---- a provider check keeps its answer through the view's own background redraws ----
  const redraw = (page) => page.evaluate(() => display("runtime-settings"))
  const checking = (answer) => () => {
    let release
    const held = new Promise((resolve) => (release = resolve))
    return {
      state: idle({ configured: true }),
      release: () => release(),
      runtime_provider: async () => (await held, answer),
    }
  }
  for (const [label, answer, pattern] of [
    [
      "answered",
      ok({ ok: true, latency_ms: 12, models: ["m-one", "m-two"], error: null }, "The provider answered."),
      /Answered in 12 ms/,
    ],
    [
      "refused",
      ok({ ok: false, latency_ms: 3, models: [], error: "The provider said no." }, "The provider check failed."),
      /The provider said no/,
    ],
  ]) {
    await each(
      "provider check (" + label + "): a pending and a finished result survive redraws; edits are kept",
      checking(answer),
      async ({ page, nav, world, log }) => {
        await nav("runtime-settings")
        await page.locator('#rtProviderForm input[name="id"]').fill("typed-but-unsaved")
        await page.locator('[data-rt-ptest="local"]').click()
        await page
          .locator("#rt-ptest-result-local")
          .filter({ hasText: /Checking/ })
          .waitFor()
        // The view redraws itself in the background while the answer is still on its way.
        await redraw(page)
        await page
          .locator("#rt-ptest-result-local")
          .filter({ hasText: /Checking/ })
          .waitFor()
        assert.equal(
          await page.locator('[data-rt-ptest="local"]').isDisabled(),
          true,
          "no second check while one is pending",
        )
        assert.equal(
          await page.locator('#rtProviderForm input[name="id"]').inputValue(),
          "typed-but-unsaved",
          "unsaved edits survive",
        )
        assert.equal(writesOf(log, "runtime_provider"), 1)
        world.release()
        await page.locator("#rt-ptest-result-local").filter({ hasText: pattern }).waitFor()
        // And again after it has settled, through repeated redraws and a view change and back.
        await redraw(page)
        await redraw(page)
        await page.locator("#rt-ptest-result-local").filter({ hasText: pattern }).waitFor()
        await nav("runtime-usage")
        await nav("runtime-settings")
        await page.locator("#rt-ptest-result-local").filter({ hasText: pattern }).waitFor()
        assert.equal(await page.locator('[data-rt-ptest="local"]').isDisabled(), false)
        assert.equal(writesOf(log, "runtime_provider"), 1, "the redraws asked the provider nothing")
        // The provider's target changes: the old answer is not shown for the new one.
        world.state = idle({
          configured: true,
          settings_revision: "rev-2",
          settings: { ...SETTINGS, providers: [{ ...SETTINGS.providers[0], base_url: "http://127.0.0.1:9/v2" }] },
        })
        await redraw(page)
        await page.waitForFunction(() => document.getElementById("rt-ptest-result-local")?.innerText.trim() === "")
      },
    )
  }

  await each(
    "provider check: an answer that arrives after the settings or the project changed is dropped, not shown",
    () => {
      let release
      const held = new Promise((resolve) => (release = resolve))
      return {
        state: idle({ configured: true }),
        release: () => release(),
        runtime_provider: async () => (
          await held,
          ok({ ok: true, latency_ms: 5, models: ["stale-model"], error: null })
        ),
      }
    },
    async ({ page, nav, world }) => {
      await nav("runtime-settings")
      await page.locator('[data-rt-ptest="local"]').click()
      await page
        .locator("#rt-ptest-result-local")
        .filter({ hasText: /Checking/ })
        .waitFor()
      world.state = idle({ configured: true, settings_revision: "rev-3" }) // settings changed elsewhere
      await redraw(page)
      world.release()
      await sleep(400)
      assert.doesNotMatch(await text(page), /stale-model|Answered in/)
    },
  )

  await each(
    "provider check: a project switch while it is pending drops the answer, and nothing of it is drawn in the next project",
    () => {
      let release
      const held = new Promise((resolve) => (release = resolve))
      return {
        state: idle({ configured: true }),
        release: () => release(),
        runtime_provider: async () => (
          await held,
          ok({ ok: true, latency_ms: 5, models: ["other-project-model"], error: null })
        ),
      }
    },
    async ({ page, nav, world }) => {
      await nav("runtime-settings")
      await page.locator('[data-rt-ptest="local"]').click()
      await page
        .locator("#rt-ptest-result-local")
        .filter({ hasText: /Checking/ })
        .waitFor()
      await switchProject(page, "C:\\work\\project-b")
      await nav("runtime-settings")
      world.release()
      await sleep(400)
      assert.doesNotMatch(await text(page), /other-project-model|Answered in|Checking/)
    },
  )

  console.log("the runtime console follows what the runtime reports, on both transports")
} finally {
  await browser?.close()
  rmSync(root, { recursive: true, force: true })
}
