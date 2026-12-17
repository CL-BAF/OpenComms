#!/usr/bin/env node
/** Shared with the Windows installer test. The CLI mode checks just the UI
 * against a disposable coordinator, without a driver, installer or provider. */
import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs"
import { basename, dirname, join, resolve } from "node:path"
import { pathToFileURL } from "node:url"

// The predicates run in either WebDriver or Chromium, so pass inputs as data.
export function releaseChecks({ click, fill, wait }) {
  return {
    ready: () =>
      wait(
        () =>
          !!window.__TAURI__?.core?.invoke &&
          typeof renderRoute === "function" &&
          !!document.querySelector("#projectBtn"),
        null,
        "offline console boot",
      ),
    async select(project) {
      await click("#projectBtn")
      await fill("#projectPathInput", project)
      await click('#modalForm button[type="submit"]')
      await wait(
        ({ path, name }) => {
          const button = document.querySelector("#projectBtn")
          return (
            !document.querySelector("#modalForm") &&
            button?.title === path &&
            button.getAttribute("aria-label") === "Choose project. " + path &&
            document.querySelector("#projectPath")?.textContent === name
          )
        },
        { path: project, name: basename(project) },
        "project selected through GUI",
      )
    },
    async createChannel() {
      await click('[data-nav="sessions"]')
      await click("#newBtnInline")
      await fill("#sessionName", "native-release-smoke")
      await click('#modalForm button[type="submit"]')
      await wait(
        () => {
          const card = document.querySelector('[data-open="native-release-smoke"]')
          return !!card?.getClientRects().length && !document.querySelector("#modalForm")
        },
        null,
        "created session card",
      )
    },
    async diagnostics(version) {
      await click('[data-nav="settings"]')
      await click('[data-tab="diagnostics"]')
      await wait(
        (version) =>
          Array.from(document.querySelectorAll(".health-data > div")).some(
            (row) =>
              row.getClientRects().length > 0 &&
              row.querySelector("dt")?.textContent === "OpenComms version" &&
              row.querySelector("dd")?.textContent === version,
          ),
        version,
        "current GUI Diagnostics version",
      )
    },
  }
}

async function checkSelectors() {
  const root = resolve(import.meta.dirname, "..")
  const dist = resolve(process.argv[2] || join(root, "dist"))
  const version = JSON.parse(readFileSync(join(root, "package.json"), "utf8")).version
  const load = (name) => import(pathToFileURL(join(dist, name + ".js")).href)
  const scratch = join(root, "test", "output")
  mkdirSync(scratch, { recursive: true })
  const base = realpathSync.native(scratch)
  assert.equal(base, scratch, "Use an unlinked test/output directory.")
  const run = mkdtempSync(join(base, "ns-"))
  const project = join(run, "Project with spaces")
  const profile = join(run, "p")
  const storage = join(run, "Bootstrap")
  let server, browser
  try {
    for (const dir of [project, profile, storage]) mkdirSync(dir)
    const channel = process.env.OPENCOMMS_BROWSER_CHANNEL || "chrome"
    const env = Object.fromEntries(
      Object.entries(process.env).filter(([key]) =>
        /^(SystemRoot|WINDIR|COMSPEC|PATHEXT|ProgramFiles|ProgramFiles\(x86\)|ProgramW6432|HOME|LOCALAPPDATA|APPDATA|USERPROFILE)$/i.test(
          key,
        ),
      ),
    )
    const isolated = {
      ...env,
      PATH: profile,
      TMP: profile,
      TEMP: profile,
      TMPDIR: profile,
      USERPROFILE: profile,
      LOCALAPPDATA: profile,
      APPDATA: profile,
      HOME: profile,
      XDG_CONFIG_HOME: profile,
      OPENCOMMS_CONFIG_DIR: join(profile, "settings"),
      OPENCOMMS_NO_SPAWN: "1",
      OPENCOMMS_NO_WIZARD: "1",
    }
    // Resolve the locally installed browser using the test runner's normal
    // installation paths. Its child process and temporary user data stay here.
    Object.assign(process.env, { TMP: profile, TEMP: profile, TMPDIR: profile })
    const { chromium } = await import("playwright")
    browser = await chromium.launch({
      channel,
      headless: true,
      env: { ...env, PATH: profile, TMP: profile, TEMP: profile, TMPDIR: profile },
    })
    process.env = isolated
    const { startGuiServer } = await load("gui/server")
    const { dispatchBridgeCommand } = await load("orchestrator/bridge")
    const { GUI_HTML } = await load("gui/ui")
    server = await startGuiServer({ hostname: "127.0.0.1", port: 0, listen: false, bridgeStorageDir: storage })
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, serviceWorkers: "block" })
    page.setDefaultTimeout(8000)
    const errors = []
    page.on("pageerror", (error) => errors.push(error.message))
    const url = "https://console.invalid/"
    await page.route("**/*", (route) =>
      route.request().url() === url && route.request().isNavigationRequest()
        ? route.fulfill({ status: 200, contentType: "text/html", body: GUI_HTML })
        : route.abort(),
    )
    await page.exposeFunction("__testInvoke", async (cmd, args) => {
      if (cmd === "workspace_select") assert.equal(args.path, project)
      const id = crypto.randomUUID()
      const reply = await dispatchBridgeCommand(server.bridgeDeps(), { id, cmd, args })
      return { ...reply, id, request_id: id, operation: cmd }
    })
    await page.addInitScript(() => {
      window.__TAURI__ = {
        core: {
          invoke(command, { cmd, args }) {
            if (command !== "orchestrator_invoke") throw new Error("Unexpected native command")
            return window.__testInvoke(cmd, args)
          },
        },
      }
    })
    await page.goto(url)
    const checks = releaseChecks({
      click: (selector) => page.locator(selector).click(),
      fill: (selector, value) => page.locator(selector).fill(value),
      async wait(predicate, input, description) {
        await page.waitForFunction(predicate, input).catch(() => assert.fail("Timed out checking " + description))
        if (input?.path) {
          // An identical folder name at another location must not pass.
          assert.equal(await page.evaluate(predicate, { ...input, path: join(run, "other", input.name) }), false)
        } else if (input === version) {
          assert.equal(await page.evaluate(predicate, version.slice(0, -1)), false)
        }
      },
    })
    await checks.ready()
    await checks.select(project)
    await checks.createChannel()
    const state = JSON.parse(readFileSync(join(project, ".opencomms", "state.json"), "utf8"))
    assert.ok(state.channels["native-release-smoke"])
    await checks.diagnostics(version)
    assert.deepEqual(errors, [])
    console.log("Passed Chromium release selectors against local project state and a simulated Tauri transport.")
  } finally {
    try {
      await browser?.close()
    } finally {
      await server?.close()
      assert.equal(realpathSync.native(run), run)
      assert.equal(dirname(run), base)
      assert.ok(basename(run).startsWith("ns-"))
      rmSync(run, { recursive: true, force: true, maxRetries: 4 })
    }
  }
}

if (
  process.argv[1] &&
  existsSync(process.argv[1]) &&
  realpathSync.native(process.argv[1]) === realpathSync.native(import.meta.filename)
)
  await checkSelectors()
