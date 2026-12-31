/** Exercise one transient reply at the client boundary. All writes go through the real console.
 * The caller creates a disposable user profile and disables periodic refresh during these checks. */
import assert from "node:assert/strict"
import { readFileSync, writeFileSync } from "node:fs"

export async function retrySettingsRead(page) {
  const retry = page.locator("#rtSettingsRetry")
  await retry.focus()
  const original = await retry.elementHandle()
  try {
    await page.keyboard.press("Enter")
    await original.waitForElementState("hidden")
    assert.equal(
      await page.evaluate(() => document.activeElement.id),
      "rtSettingsRetry",
      "the new retry button keeps focus",
    )
  } finally {
    await original.dispose()
  }

  await page.evaluate(() => {
    const request = api
    api = async (path, options) => {
      if (path !== "/api/runtime" || options?.method === "POST") return request(path, options)
      api = request
      return { ok: false, code: "temporarily_unavailable", message: "Service temporarily unavailable." }
    }
  })
  await page.keyboard.press("Enter")
  await page.locator("#toastRoot .toast").filter({ hasText: "Service temporarily unavailable." }).first().waitFor()
  assert.ok(await retry.isVisible(), "a transient failure keeps the notice and its edits")
  assert.equal(await page.evaluate(() => document.activeElement.id), "rtSettingsRetry")
}

/** The second form is edited after the write reaches disk but before the
 * first receipt returns. Its existing revision must remain reviewable. */
export async function overlappingSettingsEdit(page, readSettings) {
  const model = page.locator('#rtMasterForm [name="model"]')
  const limit = page.locator('#rtLimitsForm [name="max_agents"]')
  const before = await model.elementHandle()
  await model.fill("overlap")
  await page.evaluate(() => {
    const request = api
    api = async (path, options) => {
      const result = await request(path, options)
      if (path === "/api/runtime/settings" && result.ok) {
        api = request
        await new Promise((resolve) => (window.releaseTestReceipt = resolve))
      }
      return result
    }
  })
  await page.locator('#rtMasterForm button[type="submit"]').click()
  await page.waitForFunction(() => typeof window.releaseTestReceipt === "function")
  try {
    assert.equal(readSettings().settings.master.model, "overlap")
    await limit.fill("6")
  } finally {
    await page.evaluate(() => {
      window.releaseTestReceipt()
      delete window.releaseTestReceipt
    })
  }
  await before.waitForElementState("hidden")
  await before.dispose()
  await page.locator("#rtLimitsForm .rt-stale").waitFor()
  assert.equal(await limit.inputValue(), "6")
  await page.locator('#rtLimitsForm button[type="submit"]').click()
  await page.locator("#modalForm").filter({ hasText: "Settings changed" }).waitFor()
  assert.equal(readSettings().settings.runtime.max_agents, 5)
  await page.locator("#modalCancel").click()
  await page.locator("#modalForm").waitFor({ state: "detached" })
  assert.equal(await limit.inputValue(), "6")
  const edited = await limit.elementHandle()
  await page.locator("#rtSetRefresh").click()
  await edited.waitForElementState("hidden")
  await edited.dispose()
  assert.equal(await limit.inputValue(), "5")
  assert.equal(await model.inputValue(), "overlap")
}

export async function afterSettingsSave(page, settingsFile, saveSettings) {
  const master = page.locator('#rtMasterForm [name="model"]')
  const provider = page.locator('#rtProviderForm [name="id"]')
  const retry = page.locator("#rtSettingsRetry")
  const file = settingsFile()
  let saved
  await page.exposeFunction("__testInterruptedRead", () => {
    saved = JSON.parse(readFileSync(file, "utf8"))
    writeFileSync(file, "{ damaged during redraw")
  })
  const original = await master.elementHandle()
  try {
    await page.locator("#rtSetRefresh").click()
    await original.waitForElementState("hidden")
  } finally {
    await original.dispose()
  }
  // Interpose only after receiving the real successful write receipt. A newer edit
  // typed while saving should remain a draft based on this receipt's revision.
  for (const newer of [false, true]) {
    await provider.fill("other-form")
    await master.fill(newer ? "next-save" : "just-saved")
    await page.evaluate((newer) => {
      const request = api
      api = async (path, options) => {
        const result = await request(path, options)
        if (path === "/api/runtime/settings" && result.ok) {
          api = request
          if (newer) {
            const field = document.querySelector('#rtMasterForm [name="model"]')
            field.value = "newer-edit"
            field.dispatchEvent(new Event("input", { bubbles: true }))
          }
          await window.__testInterruptedRead()
        }
        return result
      }
    }, newer)
    await page.locator('#rtMasterForm button[type="submit"]').click()
    await retry.waitFor()
    assert.equal(saved.master.model, newer ? "next-save" : "just-saved")
    writeFileSync(file, JSON.stringify(saved))
    saved.master.model = newer ? "changed-again" : "after-repair"
    saveSettings(saved)
    await retry.press("Enter")
    await master.waitFor()
    assert.equal(await master.inputValue(), newer ? "newer-edit" : "after-repair")
    assert.equal(await provider.inputValue(), "other-form")
  }
  await page.locator('#rtMasterForm button[type="submit"]').click()
  await page.locator("#modalForm").filter({ hasText: "Settings changed" }).waitFor()
  assert.equal(JSON.parse(readFileSync(file, "utf8")).master.model, "changed-again")
  await page.locator("#modalCancel").click()
  await page.locator("#modalForm").waitFor({ state: "detached" })
}
