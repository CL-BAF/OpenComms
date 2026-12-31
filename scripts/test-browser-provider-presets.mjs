/** Real Chrome and a real console: a local server's usual values can start a new provider. Filling the form saves nothing and
 * asks nobody, a stored provider keeps its key and model, and an unsaved entry is replaced only when agreed. Native mode
 * emulates the Tauri transport, not a packaged WebView. */
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { pathToFileURL } from "node:url"
const dist = resolve(process.argv[2] || join(import.meta.dirname, "../dist"))
const load = (name) => import(pathToFileURL(join(dist, name + ".js")).href)
const { startGuiServer } = await load("gui/server")
const { dispatchBridgeCommand } = await load("orchestrator/bridge")
const { readSettings, saveSettings, settingsFile } = await load("runtime/settings")
const { PROVIDER_PRESETS } = await load("runtime/provider-presets")
const pkg = process.env.OPENCOMMS_PLAYWRIGHT_PATH
const { chromium } = await (pkg ? import(pathToFileURL(pkg).href) : import("playwright"))
const root = mkdtempSync(join(tmpdir(), "opencomms-provider-presets-"))
const [ollama, llama, vllm] = PROVIDER_PRESETS
const none = { source: "none" }

async function walkthrough(browser, native, mode) {
  const base = join(root, (native ? "native-" : "browser-") + mode.replaceAll(" ", "-"))
  const [project, storage] = ["project", "storage"].map((name) => join(base, name))
  for (const dir of [project, storage]) mkdirSync(dir, { recursive: true })
  process.env.OPENCOMMS_CONFIG_DIR = join(base, "config")
  // A provider with a key and a model, under the ID that a starting point suggests.
  const kept = {
    ...ollama.values,
    credential: { source: "env", name: "OPENCOMMS_TEST_UNSET" },
    default_model: "chosen",
    headers: { "X-Label": "routing-value" },
    timeout_ms: 24000,
    max_retries: 0,
    pricing: { chosen: { input_per_mtok: 7.5 } },
  }
  const initial = readSettings().settings
  initial.providers = [kept]
  saveSettings(initial)
  const server = await startGuiServer({
    hostname: "127.0.0.1",
    port: 0,
    ...(mode === "no project" ? {} : { projectDir: project }),
    ...(native ? { bridgeStorageDir: storage } : {}),
  })
  // Requests to an address used here are recorded and stopped, because a real server on this computer may own it.
  const network = globalThis.fetch
  const servers = ["127.0.0.1:8080", "127.0.0.1:9", ...PROVIDER_PRESETS.map((p) => new URL(p.values.base_url).host)]
  const reached = []
  globalThis.fetch = async (input, init) => {
    const url = new URL(String(input?.url ?? input))
    if (!servers.includes(url.host)) return network(input, init)
    reached.push(url.href)
    throw new TypeError("stopped by the test")
  }
  const bridge = async (cmd, args) => {
    const id = crypto.randomUUID()
    const deps = { ...server.bridgeDeps(), getCoreDeps: server.bridgeDeps, write() {}, error() {} }
    return { ...(await dispatchBridgeCommand(deps, { id, cmd, args })), id, request_id: id, operation: cmd }
  }
  const page = await browser.newPage({ viewport: { width: 1200, height: 800 } })
  page.setDefaultTimeout(10000)
  const errors = []
  page.on("pageerror", (error) => errors.push(error.message))
  // A browser that cannot read a field's pattern ignores it, and says so only here.
  page.on("console", (message) => message.text().includes("Pattern attribute") && errors.push(message.text()))
  if (native) {
    await page.exposeFunction("__fixture", bridge)
    await page.addInitScript(() => {
      window.__TAURI__ = {
        core: {
          invoke: (cmd, payload) =>
            window.__fixture(cmd === "orchestrator_invoke" ? payload.cmd : cmd, payload?.args || {}),
        },
      }
    })
  }
  const pick = page.locator("#rtPreset")
  const use = page.locator("#rtPresetUse")
  const note = page.locator("#rtPresetNote")
  const field = (name) => page.locator('#rtProviderForm [name="' + name + '"]')
  const submit = page.locator('#rtProviderForm button[type="submit"]')
  const dialog = page.locator("#modalForm")
  const providers = () => readSettings().settings.providers
  const stored = () => readFileSync(settingsFile(), "utf8")
  const form = () =>
    page.evaluate(() =>
      Object.fromEntries(
        Array.from(new FormData(document.getElementById("rtProviderForm"))).filter(([, value]) => value !== ""),
      ),
    )
  const toast = (pattern) => page.locator("#toastRoot .toast").filter({ hasText: pattern }).first().waitFor()
  const focused = () => page.evaluate(() => document.activeElement.id || document.activeElement.name)
  // The console's own refresh waits while a field is in use. One that the operator asks for does not.
  const redraw = async (asked) => {
    const drawn = await page.locator("#rtProviderForm").elementHandle()
    await page.evaluate(async (asked) => {
      prefs.refresh = 5
      await refreshCurrent(asked)
      prefs.refresh = 0
    }, asked)
    return !(await drawn.evaluate((el) => el.isConnected))
  }
  const startAfresh = async () => {
    const old = await page.locator("#rtProviderForm").elementHandle()
    await page.locator("#rtSetRefresh").click()
    await old.waitForElementState("hidden")
    await page.locator("#rtProviderForm").waitFor()
  }
  const saved = async (count) => {
    for (let i = 0; i < 50 && providers().length !== count; i++) await new Promise((done) => setTimeout(done, 100))
    assert.equal(providers().length, count)
    // The page draws the saved settings after the file is written.
    await page
      .locator("[data-rt-ptest]")
      .nth(count - 1)
      .waitFor()
  }
  const fill = async (preset) => {
    await pick.selectOption(preset.id)
    await use.click()
  }
  try {
    if (mode === "running") {
      const started = await bridge("runtime_control", { action: "activate" })
      assert.equal(started.ok, true, started.message)
    }
    const origin = "http://127.0.0.1:" + server.port
    await page.goto(native ? origin : origin + "/#ticket=" + server.issueTicket())
    await page.locator("#view h2, #chooseProject").first().waitFor()
    // Refreshes are asked for below, so that none replaces the page between two steps.
    await page.evaluate(() => {
      prefs.refresh = 0
      consoleLink.configureRefresh()
    })
    await page.locator('[data-nav="runtime-settings"]').click()
    await page.locator("#rtProviderForm").waitFor()
    const before = stored()

    // Nothing is chosen for the operator. Choosing shows the advice as text and leaves the form alone.
    assert.deepEqual(await pick.locator("option").allTextContents(), ["Choose a server", "Ollama", "llama.cpp", "vLLM"])
    const source = field("credential_source")
    assert.equal(await source.count(), 1, "choose a credential source independently of the name")
    assert.deepEqual(await source.locator("option").allTextContents(), [
      "No credential",
      "Saved credential",
      "Environment variable",
    ])
    assert.equal(await field("credential").isVisible(), false)
    assert.equal(await note.innerText(), "")
    await use.click()
    await toast("Choose a server first")
    for (const preset of PROVIDER_PRESETS) {
      await pick.selectOption(preset.id)
      const shown = await note.innerText()
      for (const text of [preset.values.base_url, preset.source, ...preset.advice])
        assert.ok(shown.includes(text), text)
      assert.equal(shown.includes("already saved"), preset === ollama)
      assert.deepEqual(await form(), { kind: "openai-compatible" })
    }
    assert.equal(await page.locator("#rtPresetNote a").count(), 0)

    // By keyboard, and through a background refresh with the keyboard on any of the controls.
    await pick.focus()
    await page.keyboard.type("ll")
    await page.keyboard.press("Tab")
    assert.equal(await focused(), "rtPresetUse")
    await page.keyboard.press("Enter")
    await toast("Not saved yet. Check the address")
    assert.equal(await focused(), "base_url")
    assert.equal(await redraw(false), false, "a field in use is left alone")
    assert.equal(await focused(), "base_url")
    for (const [el, asked] of [
      [use, false],
      [use, true],
      [pick, true],
    ]) {
      await el.focus()
      const at = await focused()
      assert.equal(await redraw(asked), true)
      assert.equal(await focused(), at)
      assert.deepEqual(await form(), llama.values)
      assert.equal(await pick.inputValue(), llama.id)
      assert.match(await note.innerText(), /port 8080/)
    }
    // Switching between untouched starting points asks nothing.
    await fill(vllm)
    assert.deepEqual(await form(), vllm.values)
    await fill(llama)
    assert.deepEqual(await form(), llama.values)
    assert.equal(await dialog.count(), 0)
    assert.equal(stored(), before, "nothing is saved by choosing or filling")

    // Enter in the address saves the reviewed values, as the command line would.
    await field("base_url").fill("http://127.0.0.1:8080/v1")
    await page.keyboard.press("Enter")
    await saved(2)
    assert.deepEqual(providers(), [kept, { ...llama.values, base_url: "http://127.0.0.1:8080/v1", credential: none }])

    // A stored provider is never the target: its ID is left out, and the form cannot be sent without another one.
    await startAfresh()
    assert.equal(await pick.inputValue(), "")
    assert.equal(await note.innerText(), "")
    const two = stored()
    await fill(ollama)
    await toast("ollama is already in use")
    assert.equal(await focused(), "id")
    assert.deepEqual(await form(), { kind: ollama.values.kind, base_url: ollama.values.base_url })
    assert.match(await note.innerText(), /already saved.*check the credential source and default model/)
    for (const id of ["", "Ollama", "bad id!", "-ollama"]) {
      await field("id").fill(id)
      await submit.click()
      assert.equal(await field("id").evaluate((el) => el.checkValidity()), false, id)
    }
    assert.equal(stored(), two)
    await field("id").fill("second_ollama-2")
    await submit.click()
    await saved(3)
    assert.deepEqual(providers()[0], kept)
    assert.deepEqual(providers()[2], { ...ollama.values, id: "second_ollama-2", credential: none })

    // An entry of the operator's own is replaced only when agreed, and then as a whole: no credential is left behind.
    await startAfresh()
    const own = {
      id: "hosted",
      kind: "anthropic",
      base_url: "https://user:sample-pass@example.invalid",
      credential_source: "store",
      credential: "k1",
    }
    for (const [name, value] of Object.entries(own))
      if (name === "kind" || name === "credential_source") await field(name).selectOption(value)
      else await field(name).fill(value)
    await fill(vllm)
    await dialog.filter({ hasText: "hosted" }).filter({ hasText: vllm.values.base_url }).waitFor()
    assert.doesNotMatch(await dialog.innerText(), /sample-pass/)
    await page.locator("#modalCancel").click()
    await dialog.waitFor({ state: "detached" })
    assert.deepEqual(await form(), own)
    await use.click()
    await dialog.locator('[type="submit"]').click()
    await dialog.waitFor({ state: "detached" })
    assert.deepEqual(await form(), vllm.values)
    // One extra value is the operator's too.
    await source.selectOption("store")
    await field("credential").fill("k1")
    await fill(llama)
    await dialog.waitFor()
    await page.locator("#modalCancel").click()
    await dialog.waitFor({ state: "detached" })
    assert.deepEqual(await form(), { ...vllm.values, credential_source: "store", credential: "k1" })
    await source.selectOption("env")
    assert.equal(await field("credential").inputValue(), "", "a saved name cannot silently become a variable")
    assert.equal(await field("credential").getAttribute("list"), null)
    for (const name of ["", "9value", "A-B", "k1 value"]) {
      await field("credential").fill(name)
      assert.equal(await field("credential").evaluate((el) => el.checkValidity()), false)
    }
    await field("credential").fill("AGENT_ENDPOINT_KEY")
    await pick.focus()
    assert.equal(await redraw(true), true)
    assert.equal(await source.inputValue(), "env")
    assert.equal(await field("credential").inputValue(), "AGENT_ENDPOINT_KEY")
    assert.equal(await field("credential").getAttribute("list"), null)
    await fill(llama)
    await dialog.locator('[type="submit"]').click()
    await dialog.waitFor({ state: "detached" })
    assert.deepEqual(
      await form(),
      { kind: llama.values.kind, base_url: llama.values.base_url },
      "no credential left and the occupied ID stays blank",
    )
    assert.equal(await field("credential").isVisible(), false)
    await source.selectOption("store")
    assert.equal(await field("credential").inputValue(), "")
    assert.equal(await field("credential").getAttribute("list"), "rtCredNames")

    // A subset of a preset is not an untouched fill. Preserve partial entries and intentional deletions.
    for (const edit of ["id", "base_url", "cleared", "query", "fragment"]) {
      await startAfresh()
      if (edit === "cleared") {
        await fill(vllm)
        assert.equal(await field("id").inputValue(), vllm.id)
        await field("id").fill("")
      } else if (edit === "query" || edit === "fragment") {
        await field("id").fill("hosted")
        const tail = edit === "query" ? "?option=sample-pass" : "#sample-pass"
        await field("base_url").fill("https://example.invalid/v1" + tail)
        await submit.click()
        await toast("query or fragment")
        assert.ok(!providers().some((p) => p.id === "hosted"))
      } else await field(edit).fill(llama.values[edit])
      const typed = await form()
      await fill(edit === "cleared" ? llama : vllm)
      await dialog.waitFor()
      assert.doesNotMatch(await dialog.innerText(), /sample-pass/)
      await page.locator("#modalCancel").click()
      await dialog.waitFor({ state: "detached" })
      assert.deepEqual(await form(), typed, edit)
    }

    // Another client saves the same ID after the form was filled. Saving compares, and theirs stays.
    await startAfresh()
    await fill(vllm)
    const theirs = { ...vllm.values, credential: { source: "env", name: "THEIRS" }, default_model: "theirs" }
    const settings = readSettings().settings
    settings.providers.push(theirs)
    saveSettings(settings)
    await submit.click()
    await dialog.filter({ hasText: "Settings changed" }).waitFor()
    assert.match(await dialog.locator("textarea").first().inputValue(), /THEIRS/)
    await page.locator("#modalCancel").click()
    await dialog.waitFor({ state: "detached" })
    assert.deepEqual(providers()[3], theirs)

    // While a save is on its way, and after one whose outcome is not known, the form is left alone.
    await startAfresh()
    await field("id").fill("sent")
    await field("base_url").fill("http://127.0.0.1:9/v1")
    await page.evaluate(() => {
      const request = api
      api = async (path, options) => {
        if (path !== "/api/runtime/settings") return request(path, options)
        await new Promise((resolve) => (window.__release = resolve))
        api = request
        return { ok: false, outcome: "unknown", message: "The connection was lost." }
      }
    })
    await submit.click()
    await page.waitForFunction(() => window.__release)
    await fill(llama)
    await toast("being saved")
    await page.evaluate(() => window.__release())
    await page.locator("#rtProviderForm .rt-unknown").waitFor()
    await use.click()
    await toast("outcome of the last save is not known")
    assert.deepEqual(await form(), { id: "sent", kind: "openai-compatible", base_url: "http://127.0.0.1:9/v1" })
    await startAfresh()

    await pick.selectOption(ollama.id)
    for (const width of [1200, 360, 320]) {
      await page.setViewportSize({ width, height: 800 })
      const problems = await page.evaluate(() => {
        const found = document.documentElement.scrollWidth > innerWidth ? ["the page scrolls sideways"] : []
        const panel = document.querySelector("#rtPreset").closest(".panel-block").getBoundingClientRect()
        for (const el of document.querySelectorAll(
          "[data-rt-ptest],[data-rt-pdel], [data-rt-pedit], [data-rt-prices], .rt-provider-list code, .rt-provider-list dd",
        )) {
          const r = el.getBoundingClientRect()
          if (r.left < panel.left || r.right > panel.right + 1 || el.scrollWidth > el.clientWidth + 1)
            found.push(el.tagName + " " + el.innerText.slice(0, 24))
        }
        for (const el of document.querySelectorAll("#rtPreset, #rtPresetUse, #rtPresetNote, #rtPresetNote *")) {
          const r = el.getBoundingClientRect()
          if (r.left < panel.left || r.right > panel.right + 1) found.push(el.id || el.innerText.slice(0, 30))
        }
        return found
      })
      assert.deepEqual(problems, [], "at " + width)
      if (process.env.OPENCOMMS_SHOTS)
        await page
          .locator(".rt-settings > .panel-block")
          .first()
          .screenshot({ path: join(process.env.OPENCOMMS_SHOTS, "presets-" + width + ".png") })
    }
    // Retain a variable reference in the editor without sending a value, including in a running project.
    await startAfresh()
    const edit = page.locator('[data-rt-pedit="ollama"]')
    const cancelEdit = page.locator("#rtProviderCancel")
    assert.equal(await edit.count(), 1, "a saved provider offers Edit")
    const earlier = stored()
    await field("id").fill("unsaved")
    await edit.click()
    await page.locator("#modalTitle").filter({ hasText: "Replace your unsaved entry?" }).waitFor()
    await page.locator("#modalCancel").click()
    assert.equal(await field("id").inputValue(), "unsaved")
    await edit.click()
    await dialog.locator('[type="submit"]').click()
    await dialog.waitFor({ state: "detached" })
    assert.equal(await field("id").isEditable(), false)
    assert.equal(await field("base_url").inputValue(), ollama.values.base_url)
    assert.equal(await source.inputValue(), "env")
    assert.equal(await field("credential").inputValue(), kept.credential.name)
    assert.equal(await field("timeout_ms").inputValue(), "24000")
    await field("base_url").fill("https://another.example.invalid/v1")
    assert.equal(await source.inputValue(), "")
    assert.equal(await field("credential").inputValue(), "")
    assert.match(await page.locator("#rtProviderEditBar").innerText(), /credential/i)
    await cancelEdit.click()
    await dialog.filter({ hasText: "Discard" }).locator('[type="submit"]').click()
    await dialog.waitFor({ state: "detached" })
    assert.equal(await field("id").isEditable(), true)
    assert.deepEqual(await form(), { kind: "openai-compatible" })
    assert.equal(stored(), earlier)
    await edit.click()
    await field("kind").selectOption("anthropic")
    assert.equal(await source.inputValue(), "")
    await pick.focus()
    await redraw(true)
    assert.equal(await source.inputValue(), "")
    assert.equal(await field("credential").inputValue(), "")
    await startAfresh()
    await edit.click()
    await pick.focus()
    await redraw(true)
    assert.equal(await field("id").isEditable(), false)
    assert.equal(await field("credential").inputValue(), kept.credential.name)
    await field("default_model").fill("new-choice")
    await submit.click()
    await dialog.filter({ hasText: "This ID is already saved" }).waitFor()
    assert.doesNotMatch(await dialog.innerText(), /will clear/)
    assert.doesNotMatch(await dialog.innerHTML(), /routing-value/)
    assert.deepEqual(JSON.parse(await dialog.locator("textarea").last().inputValue()).credential, kept.credential)
    await dialog.locator('[type="submit"]').click()
    await dialog.waitFor({ state: "detached" })
    assert.deepEqual(
      providers().find((p) => p.id === ollama.id),
      { ...kept, default_model: "new-choice" },
    )
    await startAfresh()

    // Typing an occupied ID under a different preset must never silently replace a provider.
    await page.setViewportSize({ width: 360, height: 800 })
    await fill(vllm)
    await field("id").fill(ollama.id)
    const beforeEdit = stored()
    await submit.click()
    const replacement = dialog.filter({ hasText: "This ID is already saved" })
    await replacement.waitFor()
    assert.match(
      await replacement.innerText(),
      /will clear the credential reference, default model, headers, pricing, timeout, and retry limit/,
    )
    assert.match(await replacement.locator("textarea").first().inputValue(), /OPENCOMMS_TEST_UNSET/)
    assert.match(await replacement.locator("textarea").last().inputValue(), /8000/)
    await page.locator("#modalCancel").click()
    await dialog.waitFor({ state: "detached" })
    assert.equal(stored(), beforeEdit)
    await submit.click()
    await replacement.waitFor()
    const concurrent = readSettings().settings
    concurrent.providers.find((p) => p.id === ollama.id).default_model = "changed-during-review"
    saveSettings(concurrent)
    await replacement.locator('[type="submit"]').click()
    const compare = dialog.filter({ hasText: "Settings changed" })
    await compare.waitFor()
    assert.match(await compare.innerText(), /will clear the credential reference.*retry limit/s)
    assert.match(await compare.locator("textarea").first().inputValue(), /changed-during-review/)
    assert.equal(providers().find((p) => p.id === ollama.id).default_model, "changed-during-review")
    await compare.locator('[type="submit"]').click()
    await dialog.waitFor({ state: "detached" })
    assert.deepEqual(
      providers().find((p) => p.id === ollama.id),
      { ...vllm.values, id: ollama.id, credential: none },
    )
    assert.deepEqual(reached, [], "no model server is contacted")
    // The operator's own Test is the first request, which also shows that a request would have been seen.
    await page.locator('[data-rt-ptest="llama-cpp"]').click()
    await page
      .locator("#rt-ptest-result-llama-cpp p")
      .filter({ hasNotText: "Checking" })
      .first()
      .waitFor({ state: "attached" })
    assert.deepEqual(reached, ["http://127.0.0.1:8080/v1/models"])
    // A long connection should wrap fully. All actions stay within reach without sideways scrolling.
    const full = readSettings().settings
    const long = {
      id: "w".repeat(48),
      kind: "openai-compatible",
      base_url: "https://example.invalid/" + "a".repeat(415) + "/v1",
      credential: { source: "env", name: "X".repeat(128) },
      default_model: "m".repeat(200),
    }
    full.providers.push(long)
    saveSettings(full)
    await startAfresh()
    const row = page.locator(".rt-provider").filter({ hasText: long.id })
    assert.ok((await row.innerText()).includes(long.base_url))
    await row.locator("[data-rt-pedit]").click()
    assert.equal(await field("id").inputValue(), long.id)
    for (const width of [1200, 768, 420, 360, 320]) {
      await page.setViewportSize({ width, height: 740 })
      assert.ok(
        await page.evaluate(
          () =>
            document.documentElement.scrollWidth <= innerWidth &&
            document.querySelector("#rtProviderForm").scrollWidth <=
              document.querySelector("#rtProviderForm").clientWidth,
        ),
      )
      assert.deepEqual(
        await row.evaluate((el) =>
          [el, ...el.querySelectorAll("*")]
            .filter((node) => node.clientWidth > 0 && node.scrollWidth > node.clientWidth + 1)
            .map((node) => node.tagName + " " + node.className),
        ),
        [],
        "a long entry at " + width,
      )
    }
    // Changes applied by browser autofill may not dispatch input events. Check again before saving.
    await field("base_url").evaluate((el) => {
      el.value = "https://example.invalid/another"
    })
    await submit.click()
    await toast("Connection changed. Check the credential source")
    assert.equal(await source.inputValue(), "")
    assert.equal(await dialog.count(), 0)
    assert.deepEqual(
      providers().find((p) => p.id === long.id),
      long,
    )

    // A URL from a legacy file is not offered for editing as a literal placeholder or with its old key attached.
    const legacy = readSettings().settings
    legacy.providers.push({ ...kept, id: "legacy", base_url: "https://old.example.invalid/v1?route=old-private-value" })
    writeFileSync(settingsFile(), JSON.stringify(legacy))
    await startAfresh()
    await page.locator('[data-rt-pedit="legacy"]').click()
    assert.match(await page.locator("#rtProviderEditBar").innerText(), /stored address is hidden/)
    assert.deepEqual(
      [await field("base_url").inputValue(), await source.inputValue(), await field("credential").inputValue()],
      ["", "", ""],
    )
    assert.ok(!(await page.content()).includes("old-private-value"))
    await field("base_url").fill("https://example.invalid/v1")
    await submit.click()
    await replacement.waitFor()
    assert.doesNotMatch(await dialog.innerHTML(), /old-private-value|routing-value/)
    await page.locator("#modalCancel").click()
    assert.deepEqual(reached, ["http://127.0.0.1:8080/v1/models"])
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
    globalThis.fetch = network
    await page.close()
    await server.close()
  }
}

const browser = await chromium.launch({ channel: process.env.OPENCOMMS_BROWSER_CHANNEL || "chrome", headless: true })
try {
  for (const mode of ["no project", "idle", "running"])
    for (const native of [false, true]) {
      await walkthrough(browser, native, mode)
      console.log("ok " + (native ? "native" : "browser") + ", " + mode)
    }
} finally {
  await browser.close()
  rmSync(root, { recursive: true, force: true, maxRetries: 4 })
}
