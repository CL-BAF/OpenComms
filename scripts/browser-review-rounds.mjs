/** Real browser UI against isolated journal data, with no provider activity. */
import assert from "node:assert/strict"

export async function reviewRounds(page, api, journal, channel, worker, prefix, transition) {
  const original = ["\nPreserve the first criterion\r\nacross edits  ", "Basic coverage"]
  const prior = original.map((criterion, i) => ({
    criterion,
    kind: "check",
    reference: "proof-" + i,
    summary: "Observed in the local fixture.",
    passed: true,
  }))
  const created = await api.assignTask({
    agent_id: worker.id,
    request_id: prefix + "-review-budget",
    task: {
      title: "Final review and changing criteria",
      body: "Keep the original proofs when adding a new criterion.",
      channel,
      max_review_rounds: 1,
      acceptance_criteria: original,
    },
  })
  assert.ok(created.ok, created.message)
  const id = created.data.task_id
  const read = () => journal.load().tasks.find((t) => t.task_id === id)
  const started = await api.transitionTask(id, {
    actor_id: "operator",
    expected_revision: read().revision,
    state: "running",
    evidence: prior,
  })
  assert.ok(started.ok, started.message)
  await page.locator("#taskBack").click()
  await page.locator('[data-task-detail="' + id + '"]').click()
  const extra = "Verify output <summary> in 日本語"
  const proof = {
    criterion: extra,
    kind: "behavior",
    reference: "checks/extra.log",
    summary: "Observed new behavior.",
    passed: true,
  }
  await transition(page, "review", async (form) => {
    await form.getByText("Acceptance criteria", { exact: true }).first().click()
    const added = form.locator('[name="criteria"]')
    assert.equal(await form.locator('[name="criteria_1"]').isEditable(), false)
    await added.fill(extra)
    const options = form.locator("#moreCriterion option")
    assert.equal(await options.count(), 2, "the new unmasked criterion should become selectable immediately")
    await form.locator("#moreCriterion").selectOption({ index: 1 })
    await form.locator("#moreProof").click()
    const latest = form.locator("#proofs .proof").last()
    assert.equal(await latest.locator("legend").textContent(), extra)
    assert.equal(await latest.locator("summary").count(), 0)
    await latest.locator("select").selectOption(proof.kind)
    await latest.locator('[name="reference_2"]').fill(proof.reference)
    await latest.locator('[name="summary_2"]').fill(proof.summary)
    await latest.locator('[name="passed_2"]').check()
    const revision = read().revision
    await added.fill("Changed after proof entry")
    await form.getByRole("button", { name: "Record outcome", exact: true }).click()
    await form
      .locator(".form-error")
      .filter({ hasText: /restore the criterion/i })
      .waitFor()
    assert.equal(read().revision, revision)
    assert.equal(await latest.locator("legend").textContent(), extra)
    await added.fill(extra)
    assert.equal(await latest.locator('[name="summary_2"]').inputValue(), proof.summary)
  })
  const reviewing = read()
  assert.deepEqual(reviewing.acceptance_criteria, [...original, extra])
  assert.deepEqual(reviewing.evidence, [...prior, proof])
  assert.equal(reviewing.review_rounds, 1)
  await page
    .locator("#view")
    .getByText(/final review round/i)
    .first()
    .waitFor()
  const reviewer = prefix + " independent reviewer"
  const summary = "A separate end-to-end check still fails."
  const blocker = "Resolve the follow-up before dependent work."
  await transition(page, "failed", async (form) => {
    const next = form.locator("#nextState")
    await next.selectOption("running")
    const decision = form.locator("#operatorDecision")
    assert.equal(await decision.isVisible(), true)
    assert.equal(await decision.evaluate((el) => el.required), true)
    assert.match(await form.locator("#decisionField").innerText(), /cannot be reviewed again/i)
    await decision.check()
    await next.selectOption("failed")
    assert.equal(await decision.isChecked(), false)
    await form.locator('[name="reviewer"]').fill(reviewer)
    await form.locator('[name="review_summary"]').fill(summary)
    await form.locator('[name="blocker"]').fill(blocker)
    await page.setViewportSize({ width: 382, height: 800 })
    await decision.scrollIntoViewIfNeeded()
    assert.equal(await form.evaluate((el) => el.scrollWidth <= el.clientWidth + 1), true)
    await page.screenshot({ path: ".verification/" + prefix + "-last-review.png" })
    await page.setViewportSize({ width: 1400, height: 900 })
    await decision.check()
  })
  const failed = read()
  assert.equal(failed.execution_state, "failed")
  assert.deepEqual(failed.review, { outcome: "changes_requested", reviewer, summary })
  assert.equal(failed.blocker, blocker)
  assert.deepEqual(failed.evidence, reviewing.evidence)
  assert.deepEqual(failed.history.at(-1).review, failed.review)
  assert.equal(failed.revision, reviewing.revision + 1)
}
