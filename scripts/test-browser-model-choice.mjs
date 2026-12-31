/** Real Chrome and a real console: a model named by a provider check can be chosen for the master AI. Choosing fills the
 * form and nothing else: no save, no request, and no unsaved entry replaced without asking. A deployment that was reviewed
 * on outdated settings keeps what was typed and needs a new review. A local stand-in answers as the provider. Native mode
 * emulates the Tauri transport, not a packaged WebView. */
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { pathToFileURL } from "node:url"
const dist = resolve(process.argv[2] || join(import.meta.dirname, "../dist"))
const load = (name) => import(pathToFileURL(join(dist, name + ".js")).href)
const { startGuiServer } = await load("gui/server")
const { dispatchBridgeCommand } = await load("orchestrator/bridge")
const { readSettings, saveSettings, settingsFile, validTemplate } = await load("runtime/settings")
const pkg = process.env.OPENCOMMS_PLAYWRIGHT_PATH
const { chromium } = await (pkg ? import(pathToFileURL(pkg).href) : import("playwright"))
const root = mkdtempSync(join(tmpdir(), "opencomms-model-choice-"))
const KEY = "OPENCOMMS_TEST_MODEL_CHOICE_KEY"
const secret = "kept-private-51f0c9ae"
process.env[KEY] = secret

let listed = []
const requests = []
const provider = createServer((request, response) => {
  requests.push(request.method + " " + request.url)
  response
    .setHeader("content-type", "application/json")
    .end(JSON.stringify({ data: listed.map((id) => ({ id, object: "model" })) }))
}).listen(0, "127.0.0.1")
await new Promise((resolve) => provider.once("listening", resolve))
const base_url = "http://127.0.0.1:" + provider.address().port + "/v1"
const NINE = ["one", "two", "three", "four", "five", "six", "seven:latest", "<b>eight</b>", 'org/nine "q" & more']

