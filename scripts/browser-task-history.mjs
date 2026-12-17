/** Exercise a restored, oversized journal through the same task reader on both console routes. */
import assert from "node:assert/strict"

function restoredTask(template, id, prefix) {
  const history = Array.from({ length: 4 }, (_, i) => ({
    revision: i + 4,
    at: template.updated_at - 3 + i,
    from: i % 2 ? "running" : "blocked",
    to: i % 2 ? "blocked" : "running",
    actor_id: "operator",
    blocker: i % 2 ? "Inspect the prior evidence" : null,
    review: null,
    evidence_count: 128,
    superseded_evidence: Array.from({ length: 128 }, () => ({
      criterion: "Archived observation " + (i + 1),
      kind: "check",
      reference: "記".repeat(4000),
      summary: "跡".repeat(4000),
      passed: true,
    })),
  }))
  assert.ok(Buffer.byteLength(JSON.stringify(history)) > 12_000_000)
  const task = {
    ...structuredClone(template),
    task_id: id,
    title: prefix + " restored transitions",
    revision: 7,
    execution_state: "blocked",
    blocker: "Inspect the prior evidence",
    review: null,
    message_id: null,
    related_message_ids: [],
    request_id: null,
    request_fingerprint: null,
    history,
    history_omitted: 2,
  }
  delete task.assignment_digest
  return task
}

export async function retainedHistory(page, journal, id, completed, prefix) {
  const task = restoredTask(completed, id, prefix)
  const wait = { timeout: 60_000 }
  const range = page.locator("#historyRange")
  const older = page.locator("#historyOlder")
  const newest = page.locator("#historyNewest")
  const failure = page.locator("#taskHistoryUnavailable")
  const reload = failure.getByRole("button", { name: "Load newest transitions" })
  const focused = async (el) => assert.equal(await el.evaluate((node) => node === document.activeElement), true)
  const revisions = () =>
    page
      .locator("#taskHistory .digest-row .grow > .secondary")
      .evaluateAll((rows) => rows.map((row) => Number(row.innerText.match(/revision (\d+)/)?.[1])))
  const interval = await page.evaluate(() => {
    const interval = prefs.refresh
    prefs.refresh = 0
    return interval
  })
  await page.waitForFunction(() => !refreshQueued)
  await journal.update((s) => {
    s.tasks.push(task)
  })
  try {
    await page.locator('[data-nav="tasks"]').click()
    await page.locator('[data-task-detail="' + id + '"]').click(wait)
    await older.waitFor(wait)
    assert.match(await range.innerText(), /1–3 of 4 retained/)
    assert.match(await page.locator("#taskHistory").innerText(), /2 older transitions pruned/)
    assert.deepEqual(await revisions(), [7, 6, 5])
    await older.focus()
    await page.keyboard.press("Enter")
    await newest.waitFor(wait)
    await focused(range)
    assert.deepEqual(await revisions(), [4])
    assert.equal(await older.count(), 0)
    const rows = page.locator("#taskHistory .prior-proof")
    assert.equal(await rows.count(), 1)
    await rows.locator("summary").click()
    assert.equal(await rows.locator(".evidence-line strong").first().textContent(), "Archived observation 1")
    await page.setViewportSize({ width: 360, height: 650 })
    await rows.locator("summary").focus()
    await page.evaluate(() => refreshCurrent(true))
    await focused(rows.locator("summary"))
    assert.equal(await rows.evaluate((row) => row.open), true)
    await page.keyboard.press("Enter")
    assert.equal(await rows.evaluate((row) => row.open), false)
    assert.match(await range.innerText(), /Transition 4 of 4 retained/)
    assert.match(await page.locator("#taskHistory").innerText(), /current revision 7/)
    await page.locator("#taskUpdate").click()
    assert.match(await page.locator("#modalForm").innerText(), /Revision 7/)
    await page.keyboard.press("Escape")
    await page.locator("#modalForm").waitFor({ state: "detached" })
    await newest.focus()
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
    await page.locator("#taskHistory").evaluate((node) => node.scrollIntoView({ block: "start" }))
    await page.screenshot({ path: ".verification/" + prefix + "-history-mobile.png" })
    await page.keyboard.press("Enter")
    await older.waitFor(wait)
    await focused(range)
    assert.deepEqual(await revisions(), [7, 6, 5])
    await page.setViewportSize({ width: 1400, height: 900 })
    await page.locator("#taskHistory").evaluate((node) => node.scrollIntoView({ block: "start" }))
    await page.screenshot({ path: ".verification/" + prefix + "-history.png" })

    // A restored proof outside the visible range changed without a new revision.
    await journal.update((s) => {
      s.tasks.find((t) => t.task_id === id).history[0].superseded_evidence[0].summary = "changed proof"
    })
    await older.click()
    await failure
      .getByRole("alert")
      .filter({ hasText: /task changed/i })
      .waitFor(wait)
    assert.equal(await page.locator("#taskHistory,#taskUpdate,#taskReassign").count(), 0)
    await page.evaluate(() => refreshCurrent())
    await focused(reload)
    await journal.update((s) => {
      for (const record of s.tasks.find((t) => t.task_id === id).history) delete record.superseded_evidence
    })
    await reload.click()
    await range.waitFor(wait)
    assert.deepEqual(await revisions(), [7, 6, 5, 4])

    // Alter only the metadata of the actual inline reply. The controls must
    // disappear until a complete validated view has been read.
    await page.evaluate(async () => {
      const original = api
      try {
        api = async (path, options) => {
          const reply = await original(path, options)
          if (reply.data?.history_page) reply.data.history_page.next_offset = 1
          return reply
        }
        await refreshCurrent(true)
      } finally {
        api = original
      }
    })
    await failure
      .getByRole("alert")
      .filter({ hasText: /incomplete/i })
      .waitFor()
    assert.equal(await page.locator("#taskUpdate,#taskHistory").count(), 0)
    // Leave during the retry. Even a late failure belongs to the prior view.
    await page.evaluate(() => {
      const original = api
      api = async (path, options) => {
        if (!path.includes("history_offset=")) return original(path, options)
        api = original
        return new Promise((resolve) => {
          window.releaseHistory = () => resolve({ ok: false, message: "Late history response" })
        })
      }
    })
    await reload.click()
    await page.locator("#taskHistoryPending").waitFor()
    await page.locator("#taskBack").click()
    await page.locator("#taskSearch").waitFor()
    await page.evaluate(() => {
      window.releaseHistory()
      delete window.releaseHistory
    })
    assert.ok(await page.locator("#taskSearch").isVisible())
    assert.equal(await failure.count(), 0)
  } finally {
    await page.setViewportSize({ width: 1400, height: 900 })
    await journal.update((s) => {
      s.tasks = s.tasks.filter((t) => t.task_id !== id)
    })
    await page.evaluate((value) => {
      prefs.refresh = value
    }, interval)
  }
}
