#!/usr/bin/env node
/** Compare real loopback console routes in fresh Chrome contexts. No runtime or host access. */
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync } from "node:fs"
import { cpus, release, totalmem } from "node:os"
import { join, resolve } from "node:path"
import { pathToFileURL } from "node:url"

const [before, after, flag] = process.argv.slice(2)
const smoke = flag === "--smoke"
assert(
  before && after && (!flag || smoke) && process.argv.length <= 5,
  "Usage: node scripts/benchmark-browser.mjs BASELINE_DIST CANDIDATE_DIST [--smoke]",
)
const { chromium } = await (process.env.OPENCOMMS_PLAYWRIGHT_PATH
  ? import(pathToFileURL(process.env.OPENCOMMS_PLAYWRIGHT_PATH).href)
  : import("playwright"))

const scratch = resolve(import.meta.dirname, "../test/output")
mkdirSync(scratch, { recursive: true })
const root = mkdtempSync(join(realpathSync.native(scratch), "oc-ui-"))
const profile = join(root, "profile")
mkdirSync(profile)
const env = {
  ...Object.fromEntries(
    Object.entries(process.env).filter(([key]) =>
      /^(SystemRoot|WINDIR|COMSPEC|PATHEXT|ProgramFiles|ProgramFiles\(x86\))$/i.test(key),
    ),
  ),
  ...Object.fromEntries(
    ["HOME", "USERPROFILE", "LOCALAPPDATA", "APPDATA", "XDG_CONFIG_HOME", "TEMP", "TMP", "TMPDIR", "PATH"].map((k) => [
      k,
      profile,
    ]),
  ),
  OPENCOMMS_NO_SPAWN: "1",
  OPENCOMMS_NO_WIZARD: "1",
}
const channel = "console-bench"
const workers = 4,
  tasks = 32,
  messages = 64
const title = "Case 013",
  phrase = "Observation 004"
const label = (name, i) => name + " " + String(i).padStart(3, "0")

function digest(dir) {
  const hash = createHash("sha256")
  for (const file of readdirSync(dir, { recursive: true })
    .filter((f) => f.endsWith(".js") && !f.endsWith(".bundled.js"))
    .sort())
    hash
      .update(file.replaceAll("\\", "/"))
      .update("\0")
      .update(readFileSync(join(dir, file)))
      .update("\0")
  return hash.digest("hex")
}
async function build(path, version) {
  const dir = realpathSync.native(path)
  const load = (name) => import(pathToFileURL(join(dir, name + ".js")).href)
  assert.equal(JSON.parse(readFileSync(join(dir, "../package.json"), "utf8")).version, version)
  assert.equal((await load("version")).VERSION, version)
  assert.equal((await load("version-constants")).FALLBACK_VERSION, version)
  return {
    dir,
    version,
    hash: digest(dir),
    engine: await load("core/engine"),
    ...(await load("core/store")),
    ...(await load("orchestrator/state")),
    ...(await load("orchestrator/api")),
    ...(await load("gui/server")),
  }
}