// A page on a running console, over either transport. "sent" holds every deployment that left the page.
async function connect(browser, native, server) {
  const bridge = async (cmd, args) => {
    const id = crypto.randomUUID()
    const deps = { ...server.bridgeDeps(), getCoreDeps: server.bridgeDeps, write() {}, error() {} }
    return { ...(await dispatchBridgeCommand(deps, { id, cmd, args })), id, request_id: id, operation: cmd }
  }
  const page = await browser.newPage({ viewport: { width: 1200, height: 800 } })
  page.setDefaultTimeout(10000)
  const errors = []
  const sent = []
  page.on("pageerror", (error) => errors.push(error.message))
  page.on("request", (request) => {
    if (request.method() === "POST" && request.url().endsWith("/api/runtime/agents")) sent.push(request.postDataJSON())
  })
  if (native) {
    await page.exposeFunction("__fixture", (cmd, args) => {
      if (cmd === "runtime_agent" && args.action === "deploy") sent.push(args)
      return bridge(cmd, args)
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
  const enter = async () => {
    const origin = "http://127.0.0.1:" + server.port
    await page.goto(native ? origin : origin + "/#ticket=" + server.issueTicket())
    await page.locator("#view h2, #chooseProject").first().waitFor()
    // Refreshes are asked for below, so that none replaces the page between two steps.
    await page.evaluate(() => {
      prefs.refresh = 0
      consoleLink.configureRefresh()
    })
  }
  return { bridge, page, errors, sent, enter }
}

async function walkthrough(browser, native, mode) {
  const base = join(root, (native ? "native-" : "browser-") + mode.replaceAll(" ", "-"))
  const [project, storage] = ["project", "storage"].map((name) => join(base, name))
  for (const dir of [project, storage]) mkdirSync(dir, { recursive: true })
  process.env.OPENCOMMS_CONFIG_DIR = join(base, "config")
  requests.length = 0
  const initial = readSettings().settings
  initial.providers = [
    { id: "local", kind: "openai-compatible", base_url, credential: { source: "env", name: KEY } },
    { id: "other", kind: "openai-compatible", base_url, credential: { source: "none" } },
  ]
  initial.master.provider = "other"
  initial.master.model = "stored"
  initial.master.instructions = "Run basic checks first."
  const hidden = validTemplate({
    id: "example",
    name: "Example",
    role: "Writer",
    instructions: "Never return token=HIDDEN_EXAMPLE in a reply.",
  })
  initial.templates = [hidden]
  saveSettings(initial)
  const server = await startGuiServer({
    hostname: "127.0.0.1",
    port: 0,
    ...(mode === "no project" ? {} : { projectDir: project }),
    ...(native ? { bridgeStorageDir: storage } : {}),
  })
  const { bridge, page, errors, sent, enter } = await connect(browser, native, server)
  const result = page.locator("#rt-ptest-result-local")
  const pick = page.locator("#rt-pick-local")
  const use = page.locator("#rt-use-local")
  const field = (name) => page.locator('#rtMasterForm [name="' + name + '"]')
  const dialog = page.locator("#modalForm")
  const master = () => readSettings().settings.master
  const form = async () => [await field("provider").inputValue(), await field("model").inputValue()]
  const toast = (pattern) => page.locator("#toastRoot .toast").filter({ hasText: pattern }).first().waitFor()
  const refresh = () => page.evaluate(() => refreshCurrent(true))
  // The console's own refresh, which waits while a field is in use.
  const background = () =>
    page.evaluate(async () => {
      prefs.refresh = 5
      await refreshCurrent()
      prefs.refresh = 0
    })
  const focused = () => page.evaluate(() => document.activeElement.id || document.activeElement.name)
  const startAfresh = async () => {
    const old = await page.locator("#rtMasterForm").elementHandle()
    await page.locator("#rtSetRefresh").click()
    await old.waitForElementState("hidden")
    await page.locator("#rtMasterForm").waitFor()
  }
  let asked = 0
  const check = async (names, id = "local") => {
    listed = names
    await page.locator('[data-rt-ptest="' + id + '"]').click()
    await page
      .locator("#rt-ptest-result-" + id)
      .filter({ hasText: " · " + names.length + " models" })
      .waitFor()
    assert.equal(requests.length, ++asked, "one request for one check")
  }
  const saved = async (model) => {
    for (let i = 0; i < 50 && master().model !== model; i++) await new Promise((resolve) => setTimeout(resolve, 100))
    assert.equal(master().model, model)
    assert.equal(master().provider, "local")
  }
  try {
    if (mode === "running") {
      const started = await bridge("runtime_control", { action: "activate" })
      assert.equal(started.ok, true, started.message)
      requests.length = 0
    }
    await enter()
    if (mode === "idle project") {
      const initialState = (await bridge("runtime_state", {})).data
      assert.equal(initialState.master, null)
      assert.equal(initialState.stored_state, "none")
      await page.keyboard.press("Control+k")
      await page.locator("#commandSearch").fill("Runtime: deploy agent")
      await page.keyboard.press("Enter")
      await page.locator("#rtTpl").waitFor()
      await page.locator("#modalCancel").click()
      assert.equal((await bridge("runtime_state", {})).data.active, false)
      assert.deepEqual(requests, [])
      assert.deepEqual(sent, [])
    }
    await page.locator('[data-nav="runtime-settings"]').click()
    await page.locator("#rtMasterForm").waitFor()
    const masterInput = page.locator("#rtMasterInstructions")
    assert.equal(await masterInput.inputValue(), "", "a redacted master prompt must never become an editable draft")
    assert.match(await page.locator("#rtMasterPromptForm").innerText(), /hidden text/i)
    const hiddenRow = page.locator("tr").filter({ has: page.locator('[data-rt-tdel="example"]') })
    assert.match(await hiddenRow.innerText(), /hidden text/i)
    assert.equal(await hiddenRow.locator("[data-rt-tedit],[data-rt-tdup]").count(), 0)
    const exported = JSON.parse(await page.locator("#rtTemplatesExport").inputValue())
    assert.ok(exported.some((t) => t.id === "general"))
    assert.ok(!exported.some((t) => t.id === "example"))
    assert.match(await page.locator("#rtTemplatesExport").locator("..").textContent(), /excluded.*example/i)
    assert.doesNotMatch(await page.locator("#view").innerHTML(), /HIDDEN_EXAMPLE/)
    await masterInput.fill("Copied [REDACTED] text")
    await page.locator("#rtMasterPromptForm button").click()
    await toast(/hidden text/i)
    assert.equal(master().instructions, initial.master.instructions)
    await masterInput.fill("")
    if (mode === "running")
      assert.equal(await page.evaluate(() => runtimeSnap.available), true, "the check goes through the running runtime")

    // An operator can still see the old address when another console changes it under the same ID.
    // A click in the old form must not contact the new address or present results for it.
    const reviewed = readFileSync(settingsFile())
    const replacement = readSettings().settings
    replacement.providers[0].base_url = base_url + "/replacement"
    saveSettings(replacement)
    if (mode !== "no project") {
      const refused = await bridge("runtime_agent", {
        action: "deploy",
        template: "general",
        name: "wrong-provider",
        expected_revision: await page.evaluate(() => runtimeSnap.settings_revision),
      })
      assert.equal(refused.ok, false)
      assert.equal(refused.data.settings_reason, "conflict")
      const after = await bridge("runtime_state", {})
      assert.equal(after.data.active, mode === "running", "stale deployment must not start an idle runtime")
      assert.equal(
        after.data.agents.some((a) => a.name === "wrong-provider"),
        false,
      )
    }
    listed = ["another-target"]
    await page.locator('[data-rt-ptest="local"]').click()
    await result.filter({ hasText: "Refresh settings" }).waitFor()
    assert.deepEqual(requests, [])
    assert.equal(await pick.count(), 0)
    writeFileSync(settingsFile(), reviewed)
    await refresh()
    // Every exact name is offered, none is chosen for the operator, and choosing asks nobody.
    await check(NINE)
    assert.deepEqual(await pick.locator("option").allTextContents(), ["Choose a model", ...NINE])
    assert.equal(await pick.inputValue(), "")
    assert.equal(await result.locator("b").count(), 0, "a model name is text")
    await use.click()
    await toast("Choose a model first")
    assert.deepEqual(await form(), ["other", "stored"])

    // By keyboard, past the eighth name. The entry is an edit: the file is untouched until it is saved.
    const before = readFileSync(settingsFile(), "utf8")
    await field("reasoning_effort").selectOption("high")
    await pick.focus()
    await page.keyboard.type("org")
    await page.keyboard.press("Tab")
    assert.equal(await page.evaluate(() => document.activeElement.id), "rt-use-local")
    await page.keyboard.press("Enter")
    await toast("Not saved yet. Choose Save master model.")
    assert.deepEqual(await form(), ["local", NINE[8]])
    assert.equal(await focused(), "model")
    assert.equal(readFileSync(settingsFile(), "utf8"), before)
    // The entry, the choice and the keyboard position all survive a refresh, with the keyboard on any of the three controls.
    const drawn = await page.locator("#rtMasterForm").elementHandle()
    await use.focus()
    await background()
    assert.equal(await drawn.evaluate((el) => el.isConnected), false, "the page was drawn again")
    assert.equal(await focused(), "rt-use-local")
    await pick.focus()
    for (const again of [background, refresh]) {
      await again()
      assert.equal(await focused(), "rt-pick-local")
    }
    assert.equal(await pick.inputValue(), NINE[8])
    await field("model").focus()
    await background()
    assert.equal(await focused(), "model")
    assert.deepEqual(await form(), ["local", NINE[8]])
    await page.keyboard.press("Enter")
    await saved(NINE[8])
    assert.equal(master().reasoning_effort, "high", "another unsaved field of the form is left alone")
    assert.equal(requests.length, asked)

    // The saved model is shown as the current choice, and is not presented as a change.
    await use.waitFor({ state: "detached" })
    await check(["one", "stored", NINE[8]])
    assert.equal(await pick.inputValue(), NINE[8])
    await use.click()
    await toast("already the saved master model")

    // A different unsaved entry is replaced only when the operator agrees.
    await field("model").fill("")
    await pick.selectOption("one")
    await use.click()
    await dialog.filter({ hasText: "(cleared)" }).waitFor()
    await page.locator("#modalCancel").click()
    await dialog.waitFor({ state: "detached" })
    assert.deepEqual(await form(), ["local", ""])
    const handwritten = "long-name-".repeat(18) + "end-of-entry"
    await field("model").fill(handwritten)
    await use.click()
    await dialog.filter({ hasText: "end-of-entry" }).waitFor()
    await page.locator("#modalCancel").click()
    await dialog.waitFor({ state: "detached" })
    assert.deepEqual(await form(), ["local", handwritten])
    await field("model").fill("typed by hand")
    await pick.selectOption("one")
    await use.click()
    await dialog.filter({ hasText: "local / typed by hand" }).filter({ hasText: "local / one" }).waitFor()
    await page.locator("#modalCancel").click()
    await dialog.waitFor({ state: "detached" })
    assert.deepEqual(await form(), ["local", "typed by hand"])
    await use.click()
    await dialog.locator('[type="submit"]').click()
    await dialog.waitFor({ state: "detached" })
    assert.deepEqual(await form(), ["local", "one"])
    assert.equal(await page.evaluate(() => document.activeElement.name), "model")
    assert.equal(master().model, NINE[8])

    // Another client saves. The entry stays, and the check belongs to older settings, so its list is gone.
    const good = readFileSync(settingsFile(), "utf8")
    const theirs = readSettings().settings
    theirs.master.model = "theirs"
    // An open runtime is still reachable for emergency controls. Its previous settings
    // must not appear as the current, editable file during a read failure.
    writeFileSync(settingsFile(), "{ damaged")
    await refresh()
    await page.locator("#rtSettingsRetry").waitFor()
    assert.equal(await page.locator("#rtMasterForm").count(), 0)
    if (mode === "running") {
      assert.deepEqual(await page.evaluate(() => [runtimeSnap.available, runtimeSnap.active, runtimeSnap.ready]), [
        true,
        true,
        false,
      ])
      assert.equal(await page.evaluate(() => runtimeSnap.settings_revision), undefined)
    }
    assert.equal(readFileSync(settingsFile(), "utf8"), "{ damaged")
    writeFileSync(settingsFile(), good)
    saveSettings(theirs)
    await page.locator("#rtSettingsRetry").click()
    await page.locator("#rtMasterForm").waitFor()
    assert.deepEqual(await form(), ["local", "one"])
    assert.equal(await pick.count(), 0)

    // A new check describes the new settings. The entry still belongs to the earlier ones and is not mixed with it.
    await check(["one", "two"])
    await pick.selectOption("two")
    await use.click()
    await toast("unsaved entry from earlier settings")
    assert.deepEqual(await form(), ["local", "one"])
    // Saving compares the other change with the entry and never overwrites it.
    await page.locator('#rtMasterForm button[type="submit"]').click()
    await dialog.filter({ hasText: "theirs" }).waitFor()
    assert.equal(master().model, "theirs")
    await dialog.locator('select[name="pick_model"]').selectOption("mine")
    await dialog.locator('[type="submit"]').click()
    await saved("one")
    await dialog.waitFor({ state: "detached" })

    // While a save is on its way, and after one whose outcome is not known, the form is left alone.
    await startAfresh()
    await check(["one", "two"])
    await pick.selectOption("two")
    await field("model").fill("sent")
    await page.evaluate(() => {
      const request = api
      api = async (path, options) => {
        if (path !== "/api/runtime/settings") return request(path, options)
        await new Promise((resolve) => (window.__release = resolve))
        api = request
        return { ok: false, outcome: "unknown", message: "The connection was lost." }
      }
    })
    await page.locator('#rtMasterForm button[type="submit"]').click()
    await page.waitForFunction(() => window.__release)
    await use.click()
    await toast("being saved")
    await page.evaluate(() => window.__release())
    await page.locator("#rtMasterForm .rt-unknown").waitFor()
    await use.click()
    await toast("outcome of the last save is not known")
    assert.deepEqual(await form(), ["local", "sent"])
    assert.equal(master().model, "one")
    await startAfresh()

    // Settings that changed since the check: the list is not used, even before the page has been drawn again.
    await check(["one", "two"])
    await pick.selectOption("two")
    await use.click()
    await toast("Not saved yet")
    const later = readSettings().settings
    later.runtime.max_agents = 5
    saveSettings(later)
    await page.evaluate(() => rtLoad())
    await use.click()
    await toast("settings changed since this check")
    assert.deepEqual(await form(), ["local", "two"])
    await refresh()
    assert.equal(await pick.count(), 0)
    // The other way out of an entry from earlier settings: Refresh discards it, and the new list can be used.
    await check(["one", "two"])
    await pick.selectOption("two")
    await use.click()
    await toast("choose Refresh to discard it")
    await startAfresh()
    assert.deepEqual(await form(), ["local", "one"])
    await use.click()
    await toast("Not saved yet")
    assert.deepEqual(await form(), ["local", "two"])
    assert.equal(master().model, "one")
    await startAfresh()

    // Nothing to offer, names that cannot be given exactly, and a list the check cut short.
    await check([])
    assert.match(await result.innerText(), /listed no models\. Type a name in Master AI/)
    assert.equal(await pick.count(), 0)
    await check(["good", "with-" + secret, "two\u202elines", " padded", "x".repeat(201), "good"])
    assert.deepEqual(await pick.locator("option").allTextContents(), ["Choose a model", "good"])
    assert.match(await result.innerText(), /4 listed names cannot be shown exactly.*with-\[REDACTED\]/)
    await check(["with-" + secret])
    assert.match(await result.innerText(), /1 listed name cannot be shown exactly/)
    assert.doesNotMatch(await result.innerText(), /listed no models/)
    assert.equal(await pick.count(), 0)
    assert.ok(!(await page.content()).includes(secret), "the key is never shown")
    const long = Array.from({ length: 200 }, (_, i) => "organisation/family-with-a-long-name-" + i + "-instruct-q4")
    await check(long)
    assert.match(await result.innerText(), /Only the first 200 are shown/)
    assert.equal(await pick.locator("option").count(), 201)
    await check(["one"], "other")
    assert.equal(await pick.locator("option").count(), 201, "each provider keeps its own list")
    for (const width of [1200, 360, 320]) {
      await page.setViewportSize({ width, height: 800 })
      const problems = await page.evaluate(() => {
        const found = document.documentElement.scrollWidth > innerWidth ? ["the page scrolls sideways"] : []
        const box = document.querySelector("#rt-pick-local").closest(".table-wrap")
        for (const left of [0, box.scrollWidth]) {
          box.scrollLeft = left
          const seen = box.getBoundingClientRect()
          for (const el of document.querySelectorAll(".rt-pick label, .rt-pick select, .rt-pick button")) {
            const r = el.getBoundingClientRect()
            if (r.left < seen.left || r.right > seen.right + 1) found.push(el.id || el.innerText.slice(0, 30))
          }
        }
        return found
      })
      assert.deepEqual(problems, [], "at " + width)
    }
    assert.equal(requests.length, asked)
    assert.ok(
      requests.every((request) => request === "GET /v1/models"),
      "a check lists models and runs none",
    )
    assert.equal(master().instructions, initial.master.instructions)
    assert.deepEqual(readSettings().settings.templates, [hidden])
    if (mode !== "running") {
      await masterInput.fill("Check the changes before replying.")
      await page.locator("#rtMasterPromptForm button").click()
      await page.locator("#rtMasterPromptForm button").filter({ hasText: "Save master settings" }).waitFor()
      assert.equal(master().instructions, "Check the changes before replying.")
      assert.deepEqual(readSettings().settings.templates, [hidden])
    }
    if (mode === "idle project") {
      listed = ["one"]
      if (await page.locator("#navToggle").isVisible()) await page.locator("#navToggle").click()
      await page.locator('[data-nav="runtime-agents"]').click()
      await page.locator("#rtDeploy").click()
      await dialog.locator('[name="name"]').fill("first worker")
      await dialog.locator('[type="submit"]').click()
      await dialog.locator(".rt-request").waitFor()
      assert.match(await dialog.innerText(), /starts this project.s runtime/i)
      assert.equal((await bridge("runtime_state", {})).data.active, false)
      assert.equal(requests.length, asked)
      assert.equal(sent.length, 0)
      await dialog.locator('[type="submit"]').click()
      await dialog.waitFor({ state: "detached" })
      const deployed = (await bridge("runtime_state", {})).data
      assert.equal(sent.length, 1)
      assert.equal(deployed.active, true)
      assert.equal(deployed.agents.filter((agent) => agent.name === "first worker").length, 1)
    }
    if (mode === "running") {
      if (await page.locator("#navToggle").isVisible()) await page.locator("#navToggle").click()
      await page.locator('[data-nav="runtime-agents"]').click()
      await page.locator("#rtDeploy").click()
      assert.equal(await dialog.locator('#rtTpl option[value="example"]').count(), 0)
      assert.match(await dialog.innerText(), /hidden text/i)
      assert.equal(await dialog.locator('[name="instructions"]').inputValue(), "")
      const preview = dialog.locator("#rtTemplateInstructions")
      const first = await preview.inputValue()
      assert.ok(first)
      await dialog.locator('[name="instructions"]').fill("Extra direction")
      await dialog.locator("#rtTpl").selectOption("general")
      assert.notEqual(await preview.inputValue(), first)
      assert.equal(await dialog.locator('[name="instructions"]').inputValue(), "Extra direction")
      await dialog.locator('[name="name"]').fill("review-me")
      await dialog.locator('[type="submit"]').click()
      await dialog.locator(".rt-request").waitFor()
      assert.match(await dialog.locator(".rt-request").innerText(), /Extra direction/)
      assert.ok(
        (await dialog.innerText()).includes(
          (await page.evaluate(() => runtimeSnap.templates.find((t) => t.id === "general").instructions)).slice(0, 40),
        ),
      )
      const changed = readSettings().settings
      changed.runtime.max_agents = 7
      saveSettings(changed)
      await dialog.locator('[type="submit"]').click()
      await dialog.locator("#rtDeployStale").waitFor()
      assert.equal((await bridge("runtime_state", {})).data.agents.length, 1)
      await page.locator("#modalCancel").click()
      await page.locator("#modalDiscard").click()
      writeFileSync(settingsFile(), "{ damaged")
      await refresh()
      await page.locator("#rtStopAll").waitFor()
      assert.equal(await page.locator("#rtDeploy").count(), 0)
      const result = await page.evaluate(() =>
        api("/api/runtime/agents", {
          method: "POST",
          body: JSON.stringify({ action: "deploy", name: "from-old-settings", template: "general" }),
        }),
      )
      assert.equal(result.ok, false)
      assert.match(result.message, /Cannot verify/)
      await page.locator("#rtGoSettings").click()
      await page.locator("#rtSettingsRetry").waitFor()
      const stopped = await page.evaluate(() =>
        api("/api/runtime/control", {
          method: "POST",
          body: JSON.stringify({ action: "emergency_stop" }),
        }),
      )
      assert.equal(stopped.ok, true, stopped.message)
      const state = await page.evaluate(() => api("/api/runtime"))
      assert.equal(state.data.emergency_stopped, true)
      assert.equal(readFileSync(settingsFile(), "utf8"), "{ damaged")
    }
    assert.deepEqual(errors, [])
  } catch (error) {
    console.error(
      await page
        .locator("body")
        .innerText()
        .catch(() => "no page"),
    )
    throw error
  } finally {
    await page.close()
    await server.close()
  }
  console.log("ok model choice, " + mode + ", " + (native ? "desktop contract" : "browser"))
}

// A refused deployment keeps what was typed. Nothing is sent again without a new look at the current settings.
async function deployments(browser, native) {
  const base = join(root, (native ? "native" : "browser") + "-deployments")
  const [project, storage] = ["project", "storage"].map((name) => join(base, name))
  for (const dir of [project, storage]) mkdirSync(dir, { recursive: true })
  process.env.OPENCOMMS_CONFIG_DIR = join(base, "config")
  const change = (edit) => {
    const { settings } = readSettings()
    edit(settings)
    saveSettings(settings)
  }
  const builder = {
    id: "builder",
    name: "Builder <b>one</b>",
    role: "Builder",
    instructions: "Make the change that was asked for.",
    permission_profile: "trusted",
    tools: ["read_file", "write_file", "run_command"],
    limits: { max_tool_calls: 50 },
  }
  change((settings) => {
    settings.providers = ["local", "other"].map((id) => ({
      id,
      kind: "openai-compatible",
      base_url,
      credential: { source: "none" },
    }))
    settings.master.provider = "local"
    settings.master.model = "small"
    settings.templates = [validTemplate(builder)]
  })
  const options = {
    hostname: "127.0.0.1",
    port: 0,
    projectDir: project,
    ...(native ? { bridgeStorageDir: storage } : {}),
  }
  // A project whose runtime ran before and is stopped now. Its master is known, so the form opens without starting it.
  const earlier = await startGuiServer(options)
  const activated = await dispatchBridgeCommand(
    { ...earlier.bridgeDeps(), getCoreDeps: earlier.bridgeDeps, write() {}, error() {} },
    { id: crypto.randomUUID(), cmd: "runtime_control", args: { action: "activate" } },
  )
  assert.equal(activated.ok, true, activated.message)
  await earlier.close()
  const server = await startGuiServer(options)
  const { bridge, page, errors, sent, enter } = await connect(browser, native, server)
  const dialog = page.locator("#modalForm")
  const title = page.locator("#modalTitle")
  const field = (name) => dialog.locator('[name="' + name + '"]')
  const submit = dialog.locator('[type="submit"]')
  const stale = dialog.locator("#rtDeployStale")
  const changes = dialog.locator("#rtDeployChanges")
  const facts = dialog.locator("#rtDeployFacts")
  const request = async () => JSON.parse(await dialog.locator(".rt-request").innerText())
  const state = async () => (await bridge("runtime_state", {})).data
  const worker = async (name) => {
    const found = (await state()).agents.filter((agent) => agent.name === name)
    assert.equal(found.length, 1, "exactly one " + name)
    return found[0]
  }
  const discard = async () => {
    await page.locator("#modalCancel").click()
    await page.locator("#modalDiscard").click()
    await dialog.waitFor({ state: "detached" })
  }
  const start = async (entries) => {
    await page.evaluate(async () => {
      await rtLoad()
      openRuntimeDeploy()
    })
    await field("template").selectOption("builder")
    for (const [name, value] of Object.entries(entries)) await field(name).fill(value)
  }
  const review = async () => {
    await submit.click()
    await title.filter({ hasText: "Review deployment" }).waitFor()
  }
  const fits = async () => {
    for (const width of [1200, 360, 320]) {
      await page.setViewportSize({ width, height: 700 })
      const wide = await page.evaluate(() =>
        [...document.querySelectorAll(".modal, .modal *")]
          .filter((el) => el.scrollWidth > el.clientWidth + 1 && getComputedStyle(el).display !== "inline")
          .map((el) => el.id || el.className || el.tagName),
      )
      assert.deepEqual(wide, [], "at " + width)
    }
    await page.setViewportSize({ width: 1200, height: 800 })
  }
  // The next answer to one kind of request, replaced or delayed inside the page.
  const intercept = (method, mode) =>
    page.evaluate(
      ([method, mode]) => {
        const original = api
        api = async (path, options) => {
          if ((options?.method || "GET") !== method || !path.startsWith("/api/runtime")) return original(path, options)
          api = original
          const answer = await original(path, options)
          if (mode === "damage") await window.__damage()
          if (mode === "lost") return { ok: false, outcome: "uncertain", message: "The connection was lost." }
          if (mode === "unconfirmed") return { ok: false, code: "outcome_uncertain", message: "Not confirmed." }
          if (mode === "generic") return { ok: false, code: "execution_failed", message: "The reply was withheld." }
          if (mode === "mismatch")
            return { ...answer, data: { agent: { ...answer.data.agent, name: "Another worker" } } }
          if (mode === "missing") return null
          if (mode === "throws") throw new Error("The page lost the answer.")
          if (mode === "hold") await new Promise((resolve) => (window.__release = resolve))
          return answer
        }
      },
      [method, mode],
    )
  await page.exposeFunction("__damage", () => writeFileSync(settingsFile(), "{ damaged"))
  try {
    await enter()
    await page.locator('[data-nav="runtime-agents"]').click()
    await page.locator("#view h2, #rtGoSettings").first().waitFor()
    assert.equal((await state()).active, false)

    const hidden = "Write the docs.\u{e0061}\u{e0062}\u{e007f}"
    change((settings) => {
      settings.templates.push(validTemplate({ ...builder, id: "with-tags", instructions: hidden }))
    })
    await start({ name: "Reviewed", instructions: hidden })
    assert.equal(await field("template").locator('option[value="with-tags"]').count(), 0)
    assert.match(await dialog.innerText(), /invisible formatting/i)
    await submit.click()
    assert.match(await dialog.locator(".form-error").innerText(), /invisible formatting/i)
    await field("instructions").fill("Write in فارسی. Keep the 👩‍💻 icon.")
    await field("model").fill("model\u202ea")
    await submit.click()
    assert.match(await dialog.locator(".form-error").innerText(), /invisible formatting/i)
    await field("model").fill("small")
    await review()
    assert.match(await dialog.innerText(), /👩‍💻/)
    await discard()
    change((settings) => (settings.templates = [validTemplate(builder)]))
    assert.equal(sent.length, 0)

    // The engine can mask a credential inside a provider address, including after a first review.
    const hide = (settings) => (settings.providers[0].base_url = base_url + "/token=HIDDEN_EXAMPLE")
    const unhide = (settings) => (settings.providers[0].base_url = base_url)
    const legacy = readSettings().settings
    legacy.providers[0].base_url = base_url + "?example=HIDDEN_EXAMPLE"
    writeFileSync(settingsFile(), JSON.stringify(legacy))
    await start({ name: "Older address" })
    await submit.click()
    assert.match(await dialog.locator(".form-error").innerText(), /provider address/i)
    assert.doesNotMatch(await dialog.innerText(), /HIDDEN_EXAMPLE/)
    await discard()
    change(hide)
    await start({ name: "Masked" })
    await submit.click()
    assert.match(await dialog.locator(".form-error").innerText(), /provider address/i)
    assert.doesNotMatch(await dialog.innerText(), /HIDDEN_EXAMPLE/)
    await discard()
    change(unhide)
    await start({ name: "Changed", instructions: "Do basic cleanup first." })
    await submit.click()
    assert.match(await dialog.locator(".form-error").innerText(), /rephrase/i)
    await field("instructions").fill("Do simple cleanup first.")
    await review()
    change(hide)
    const earlier = sent.length
    await submit.click()
    await dialog
      .getByText(/provider address/i)
      .first()
      .waitFor()
    await field("name").waitFor()
    assert.equal(await field("instructions").inputValue(), "Do simple cleanup first.")
    assert.doesNotMatch(await dialog.innerText(), /HIDDEN_EXAMPLE/)
    assert.equal(sent.length, earlier + 1)
    assert.equal((await state()).active, false)
    await discard()
    change(unhide)
    sent.splice(0)

    // A long paste must retain its ending for correction in the form.
    await start({ name: "Shorten" })
    const initialModel = await field("model").inputValue()
    for (const invalid of [" ", "model "]) {
      await field("model").fill(invalid)
      await submit.click()
      assert.match(await dialog.locator(".form-error").innerText(), /model ID without surrounding spaces/)
      assert.equal(await field("model").inputValue(), invalid)
      assert.equal(sent.length, 0)
    }
    await field("model").fill(initialModel)
    for (const [key, max] of [
      ["instructions", 8000],
      ["role", 80],
      ["name", 48],
      ["model", 200],
    ]) {
      const original = await field(key).inputValue()
      const input = "x".repeat(max) + " and keep the original"
      await field(key).fill(input)
      assert.equal((await field(key).inputValue()).length, input.length, key)
      await submit.click()
      assert.match(await dialog.locator(".form-error").innerText(), new RegExp(String(max)))
      assert.equal(await field(key).inputValue(), input)
      assert.equal(await field(key).evaluate((e) => document.activeElement === e), true)
      await field(key).fill(original)
    }
    const boundary = "x".repeat(7998) + "🙂"
    await field("instructions").fill(boundary)
    await review()
    assert.equal((await request()).instructions, boundary)
    await discard()
    assert.equal(sent.length, 0)

    change((settings) => {
      settings.providers[0].pricing = {
        small: { input_per_mtok: 0 },
        free: { input_per_mtok: 0, output_per_mtok: 0 },
      }
    })
    await start({ name: "Prices", max_cost: "0.15" })
    await review()
    assert.match(await facts.innerText(), /needs both prices/i)
    await page.locator("#rtDeployBack").click()
    await field("model").fill("free")
    await review()
    assert.doesNotMatch(await facts.innerText(), /needs both prices/i)
    await page.locator("#rtDeployBack").click()
    await field("max_cost").fill("0")
    await review()
    assert.match(await facts.innerText(), /zero cost limit blocks/i)
    await page.locator("#rtDeployBack").click()
    await field("max_cost").fill("0.15")
    await field("provider").selectOption("other")
    await review()
    assert.match(await facts.innerText(), /needs both prices/i)
    await page.locator("#rtDeployBack").click()
    await field("max_cost").fill("")
    await review()
    assert.doesNotMatch(await facts.innerText(), /needs both prices/i)
    await discard()
    change((settings) => {
      delete settings.providers[0].pricing
    })
    assert.equal(sent.length, 0)

    // An idle project stays idle after a refusal, and an unrelated change costs nothing that was typed.
    const typed = {
      name: "careful",
      role: "Fixes the login page",
      model: "large",
      instructions: "Start with the failing test.\nKeep <i>the</i> public API.",
      max_tokens: "1500",
      max_cost: "0.25",
      max_tool_calls: "7",
      max_runtime_min: "0.5",
    }
    await start(typed)
    await field("provider").selectOption("other")
    await field("reasoning_effort").selectOption("high")
    await field("communication").selectOption("team")
    await field("execution_mode").selectOption("supervised")
    await field("workspace").selectOption("isolated")
    await field("tool_run_command").uncheck()
    const values = () =>
      dialog.evaluate((form) =>
        [...form.elements]
          .filter((el) => el.name)
          .map((el) => [el.name, el.type === "checkbox" ? el.checked : el.value]),
      )
    const entered = await values()
    // The second half of a double-click falls on the Deploy button of the review that has just opened.
    await submit.dblclick()
    await title.filter({ hasText: "Review deployment" }).waitFor()
    await page.waitForTimeout(300)
    assert.equal(sent.length, 0, "a double-click on Review deploys nothing")
    const reviewed = await request()
    const advertised = await facts.innerText()
    assert.match(advertised, /report_task/)
    assert.match(advertised, /send_message/)
    await page.locator("#rtDeployBack").click()
    assert.deepEqual(await values(), entered, "Back returns to the same entries")
    await review()
    assert.deepEqual(await request(), reviewed)
    await page.locator("#rtDeployBack").click()
    await field("workspace").selectOption("shared")
    await review()
    change((settings) => (settings.runtime.max_agents = 9))
    await submit.click()
    await stale.waitFor()
    assert.equal((await state()).active, false, "a refused deployment must not start an idle runtime")
    assert.match(await changes.innerText(), /Nothing shown in this review changed.*runtime limits/s)
    assert.equal(await dialog.locator("b, i").count(), 0, "names and instructions are text")
    const { isolated, ...expected } = reviewed
    assert.equal(isolated, true)
    assert.deepEqual(await request(), expected)
    // Neither the key that sent the last request nor a click without the new confirmation sends another one.
    assert.equal(await page.evaluate(() => document.activeElement.id), "rtDeployStale")
    for (const key of ["Enter", "Space"]) await page.keyboard.press(key)
    assert.equal(await field("reviewed").isChecked(), false)
    await submit.click()
    await page.waitForTimeout(200)
    assert.equal(sent.length, 1)
    await field("reviewed").check()
    await submit.click()
    await dialog.waitFor({ state: "detached" })
    assert.equal(sent.length, 2)
    assert.notEqual(sent[0].expected_revision, sent[1].expected_revision)
    const careful = await worker("careful")
    assert.deepEqual(
      [careful.role, careful.provider, careful.model, careful.reasoning_effort, careful.communication],
      [typed.role, "other", "large", "high", "team"],
    )
    assert.deepEqual([careful.execution_mode, careful.permission_profile], ["supervised", "trusted"])
    assert.deepEqual([...careful.tools].sort(), ["read_file", "write_file"])
    for (const name of [...careful.effective_tools.workspace, ...careful.effective_tools.baseline])
      assert.ok(advertised.includes(name), name + " was in the first review")
    assert.deepEqual(careful.limits, {
      max_tokens: 1500,
      max_cost: 0.25,
      max_tool_calls: 7,
      max_runtime_ms: 30000,
      max_steps_per_turn: 40,
    })

    // The template changes under an entry, then the settings change again during the new review. What the operator set
    // stays. What the form had only copied follows the template, so an earlier and wider permission is never sent.
    await start({ name: "merged", role: "My role" })
    await field("communication").selectOption("team")
    await field("tools_mode").check()
    await field("tool_run_command").uncheck()
    await review()
    assert.doesNotMatch(await facts.innerText(), /report_task|send_message/)
    assert.match(await facts.innerText(), /cannot submit a task report/)
    change((settings) => {
      settings.templates = [
        validTemplate({
          ...builder,
          role: "Senior builder",
          instructions: "Ask before touching the database.",
          model: "template-default",
          limits: { ...builder.limits, max_runtime_ms: 3601250 },
          permission_profile: "read_only",
          communication: "team",
          tools: ["read_file", "edit_file", "run_command"],
        }),
      ]
      settings.defaults.worker_limits.max_tokens = 5000
    })
    await submit.click()
    await stale.waitFor()
    const first = await changes.innerText()
    for (const expected of [/trusted.*read only/s, /1,000,000.*5,000/s, /Senior builder.*Your choice stays: My role/s])
      assert.match(first, expected)
    await changes.locator("summary").click()
    assert.match(await changes.innerText(), /Make the change that was asked for\./)
    assert.match(await dialog.innerText(), /Ask before touching the database\./)
    assert.match(await facts.innerText(), /5,000 \(worker default\)/)
    assert.match(await facts.innerText(), /3,601,250 ms \(template\)/)
    assert.match(await facts.innerText(), /template-default \(template\)/)
    let next = await request()
    assert.deepEqual([next.role, next.permission_profile, next.limits], ["My role", "read_only", undefined])
    assert.deepEqual([...next.tools].sort(), ["edit_file", "read_file"])
    assert.equal(next.tools_mode, "listed")
    await field("reviewed").check()
    change((settings) => {
      settings.templates[0].limits.max_tool_calls = 20
      settings.providers[0].base_url = base_url + "/moved"
    })
    await submit.click()
    await changes.filter({ hasText: "/moved" }).waitFor()
    assert.equal(await field("reviewed").isChecked(), false, "every change needs its own confirmation")
    assert.match(await changes.innerText(), /Max tool calls\s+50.*20/s)
    assert.doesNotMatch(await changes.innerText(), /5,000/, "only what changed since the last review")
    assert.equal((await state()).agents.filter((agent) => agent.name === "merged").length, 0)
    await fits()
    // Going back to edit does not turn this into a first review: the comparison and the decision come back, unticked.
    await field("reviewed").check()
    await page.locator("#rtDeployBack").click()
    assert.equal(await field("communication").inputValue(), "team")
    assert.equal(await field("tools_mode").isChecked(), true)
    await field("max_cost").fill("0.5")
    await review()
    assert.match(await changes.innerText(), /Cost warning\s+None.*needs both prices/s)
    await page.locator("#rtDeployBack").click()
    await field("max_cost").fill("")
    await review()
    assert.doesNotMatch(await facts.innerText(), /needs both prices/i)
    await page.locator("#rtDeployBack").click()
    await field("max_cost").fill("0.5")
    await review()
    assert.match(await changes.innerText(), /your own edits.*\/moved.*Max cost \(USD\)\s+No limit.*0\.5/s)
    assert.equal(await field("reviewed").isChecked(), false)
    await submit.click()
    await page.waitForTimeout(200)
    assert.equal(sent.length, 4)
    await field("reviewed").check()
    change((settings) => (settings.templates[0].communication = "master_only"))
    await submit.click()
    await changes.filter({ hasText: "Your choice stays: team" }).waitFor()
    assert.equal((await request()).communication, "team", "a choice stays theirs after the template agreed with it")
    await field("reviewed").check()
    await submit.click()
    await dialog.waitFor({ state: "detached" })
    assert.equal(sent.length, 6)
    const merged = await worker("merged")
    assert.deepEqual([merged.role, merged.permission_profile], ["My role", "read_only"])
    assert.deepEqual([merged.communication, merged.limits.max_cost], ["team", 0.5])
    assert.deepEqual([...merged.tools].sort(), ["edit_file", "read_file"])
    assert.deepEqual(merged.effective_tools.baseline, [])
    assert.deepEqual([...merged.effective_tools.workspace].sort(), ["edit_file", "read_file"])
    assert.deepEqual([merged.limits.max_tokens, merged.limits.max_tool_calls], [5000, 20])
    assert.deepEqual([merged.model, merged.limits.max_runtime_ms], ["template-default", 3601250])

    // A template that is gone or can no longer be shown is never replaced by another one.
    for (const [reason, templates] of [
      ["is no longer available", []],
      ["now contains hidden text", [validTemplate({ ...builder, instructions: "Use token=HIDDEN_EXAMPLE here." })]],
    ]) {
      change((settings) => (settings.templates = [validTemplate(builder)]))
      await start({ name: "homeless", role: "Kept role", instructions: "Kept addition", max_runtime_min: "0.5" })
      await field("tool_write_file").uncheck()
      await review()
      change((settings) => (settings.templates = templates))
      const count = sent.length
      await submit.click()
      await dialog.filter({ hasText: "Template builder " + reason }).waitFor()
      assert.equal(await field("template").inputValue(), "")
      assert.equal(await dialog.locator("#rtTemplateInstructions").inputValue(), "")
      assert.doesNotMatch(await page.locator("#modalRoot").innerHTML(), /HIDDEN_EXAMPLE/)
      await submit.click()
      assert.equal(await title.innerText(), "Deploy a runtime agent", "a template has to be chosen")
      await field("template").selectOption("general")
      assert.deepEqual(
        [await field("role").inputValue(), await field("instructions").inputValue()],
        ["Kept role", "Kept addition"],
      )
      assert.equal(await field("max_runtime_min").inputValue(), "0.5")
      assert.equal(await field("tool_write_file").isChecked(), false)
      assert.match(await dialog.locator("#rtDeployKept").innerText(), /role, tools/)
      await review()
      assert.match(await changes.innerText(), /Template\s+Builder.*general/s)
      assert.equal(await field("reviewed").isChecked(), false)
      assert.equal((await request()).template, "general")
      assert.equal(sent.length, count + 1)
      // Closing asks first, and keeps the review when the operator changes their mind.
      await page.locator("#modalCancel").click()
      await page.locator("#modalKeep").click()
      assert.equal((await request()).role, "Kept role")
      await discard()
    }
    change((settings) => (settings.templates = [validTemplate(builder)]))

    // Other connection settings of the same provider are named, and the longest names fit every size.
    const long = "p".repeat(48)
    change((settings) => settings.providers.push({ ...settings.providers[1], id: long }))
    await start({ name: "n".repeat(48), model: "m".repeat(200), role: "r".repeat(80), instructions: "i".repeat(400) })
    await field("provider").selectOption(long)
    await review()
    change((settings) => (settings.providers[2].credential = { source: "env", name: KEY }))
    await submit.click()
    await changes.filter({ hasText: "Other connection settings changed: credential" }).waitFor()
    await fits()
    await discard()
    change((settings) => settings.providers.pop())

    // A provider that is gone does not turn into the runtime default.
    await start({ name: "unprovided" })
    await field("provider").selectOption("other")
    await review()
    change((settings) => settings.providers.pop())
    await submit.click()
    await dialog.filter({ hasText: "Provider other is no longer available" }).waitFor()
    assert.equal(await field("provider").inputValue(), "other")
    await submit.click()
    await dialog.locator(".form-error").filter({ hasText: "not available" }).waitFor()
    await field("provider").selectOption("")
    await review()
    assert.equal((await request()).provider, undefined)
    await discard()

    // Settings that cannot be read after the refusal: the entries stay, and asking again only reads.
    await start({ name: "patient", instructions: "Kept addition" })
    await review()
    change((settings) => (settings.runtime.max_agents = 10))
    const good = readFileSync(settingsFile())
    await intercept("POST", "damage")
    let count = sent.length
    await submit.click()
    await submit.filter({ hasText: "Check settings again" }).waitFor()
    assert.match(await dialog.locator(".form-error").innerText(), /nothing was deployed/)
    assert.equal(await page.locator("#rtDeployBack").count(), 0, "no way around the review that is still missing")
    assert.equal((await request()).instructions, "Kept addition")
    await submit.click()
    await submit.filter({ hasText: "Check settings again" }).waitFor()
    writeFileSync(settingsFile(), good)
    await submit.click()
    await stale.waitFor()
    assert.equal(sent.length, count + 1)
    assert.equal((await request()).instructions, "Kept addition")
    assert.equal(await page.locator("#rtDeployBack").count(), 1)
    await discard()

    // A lost answer is not a refusal: the agent exists, and this dialog cannot deploy a second one.
    for (const mode of ["lost", "unconfirmed", "throws", "generic", "mismatch", "missing"]) {
      await start({ name: "unsure " + mode })
      await review()
      await intercept("POST", mode)
      count = sent.length
      await submit.click()
      await dialog.locator(".form-error").filter({ hasText: "may already be deployed" }).waitFor()
      for (const control of [submit, page.locator("#rtDeployBack")]) assert.equal(await control.isDisabled(), true)
      await dialog.evaluate((form) => form.requestSubmit())
      await page.waitForTimeout(200)
      assert.equal(sent.length, count + 1)
      await worker("unsure " + mode)
      await discard()
    }

    // An empty template inherits reporting. An explicit text-only choice stays exact,
    // even if the stored template changes to empty while a review is open.
    change((settings) => {
      settings.runtime.max_agents = 18
      settings.templates = [validTemplate({ ...builder, tools: [] })]
    })
    await start({ name: "Inherited" })
    await review()
    assert.equal(Object.hasOwn(await request(), "tools"), false)
    assert.match(await facts.innerText(), /report_task/)
    await submit.click()
    await dialog.waitFor({ state: "detached" })
    const inherited = await worker("Inherited")
    assert.deepEqual(inherited.effective_tools.workspace, [])
    assert.ok(inherited.effective_tools.baseline.includes("report_task"))

    await start({ name: "No tools" })
    await field("tools_mode").check()
    await review()
    assert.deepEqual((await request()).tools, [])
    assert.match(await facts.innerText(), /cannot submit a task report/)
    await submit.click()
    await dialog.waitFor({ state: "detached" })
    assert.deepEqual((await worker("No tools")).effective_tools.baseline, [])

    change((settings) => (settings.templates = [validTemplate(builder)]))
    await start({ name: "Deliberately cleared" })
    for (const tool of builder.tools) await field("tool_" + tool).uncheck()
    await review()
    assert.deepEqual((await request()).tools, [])
    change((settings) => (settings.templates = [validTemplate({ ...builder, tools: [] })]))
    await submit.click()
    await stale.waitFor()
    assert.deepEqual((await request()).tools, [])
    assert.match(await facts.innerText(), /cannot submit a task report/)
    await discard()
    change((settings) => (settings.templates = [validTemplate(builder)]))

    // An answer that arrives after a project change opens nothing here.
    await start({ name: "elsewhere" })
    await review()
    change((settings) => (settings.runtime.max_agents = 11))
    await intercept("POST", "hold")
    count = sent.length
    await submit.click()
    await page.waitForFunction(() => window.__release)
    await page.evaluate(() => {
      ++projectEpoch
      window.__release()
    })
    await page.locator("#toastRoot .toast").filter({ hasText: "The project changed" }).waitFor()
    assert.equal(await stale.count(), 0)
    await page.locator("#rtDeployBack").click()
    assert.equal(await title.innerText(), "Review deployment", "these entries do not open a form in another project")
    await submit.click()
    assert.equal(await title.innerText(), "Review deployment")
    assert.equal(sent.length, count + 1, "an entry never reaches another project")
    assert.equal((await state()).agents.filter((agent) => agent.name === "elsewhere").length, 0)
    assert.deepEqual(errors, [])
  } catch (error) {
    console.error(
      await page
        .locator("body")
        .innerText()
        .catch(() => "no page"),
    )
    throw error
  } finally {
    await page.close()
    await server.close()
  }
  console.log("ok deployment review, " + (native ? "desktop contract" : "browser"))
}

async function prices(browser, native, mode) {
  const base = join(root, (native ? "prices-native-" : "prices-ui-") + mode.replaceAll(" ", "-"))
  const project = join(base, "project"),
    storage = join(base, "storage")
  for (const dir of [project, storage]) mkdirSync(dir, { recursive: true })
  process.env.OPENCOMMS_CONFIG_DIR = join(base, "config")
  const initial = readSettings().settings
  const model = "local-<b>example</b>",
    other = "other"
  initial.providers = [
    {
      id: "desk",
      kind: "openai-compatible",
      base_url,
      default_model: model,
      credential: { source: "none" },
      headers: { "X-Dept": "not-on-screen" },
      pricing: { [model]: { input_per_mtok: 1 }, [other]: { input_per_mtok: 2, output_per_mtok: 4 } },
    },
  ]
  initial.master.provider = "desk"
  initial.master.model = model
  saveSettings(initial)
  let host
  const server = await startGuiServer({
    lifecycle: {
      onStopped() {},
      runtimeHost(value) {
        host = value
      },
    },
    hostname: "127.0.0.1",
    port: 0,
    ...(mode === "no project" ? {} : { projectDir: project }),
    ...(native ? { bridgeStorageDir: storage } : {}),
  })
  const { bridge, page, enter, errors } = await connect(browser, native, server)
  const stored = () => readSettings().settings.providers[0]
  const editor = page.locator('[data-rt-prices="desk"]')
  const dialog = page.locator("#modalForm"),
    title = page.locator("#modalTitle")
  const primary = dialog.locator("[type=submit]"),
    field = (id) => page.locator("#rtPrice" + id)
  const review = async () => {
    await primary.click()
    await title.filter({ hasText: "Review price" }).waitFor()
  }
  const apply = async () => {
    for (let i = 0; i < 20 && (await page.locator("#reviewNext").isVisible()); i++)
      await page.locator("#reviewNext").click()
    await primary.click()
  }
  const fits = async () => {
    for (const width of [1200, 360, 320]) {
      await page.setViewportSize({ width, height: 700 })
      const wide = await page.evaluate(() =>
        [...document.querySelectorAll(".modal, .modal *")]
          .filter(
            (el) =>
              el.scrollWidth > el.clientWidth + 1 && getComputedStyle(el).display !== "inline" && !el.matches("input"),
          )
          .map((el) => el.id || el.className || el.tagName),
      )
      assert.deepEqual(wide, [], "price dialog at " + width)
    }
    await page.setViewportSize({ width: 1200, height: 800 })
  }
  try {
    if (mode === "running") assert.equal((await bridge("runtime_control", { action: "activate" })).ok, true)
    requests.length = 0
    await enter()
    await page.locator('[data-nav="runtime-settings"]').click()
    await editor.waitFor()
    await page.evaluate(() => {
      window.priceChanges = []
      const request = api
      api = async (path, options) => {
        if (window.losePriceReply && window.losePriceRead && path === "/api/runtime")
          return { ok: false, message: "Read unavailable", code: "temporarily_unavailable" }
        const data = options?.body && JSON.parse(options.body)
        if (path !== "/api/runtime/settings" || !data?.model_pricing) return request(path, options)
        window.priceChanges.push(data)
        const result = await request(path, options)
        if (window.losePriceReply) return { ok: false, message: "lost reply", code: "outcome_uncertain" }
        return result
      }
    })
    const writes = () => page.evaluate(() => window.priceChanges)
    const otherDraft = page.locator('#rtMasterForm [name="model"]')
    await otherDraft.fill("not-saved-yet")
    await editor.click()
    assert.equal(await field("Model").inputValue(), model)
    assert.equal(await field("Input").inputValue(), "1")
    assert.equal(await field("Output").inputValue(), "")
    assert.match(await dialog.innerText(), /unknown/)
    assert.equal(await dialog.locator("b").filter({ hasText: "example" }).count(), 0)
    await fits()
    await field("Model").fill("x".repeat(201))
    assert.equal((await field("Model").inputValue()).length, 201, "an overlong ID is never changed to a valid prefix")
    await field("Input").fill("1")
    await field("Output").fill("2")
    await primary.click()
    await dialog
      .locator(".form-error")
      .filter({ hasText: /model ID/ })
      .waitFor()
    await field("Model").fill(model)
    await field("Output").fill("1e-400")
    await primary.click()
    await dialog.locator(".form-error").filter({ hasText: /rate/i }).waitFor()
    await field("Output").fill("0.5")
    await review()
    await fits()
    assert.match(await dialog.innerText(), /Input 1 · Output 0.5/)
    assert.doesNotMatch(await dialog.innerText(), /not-on-screen/)
    assert.equal((await writes()).length, 0)
    await field("Edit").click()
    assert.equal(await field("Output").inputValue(), "0.5")
    await review()
    await apply()
    await dialog.waitFor({ state: "detached" })
    assert.deepEqual(stored().pricing[model], { input_per_mtok: 1, output_per_mtok: 0.5 })
    assert.equal(await otherDraft.inputValue(), "not-saved-yet")
    assert.equal(readSettings().settings.master.model, model)
    assert.equal(stored().headers["X-Dept"], "not-on-screen")
    await editor.click()
    await field("Model").fill("manual")
    assert.equal(await field("Input").inputValue(), "")
    await field("Input").fill("0")
    await field("Output").fill("0")
    await review()
    assert.match(await dialog.innerText(), /Free/)
    const changed = readSettings().settings
    changed.defaults.context_window = 4096
    saveSettings(changed)
    await apply()
    await title.filter({ hasText: "Settings changed" }).waitFor()
    assert.equal(stored().pricing.manual, undefined)
    assert.equal((await writes()).length, 2)
    await field("Retry").click()
    assert.equal(await field("Output").inputValue(), "0")
    await review()
    await apply()
    await dialog.waitFor({ state: "detached" })
    assert.equal(readSettings().settings.defaults.context_window, 4096)
    assert.deepEqual(stored().pricing.manual, { input_per_mtok: 0, output_per_mtok: 0 })
    await editor.click()
    await field("Model").fill("manual")
    await field("Remove").check()
    await review()
    assert.match(await dialog.innerText(), /Remove price/)
    await page.evaluate((lost) => {
      window.losePriceRead = lost
      window.losePriceReply = true
    }, mode === "idle project")
    await apply()
    await title.filter({ hasText: "Price change unconfirmed" }).waitFor()
    const latest = dialog.locator(".rt-price-value").filter({ hasText: "Latest read" })
    assert.match(await latest.innerText(), mode === "idle project" ? /Unavailable/ : /No price set/)
    await dialog.evaluate((f) => f.requestSubmit())
    await page.waitForTimeout(100)
    const changes = await writes()
    assert.equal(changes.length, 4)
    assert.ok(changes.every((c) => c.expected_revision && Object.keys(c).length === 2))
    assert.equal(stored().pricing.manual, undefined)
    assert.deepEqual(stored().pricing[other], { input_per_mtok: 2, output_per_mtok: 4 })
    assert.deepEqual(requests, [])
    assert.equal(!!host.open, mode === "running")
    assert.deepEqual(errors, [])
  } finally {
    await page.close()
    await server.close()
  }
  console.log("ok model prices, " + mode + ", " + (native ? "desktop contract" : "browser"))
}

let browser
try {
  browser = await chromium.launch({ channel: process.env.OPENCOMMS_BROWSER_CHANNEL || "chrome", headless: true })
  for (const mode of ["no project", "idle project", "running"])
    for (const native of [false, true]) await walkthrough(browser, native, mode)
  for (const mode of ["no project", "idle project", "running"])
    for (const native of [false, true]) await prices(browser, native, mode)
  for (const native of [false, true]) await deployments(browser, native)
} finally {
  await browser?.close()
  provider.closeAllConnections()
  provider.close()
  rmSync(root, { recursive: true, force: true, maxRetries: 4 })
}
