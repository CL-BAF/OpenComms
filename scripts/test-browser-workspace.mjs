#!/usr/bin/env node
/** Real disposable Git worktrees plus Chrome. No external remote or agent runtime. */
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, realpathSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, dirname, join, resolve, sep } from "node:path"
import { pathToFileURL } from "node:url"

const dist = resolve(process.argv[2] || join(import.meta.dirname, "../dist"))
const load = (name) => import(pathToFileURL(join(dist, name + ".js")).href)
const { chromium } = await (process.env.OPENCOMMS_PLAYWRIGHT_PATH
  ? import(pathToFileURL(process.env.OPENCOMMS_PLAYWRIGHT_PATH).href)
  : import("playwright"))
const { startGuiServer } = await load("gui/server")
const { dispatchBridgeCommand } = await load("orchestrator/bridge")
const { OrchestratorStore } = await load("orchestrator/state")
const { agentWorktreeDir, newTaskId } = await load("orchestrator/api")
const { StateStore } = await load("core/store")
const { createManagedWorktree } = await load("orchestrator/worktrees")
const channel = process.env.OPENCOMMS_BROWSER_CHANNEL || "chrome"
const temp = realpathSync.native(tmpdir())
const root = mkdtempSync(join(temp, "oc-git-ui-"))
const profile = join(root, "home")
const shots = resolve(".verification")
mkdirSync(shots, { recursive: true })
mkdirSync(profile)
const inherited = Object.fromEntries(
  Object.entries(process.env).filter(([k]) =>
    /^(SystemRoot|WINDIR|COMSPEC|PATHEXT|ProgramFiles|ProgramFiles\(x86\)|TEMP|TMP|TMPDIR|HOME|LOCALAPPDATA|APPDATA|USERPROFILE)$/i.test(
      k,
    ),
  ),
)
function git(project, ...args) {
  assert.ok(project.startsWith(root + sep))
  return execFileSync(
    "git",
    [
      "--no-pager",
      "-C",
      project,
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.invalid",
      "-c",
      "core.hooksPath=/dev/null",
      "-c",
      "commit.gpgSign=false",
      "-c",
      "core.autocrlf=false",
      ...args,
    ],
    {
      encoding: "utf8",
      windowsHide: true,
      shell: false,
      timeout: 10000,
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        ...process.env,
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CEILING_DIRECTORIES: root,
        GIT_TERMINAL_PROMPT: "0",
        GIT_ALLOW_PROTOCOL: "",
      },
    },
  ).trim()
}
const file = "src/claim.ts"
function seed(project) {
  git(project, "init", "-b", "review")
  mkdirSync(join(project, "src"))
  const edit = (base, content) => writeFileSync(join(base, file), content + "\n")
  edit(project, "Private base source omitted")
  git(project, "add", "--", file)
  git(project, "commit", "-m", "Private local message omitted")
  const head = git(project, "rev-parse", "HEAD")
  const store = new StateStore(project)
  const journal = new OrchestratorStore(project, store)
  const state = journal.load()
  const owners = ["a", "b"].map((letter) => "agt_" + letter.repeat(24))
  const trees = []
  for (const id of owners) {
    const worktree = agentWorktreeDir(project, id)
    createManagedWorktree(project, worktree)
    edit(worktree, "Private source for " + id)
    trees.push(worktree)
  }
  edit(project, "Private staged text")
  git(project, "add", "--", file)
  edit(project, "Private working text")
  writeFileSync(join(project, "read & review.txt"), "Private untracked data")
  const taskId = newTaskId()
  const task = {
    task_id: taskId,
    owner: owners[0],
    agent_id: owners[0],
    recipient_session_id: "fixture_member",
    channel: "review",
    title: "Review the shared path",
    body: "Inspect the patch metadata.",
    scope: "Review",
    dependencies: [],
    acceptance_criteria: [],
    ownership: ["src"],
    ownership_mode: "advisory",
    execution_state: "running",
    dispatch_state: "sent",
    delivery_state: "acknowledged",
    acknowledged_at: 2,
    blocker: null,
    message_id: "msg",
    related_message_ids: ["msg"],
    artifacts: ["commit:" + head, "git:" + "f".repeat(40)],
    evidence: [],
    review: null,
    review_rounds: 0,
    max_review_rounds: 2,
    assigned_at: 1,
    updated_at: 2,
    revision: 1,
    request_id: null,
    request_fingerprint: null,
    legacy: false,
  }
  state.tasks.push(task, {
    ...task,
    task_id: newTaskId(),
    message_id: "waiting",
    related_message_ids: ["waiting"],
    title: "Awaiting ownership",
    agent_id: owners[1],
    owner: owners[1],
    execution_state: "ready",
    dispatch_state: "dispatching",
    delivery_state: "unknown",
    acknowledged_at: null,
    artifacts: [],
  })
  journal.save(state)
  const proof = () =>
    [project, ...trees].map((p) => [
      git(p, "rev-parse", "HEAD"),
      git(p, "status", "--porcelain=v2", "-z", "--", file),
      readFileSync(join(p, file), "utf8"),
    ])
  return { owners, taskId, head, proof, journal }
}
async function run(browser, native) {
  const prefix = native ? "native-contract" : "browser"
  const project = mkdtempSync(join(root, prefix + "-"))
  process.env.OPENCOMMS_CONFIG_DIR = join(root, prefix + "-preferences")
  const { owners, taskId, head, proof, journal } = seed(project)
  const before = proof()
  const server = await startGuiServer({ projectDir: project, hostname: "127.0.0.1", port: 0 })
  const origin = "http://127.0.0.1:" + server.port
  const errors = []
  let page
  try {
    page = await browser.newPage({ viewport: { width: 1250, height: 820 }, serviceWorkers: "block" })
    page.setDefaultTimeout(8000)
    await page.route("**/*", (route) =>
      new URL(route.request().url()).origin === origin ? route.continue() : route.abort(),
    )
    page.on("pageerror", (e) => errors.push(e.message))
    if (native) {
      await page.exposeFunction("__gitInvoke", async (cmd, args) => {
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
              return window.__gitInvoke(payload.cmd, payload.args)
            },
          },
        }
      })
    }
    await page
      .goto(native ? origin : origin + "/#ticket=" + server.issueTicket())
      .catch(() => assert.fail("Console navigation failed"))
    await page.waitForFunction(() => document.body.dataset.viewReady === "chat")

    const tab = (key) => page.locator('[data-git-filter="' + key + '"]').click()
    const panel = page.locator("#gitResults")
    const noOverflow = async () =>
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1))
    await page.locator('[data-nav="workspace"]').click()
    await page.locator("#gitQuery").waitFor()
    assert.equal(await page.locator(".git-tree").count(), 3)
    const changes = await panel.innerText()
    for (const label of ["Project", ...owners, file, "Owner pending", "read & review.txt"])
      assert.ok(changes.includes(label), label)
    assert.match(await page.locator("#gitWarnings").innerText(), /1 commit reference unresolved/)
    assert.equal(await page.locator(".git-agents").filter({ hasText: owners[1] }).count(), 0)
    await page.screenshot({ path: join(shots, prefix + "-git.png"), fullPage: true })
    await page.locator("#gitQuery").fill("claim.ts")
    assert.equal(await page.locator(".git-line").count(), 3)
    await page.locator("#gitTree").selectOption({ label: owners[1] })
    assert.equal(await page.locator(".git-line").count(), 1)
    assert.ok((await panel.innerText()).includes(owners[1]))
    await tab("attention")
    const overlap = await panel.innerText()
    for (const label of ["Overlapping worktrees", "Multiple task claims", "Project", ...owners])
      assert.ok(overlap.includes(label), label)
    await page.setViewportSize({ width: 382, height: 800 })
    await noOverflow()
    await page.screenshot({ path: join(shots, prefix + "-git-mobile.png"), fullPage: true })
    await tab("patches")
    assert.equal(await panel.locator("details").count(), 1)
    await panel.locator("summary").click()
    const patch = await panel.innerText()
    assert.match(patch, /SHA-256 [0-9a-f]{64}/)
    assert.match(patch, /−1,1\s+\+1,1/)
    assert.doesNotMatch(patch, /Private/)
    await noOverflow()
    const old = await page.evaluate(() => gitAt)
    await page.locator("#scanGit").focus()
    await page.keyboard.press("Enter")
    await page.waitForFunction((last) => gitAt > last, old)
    assert.equal(await page.locator('[data-git-filter="patches"]').getAttribute("aria-pressed"), "true")
    assert.equal(await page.locator("#gitQuery").inputValue(), "claim.ts")
    assert.equal(await page.locator("#gitTree option:checked").innerText(), owners[1])
    assert.equal(await page.evaluate(() => document.activeElement?.id), "scanGit")
    assert.equal(await panel.locator("details[open]").count(), 1)
    await page.locator("#clearGit").click()
    await tab("all")
    await noOverflow()
    await page.setViewportSize({ width: 1360, height: 850 })
    await tab("commits")
    await panel.locator("summary").click()
    assert.ok((await panel.innerText()).includes(head))
    assert.doesNotMatch(await panel.innerText(), /Private/)
    await panel.locator('[data-task-ref="' + taskId + '"]').click()
    // Back is usable during a pending read. Wait for the task itself to
    // render before verifying that this worktree opened its linked record.
    await page.locator("#taskBack").waitFor()
    await page.locator("#taskHistory").waitFor()
    assert.match(await page.locator("#view").innerText(), /Review the shared path/)
    assert.deepEqual(proof(), before)
    // Simulate an invalid local task journal only in this disposable fixture.
    const original = readFileSync(journal.file)
    try {
      const unavailable = await page.evaluate(async () => {
        await renderRoute("workspace")
        return app.route
      })
      assert.equal(unavailable, "workspace")
      writeFileSync(journal.file, "{")
      await page.locator("#scanGit").click()
      await page.getByText(/Task records are unavailable/).waitFor()
      await tab("commits")
      assert.match(await panel.innerText(), /Task commits unavailable/)
      assert.doesNotMatch(await panel.innerText(), /No matching commits/)
      await tab("all")
      assert.match(await panel.innerText(), /Ownership unknown/)
      assert.doesNotMatch(await panel.innerText(), /No claim/)
      assert.equal(readFileSync(journal.file, "utf8"), "{")
    } finally {
      writeFileSync(journal.file, original)
    }
    assert.deepEqual(errors, [])
    console.log(
      prefix + " matched Git overlap, staged and working ranges, ownership, filter, commit, task and recovery checks",
    )
  } finally {
    await page?.close()
    await server.close()
  }
}

let browser
try {
  browser = await chromium.launch({ channel, headless: true, env: { ...inherited, PATH: profile } })
  process.env = {
    ...inherited,
    PATH: process.env.PATH,
    USERPROFILE: profile,
    HOME: profile,
    APPDATA: profile,
    LOCALAPPDATA: profile,
    XDG_CONFIG_HOME: profile,
    OPENCOMMS_NO_SPAWN: "1",
    OPENCOMMS_NO_WIZARD: "1",
    OPENCOMMS_OPENCODE_BIN: join(profile, "missing"),
  }
  await run(browser, false)
  await run(browser, true)
} finally {
  try {
    await browser?.close()
  } finally {
    assert.equal(dirname(root), temp)
    assert.ok(/^oc-git-ui-[A-Za-z0-9_-]{6}$/.test(basename(root)))
    rmSync(root, { recursive: true, force: true, maxRetries: 5 })
  }
}
