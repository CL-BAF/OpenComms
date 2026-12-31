/** Real Chrome and a real console with no project: the runtime settings page works for the user who opened it, on both
 * transports, and nothing else does. A local stand-in answers as the provider. Native mode emulates the Tauri transport,
 * not a packaged WebView. */
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { afterSettingsSave, overlappingSettingsEdit, retrySettingsRead } from "./check-projectless-recovery.mjs"
const dist = resolve(process.argv[2] || join(import.meta.dirname, "../dist"))
const load = (name) => import(pathToFileURL(join(dist, name + ".js")).href)
const { startGuiServer } = await load("gui/server")
const { dispatchBridgeCommand } = await load("orchestrator/bridge")
const { readSettings, saveSettings, settingsFile } = await load("runtime/settings")
const pkg = process.env.OPENCOMMS_PLAYWRIGHT_PATH
const { chromium } = await (pkg ? import(pathToFileURL(pkg).href) : import("playwright"))
const root = mkdtempSync(join(tmpdir(), "opencomms-projectless-"))
const KEY = "OPENCOMMS_TEST_PROJECTLESS_KEY"
const secret = "kept-private-7be1c0d4"
process.env[KEY] = secret

let asked = 0
let verified = 0
const provider = createServer((request, response) => {
  asked++
  if (request.headers.authorization === "Bearer " + secret) verified++
  response.setHeader("content-type", "application/json").end(JSON.stringify({ data: [{ id: "tiny-" + secret }] }))
}).listen(0, "127.0.0.1")
await new Promise((resolve) => provider.once("listening", resolve))
const base_url = "http://127.0.0.1:" + provider.address().port + "/v1"

