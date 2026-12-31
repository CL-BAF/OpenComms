/** Real Chrome, real local coordinator. Inject only the selected response
 * fault. The native branch substitutes the IPC transport, not the backend. */
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import { rememberWorkspaceProject, loadWorkspacePreferences } from "../dist/gui/workspace.js"
import { startGuiServer } from "../dist/gui/server.js"
import { dispatchBridgeCommand } from "../dist/orchestrator/bridge.js"
const pkg = process.env.OPENCOMMS_PLAYWRIGHT_PATH
const { chromium } = await (pkg ? import(pathToFileURL(pkg).href) : import("playwright"))
const root = mkdtempSync(join(tmpdir(), "opencomms-startup-"))
const secret = "SIMULATED-PRIVATE-DIAGNOSTIC"
mkdirSync(".verification", { recursive: true })
let browser

async function exercise(native) {
  const mode = native ? "native-contract" : "browser"
  const project = join(root, mode + " initial")
  const next = join(root, mode + " selected")
  for (const path of [project, next]) mkdirSync(path)
  process.env.OPENCOMMS_CONFIG_DIR = join(root, "preferences-" + mode)
  const server = await startGuiServer({ projectDir: project, hostname: "127.0.0.1", port: 0 })
  const origin = "http://127.0.0.1:" + server.port
  const errors = []
  let fault = "",
    writes = 0,
    reads = 0,
    picker = null,
    pickCalls = 0
  let page
  // Serve a selection only once. A failed capability read must never
  // cause the console to submit the operator's selection again.
  function intercept(cmd) {
    if (cmd === "workspace_select") writes++
    if (cmd === "workspace_state") reads++
    if (!fault.startsWith(cmd + ":")) return
    const type = fault.split(":")[1]
    fault = ""
    return type
  }
  const bad = (type) =>
    type === "offline"
      ? { ok: false, message: secret }
      : { ok: true, data: { current_project: 4, recent_projects: ["bad"], instance_id: secret } }
  try {
    page = await browser.newPage({ viewport: { width: 680, height: 610 } })
    page.setDefaultTimeout(5000)
    page.on("pageerror", (e) => errors.push(e.message))
    if (native) {
      await page.exposeFunction("__fixture", async (cmd, args) => {
        if (cmd === "pick_project") {
          pickCalls++
          if (picker === "throw") throw Error(secret)
          return picker
        }
        const type = intercept(cmd)
        if (type === "offline") throw new Error(secret)
        if (type && type !== "lost") return bad(type)
        const id = crypto.randomUUID()
        const result = await dispatchBridgeCommand(
          { ...server.bridgeDeps(), getCoreDeps: server.bridgeDeps, write() {}, error() {} },
          { id, cmd, args },
        )
        if (type === "lost") throw new Error(secret)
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
      await page.route(/\/api\/(workspace|capabilities)$/, async (route) => {
        const req = route.request()
        const type = intercept(
          req.url().endsWith("/capabilities")
            ? "capabilities"
            : req.method() === "GET"
              ? "workspace_state"
              : "workspace_select",
        )
        if (!type) return route.continue()
        if (type === "lost") {
          const accepted = await route.fetch()
          assert.equal(accepted.status(), 200)
          await accepted.dispose()
          return route.abort()
        }
        if (type === "expired") return route.fulfill({ status: 401, json: bad("offline") })
        return route.fulfill({ status: type === "offline" ? 503 : 200, json: bad(type) })
      })
    }
    const dialog = page.locator("#accessDialog")
    const projectBtn = page.locator("#projectBtn")
    async function blocked(pattern) {
      await dialog.getByRole("button", { name: "Retry connection" }).waitFor()
      assert.match(await dialog.innerText(), pattern)
      assert.ok(!(await page.locator("body").innerText()).includes(secret))
      assert.equal(await dialog.locator("input").count(), 0)
      assert.equal(await page.locator("#chooseProject").count(), 0)
      assert.equal(await page.evaluate(() => app.connected), false)
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true)
      assert.equal(await dialog.evaluate((e) => e.contains(document.activeElement)), true)
      await page.keyboard.press("Escape")
      assert.ok(await dialog.isVisible())
    }
    async function retry() {
      await dialog.getByRole("button", { name: "Retry connection" }).click()
    }
    for (const stage of [
      "workspace_state:offline",
      "workspace_state:malformed",
      "capabilities:offline",
      "capabilities:malformed",
    ]) {
      await page.goto("about:blank") // A new ticket in just the URL fragment would keep the previous page.
      fault = stage
      await page.goto(native ? origin : origin + "/#ticket=" + server.issueTicket())
      await blocked(stage.startsWith("workspace") ? /workspace/i : /capabilit/i)
      assert.equal(fault, "")
      assert.equal(writes, 0)
      if (stage === "capabilities:offline") {
        await page.setViewportSize({ width: 360, height: 540 })
        await page.screenshot({ path: ".verification/" + mode + "-retry.png" })
        await page.setViewportSize({ width: 1080, height: 720 })
        fault = stage
        await retry()
        await page.waitForFunction(() => !document.querySelector("#accessDialog button")?.disabled)
        await blocked(/capabilit/i)
      }
      await retry()
      await page.waitForFunction(() => document.body.dataset.viewReady === "chat")
      assert.equal(await dialog.count(), 0)
      assert.equal(await page.evaluate(() => app.workspace.current_project), project)
      assert.equal(writes, 0)
    }
    await projectBtn.click()
    const input = page.locator("#projectPathInput")
    await input.waitFor()
    if (native) {
      for (const [result, message] of [
        [null, /no project selected/i],
        ["throw", /enter the project directory/i],
      ]) {
        picker = result
        await page.locator("#browseBtn").click()
        await page.locator(".form-error").filter({ hasText: message }).waitFor()
        assert.ok(!(await page.locator(".form-error").innerText()).includes(secret))
        assert.equal(await input.evaluate((el) => el === document.activeElement), true)
        assert.equal(await page.evaluate(() => app.connected), true)
        assert.equal(writes, 0)
      }
      assert.equal(pickCalls, 2)
    }
    await input.fill(next)
    fault = "capabilities:offline"
    await page.locator("#modalForm [type=submit]").click()
    await blocked(/selected/i)
    assert.equal(writes, 1)
    assert.equal(await page.locator("#modalForm").count(), 0)
    const before = reads
    await retry()
    await page.waitForFunction(() => document.body.dataset.viewReady === "chat")
    assert.ok(reads > before)
    assert.equal(await page.evaluate(() => app.workspace.current_project), next)
    assert.equal(writes, 1)
    assert.equal(await dialog.count(), 0)
    // A committed write with a lost receipt is different from a failed
    // capability read. Require an explicit reload and never replay the POST.
    await projectBtn.click()
    await input.fill(project)
    fault = "workspace_select:lost"
    await page.locator("#modalForm [type=submit]").click()
    await dialog.getByRole("heading", { name: "Project selection unconfirmed" }).waitFor()
    assert.equal(writes, 2)
    assert.ok(!(await dialog.innerText()).includes(secret))
    await dialog.getByRole("button", { name: "Reload workspace" }).click()
    await page.waitForFunction((folder) => window.app?.workspace?.current_project === folder, project)
    await page.waitForFunction(() => document.body.dataset.viewReady === "chat")
    assert.equal(writes, 2)
    if (!native) {
      await page.goto("about:blank")
      fault = "capabilities:expired"
      await page.goto(origin + "/#ticket=" + server.issueTicket())
      await dialog.getByRole("heading", { name: "Unlock this console" }).waitFor()
      assert.equal(await page.evaluate(() => sessionStorage.getItem("opencomms.console")), null)
      await dialog.locator("input").fill(server.token)
      await dialog.getByRole("button", { name: "Unlock" }).click()
      await page.waitForFunction(() => document.body.dataset.viewReady === "chat")
      assert.equal(await dialog.count(), 0)
      assert.equal(writes, 2)
    }
    assert.deepEqual(errors, [])
    console.log(
      mode,
      "recovered four startup faults, a failed retry, confirmed and ambiguous selections, one write apiece",
      native ? "plus picker cancellation and failure" : "plus key expiration",
    )
  } finally {
    await page?.close()
    await server.close()
  }
}
async function exerciseSetup() {
  const saved = join(root, "last project")
  mkdirSync(saved)
  process.env.OPENCOMMS_CONFIG_DIR = join(root, "preferences-setup")
  rememberWorkspaceProject(saved)
  const local = { hostname: "127.0.0.1", port: 0 }
  await assert.rejects(startGuiServer({ ...local, initialView: "chat" }), /Unknown console setup view/)
  for (const [initialView, panel] of [
    ["network", "#networkView"],
    ["runtime-settings", "#rtProviderForm"],
  ]) {
    const server = await startGuiServer({ ...local, initialView })
    let page
    try {
      page = await browser.newPage({ viewport: { width: 1100, height: 720 } })
      page.setDefaultTimeout(8000)
      const errors = []
      page.on("pageerror", (e) => errors.push(e.message))
      const origin = "http://127.0.0.1:" + server.port
      if (initialView === "network") {
        await page.route("**/api/capabilities", (route) => route.abort(), { times: 1 })
        await page.goto(origin + "/#ticket=" + server.issueTicket())
        await page.getByRole("button", { name: "Retry connection" }).click()
      } else {
        await page.goto(origin + "/#network")
        const dialog = page.locator("#accessDialog")
        await dialog.locator("input").fill(server.token)
        await dialog.getByRole("button", { name: "Unlock" }).click()
      }
      for (const reload of [false, true]) {
        if (reload) await page.reload()
        await page.locator('body[data-view-ready="' + initialView + '"] ' + panel).waitFor()
        assert.equal(await page.evaluate(() => app.workspace.current_project), null)
        assert.equal(await page.locator('[data-nav][aria-current="page"]').count(), 1)
        assert.equal(await page.locator('[data-nav][aria-current="page"]').getAttribute("data-nav"), initialView)
        assert.equal(new URL(page.url()).hash, "")
        assert.equal(loadWorkspacePreferences().last_project, saved)
      }
      assert.deepEqual(errors, [])
      console.log(initialView, "opened and reloaded without restoring the last project")
    } finally {
      await page?.close()
      await server.close()
    }
  }
}
try {
  browser = await chromium.launch({ channel: process.env.OPENCOMMS_BROWSER_CHANNEL || "chrome", headless: true })
  for (const native of [false, true]) await exercise(native)
  await exerciseSetup()
} finally {
  await browser?.close()
  rmSync(root, { recursive: true, force: true })
}