function check(result) {
  assert.equal(result.ok, true, result.message)
}
async function seed(app, projectDir) {
  const channels = new app.StateStore(projectDir)
  const store = new app.OrchestratorStore(projectDir, channels)
  const engine = channels.load(),
    state = store.load()
  const scope = { channel, project_id: "gui-local-project", worktree: projectDir }
  check(app.engine.createSessionAsOperator(engine, { ...scope, max_members: workers, rate_limit: 500 }))
  for (let i = 0; i < workers; i++) {
    const id = app.newAgentId(),
      now = Date.now()
    const agent = {
      id,
      host: "opencode",
      runtime: "opencode",
      name: "Worker " + i,
      role: "Engineer " + i,
      role_prompt: "Inspect the fixture.",
      node_id: state.local_node_id,
      worktree: projectDir,
      status: "idle",
      last_heartbeat: now,
      created_at: now,
      // Legacy managed routing uses the native ID directly. The candidate binds a distinct member.
      member_id: app.version === "1.5.0" ? "fixture-" + i : "managed_" + id,
      host_session_id: "fixture-" + i,
      channel_ids: [channel],
      model: null,
      designated: i === 0 ? "lead" : null,
      restart_count: 0,
      spawn_cmd_redacted: "fixture",
    }
    state.agents.push(agent)
    check(
      app.engine.joinChannel(engine, {
        ...scope,
        role: agent.role,
        role_prompt: agent.role_prompt,
        session_id: agent.member_id,
        host_session_id: agent.host_session_id,
        host: agent.host,
        surface: "api",
        delivery_mode: "pull",
        stale_policy: { mode: "none", window_ms: null },
      }),
    )
  }
  for (let i = 0; i < messages; i++)
    check(
      app.engine.sendMessageAsOperator(engine, {
        channel,
        to: state.agents[i % workers].member_id,
        content: label("Observation", i),
      }),
    )
  channels.save(engine)
  store.save(state)
  const api = new app.OrchestratorApi({
    projectDir,
    projectId: () => scope.project_id,
    servePort: () => 0,
    servePassword: () => "",
    serveModel: () => undefined,
    loadOrchestrator: () => store.load(),
    saveOrchestrator: (s) => store.save(s),
    withLock: (fn) => store.withLock(fn),
    loadChannelEngineState: () => channels.load(),
    saveChannelEngineState: (s) => channels.save(s),
    engineSend: (s, { channel, content, to, message_type }) =>
      app.engine.sendMessageAsOperator(s, { channel, content, to, type: message_type }),
    createRuntime: () => assert.fail("Unexpected runtime request"),
    feed: { emit() {} },
  })
  for (let i = 0; i < tasks; i++)
    check(
      await api.assignTask({
        agent_id: state.agents[i % workers].id,
        request_id: "case_" + i,
        task: {
          title: label("Case", i),
          body: "Inspect the assigned fixture.",
          channel,
          acceptance_criteria: ["Record the result."],
        },
      }),
    )
  assert.equal(store.load().tasks.length, tasks)
  assert.equal(Object.keys(channels.load().messages).length, messages + tasks)
}

// Run inside Chrome to include the application's event handler and exclude driver actionability waits.
function watch({ selector, count, expected, navigation = false }) {
  window.benchResult = null
  function begin() {
    const start = navigation ? 0 : performance.now()
    window.benchResult = new Promise((resolve, reject) => {
      const matches = () => {
        const elements = document.querySelectorAll(selector)
        return (
          elements.length === count &&
          [...elements].some((el) => el.textContent.includes(expected) && el.getClientRects().length)
        )
      }
      let checking = false
      const observer = new MutationObserver(() => {
        if (checking || !matches()) return
        checking = true
        const domMs = performance.now() - start
        requestAnimationFrame(() =>
          requestAnimationFrame(() => {
            if (!matches()) {
              checking = false
              return
            }
            observer.disconnect()
            clearTimeout(timeout)
            resolve({ domMs, framesMs: performance.now() - start })
          }),
        )
      })
      const timeout = setTimeout(() => {
        observer.disconnect()
        reject(new Error("Missing populated view for " + selector))
      }, 6000)
      observer.observe(document, { childList: true, subtree: true, characterData: true })
    })
  }
  if (navigation) begin()
  else document.addEventListener("click", begin, { capture: true, once: true })
}

async function visible(page, selector, count, expected, click) {
  if (click) {
    await page.evaluate(watch, { selector, count, expected })
    await page.locator(click).click()
  }
  const result = await page.evaluate(() => window.benchResult)
  assert.ok(result && result.framesMs >= result.domMs, "Missing UI measurement")
  return result
}