async function walkthrough(browser, native) {
  const base = join(root, native ? "native-contract" : "browser")
  const [project, storage] = ["project", "storage"].map((name) => join(base, name))
  for (const dir of [project, storage]) mkdirSync(dir, { recursive: true })
  process.env.OPENCOMMS_CONFIG_DIR = join(base, "config")
  asked = 0
  verified = 0
  const server = await startGuiServer({
    hostname: "127.0.0.1",
    port: 0,
    ...(native ? { bridgeStorageDir: storage } : {}),
  })
  const origin = "http://127.0.0.1:" + server.port
  const page = await browser.newPage({ viewport: { width: 1200, height: 800 } })
  page.setDefaultTimeout(10000)
  const errors = []
  const commands = []
  page.on("pageerror", (error) => errors.push(error.message))
  page.on("request", (request) => {
    const url = new URL(request.url())
    if (url.pathname.startsWith("/api/runtime")) commands.push(request.method() + " " + url.pathname)
  })
  if (native) {
    await page.exposeFunction("__fixture", async (cmd, args) => {
      if (cmd.startsWith("runtime_")) commands.push(cmd)
      const id = crypto.randomUUID()
      const deps = { ...server.bridgeDeps(), getCoreDeps: server.bridgeDeps, write() {}, error() {} }
      return { ...(await dispatchBridgeCommand(deps, { id, cmd, args })), id, request_id: id, operation: cmd }
    })
    await page.addInitScript(() => {
      window.__TAURI__ = {
        core: {
          invoke: (cmd, payload) =>
            window.__fixture(cmd === "orchestrator_invoke" ? payload.cmd : cmd, payload?.args || {}),
        },
      }
    })
  }
  const text = (selector = "#view") => page.locator(selector).innerText()
  const open = (route) => page.locator('[data-nav="' + route + '"]').click()
  const settings = async () => {
    await open("runtime-settings")
    await page.locator("#rtProviderForm").waitFor()
  }
  const toast = (pattern) => page.locator("#toastRoot .toast").filter({ hasText: pattern }).first().waitFor()
  const save = async (form, values) => {
    for (const [name, value] of Object.entries(values)) {
      const field = page.locator("#" + form + ' [name="' + name + '"]')
      if ((await field.evaluate((el) => el.tagName)) === "SELECT") await field.selectOption(value)
      else await field.fill(value)
    }
    // A file write can be visible before this tab receives its receipt.
    // The next sequential edit must start on the newly loaded revision.
    const trigger = await page.locator("#" + form).elementHandle()
    try {
      await page.locator("#" + form + ' button[type="submit"]').click()
      await trigger.waitForElementState("hidden")
      await page.locator("#" + form).waitFor()
    } finally {
      await trigger.dispose()
    }
  }
  const stored = async (check, label) => {
    for (let i = 0; i < 50; i++) {
      if (check(readSettings().settings)) return
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
    assert.fail(label + " was not saved")
  }
  try {
    await page.goto(native ? origin : origin + "/#ticket=" + server.issueTicket())
    await page.locator("#chooseProject").waitFor()
    // Refreshes are asked for below, so that none replaces the page between two steps.
    await page.evaluate(() => {
      prefs.refresh = 0
      consoleLink.configureRefresh()
    })
    // Only this page of the runtime opens. The others still ask for a project, and read nothing.
    for (const route of ["chat", "runtime-agents", "runtime-permissions", "runtime-usage"]) {
      await open(route)
      await page.locator("#chooseProject").waitFor()
      assert.equal(
        await page.locator("#view button").first().getAttribute("id"),
        route === "chat" ? "openNetwork" : "chooseProject",
      )
    }
    assert.deepEqual(commands, [])

    await page.setViewportSize({ width: 320, height: 700 })
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), "first run fits 320 px")
    await page.locator("#openRuntimeSettings").click()
    await page.locator("#rtProviderForm").waitFor()
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), "settings fit 320 px")
    await page.setViewportSize({ width: 1200, height: 800 })
    assert.match(await text("#rtSettingsScope"), /Saved for your user account.*every project.*No project is selected/s)
    assert.match(await text(), /No providers configured/)
    assert.equal(await page.locator("#emergencyBtn").isVisible(), false)

    // Add a provider, read its key from the environment, and test it once.
    await save("rtProviderForm", {
      id: "local",
      base_url,
      default_model: "small",
      credential_source: "env",
      credential: KEY,
    })
    await page.locator('[data-rt-ptest="local"]').waitFor()
    const current = readSettings().settings
    assert.deepEqual(current.providers[0].credential, { source: "env", name: KEY })
    assert.ok(!readFileSync(settingsFile(), "utf8").includes(secret), "the settings store only the reference")
    await page.locator("#rtSetRefresh").click()
    await page
      .locator("#view")
      .filter({ hasText: "Environment · " + KEY })
      .waitFor()
    assert.equal(asked, 0, "opening, saving and refreshing ask the provider nothing")
    await page.locator('[data-rt-ptest="local"]').click()
    await page
      .locator("#rt-ptest-result-local")
      .filter({ hasText: /Answered in \d+ ms · 1 models/ })
      .waitFor()
    assert.equal(asked, 1)
    assert.equal(verified, 1, "the explicit test used the configured variable")
    assert.match(await text("#rt-ptest-result-local"), /tiny-/)
    assert.ok(!(await page.content()).includes(secret), "the key is never shown")

    await save("rtMasterForm", { provider: "local", model: "small" })
    await stored((s) => s.master.provider === "local" && s.master.model === "small", "The master model")
    await save("rtLimitsForm", { max_agents: "5" })
    await stored((s) => s.runtime.max_agents === 5, "The runtime limit")

    await overlappingSettingsEdit(page, readSettings)
    assert.equal(asked, 1, "saving and comparing never tests a provider")

    // Windows only: there the store is a file in this disposable profile. Elsewhere it is the user's own keyring.
    if (process.platform === "win32") {
      const typed = "typed-private-2f6a90be"
      await save("rtCredForm", { name: "projectless", secret: typed })
      await toast(/Credential saved/)
      await page.waitForFunction(() => document.querySelector('#rtCredForm [name="secret"]')?.value === "")
      assert.ok(!(await page.content()).includes(typed), "a saved secret is not shown")
      assert.ok(!readFileSync(settingsFile(), "utf8").includes(typed))
    }

    // A change made elsewhere meanwhile is compared, never overwritten.
    await page.locator('#rtMasterForm [name="model"]').fill("mine")
    const other = readSettings().settings
    other.master.model = "theirs"
    saveSettings(other)
    await page.locator('#rtMasterForm button[type="submit"]').click()
    await page.locator("#modalForm").filter({ hasText: "Settings changed" }).waitFor()
    assert.equal(readSettings().settings.master.model, "theirs")
    await page.locator("#modalCancel").click()
    await page.locator("#modalForm").waitFor({ state: "detached" })

    // The page fits a narrow window without a project too.
    await page.setViewportSize({ width: 360, height: 800 })
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), "fits 360 px")
    await page.setViewportSize({ width: 1200, height: 800 })

    // A damaged file is reported, left alone, and the page recovers once it is repaired.
    const good = readFileSync(settingsFile(), "utf8")
    await page.locator('#rtProviderForm [name="id"]').fill("discard-this")
    writeFileSync(settingsFile(), "{ damaged")
    await page.locator("#rtSetRefresh").click()
    await page.locator("#rtSettingsRetry").waitFor()
    assert.match(await text(), /cannot be read safely.*runtime-settings\.json/s)
    assert.equal(await page.locator("#rtProviderForm").count(), 0)
    assert.equal(readFileSync(settingsFile(), "utf8"), "{ damaged")
    await page.evaluate(() => refreshCurrent(true))
    await page.locator("#rtSettingsRetry").waitFor()
    assert.doesNotMatch(await text("#toastRoot"), /JSON/, "a refresh does not repeat the problem as a message")
    writeFileSync(settingsFile(), good)
    await page.locator("#rtSettingsRetry").click()
    await page.locator('[data-rt-ptest="local"]').waitFor()
    assert.equal(await page.locator('#rtProviderForm [name="id"]').inputValue(), "")
    // An unavailable file during a background redraw must not lose a non-secret draft or
    // change its base revision. A repaired file may hold a different operator's changes.
    const master = page.locator('#rtMasterForm [name="model"]')
    const password = page.locator('#rtCredForm [name="secret"]')
    await master.fill("draft-during-repair")
    await password.fill("do-not-recover-credential")
    await page.locator("#rtSettingsScope").click()
    writeFileSync(settingsFile(), "{ unavailable")
    for (let i = 0; i < 2; i++) {
      await page.evaluate(() => refreshCurrent(true))
      await page.locator("#rtSettingsRetry").waitFor()
      assert.equal(await page.locator("#rtMasterForm").count(), 0)
      assert.doesNotMatch(await page.content(), /draft-during-repair|do-not-recover-credential/)
    }
    await retrySettingsRead(page)
    writeFileSync(settingsFile(), good)
    const repaired = readSettings().settings
    repaired.master.model = "repaired"
    saveSettings(repaired)
    await page.keyboard.press("Enter")
    await master.waitFor()
    assert.equal(await page.evaluate(() => document.activeElement.id), "rtSetRefresh")
    assert.equal(await password.inputValue(), "")
    assert.equal(await master.inputValue(), "draft-during-repair")
    await page.locator('#rtMasterForm button[type="submit"]').click()
    await page.locator("#modalForm").filter({ hasText: "Settings changed" }).waitFor()
    assert.equal(readSettings().settings.master.model, "repaired")
    await page.locator("#modalCancel").click()
    await page.locator("#modalForm").waitFor({ state: "detached" })

    // Choosing a project keeps the same settings and drops what was typed before it.
    await page.locator('#rtProviderForm [name="id"]').fill("typed-before")
    writeFileSync(settingsFile(), "{ unavailable during a project switch")
    await page.evaluate(() => refreshCurrent(true))
    await page.locator("#rtSettingsRetry").waitFor()
    assert.match(await text(), /Unsaved edits/)
    writeFileSync(settingsFile(), JSON.stringify(repaired))
    assert.deepEqual(
      [project, storage].map((dir) => readdirSync(dir)),
      [[], []],
      "no project file was made",
    )
    const own = native
      ? ["runtime_state", "runtime_settings", "runtime_provider", "runtime_credential"]
      : ["GET /api/runtime", ...["settings", "providers", "credentials"].map((name) => "POST /api/runtime/" + name)]
    assert.ok(commands.length > 5)
    assert.deepEqual(
      commands.filter((command) => !own.includes(command)),
      [],
      "only the user's own settings were asked for",
    )
    await page.locator("#projectBtn").click()
    await page.locator('#modalForm [name="path"]').fill(project)
    await page.locator('#modalForm [type="submit"]').click()
    await page.locator("#modalForm").waitFor({ state: "detached" })
    await settings()
    assert.doesNotMatch(await text("#rtSettingsScope"), /No project is selected/)
    assert.equal(await page.locator('#rtMasterForm [name="model"]').inputValue(), "repaired")
    assert.equal(await page.locator('#rtProviderForm [name="id"]').inputValue(), "")
    assert.equal(asked, 1)
    await afterSettingsSave(page, settingsFile, saveSettings)
    // One failed read after a comparison: the notice never says that something was saved, because often nothing was.
    const model = page.locator('#rtMasterForm [name="model"]')
    const dialog = page.locator("#modalForm")
    const failRead = (skip) =>
      page.evaluate((skip) => {
        const request = api
        api = async (path, options) => {
          if (path !== "/api/runtime" || options?.method === "POST" || skip-- > 0) return request(path, options)
          api = request
          return { ok: false, code: "temporarily_unavailable", message: "Service temporarily unavailable." }
        }
      }, skip)
    for (const outcome of ["stored", "same", "mine"]) {
      const old = await model.elementHandle()
      await page.locator("#rtSetRefresh").click()
      await old.waitForElementState("hidden")
      const mine = "mine-" + outcome
      await model.fill(mine)
      const other = readSettings().settings
      other.master.model = outcome === "same" ? mine : "theirs-" + outcome
      saveSettings(other)
      const before = readFileSync(settingsFile(), "utf8")
      if (outcome === "same") await failRead(1) // the comparison reads first
      await page.locator('#rtMasterForm button[type="submit"]').click()
      if (outcome !== "same") {
        await dialog.filter({ hasText: "Settings changed" }).waitFor()
        await dialog.locator('select[name="pick_model"]').selectOption(outcome === "mine" ? "mine" : "stored")
        await failRead(0)
        await dialog.locator('[type="submit"]').click()
      }
      await page.locator("#rtSettingsRetry").waitFor()
      const shown = await page.locator("#view").innerText()
      assert.match(shown, /The latest settings could not be read\. Refresh before making another change\./)
      assert.doesNotMatch(shown, /saved/)
      if (outcome === "mine") assert.equal(readSettings().settings.master.model, mine)
      else assert.equal(readFileSync(settingsFile(), "utf8"), before, "nothing was written")
      await page.locator("#rtSettingsRetry").click()
      await model.waitFor()
      assert.equal(await model.inputValue(), readSettings().settings.master.model)
    }
    assert.equal(asked, 1)
    assert.deepEqual(errors, [])
  } catch (error) {
    console.error(
      await text("body").catch(() => "no page"),
      await page
        .locator("#toastRoot")
        .innerText()
        .catch(() => ""),
    )
    throw error
  } finally {
    await page.close()
    await server.close()
  }
  console.log("ok runtime settings without a project, " + (native ? "desktop contract" : "browser"))
}

let browser
try {
  browser = await chromium.launch({ channel: process.env.OPENCOMMS_BROWSER_CHANNEL || "chrome", headless: true })
  for (const native of [false, true]) await walkthrough(browser, native)
} finally {
  await browser?.close()
  provider.closeAllConnections()
  provider.close()
  rmSync(root, { recursive: true, force: true, maxRetries: 4 })
}
