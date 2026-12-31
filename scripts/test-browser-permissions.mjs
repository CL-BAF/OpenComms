#!/usr/bin/env node
/** Real runtime permission store, browser and desktop contract. A synthetic request
 * is resolved without a tool executor. No shell command, model or real project. */
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync, readFileSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { tmpdir } from "node:os"

const dist = resolve(process.argv[2] || join(import.meta.dirname, "../dist"))
const load = (name) => import(pathToFileURL(join(dist, name + ".js")).href)
const { startGuiServer } = await load("gui/server")
const { dispatchBridgeCommand } = await load("orchestrator/bridge")
const { readSettings, saveSettings } = await load("runtime/settings")
const { TuiController } = await load("tui/controller")
const { render } = await load("tui/screen")
const { chromium } = await (process.env.OPENCOMMS_PLAYWRIGHT_PATH
  ? import(pathToFileURL(process.env.OPENCOMMS_PLAYWRIGHT_PATH).href)
  : import("playwright"))
const root = mkdtempSync(join(tmpdir(), "oc-review-"))
let browser
async function check(native, limited = false) {
  const mode = (native ? "desktop contract" : "browser") + (limited ? " limited" : "")
  const project = join(root, mode + (limited ? "-proj\u200bect" : "-cafe\u0301-[U+0301]"))
  mkdirSync(project)
  process.env.OPENCOMMS_CONFIG_DIR = join(root, mode + " config")
  const { settings } = readSettings()
  settings.providers = [
    { id: "local", kind: "openai-compatible", base_url: "http://127.0.0.1:9/v1", credential: { source: "none" } },
  ]
  settings.master.provider = "local"
  settings.master.model = "fake"
  saveSettings(settings)
  let runtimeHost
  const server = await startGuiServer({
    projectDir: project,
    hostname: "127.0.0.1",
    port: 0,
    lifecycle: {
      onStopped() {},
      runtimeHost(host) {
        runtimeHost = host
      },
    },
    ...(native ? { bridgeStorageDir: join(root, "bridge") } : {}),
  })
  const page = await browser.newPage({ viewport: { width: 1200, height: 800 } })
  const writes = [],
    reads = [],
    errors = []
  const record = (args) => (args.action === "review" ? reads : writes).push(args)
  const field = (name) => page.locator('#modalForm [name="' + name + '"]')
  const submit = page.locator("#modalForm [type=submit]")
  const dialog = page.locator("#modalForm")
  const readPages = async () => {
    for (let n = 0; n < 80; n++) {
      const next = page.locator("#reviewNext")
      if (await submit.isVisible()) return
      await next.click()
    }
    assert.fail("review did not reach the confirmation")
  }
  const close = async () => {
    await page.locator("#modalCancel").click()
    if (await page.locator("#modalDiscard").isVisible()) await page.locator("#modalDiscard").click()
    await dialog.waitFor({ state: "detached" })
  }
  page.setDefaultTimeout(7500)
  page.on("pageerror", (error) => errors.push(error.message))
  page.on("request", (r) => {
    if (r.method() === "POST" && r.url().endsWith("/api/runtime/permissions")) record(r.postDataJSON())
  })
  try {
    const deps = { ...server.bridgeDeps(), getCoreDeps: server.bridgeDeps, write() {}, error() {} }
    const bridge = async (cmd, args) => {
      if (cmd === "runtime_permission") record(args)
      const id = crypto.randomUUID()
      const result = await dispatchBridgeCommand(deps, { id, cmd, args })
      return { ...result, id, request_id: id, operation: cmd }
    }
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
    const origin = "http://127.0.0.1:" + server.port
    await page.goto(native ? origin : origin + "/#ticket=" + server.issueTicket())
    await page.locator('[data-nav="runtime-permissions"]').click()
    await page.locator("#rtPermRefresh").waitFor()
    const inactive = await page.locator("#view").innerText()
    assert.match(inactive, /rules and decisions are unknown/i)
    assert.doesNotMatch(
      inactive,
      /0 rules|No custom rules|No decisions recorded|No standing grants|Nothing is waiting/i,
    )
    assert.equal(await page.locator("#rtAddRule").count(), 0)
    await page.locator("#rtPermissionSetup").click()
    await page.locator("#rtStart").waitFor()
    await page.locator('[data-nav="runtime-permissions"]').click()
    await page.locator("#rtPermRefresh").waitFor()
    assert.equal(runtimeHost.open, null)
    const activated = await bridge("runtime_control", { action: "activate" })
    assert.ok(activated.ok, activated.message)
    const manager = runtimeHost.open.permissions
    const agent = {
      id: "master",
      name: "Example",
      execution_mode: "supervised",
      profile: "standard",
      binding: "a".repeat(32),
    }
    const ask = (scope, args = { path: scope }) =>
      manager.request(
        agent,
        "write_file",
        "write",
        {
          operation: "write_file",
          summary: "Summary",
          scope,
          resources: [scope],
          fileTarget: { change: "replace", revision: "test-only" },
        },
        args,
        "Please review <b>these files</b>.\nEffect · Agent explanation only.",
      )
    if (limited) {
      // An older console or a renamed folder can leave grants and rules here.
      const session = ask("docs/first")
      assert.equal(manager.decide(session.request.id, "session"), null)
      const grant = manager.view().grants[0]
      const spec = { agent: "master", tool: "write_file", scope: "docs/private/*" }
      const allow = manager.addRule({ ...spec, effect: "allow" })
      const deny = manager.addRule({ ...spec, effect: "deny" })
      const prompt = manager.addRule({ ...spec, effect: "ask" })
      const waiting = ask("docs/other")
      const button = (item) => page.locator('[data-rt-revoke="' + item.id + '"]')
      const confirmWithdrawal = async () => {
        await readPages()
        const shown = await dialog.locator(".rt-perm-facts dd").first().innerText()
        assert.equal(JSON.parse(shown), project)
        assert.doesNotMatch(shown, /\u200b/)
        await field("reviewed").check()
        await submit.click()
        await dialog.waitFor({ state: "detached" })
      }
      await page.locator("#rtPermRefresh").click()
      await button(grant).waitFor()
      assert.match(await page.locator("#view").innerText(), /project path.*hidden/i)
      assert.equal(await button(deny).isDisabled(), true)
      assert.equal(await button(prompt).isDisabled(), true)
      assert.equal(await page.locator("#rtAddRule").isDisabled(), true)
      const card = page.locator('[data-rt-perm="' + waiting.request.id + '"]')
      assert.equal(await card.locator("[data-rt-review]").isDisabled(), true)
      await card.locator('[data-rt-decide="deny"]').click()
      await card.waitFor({ state: "detached" })
      assert.equal((await waiting.decision).allowed, false)
      await button(grant).click()
      await confirmWithdrawal()
      assert.equal(manager.view().grants.length, 0)
      await button(allow).click()
      await confirmWithdrawal()
      assert.deepEqual(manager.view().rules, [deny, prompt])
      const destination = manager.file
      try {
        manager.file = project
        assert.throws(() => manager.addRule({ ...spec, effect: "deny", scope: "docs/second/*" }))
      } finally {
        manager.file = destination
      }
      assert.equal(manager.view().unsaved_policy.active_only.length, 1)
      await page.locator("#rtPermRefresh").click()
      await page.locator("#rtSavePolicy").click()
      await confirmWithdrawal()
      assert.equal(manager.view().unsaved_policy, undefined)
      assert.deepEqual(JSON.parse(readFileSync(destination, "utf8")).rules, manager.view().rules)
      assert.deepEqual(
        writes.map((w) => w.action),
        ["decide", "revoke", "revoke", "save_policy"],
      )
      assert.equal(writes[0].decision, "deny")
      assert.deepEqual(errors, [])
      console.log("ok permission restrictions, " + mode + " · " + writes.length + " writes")
      return
    }
    const opened = ask("docs/a", { path: "docs/a", content: "x".repeat(1700) + "last visible argument" })
    await page.locator("#rtPermRefresh").click()
    await page.locator("#rtAddRule").waitFor()
    const review = async (entry) => {
      const button = page.locator('[data-rt-perm="' + entry.request.id + '"] [data-rt-review]')
      if (!(await button.isVisible())) await page.locator("#rtPermRefresh").click()
      await button.click()
      await dialog.waitFor()
    }
    const confirm = async () => {
      await readPages()
      await field("reviewed").check()
      await submit.click()
      await dialog.waitFor({ state: "detached" })
    }
    const width = async (size) => {
      await page.setViewportSize({ width: size, height: size < 480 ? 600 : 840 })
      await page.evaluate(() => new Promise((ready) => requestAnimationFrame(() => requestAnimationFrame(ready))))
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
      if (await dialog.isVisible())
        assert.ok(await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth + 1), "dialog fits " + size)
    }
    await width(320)
    await review(opened)
    const projectText = await dialog.locator(".rt-perm-facts dd bdi").first().textContent()
    assert.equal(JSON.parse(projectText), project)
    assert.ok(projectText.includes("cafe\\u0301-[U+0301]"), projectText)
    assert.match(await dialog.innerText(), /Replace the entire existing file\./)
    assert.match(await dialog.innerText(), /last visible argument/)
    assert.match(await dialog.innerText(), /Agent reason \(JSON\)/)
    assert.match(await dialog.innerText(), /\\nEffect · Agent explanation only/)
    assert.equal(
      await dialog
        .locator(".rt-perm-facts dt")
        .filter({ hasText: /^Effect$/ })
        .count(),
      1,
    )
    assert.equal(await dialog.locator("b").count(), 0, "agent text remains quoted")
    assert.equal(await field("decision").inputValue(), "once")
    assert.equal(await submit.isVisible(), false)
    await dialog.evaluate((form) => form.requestSubmit())
    assert.equal(writes.length, 0)
    await readPages()
    await field("decision").selectOption("session")
    const sessionChoice = field("decision").locator('option[value="session"]')
    assert.equal(await sessionChoice.textContent(), "All paths this session")
    assert.match(await page.locator("#rtGrantEffect").innerText(), /all workspace paths.*Deny rules still apply/)
    assert.equal(await submit.textContent(), "Allow all paths")
    await field("reviewed").check()
    await field("decision").selectOption("scope")
    assert.equal(await field("reviewed").isChecked(), false)
    await field("scope").fill("docs/*")
    await field("minutes").fill("0")
    await readPages()
    await field("reviewed").check()
    await submit.click()
    await dialog.locator(".form-error").filter({ hasText: "whole minutes" }).waitFor()
    assert.equal(writes.length, 0)
    await field("minutes").fill("2")
    assert.equal(await field("reviewed").isChecked(), false)
    for (const w of [320, 390, 768, 1200]) await width(w)
    await confirm()
    assert.equal(writes.length, 1)
    assert.equal(writes[0].scope, "docs/*")
    assert.equal(writes[0].duration_ms, 120000)
    assert.equal((await opened.decision).allowed, true)
    const grant = manager.view().grants[0]
    assert.equal(grant.expires_at - grant.created_at, 120000)
    await page.locator('[data-rt-revoke="' + grant.id + '"]').click()
    assert.equal(writes.length, 1)
    await confirm()
    assert.deepEqual(manager.view().grants, [])

    // Two operators share one real runtime. Keep the terminal transport
    // separate to count attempted decisions even if the server rejects them.
    const terminalWrites = []
    const terminal = new TuiController({
      project,
      async call(cmd, args = {}) {
        if (cmd === "runtime_permission" && args.action !== "review") terminalWrites.push(args)
        return dispatchBridgeCommand(server.bridgeDeps(), { id: crypto.randomUUID(), cmd, args }, "tui")
      },
    })
    terminal.selection.view = "Chat"
    const frame = () => render(terminal, 80, 24, false).join("\n")
    const key = async (stroke) => assert.equal(await terminal.key(stroke), false)
    const inspect = async (text) => {
      await terminal.refresh()
      await key({ name: "g", ctrl: true })
      assert.equal(terminal.modal?.kind, "permission", frame())
      assert.ok(frame().includes(text), frame())
    }

    const command = manager.request(
      agent,
      "run_command",
      "execute",
      { operation: "run_command", summary: "Check", scope: "npm test", resources: ["shell"] },
      { command: "npm test" },
      "Review a synthetic command without running it.",
    )
    await review(command)
    assert.equal(await sessionChoice.textContent(), "Exact command this session")
    await field("decision").selectOption("session")
    assert.match(await page.locator("#rtGrantEffect").innerText(), /this exact command/)
    assert.equal(await submit.textContent(), "Allow exact command")
    await close()
    await inspect("npm test")
    await key({ name: "s", character: "s" })
    assert.match(frame(), /npm test/)
    assert.equal(terminal.modal?.word, "allow")
    for (let pageNo = 1; terminal.modal.reviewNext !== undefined; pageNo++) {
      assert.ok(pageNo < 10, "Unexpected repeated permission page")
      await key({ name: "return" })
      frame()
    }
    await page.locator('[data-rt-perm="' + command.request.id + '"] [data-rt-decide="deny"]').click()
    assert.equal((await command.decision).allowed, false)
    await key({ character: "allow" })
    await key({ name: "return" })
    for (let i = 0; i < 5; i++) {
      await terminal.refresh(false)
      assert.match(frame(), /No decision was sent/)
    }
    await key({ name: "escape" })
    assert.equal(terminalWrites.length, 0)
    assert.deepEqual(manager.view().grants, [])

    for (const target of [
      "docs/1\ufe0e",
      "docs/می\u200cروم",
      "docs/\u2764\ufe0f",
      "docs/1\ufe0f\u20e3",
      "docs/\u{1f469}\u200d\u{1f467}",
      "אבגד ; first ; last",
    ]) {
      const example = ask(target, { path: target, content: "ok" })
      await review(example)
      const cells = dialog.locator(".rt-perm-facts dd bdi")
      const values = await cells.allTextContents()
      if (target.startsWith("docs/")) {
        const scope = values.find((value) => value.startsWith('"docs/'))
        assert.equal(JSON.parse(scope), target)
        assert.equal(JSON.parse(values.find((value) => value.startsWith("{"))).path, target)
        assert.doesNotMatch(values.join(""), /\p{Default_Ignorable_Code_Point}/u)
      } else {
        const text = cells.filter({ hasText: target }).first()
        assert.equal(await text.evaluate((node) => getComputedStyle(node).direction), "ltr")
      }
      await close()
      await page.locator('[data-rt-perm="' + example.request.id + '"] [data-rt-decide="deny"]').click()
      assert.equal((await example.decision).allowed, false)
    }

    for (const entry of [
      ask("private/file", { content: "x".repeat(2001) }),
      ask("docs/[REDACTED]"),
      ask("docs/b\u202e"),
    ]) {
      await review(entry)
      assert.match(await dialog.innerText(), /hidden or incomplete/)
      assert.equal(await submit.isVisible(), false)
      await close()
      await page.locator('[data-rt-perm="' + entry.request.id + '"] [data-rt-decide="deny"]').click()
      await page.locator('[data-rt-perm="' + entry.request.id + '"]').waitFor({ state: "detached" })
      assert.equal((await entry.decision).allowed, false)
    }
    const retired = ask("docs/b")
    await review(retired)
    const before = writes.length
    await inspect("docs/b")
    await key({ name: "d", character: "d" })
    assert.deepEqual(
      terminalWrites.map((attempt) => attempt.decision),
      ["deny"],
    )
    assert.equal((await retired.decision).allowed, false)
    await field("reviewed").check()
    await readPages()
    await submit.click()
    await dialog.locator(".form-error").filter({ hasText: "Nothing was sent" }).waitFor()
    assert.equal(writes.length, before)
    await close()
    const stable = ask("docs/cafe\u0301-[U+0301]")
    await review(stable)
    await field("decision").selectOption("persistent")
    assert.match(await page.locator("#rtGrantEffect").innerText(), /across restarts/)
    await confirm()
    const saved = manager.view().rules[0]
    assert.equal(saved.origin, "decision")
    assert.equal(saved.agent, "master")
    assert.equal(saved.scope, "docs/cafe\u0301-[U+0301]")
    const revoke = page.locator('[data-rt-revoke="' + saved.id + '"]')
    const row = revoke.locator("xpath=ancestor::tr")
    const scopeText = '"docs/cafe\\u0301-[U+0301]"'
    assert.ok((await row.textContent()).includes(scopeText))
    await revoke.click()
    assert.ok((await dialog.locator(".rt-perm-facts dd bdi").allTextContents()).includes(scopeText))
    await confirm()
    await page.locator("#rtAddRule").click()
    assert.equal(await field("effect").inputValue(), "ask")
    await field("effect").selectOption("allow")
    await submit.click()
    await dialog.locator(".form-error").filter({ hasText: "Agent ID" }).waitFor()
    await field("agent").fill("*")
    await field("tool").fill("write_file")
    await field("scope").fill("x".repeat(2001))
    assert.equal((await field("scope").inputValue()).length, 2001)
    await submit.click()
    await dialog.locator(".form-error").filter({ hasText: "Scope" }).waitFor()
    const priorRules = writes.length
    for (const ambiguous of ["docs\\*", "/docs/*", "./docs/report.txt", "C:/docs/report.txt"]) {
      await field("scope").fill(ambiguous)
      await submit.click()
      await dialog.locator(".form-error").filter({ hasText: "workspace-relative" }).waitFor()
      assert.equal(await field("scope").inputValue(), ambiguous)
      assert.equal(writes.length, priorRules)
    }
    await field("scope").fill("docs/*")
    await submit.click()
    await page.locator("#modalTitle").filter({ hasText: "Review policy rule" }).waitFor()
    await page.locator("#modalCancel").click()
    assert.equal(await field("agent").inputValue(), "*")
    assert.equal(await field("scope").inputValue(), "docs/*")
    await submit.click()
    await page.locator("#modalTitle").filter({ hasText: "Review policy rule" }).waitFor()
    assert.match(await dialog.innerText(), /every agent/)
    assert.match(await dialog.innerText(), /across|All matching contexts/)
    assert.equal(manager.view().rules.length, 0)
    await width(320)
    await confirm()
    const policy = manager.view().rules[0]
    assert.match(writes.at(-1).expected_policy, /^[a-f0-9]{64}$/)
    assert.equal(policy.origin, "operator")
    assert.equal(policy.agent, "*")
    const remove = page.locator('[data-rt-revoke="' + policy.id + '"]')
    await remove.click()
    await confirm()
    assert.equal(manager.view().rules.length, 0)
    await width(1200)

    // Precedence matters even when the new rule will be valid and saved.
    const entry = ask("docs/report.txt")
    assert.equal(manager.decide(entry.request.id, "session"), null)
    const activeGrant = manager.view().grants[0]
    const earlier = manager.addRule({ agent: "master", tool: "write_file", scope: "docs/*", effect: "allow" })
    const unrelated = manager.addRule({ agent: "master", tool: "read_file", scope: "private/*", effect: "allow" })
    await page.locator("#rtPermRefresh").click()
    await page.locator('[data-rt-revoke="' + earlier.id + '"]').waitFor()
    await page.locator("#rtAddRule").click()
    await field("effect").selectOption("deny")
    await field("tool").fill("run_command")
    assert.match(await page.locator("#rtScopeHelp").innerText(), /anywhere.*npm run format/)
    assert.doesNotMatch(await field("scope").getAttribute("placeholder"), /exact/i)
    await field("effect").selectOption("ask")
    await field("agent").fill("*")
    await field("tool").fill("write_file")
    await field("scope").fill("*")
    await field("note").fill("Ask for projects")
    await submit.click()
    await page.locator("#modalTitle").filter({ hasText: "Review policy rule" }).waitFor()
    await width(320)
    const precedence = await dialog.innerText()
    assert.match(precedence, /Deny rules take priority/)
    assert.match(precedence, /Ask does not cancel grants or earlier Allow/)
    assert.ok(precedence.includes(activeGrant.id) && precedence.includes(earlier.id))
    assert.ok(!precedence.includes(unrelated.id))
    await readPages()
    await field("reviewed").check()
    const beforeChange = writes.length
    assert.equal(manager.revoke(earlier.id), true)
    await submit.click()
    await dialog.locator(".form-error").filter({ hasText: "Rules or grants changed" }).waitFor()
    assert.equal(writes.length, beforeChange)
    await page.locator("#modalCancel").click()
    await field("effect").waitFor()
    assert.equal(await field("note").inputValue(), "Ask for projects")
    assert.equal(await field("scope").inputValue(), "*")
    await submit.click()
    await page.locator("#modalTitle").filter({ hasText: "Review policy rule" }).waitFor()
    assert.ok(!(await dialog.innerText()).includes(earlier.id))
    assert.ok((await dialog.innerText()).includes(activeGrant.id))
    assert.equal(await field("reviewed").isChecked(), false)
    await confirm()
    const askRule = manager.view().rules.find((rule) => rule.effect === "ask")
    const effective = () =>
      manager.check(agent, "write_file", "write", {
        scope: "docs/new",
        operation: "write_file",
        summary: "",
        resources: ["docs/new"],
      }).effect
    assert.equal(effective(), "allow")
    assert.equal(manager.revoke(activeGrant.id), true)
    assert.equal(effective(), "ask")
    assert.equal(manager.revoke(askRule.id), true)
    assert.equal(manager.revoke(unrelated.id), true)
    await width(1200)

    assert.deepEqual(reads, [])
    const file = (path) => {
      const args = {
        path,
        content:
          '</bdi></dd><button id="fake-permit">Never</button>\n' +
          'a line with "spaces"   \t'.repeat(150) +
          "literal\\n escape\r\n" +
          "LAST-EVIDENCE",
      }
      return { ...ask(path, args), args }
    }
    const large = file("docs/long")
    const except = file("docs/except")
    const at = writes.length
    await width(320)
    await review(large)
    await field("decision").waitFor()
    assert.equal(reads.length, 1)
    assert.equal(reads[0].request_id, large.request.id)
    assert.equal(await dialog.locator("#fake-permit").count(), 0)
    assert.equal(await dialog.locator("dd.rt-full-line br").count(), 2, "only actual source newlines")
    assert.ok((await dialog.locator(".rt-perm-facts dd").allTextContents()).includes(JSON.stringify(large.args)))
    await width(320)
    await dialog.evaluate((form) => {
      form.elements.reviewed.checked = true
      form.closest(".modal").scrollTop = form.scrollHeight
      form.requestSubmit()
    })
    assert.equal(await submit.isVisible(), false)
    assert.equal(writes.length, at)
    await readPages()
    await width(768)
    assert.equal(await submit.isVisible(), false, "review reflows after resize")
    const id = manager.review(large.request.id).review_id
    await confirm()
    assert.equal((await large.decision).allowed, true)
    assert.equal(writes.length, at + 1)
    assert.equal(writes.at(-1).review_id, id)
    assert.equal(writes.at(-1).decision, "once")
    assert.doesNotMatch(JSON.stringify(writes), /LAST-EVIDENCE/)
    assert.doesNotMatch(await page.locator("#view").innerText(), /LAST-EVIDENCE/)

    for (const edit of [
      { request_id: "other" },
      { arguments: JSON.stringify({ ...except.args, content: except.args.content + " changed" }) },
    ]) {
      await page.evaluate((edit) => {
        const original = api
        api = async (path, options) => {
          const result = await original(path, options)
          if (path !== "/api/runtime/permissions") return result
          api = original
          return { ...result, data: { ...result.data, ...edit } }
        }
      }, edit)
      await review(except)
      await page.locator("#modalTitle").filter({ hasText: "Request unavailable" }).waitFor()
      assert.equal(await submit.isVisible(), false)
      assert.doesNotMatch(await dialog.innerText(), /LAST-EVIDENCE/)
      await close()
    }

    // A late response must not take over a newer form, even in the same project.
    await page.evaluate(() => {
      const original = api
      api = async (path, options) => {
        const result = await original(path, options)
        if (path !== "/api/runtime/permissions") return result
        api = original
        await new Promise((resolve) => {
          window.releaseReview = resolve
        })
        return result
      }
    })
    await review(except)
    await page.waitForFunction(() => typeof window.releaseReview === "function")
    await close()
    await page.locator("#rtAddRule").click()
    await field("agent").fill("retained")
    await page.evaluate(() => window.releaseReview())
    assert.equal(await field("agent").inputValue(), "retained")
    await close()
    const readsBeforeDeny = reads.length
    await page.locator('[data-rt-perm="' + except.request.id + '"] [data-rt-decide="deny"]').click()
    await page.locator('[data-rt-perm="' + except.request.id + '"]').waitFor({ state: "detached" })
    assert.equal((await except.decision).allowed, false)
    assert.equal(reads.length, readsBeforeDeny)
    assert.equal(writes.at(-1).review_id, undefined)
    await width(1200)

    for (const source of [
      {
        path: "example.ts",
        content:
          "//@ts-check\nexport interface Settings {\n  credential: string\n}\nconst token = Symbol()\n// literal \\u003a",
      },
      { path: "src/getter.js", content: "const token = readToken()\n" },
      { path: "README.md", content: "## Basic setup\n\n## Basic usage\n\nLiteral \\u0020\n" },
    ]) {
      const code = ask(source.path, source)
      await review(code)
      await field("decision").waitFor()
      assert.match(await dialog.innerText(), /JSON notation/)
      const values = await dialog.locator(".rt-perm-facts dd").allTextContents()
      assert.deepEqual(JSON.parse(values.find((text) => text.startsWith('{"path"'))), source)
      await confirm()
      assert.equal((await code.decision).allowed, true)
    }

    // An unreliable receipt cannot be interpreted as success or submitted a second time.
    const lost = ask("docs/d")
    await review(lost)
    const prior = writes.length
    await page.evaluate(() => {
      const original = api
      api = async (path, options) => {
        const result = await original(path, options)
        if (path !== "/api/runtime/permissions") return result
        api = original
        return { ...result, data: { permission: { id: "someone_else", kind: "once" } } }
      }
    })
    await readPages()
    await field("reviewed").check()
    await dialog.evaluate((form) => {
      form.requestSubmit()
      form.requestSubmit()
    })
    await dialog.locator(".form-error").filter({ hasText: "unconfirmed" }).waitFor()
    assert.match(await dialog.innerText(), /History shows this request was approved once/i)
    assert.match(await dialog.innerText(), /Nothing was repeated/i)
    await dialog.evaluate((form) => form.requestSubmit())
    assert.equal((await lost.decision).allowed, true)
    assert.equal(writes.length, prior + 1)
    await close()
    // A legacy coordinator can also lose a committed reply as execution_failed.
    const interrupted = ask("docs/interrupted")
    await review(interrupted)
    const beforeLost = writes.length
    await page.evaluate(() => {
      const real = api
      api = async (path, options) => {
        const reply = await real(path, options)
        if (path !== "/api/runtime/permissions") return reply
        api = real
        return { ok: false, code: "execution_failed", message: "Incorrect refusal." }
      }
    })
    await readPages()
    await field("reviewed").check()
    await submit.click()
    await dialog.locator(".form-error").filter({ hasText: "unconfirmed" }).waitFor()
    assert.match(await dialog.innerText(), /History shows this request was approved once/i)
    assert.doesNotMatch(await dialog.innerText(), /Incorrect refusal/)
    assert.equal((await interrupted.decision).allowed, true)
    assert.equal(writes.length, beforeLost + 1)
    await close()
    const find = page.locator("#rtDecisionQuery")
    await find.fill(interrupted.request.id)
    const resultRows = page.locator("#rtDecisionHistory tbody tr:visible")
    assert.equal(await resultRows.count(), 1)
    await resultRows.locator("summary").click()
    assert.ok((await resultRows.innerText()).includes(interrupted.request.id))
    await find.fill("no match here")
    assert.equal(await resultRows.count(), 0)
    await find.fill("")

    // Use this actual policy store for every read. Temporarily make only
    // the attempted replacement target unwritable for the next changes.
    const spec = { agent: "master", tool: "write_file", scope: "docs/private/*" }
    const allow = manager.addRule({ ...spec, effect: "allow" })
    await page.locator("#rtPermRefresh").click()
    await page.locator('[data-rt-revoke="' + allow.id + '"]').click()
    const disk = () => JSON.parse(readFileSync(manager.file, "utf8")).rules
    const save = manager.save
    const interruptSaves = () => {
      manager.save = function (...args) {
        const file = this.file
        this.file = project
        try {
          return save.apply(this, args)
        } finally {
          this.file = file
        }
      }
    }
    interruptSaves()
    try {
      await readPages()
      await field("reviewed").check()
      await submit.click()
      await dialog.locator(".form-error").filter({ hasText: "only in this session" }).waitFor()
      assert.equal(await submit.isDisabled(), true)
      assert.equal(manager.view().rules.length, 0)
      assert.deepEqual(disk(), [allow])
      await close()
      await page.locator("#rtSavePolicy").waitFor()
      await width(320)
      await page.locator("#rtSavePolicy").click()
      assert.match(await dialog.innerText(), /Remove these saved allow rules/)
      assert.ok((await dialog.innerText()).includes(allow.id))
      await readPages()
      await field("reviewed").check()
      const priorSave = writes.length
      // Another operator narrows the policy while the review is open.
      assert.throws(() => manager.addRule({ ...spec, effect: "deny", note: "<button id=fake-save>Injected</button>" }))
      await submit.click()
      await dialog.locator(".form-error").filter({ hasText: "Nothing was sent" }).waitFor()
      assert.equal(writes.length, priorSave)
      await close()
    } finally {
      manager.save = save
    }
    await page.locator("#rtPermRefresh").click()
    const deny = manager.view().rules[0]
    await page.locator('[data-rt-revoke="' + deny.id + '"]').waitFor()
    const saveRevision = manager.view().policy_revision
    await page.locator("#rtSavePolicy").click()
    await width(320)
    const retry = await dialog.innerText()
    assert.ok(retry.includes(allow.id) && retry.includes(deny.id))
    assert.ok(retry.includes("docs/private/*"))
    assert.equal(await page.locator("#fake-save").count(), 0)
    await readPages()
    await submit.click()
    await dialog.locator(".form-error").filter({ hasText: "check the box" }).waitFor()
    await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))))
    assert.ok(await submit.isVisible(), "checking the box must not require rereading unchanged pages")
    await confirm()
    assert.equal(writes.at(-1).action, "save_policy")
    assert.equal(writes.at(-1).expected_policy, saveRevision)
    await page.locator("#rtSavePolicy").waitFor({ state: "detached" })
    assert.deepEqual(disk(), [deny])
    assert.equal(manager.view().unsaved_policy, undefined)
    assert.equal(writes.filter((row) => row.action === "save_policy").length, 1)
    // A replaced file must not leave active controls or false empty states.
    writeFileSync(manager.file, JSON.stringify({ schema_version: 1, rules: [deny] }))
    await page.locator("#rtPermRefresh").click()
    await page.locator(".rt-policy-warning").filter({ hasText: "could not be verified" }).waitFor()
    assert.equal(await page.locator("#rtAddRule,#rtSavePolicy,[data-rt-revoke]:enabled").count(), 0)
    assert.match(await page.locator("#view").innerText(), /Last loaded rules/i)
    assert.deepEqual(errors, [])
    console.log("ok permission decisions, " + mode + " · " + writes.length + " writes")
  } catch (error) {
    console.error(
      mode,
      errors,
      await page
        .locator("#modalRoot")
        .innerText()
        .catch(() => ""),
      writes.map((w) => w.action),
    )
    throw error
  } finally {
    await page.close()
    await server.close()
  }
}
try {
  browser = await chromium.launch({ channel: process.env.OPENCOMMS_BROWSER_CHANNEL || "chrome", headless: true })
  for (const native of [false, true]) {
    await check(native, true)
    await check(native)
  }
} finally {
  await browser?.close()
  rmSync(root, { recursive: true, force: true })
}