async function trial(browser, app, pair) {
  const projectDir = mkdtempSync(join(root, "project-"))
  process.env.OPENCOMMS_CONFIG_DIR = join(root, "config-" + pair + "-" + app.version)
  await seed(app, projectDir)
  const start = performance.now()
  const server = await app.startGuiServer({ projectDir, hostname: "127.0.0.1", port: 0 })
  const result = { pair, version: app.version, serverMs: performance.now() - start }
  const origin = "http://127.0.0.1:" + server.port
  const errors = []
  let context
  try {
    context = await browser.newContext({ viewport: { width: 1440, height: 900 }, serviceWorkers: "block" })
    await context.route("**/*", (route) => {
      const url = new URL(route.request().url())
      if (url.origin === origin) return route.continue()
      errors.push("Off-origin request")
      return route.abort()
    })
    const page = await context.newPage()
    page.setDefaultTimeout(6500)
    let workspaceReads = 0
    page.on("request", (request) => {
      if (new URL(request.url()).pathname === "/api/workspace") workspaceReads++
    })
    page.on("pageerror", () => errors.push("Page error"))
    page.on("response", (response) => {
      if (response.status() >= 400) errors.push(response.status() + " " + new URL(response.url()).pathname)
    })
    const candidate = app.version === "2.1.0"
    const url = candidate ? origin + "/#ticket=" + server.issueTicket() : origin
    await page.addInitScript(watch, { selector: "#teamStrip", count: 1, expected: "Worker 0", navigation: true })
    await page.goto(url, { waitUntil: "domcontentloaded" }).catch(() => assert.fail("Local console navigation failed"))
    // v2.1.0 boots into the runtime chat; measure the overview render after an
    // explicit navigation so both builds are timed the same way.
    result.overview = await visible(page, "#teamStrip", 1, "Worker 0", '[data-nav="overview"]')
    result.startupWorkspaceReads = workspaceReads
    const open = '[data-open="' + channel + '"]'
    result.channels = await visible(page, open, 1, channel, '[data-nav="sessions"]')
    result.roster = await visible(page, "#agentList", 1, "Engineer 3", open)
    if (candidate) {
      await page
        .locator("#historyCount")
        .filter({ hasText: String(messages + tasks) })
        .waitFor()
      await page.locator("#messageQuery").fill(phrase)
      result.messageSearch = await visible(page, "#historyRows", 1, phrase, "#messageSearch button")
      assert.equal(await page.locator("#historyCount").innerText(), "1")
    }
    result.tasks = await visible(page, "[data-task]", tasks, title, '[data-nav="tasks"]')
    await page.locator('#taskSearch input[name="query"]').fill(title)
    result.taskSearch = await visible(page, "[data-task]", 1, title, "#taskSearch button")
    result.taskDetail = await visible(page, "#view h2", 1, title, "[data-task-detail]")
    assert.equal(await page.locator("#taskBack").count(), 1)
    result.returnOverview = await visible(page, "#teamStrip", 1, "Worker 0", '[data-nav="overview"]')
    // Read timing fields only. Keep request URLs, tickets, headers and keys out of the report.
    result.navigation = await page.evaluate((until) => {
      const doc = performance.getEntriesByType("navigation")[0]
      const assets = performance.getEntriesByType("resource").filter((r) => r.startTime < until)
      const requests = (path) =>
        assets
          .filter((r) => new URL(r.name).pathname === path)
          .map((r) => ({ startMs: r.startTime, durationMs: r.duration }))
      return {
        bytes: doc.decodedBodySize,
        responseEndMs: doc.responseEnd,
        loadedMs: doc.domContentLoadedEventEnd,
        unlock: requests("/api/unlock"),
        workspace: requests("/api/workspace"),
      }
    }, result.overview.domMs)
    assert.deepEqual(errors, [])
    return result
  } finally {
    try {
      await context?.close()
    } finally {
      await server.close()
    }
  }
}

async function benchmark() {
  // Playwright resolves installed Chrome and owns a new temporary browser profile.
  const browserEnv = Object.fromEntries(
    Object.entries(process.env).filter(([key]) =>
      /^(SystemRoot|WINDIR|COMSPEC|PATHEXT|ProgramFiles|ProgramFiles\(x86\)|TEMP|TMP|TMPDIR|HOME|LOCALAPPDATA|APPDATA|USERPROFILE)$/i.test(
        key,
      ),
    ),
  )
  const browser = await chromium.launch({
    channel: "chrome",
    headless: true,
    env: { ...browserEnv, PATH: profile },
    args: ["--disable-background-networking", "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1"],
  })
  try {
    process.env = env
    const builds = [await build(before, "1.5.0"), await build(after, "2.1.0")]
    const results = []
    for (let pair = smoke ? 1 : 0; pair <= (smoke ? 1 : 4); pair++) {
      for (const app of pair % 2 ? builds : builds.toReversed()) {
        console.error("Pair " + pair + ", " + app.version)
        const row = await trial(browser, app, pair)
        if (pair) results.push(row)
      }
    }
    for (const app of builds) assert.equal(digest(app.dir), app.hash, "Build changed during measurement")
    console.log(
      JSON.stringify(
        {
          schema: 1,
          smoke,
          builds: builds.map(({ version, hash }) => ({ version, hash })),
          runtime: process.version,
          browser: browser.version(),
          cpu: cpus()[0].model.trim(),
          os: [process.platform, process.arch, release()].join(" "),
          logicalCpus: cpus().length,
          ramGiB: Math.round(totalmem() / 2 ** 30),
          workers,
          tasks,
          messages,
          results,
        },
        null,
        2,
      ),
    )
  } finally {
    await browser.close()
  }
}
try {
  await benchmark()
} finally {
  rmSync(root, { recursive: true, force: true, maxRetries: 5 })
}
