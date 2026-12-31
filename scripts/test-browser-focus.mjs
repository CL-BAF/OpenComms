#!/usr/bin/env node
/** Keyboard regression checks against the real console and a simulated Tauri JS transport. */
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { join, resolve } from "node:path"
import { pathToFileURL } from "node:url"

const dist = resolve(process.argv[2] || join(import.meta.dirname, "../dist"))
const load = (name) => import(pathToFileURL(join(dist, name + ".js")).href)
const { chromium } = await (process.env.OPENCOMMS_PLAYWRIGHT_PATH
  ? import(pathToFileURL(process.env.OPENCOMMS_PLAYWRIGHT_PATH).href)
  : import("playwright"))
const channel = process.env.OPENCOMMS_BROWSER_CHANNEL || "chrome"
const scratch = resolve(import.meta.dirname, "../test/output")
mkdirSync(scratch, { recursive: true })
const root = mkdtempSync(join(scratch, "oc-focus-"))
const profile = join(root, "profile")
mkdirSync(profile)

function check(r) {
  assert.equal(r.ok, true, r.message)
}

async function consolePage(browser, origin) {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, serviceWorkers: "block" })
  page.setDefaultTimeout(8000)
  await page.route("**/*", (route) =>
    new URL(route.request().url()).origin === origin ? route.continue() : route.abort(),
  )
  return page
}

async function sidebarLayout(browser) {
  process.env.OPENCOMMS_CONFIG_DIR = join(root, "unselected")
  const { startGuiServer } = await load("gui/server")
  const server = await startGuiServer({ hostname: "127.0.0.1", port: 0 })
  const origin = "http://127.0.0.1:" + server.port
  let page
  try {
    page = await consolePage(browser, origin)
    await page.goto(origin + "/#ticket=" + server.issueTicket()).catch(() => assert.fail("Console navigation failed"))
    await page.locator("#chooseProject").waitFor()
    await page.locator("#version").filter({ hasText: /^v\d/ }).waitFor()
    // Getting started must not imply that a repository or provider is required.
    const choices = page.locator("#view button")
    assert.deepEqual(await choices.evaluateAll((buttons) => buttons.map((b) => b.id)), [
      "openNetwork",
      "chooseProject",
      "openRuntimeSettings",
    ])
    assert.match(await page.locator("#openNetwork").innerText(), /without a project/i)
    await choices.first().focus()
    for (const id of ["chooseProject", "openRuntimeSettings"]) {
      await page.keyboard.press("Tab")
      assert.equal(await page.evaluate(() => document.activeElement.id), id)
    }
    // Wider system fonts exposed a broken wordmark and clipped project choice in WebKitGTK.
    for (const family of ["", 'Verdana, "DejaVu Sans", sans-serif']) {
      await page.evaluate((family) => (document.body.style.fontFamily = family), family)
      for (const width of [1280, 1024, 821, 360]) {
        await page.setViewportSize({ width, height: 800 })
        if (width === 360) await page.locator("#navToggle").click()
        const failures = await page.evaluate(() => {
          const find = (selector) => document.querySelector(selector)
          const fits = (el) => {
            const range = document.createRange()
            range.selectNodeContents(el)
            return range.getClientRects().length === 1 && el.scrollWidth <= el.clientWidth
          }
          const title = find(".brand > span")
          const version = find("#version")
          const project = find("#projectPath")
          const left = title.getBoundingClientRect()
          const right = version.getBoundingClientRect()
          const issues = []
          if (!fits(title) || !fits(version) || left.right > right.left || left.bottom <= right.top)
            issues.push("wordmark or version wrapped")
          if (project.textContent !== "Choose a project" || !fits(project)) issues.push("project label clipped")
          if (find("#sidebar").scrollWidth > find("#sidebar").clientWidth) issues.push("sidebar overflow")
          for (const choice of document.querySelectorAll("#view button")) {
            if (choice.scrollWidth > choice.clientWidth || choice.scrollHeight > choice.clientHeight)
              issues.push(choice.id + " content clipped")
            const description = document.getElementById(choice.getAttribute("aria-describedby"))
            if (!description?.textContent.trim()) issues.push(choice.id + " needs a description")
          }
          for (const selector of ["#projectBtn", "#chooseProject", "#healthBtn"]) {
            if (getComputedStyle(find(selector)).fontFamily !== getComputedStyle(document.body).fontFamily)
              issues.push(selector + " changed font")
          }
          return issues
        })
        assert.deepEqual(failures, [], "Sidebar at " + width + "px with " + (family || "default fonts"))
        if (width === 360) await page.keyboard.press("Escape")
      }
    }
    console.log("Empty project sidebar and button fonts passed at four widths")
  } finally {
    await page?.close()
    await server.close()
  }
}

async function run(browser, native) {
  process.env.OPENCOMMS_CONFIG_DIR = join(root, native ? "native" : "browser")
  const { startGuiServer } = await load("gui/server")
  const { dispatchBridgeCommand } = await load("orchestrator/bridge")
  const projectDir = mkdtempSync(join(root, "first-"))
  const second = mkdtempSync(join(root, "second-project-with-a-name-longer-than-the-sidebar-"))
  const server = await startGuiServer({ projectDir, hostname: "127.0.0.1", port: 0 })
  const origin = "http://127.0.0.1:" + server.port
  const errors = []
  let page
  try {
    const { guiWrites, api } = server.bridgeDeps()
    const add = async (name) => check(await guiWrites.sessionCreate({ name }))
    const plan = async (description) => check(await api.scheduler.plan({ channel: "team", description }))
    await add("team")
    await add("reused")
    for (const name of ["First", "Second", "Third"]) await plan(name + " task")

    page = await consolePage(browser, origin)
    page.on("pageerror", (e) => errors.push(e.message))
    if (native) {
      await page.exposeFunction("__focusInvoke", async (cmd, args) => {
        const id = crypto.randomUUID()
        const reply = await dispatchBridgeCommand(
          { ...server.bridgeDeps(), getCoreDeps: server.bridgeDeps, write() {}, error() {} },
          { id, cmd, args },
        )
        return { ...reply, id, request_id: id, operation: cmd }
      })
      await page.addInitScript(() => {
        window.__TAURI__ = {
          core: {
            invoke(cmd, payload) {
              if (cmd !== "orchestrator_invoke") throw new Error("Unexpected native command")
              return window.__focusInvoke(payload.cmd, payload.args)
            },
          },
        }
      })
    }
    await page
      .goto(native ? origin : origin + "/#ticket=" + server.issueTicket())
      .catch(() => assert.fail("Console navigation failed"))
    await page.waitForFunction(() => document.body.dataset.viewReady === "chat")
    const active = async (selector) =>
      assert.equal(
        await page.evaluate((s) => document.activeElement.matches(s), selector),
        true,
        "Lost focus on " + selector,
      )
    const key = (key) => page.keyboard.press(key)
    const nav = (name) => page.locator('[data-nav="' + name + '"]').click()
    const query = page.locator("#boardQuery")
    const matches = async (n) =>
      page.waitForFunction((count) => document.querySelectorAll("[data-task-detail]").length === count, n)
    await nav("tasks")
    await matches(3)
    const selected = page.locator("[data-task-detail]").nth(1)
    const id = await selected.getAttribute("data-task-detail")
    await selected.focus()
    await plan("Newer task")
    // Native polling and browser SSE must update the real list without moving
    // focus to the task occupying the old row.
    await add("refresh")
    await matches(4)
    await active('[data-task-detail="' + id + '"]')
    await key("Tab")
    await active("[data-task-detail]")
    await key("Shift+Tab")
    await active('[data-task-detail="' + id + '"]')
    await key("Enter")
    await page.locator("#taskBack").click()
    await matches(4)
    await active('[data-task-detail="' + id + '"]')
    await query.fill("Second")
    await query.evaluate((el) => el.setSelectionRange(1, 4))
    await page.evaluate(() => refreshCurrent(true))
    await active("#boardQuery")
    assert.deepEqual(await query.evaluate((el) => [el.selectionStart, el.selectionEnd]), [1, 4])
    for (const id of ["boardGroup", "boardAgent", "boardSubmit"]) {
      await key("Tab")
      await active("#" + id)
    }
    await page.evaluate(() => refreshCurrent())
    await active("#boardSubmit")
    assert.equal(await query.inputValue(), "Second")
    await matches(4)
    await key("Enter")
    await matches(1)
    await active("#boardSubmit")
    await page.locator("#boardGroup").focus()
    await key("ArrowDown")
    await page.waitForFunction(() => document.querySelector("#boardGroup [selected]")?.value === "queued")
    await active("#boardGroup")
    await page.locator("#clearBoard").click()
    await matches(4)
    // Keep polling out of the way while deliberately moving the selected task
    // and releasing a delayed board read on both transports.
    const refresh = await page.evaluate(() => {
      const saved = prefs.refresh
      prefs.refresh = false
      return saved
    })
    const originButton = page.locator('[data-task-detail="' + id + '"]')
    const inspect = async () => {
      await originButton.focus()
      await key("Enter")
      await page.locator("#taskHistory").waitFor()
      await key("Tab")
      await active("#taskBack")
    }
    for (const width of [1280, 390]) {
      await page.setViewportSize({ width, height: 800 })
      await inspect()
      if (width === 1280) for (let i = 0; i < 12; i++) await plan("New plan " + i)
      await key("Enter")
      await matches(16)
      assert.equal(
        await originButton.evaluate((el) => {
          const rect = el.getBoundingClientRect()
          return el === document.activeElement && scrollY > 0 && rect.top >= 0 && rect.bottom <= innerHeight
        }),
        true,
        "Return should reveal and focus the original task at " + width,
      )
    }
    await page.setViewportSize({ width: 1280, height: 800 })
    const holdReturn = async () => {
      await inspect()
      await page.evaluate(() => {
        delete window.releaseBoard
        const read = readTaskIndex
        readTaskIndex = async (...args) => {
          readTaskIndex = read
          const result = await read(...args)
          await new Promise((resolve) => (window.releaseBoard = resolve))
          return result
        }
      })
      await key("Enter")
      await page.waitForFunction(() => !!window.releaseBoard)
    }
    await holdReturn()
    await page.locator("#refreshBtn").focus()
    await page.evaluate(() => window.releaseBoard())
    await matches(16)
    await active("#refreshBtn")
    // A fresh sidebar visit to the same board supersedes a pending return.
    await holdReturn()
    await nav("tasks")
    await matches(16)
    await page.evaluate(() => window.releaseBoard())
    await active("#view")
    // A task leaving the active filter must not transfer focus to its successor.
    await page.locator("#boardGroup").selectOption("queued")
    await page.locator("#clearBoard").waitFor()
    await inspect()
    const task = api.getTask(id, true).data.task
    check(await api.transitionTask(id, { state: "cancelled", actor_id: "operator", expected_revision: task.revision }))
    await key("Enter")
    await matches(15)
    await active("#view")
    await page.locator("#clearBoard").click()
    await matches(16)
    await page.evaluate((saved) => (prefs.refresh = saved), refresh)
    await query.fill("unsent filter")
    await nav("sessions")
    const reused = page.locator('[data-open="reused"]')
    await reused.click()
    const history = page.locator("#messageQuery")
    await history.fill("Unsubmitted text")
    await key("Tab")
    await active("#historySubmit")
    await page.evaluate(() => refreshCurrent(true))
    await active("#historySubmit")
    assert.equal(await history.inputValue(), "Unsubmitted text")
    assert.equal(await page.locator("#clearSearch").count(), 0)
    const { StateStore } = await load("core/store")
    const { joinChannel } = await load("core/engine")
    const store = new StateStore(projectDir)
    await store.withLock(() => {
      const state = store.load()
      check(
        joinChannel(state, {
          channel: "reused",
          project_id: "gui-local-project",
          worktree: projectDir,
          session_id: "focus-fixture",
          role: "Reviewer",
          role_prompt: "Local fixture",
          host: "codex",
          host_session_id: "synthetic-focus",
          surface: "cli",
          delivery_mode: "pull",
          stale_policy: { mode: "none", window_ms: null },
        }),
      )
      store.save(state)
    })
    await page.evaluate(() => refreshCurrent(true))
    await page.locator("#agentList").filter({ hasText: "Reviewer" }).waitFor()
    assert.equal(await history.inputValue(), "")
    await history.fill("Previous channel")
    await page.locator("#backBtn").click()
    await reused.focus()
    const prior = await reused.getAttribute("data-channel-id")
    check(await guiWrites.sessionSave({ name: "reused", channel_id: prior, summary: "Archived fixture" }))
    await add("reused")
    await page.waitForFunction((old) => {
      const el = document.querySelector('[data-open="reused"]')
      return el?.dataset.channelId && el.dataset.channelId !== old
    }, prior)
    await active("#view")
    await page.locator("#toastRoot").filter({ hasText: "selected control changed" }).waitFor()
    await reused.click()
    assert.equal(await history.inputValue(), "")
    await nav("tasks")
    assert.equal(await query.inputValue(), "unsent filter")

    await page.setViewportSize({ width: 360, height: 740 })
    await key("Control+k")
    const filter = page.getByRole("combobox", { name: "Find a view or command" })
    await active("#commandSearch")
    const initial = await filter.getAttribute("aria-activedescendant")
    const option = page.getByRole("listbox", { name: "Commands" }).getByRole("option", { selected: true })
    // The first commands follow the sidebar, including profile-wide Network above the runtime group.
    for (const name of ["Network", "Chat", "Runtime agents"]) {
      if (name !== "Network") await key("ArrowDown")
      await active("#commandSearch")
      assert.equal(await option.innerText(), name)
      assert.equal(await filter.getAttribute("aria-activedescendant"), await option.getAttribute("id"))
    }
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true)
    await filter.fill("no such command")
    assert.equal(await filter.getAttribute("aria-activedescendant"), null)
    assert.equal(await page.locator("#modalForm [type=submit]").isDisabled(), true)
    await key("Tab")
    await active("#modalCancel")
    await key("Shift+Tab")
    await filter.fill("Channels")
    assert.notEqual(await filter.getAttribute("aria-activedescendant"), initial)
    assert.equal(await filter.getAttribute("aria-activedescendant"), await option.getAttribute("id"))
    await key("Enter")
    await reused.waitFor()
    await key("Control+k")
    await filter.fill("Tasks")
    await key("Enter")
    assert.equal(await query.inputValue(), "unsent filter")
    await page.locator("#navToggle").focus()
    await key("Enter")
    await active("#projectBtn")
    await key("Escape")
    await active("#navToggle")
    await key("Enter")
    await key("Enter")
    await page.locator("#projectPathInput").fill(second)
    await key("Enter")
    await page.locator("#modalForm").waitFor({ state: "detached" })
    await matches(0)
    assert.equal(await query.inputValue(), "")
    await page.setViewportSize({ width: 1280, height: 800 })
    await page.locator("#projectPath").waitFor()
    assert.equal(await page.locator("#projectBtn").getAttribute("title"), second)
    assert.equal(await page.locator("#projectBtn").getAttribute("aria-label"), "Choose project. " + second)
    assert.equal(
      await page
        .locator("#projectPath")
        .evaluate((el) => el.scrollWidth > el.clientWidth && getComputedStyle(el).textOverflow === "ellipsis"),
      true,
    )
    assert.deepEqual(errors, [])
    console.log((native ? "Native JS contract" : "Loopback browser") + " keyboard checks passed")
  } finally {
    try {
      await page?.close()
    } finally {
      await server.close()
    }
  }
}

let browser
try {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([k]) =>
      /^(SystemRoot|WINDIR|COMSPEC|PATHEXT|ProgramFiles|ProgramFiles\(x86\)|TEMP|TMP|TMPDIR|HOME|LOCALAPPDATA|APPDATA|USERPROFILE)$/i.test(
        k,
      ),
    ),
  )
  browser = await chromium.launch({ channel, headless: true, env: { ...env, PATH: profile } })
  process.env = {
    ...env,
    PATH: profile,
    HOME: profile,
    USERPROFILE: profile,
    APPDATA: profile,
    LOCALAPPDATA: profile,
    XDG_CONFIG_HOME: profile,
    OPENCOMMS_NO_WIZARD: "1",
    OPENCOMMS_NO_SPAWN: "1",
  }
  await sidebarLayout(browser)
  await run(browser, false)
  await run(browser, true)
} finally {
  try {
    await browser?.close()
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 5 })
  }
}
