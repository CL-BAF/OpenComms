import assert from "node:assert/strict"

async function keepFocus(control, fresh, label) {
  await control.focus()
  const before = await control.elementHandle()
  try {
    await fresh()
    assert.equal(await before.evaluate((el) => el.isConnected), false, label + " must have been redrawn")
    assert.equal(await control.evaluate((el) => document.activeElement === el), true, label)
  } finally {
    await before.dispose()
  }
}

/** Called by the real console walkthrough on each transport. Uses only the two disposable profiles. */
export async function checkHistory({
  page,
  el,
  click,
  wait,
  shot,
  viewport,
  fresh,
  channel,
  alice,
  bob,
  target,
  reader,
  writer,
  operationId,
  record,
  writes,
  blockHistory,
}) {
  const before = writes.length
  await click("#netPanel-history")
  const entry = "#netMessage-" + record
  await wait(entry)
  const delivered = el(entry)
  assert.match(await delivered.innerText(), /Acknowledged/)
  assert.match(await delivered.innerText(), /Offline draft/)
  assert.match(await el("#netRoomPanel").innerText(), /Group copy/)
  await click("#netReceipt-" + record + " summary")
  await keepFocus(el("#netReceipt-" + record + " summary"), fresh, "Delivery details keeps focus")
  for (const text of [record, target, alice]) assert.ok((await delivered.innerText()).includes(text))
  await shot("history", 1280)
  await shot("history", 360)
  await viewport()
  const body = "<strong>Proposal</strong>\nLeave as text. https://example.invalid/ " + "x".repeat(430)
  for (let i = 0; i < 8; i++)
    await writer.call("messages.send", {
      channel,
      to: bob,
      operation_id: operationId(),
      priority: i === 7 ? "high" : "normal",
      text: i === 7 ? body : "Draft number " + i,
    })
  const unread = await reader.call("messages.inbox", { channel })
  assert.equal(unread.items.length, 8)
  await fresh()
  const first = el(".net-message").first()
  assert.equal(await el(".net-message").count(), 8)
  assert.match(await first.innerText(), /High/)
  assert.match(await first.innerText(), /Delivered to inbox/)
  assert.match(await first.innerText(), /Untrusted/)
  assert.equal(await first.locator(".net-peer-text div").textContent(), body)
  assert.equal(await first.locator(".net-peer-text strong,.net-peer-text a").count(), 0)
  await shot("history-long", 320)
  await viewport()
  await click("#netOlder")
  await wait(entry)
  await click("#netNewer")
  await wait("#netOlder")
  assert.equal(await el(entry).count(), 0)
  await click("#netOlder")
  await wait(entry)
  await click("#netFirstPage")
  await wait("#netOlder")
  const held = Promise.withResolvers(),
    release = Promise.withResolvers()
  blockHistory(async (name) => {
    if (name === channel) {
      held.resolve()
      await release.promise
    }
  })
  const pending = fresh()
  try {
    await Promise.race([held.promise, pending.then(() => assert.fail("The channel read never started"))])
    await el("#netRoom").selectOption("private/ops")
    await wait("#netRoomPanel .net-empty")
  } finally {
    blockHistory(undefined)
    release.resolve()
    await pending
  }
  assert.equal(await el("#netRoom").inputValue(), "private/ops")
  assert.equal(await el(".net-message").count(), 0)
  assert.equal(await el("#netOlder").count(), 0)
  assert.doesNotMatch(await el("#netRoomPanel").innerText(), /Proposal|Draft/)
  await el("#netRoom").selectOption(channel)
  await wait("#netOlder")
  assert.deepEqual(
    await reader.call("messages.inbox", { channel }),
    unread,
    "reading operator history never acknowledges delivery",
  )
  assert.equal(writes.length, before, "history is a read")
}

/** Three distinct principals. Only the operator controls the GUI. */
export async function checkCoordinator({
  el,
  click,
  wait,
  review,
  commit,
  submit,
  closed,
  shot,
  viewport,
  fresh,
  channel,
  alice,
  bob,
  reader,
  writer,
  operationId,
  writes,
}) {
  await click("#netPanel-tasks")
  await wait("#net-appoint")
  await shot("coordinator", 360)
  await viewport()
  await click("#net-appoint")
  assert.equal(await el("#nf-agent").inputValue(), "")
  await el("#nf-agent").selectOption(alice)
  await review()
  assert.ok((await el(".net-summary").innerText()).includes(alice))
  await commit()
  await wait("#net-clear-master")
  assert.equal((await reader.call("channels.list")).channels.find((c) => c.channel === channel).master, alice)
  const list = async () => (await reader.call("tasks.list", { channel })).items
  const objective = "Review the draft <b>independently</b>."
  const task = await writer.call("tasks.delegate", {
    channel,
    owner: bob,
    objective,
    sensitive: true,
    operation_id: operationId(),
  })
  assert.equal(task.status, "awaiting_approval")
  assert.deepEqual(await list(), [])
  await fresh()
  const card = el("#netTask-" + task.id)
  const decision = (action) => click("#net-" + action + "-task-" + task.id)
  await card.waitFor()
  assert.match(await card.innerText(), /Needs approval/)
  await decision("approve")
  assert.equal(await el("#modalForm .net-peer-text b").count(), 0)
  assert.equal(await el("#modalForm .net-peer-text div").textContent(), objective)
  assert.doesNotMatch(await el(".net-summary").innerText(), /independently/)
  assert.deepEqual(await list(), [])
  await shot("assignment", 360)
  await viewport()
  await commit()
  assert.deepEqual(writes.at(-1).params, { id: task.id, revision: 1, decision: "approve", confirm: true })
  assert.equal((await list())[0]?.status, "assigned")
  const report = async (revision, progress, text, blocked = false) =>
    reader.call("tasks.report", { id: task.id, channel, revision, progress, text, blocked })
  await report(2, 30, "Waiting for test evidence", true)
  await click("#netFilter-blocked")
  await card.filter({ hasText: "Waiting for test evidence" }).waitFor()
  await decision("cancel")
  assert.ok((await el(".net-summary").innerText()).includes("Revision · 3"))
  await report(3, 75, "Tests running")
  await submit()
  await el(".form-error")
    .filter({ hasText: /changed|Refresh/ })
    .waitFor()
  assert.doesNotMatch(await el(".form-error").innerText(), /temporarily_unavailable/)
  assert.equal(await el("#modalForm [type=submit]").isVisible(), false)
  await click("#modalCancel")
  await closed()
  await wait("#netFilter-open")
  assert.equal(await card.count(), 0)
  assert.equal((await list())[0].progress, 75)
  await click("#netFilter-open")
  await card.filter({ hasText: "Tests running" }).waitFor()
  await report(4, 100, "Draft checked · all tests passed")
  await click("#netFilter-decisions")
  await card.filter({ hasText: "Ready for review" }).waitFor()
  await click("#netEvidence-" + task.id + " summary")
  await keepFocus(el("#netEvidence-" + task.id + " summary"), fresh, "Task details keeps focus")
  await shot("tasks", 1280)
  await shot("tasks", 360)
  await shot("tasks", 320)
  await viewport()
  await decision("accept")
  assert.equal(await el("#modalForm .net-peer-text").count(), 4)
  assert.match(await el("#modalForm .net-peer-text").nth(1).innerText(), /Latest report.*100%.*all tests passed/s)
  assert.match(await el("#modalForm").innerText(), /Waiting for test evidence/)
  assert.match(await el("#modalForm").innerText(), /all tests passed/)
  await shot("task-accept", 1280)
  await commit()
  assert.deepEqual(writes.at(-1).params, { id: task.id, revision: 5, decision: "accept", confirm: true })
  assert.equal((await list())[0]?.status, "accepted")
  await click("#netFilter-all")
  await card.filter({ hasText: "Accepted" }).waitFor()
  assert.equal(await card.locator("button").count(), 0)
  for (const [sensitive, invisible] of [
    [true, false],
    [false, false],
    [true, true],
    [false, true],
  ]) {
    const hidden = await writer.call("tasks.delegate", {
      channel,
      owner: bob,
      sensitive,
      operation_id: operationId(),
      objective: sensitive
        ? "Check the draft.\n" +
          (invisible ? "Note.\u{e0041}\u{e007f}" : "cookie: examplevalue") +
          "\nCheck line 3 separately."
        : "Inspect both copies. 👩🏽‍💻",
    })
    if (!sensitive) {
      await reader.call("tasks.report", {
        channel,
        id: hidden.id,
        revision: 1,
        progress: 30,
        text: (invisible ? "First step.\ufeff" : "First step token=examplevalue") + "\nCheck line 3 separately.",
      })
      await reader.call("tasks.report", { channel, id: hidden.id, revision: 2, progress: 100, text: "Latest status" })
    }
    await fresh()
    const item = el("#netTask-" + hidden.id)
    await item.filter({ hasText: "Hidden text prevents" }).waitFor()
    assert.match(await item.innerText(), sensitive ? /new assignment/ : /tasks\.report.*correction/s)
    const quote = item.locator(".net-peer-text").filter({ hasText: "Check line 3 separately" })
    assert.match(await quote.locator("span").textContent(), /Hidden text · Untrusted/)
    if (invisible) assert.match(await quote.textContent(), sensitive ? /\[U\+E0041\]\[U\+E007F\]/ : /\[U\+FEFF\]/)
    if (!sensitive) {
      assert.doesNotMatch(await item.locator(".net-peer-text").first().textContent(), /Hidden text/)
      assert.match(await item.locator(".net-peer-text").first().textContent(), /👩🏽‍💻/)
    }
    assert.equal(await item.locator('[data-net-action="approve-task"],[data-net-action="accept-task"]').count(), 0)
    if (!sensitive && invisible) {
      const revise = (revision, text) =>
        reader.call("tasks.report", { channel, id: hidden.id, revision, progress: 100, correction: true, text })
      await revise(3, "Verification complete.\u200b")
      await fresh()
      await item.filter({ hasText: "Hidden text prevents" }).waitFor()
      assert.equal(await item.locator('[data-net-action="accept-task"]').count(), 0)
      await revise(4, "Compared the drafts. One unresolved issue.")
      await fresh()
      const accept = "#net-accept-task-" + hidden.id
      await wait(accept)
      assert.match(await el(accept).textContent(), /Review correction/)
      await click("#netEvidence-" + hidden.id + " summary")
      assert.match(await item.innerText(), /Check line 3 separately/)
      assert.match(await item.innerText(), /\[U\+200B\]/)
      await click(accept)
      assert.match(await el("#modalTitle").innerText(), /Accept correction/)
      assert.match(await el(".net-summary").innerText(), /Earlier reports replaced · 3/)
      assert.equal(await el("#modalForm .net-peer-text").count(), 2)
      assert.match(await el("#modalForm").innerText(), /One unresolved issue/)
      await revise(5, "Only one section reviewed. Two issues remain.")
      await submit()
      await el(".form-error")
        .filter({ hasText: /changed|Refresh/ })
        .waitFor()
      assert.equal((await list()).find((t) => t.id === hidden.id).status, "submitted")
      await click("#modalCancel")
      await closed()
      await fresh()
      await click(accept)
      assert.match(await el("#modalForm").innerText(), /Two issues remain/)
      await commit()
      assert.deepEqual(writes.at(-1).params, { id: hidden.id, revision: 6, decision: "accept", confirm: true })
      assert.equal((await list()).find((t) => t.id === hidden.id).status, "accepted")
      continue
    }
    await click("#net-cancel-task-" + hidden.id)
    const reviewText = await el("#modalForm").innerText()
    assert.doesNotMatch(reviewText, /examplevalue/)
    assert.match(reviewText, /Check line 3 separately/)
    if (invisible) assert.match(reviewText, sensitive ? /\[U\+E0041\]\[U\+E007F\]/ : /\[U\+FEFF\]/)
    assert.match(reviewText, /Hidden text/)
    await commit()
    assert.equal(writes.at(-1).params.decision, "cancel")
  }
}

export async function checkRemoteWork(
  {
    el,
    click,
    wait,
    commit,
    submit,
    closed,
    shot,
    viewport,
    fresh,
    channel,
    alice,
    bob,
    target,
    reader,
    writer,
    remote,
    operationId,
    writes,
  },
  second,
  status,
) {
  const ask = (owner, sensitive = true) =>
    writer.call("tasks.delegate", {
      channel,
      owner,
      sensitive,
      objective: "Inspect the second copy.",
      operation_id: operationId(),
    })
  const read = async () => (await remote.call("tasks.list", { channel })).items
  const earlier = (await writer.call("tasks.list", { channel })).summary
  const remoteTask = await ask(target)
  assert.deepEqual(await read(), [], "membership alone gives no remote coordinator")
  await second("channels.master", { channel, agent: alice })
  assert.deepEqual(await read(), [], "sensitive assignment stays private")
  const withdraw = await ask(bob)
  await fresh()
  assert.equal((await status()).tasks.decisions, 2)
  await click("#net-pause")
  await commit()
  await wait("#net-resume")
  assert.equal(await el('[data-net-action="approve-task"]').count(), 0)
  await assert.rejects(ask(target), { code: "paused" })
  await click("#net-cancel-task-" + withdraw.id)
  await commit()
  assert.deepEqual(writes.at(-1).params, { id: withdraw.id, revision: 1, decision: "cancel", confirm: true })
  assert.equal(
    (await reader.call("tasks.list", { channel })).items.some((t) => t.id === withdraw.id),
    false,
  )
  await click("#net-resume")
  await commit()
  await click("#net-approve-task-" + remoteTask.id)
  assert.ok((await el(".net-summary").innerText()).includes(target))
  await commit()
  const [assignment] = await read()
  assert.equal(assignment.id, remoteTask.id)
  assert.equal(assignment.status, "assigned")
  assert.equal(assignment.owner, target)
  assert.equal(assignment.master, alice)
  assert.equal(assignment.revision, 2)
  assert.equal(assignment.provenance, "untrusted_peer")
  const send = {
    channel,
    id: assignment.id,
    revision: 2,
    text: "Reviewed at the remote node <i>complete</i>",
    progress: 100,
  }
  await assert.rejects(reader.call("tasks.report", send), { code: "denied" })
  await click("#net-pause")
  await commit()
  await assert.rejects(remote.call("tasks.report", send), { code: "paused" })
  await click("#net-resume")
  await commit()
  for (let step = 1; step <= 8; step++) {
    const partial = await remote.call("tasks.report", {
      ...send,
      text: "Remote interim " + step,
      progress: step * 10,
      blocked: step === 1,
    })
    send.revision = partial.revision
  }
  assert.equal((await read())[0].reports_omitted, 0)
  const report = await remote.call("tasks.report", send)
  assert.equal(report.status, "submitted")
  assert.deepEqual(await remote.call("tasks.report", send), report)
  await fresh()
  await shot("remote-tasks", 1280)
  assert.match(await el("#netTask-" + assignment.id).innerText(), /Earlier reports omitted · 1/)
  await click("#net-accept-task-" + assignment.id)
  assert.match(await el(".net-summary").innerText(), /Earlier reports omitted · 1/)
  assert.doesNotMatch(await el("#modalForm").innerText(), /Remote interim 1/)
  assert.match(await el("#modalForm").innerText(), /Remote interim 2/)
  assert.equal(await el("#modalForm .net-peer-text i").count(), 0)
  assert.equal(await el("#modalForm .net-peer-text div").nth(1).textContent(), send.text)
  await shot("remote-review", 360)
  const beforeReview = writes.length
  const next = el("#reviewNext")
  const sendButton = el("#modalForm [type=submit]")
  assert.equal(await sendButton.isVisible(), false)
  await el(".modal").evaluate((dialog) => {
    dialog.scrollTop = dialog.scrollHeight
  })
  await next.filter({ hasText: /skipped/ }).waitFor()
  await el("#modalForm").evaluate((form) => form.requestSubmit())
  assert.equal(writes.length, beforeReview)
  assert.equal(await sendButton.isVisible(), false)
  await next.focus()
  await next.press("Enter")
  await next.filter({ hasText: "Review next" }).waitFor()
  assert.equal(writes.length, beforeReview)
  await shot("remote-reading", 320)
  await viewport()
  await next.waitFor()
  await commit()
  assert.equal(writes.length, beforeReview + 1)
  assert.equal((await read())[0].status, "accepted")
  assert.equal((await read())[0].reports_omitted, 1)
  const open = await ask(target, false)
  await fresh()
  await click("#net-clear-master")
  assert.match(await el("#modalForm").innerText(), /cancels unfinished/)
  assert.match(await el("#modalForm").innerText(), /To cancel on this node · 1/)
  const later = await ask(bob, true)
  await submit()
  await el(".form-error")
    .filter({ hasText: /count changed/ })
    .waitFor()
  assert.equal(await el("#modalForm [type=submit]").isVisible(), false)
  assert.equal((await writer.call("tasks.list", { channel })).summary.open, 2)
  await click("#modalCancel")
  await closed()
  await wait("#net-clear-master")
  await click("#net-clear-master")
  await el(".net-summary")
    .filter({ hasText: /To cancel on this node · 2/ })
    .waitFor()
  await commit()
  assert.equal(writes.at(-1).params.expected_open, 2)
  await wait("#net-appoint")
  await assert.rejects(ask(bob, false), { code: "denied" })
  const board = await writer.call("tasks.list", { channel })
  assert.equal(board.items.find((t) => t.id === open.id).status, "cancelled")
  assert.equal(board.items.find((t) => t.id === later.id).status, "cancelled")
  assert.equal(board.summary.accepted, earlier.accepted + 1)
  assert.equal(board.summary.cancelled, earlier.cancelled + 3)
  assert.equal(board.summary.open, 0)
  assert.equal((await status()).tasks.channels.length, 0)

  // One remaining decision on the second page. A changing count does not change a filter's identity.
  await click("#net-appoint")
  await el("#nf-agent").selectOption(alice)
  await el("#modalForm [type=submit]").click()
  await wait("#netBack")
  await commit()
  for (let i = 0; i < 9; i++) await ask(bob)
  await keepFocus(el("#netFilter-decisions"), fresh, "Changing filter count keeps focus")
  await click("#netFilter-decisions")
  await wait('[aria-pressed="true"][data-net-filter="decisions"]')
  await click("#netOlder")
  await wait("#netNewer")
  assert.equal(await el(".net-task").count(), 1)
  await click('[data-net-action="cancel-task"]')
  await commit()
  assert.equal(await el(".net-task").count(), 8, "return to the remaining decisions after emptying a page")
  assert.equal(await el("#netNewer").count(), 0)
  await click("#net-clear-master")
  await commit()
  await wait("#net-appoint")
  await click("#netFilter-all")
  await wait('[aria-pressed="true"][data-net-filter="all"]')
  // Reverse the coordinator role. A local operator can see earlier local records,
  // while only the worker may query its assignments on the other computer.
  await second("channels.master", { channel, agent: target })
  await click("#net-appoint")
  await el("#nf-agent").selectOption(target)
  await el("#modalForm [type=submit]").click()
  await wait("#netBack")
  await commit()
  const privateJob = await remote.call("tasks.delegate", {
    channel,
    owner: alice,
    objective: "For the remote worker only",
    operation_id: operationId(),
  })
  assert.equal((await writer.call("tasks.list", { channel })).items[0].id, privateJob.id)
  await click("#netFilter-open")
  await el(".net-empty").filter({ hasText: "Review on the other node" }).waitFor()
  assert.match(await el(".net-coordinator").innerText(), /Remote coordinator.*tasks\.list/s)
  assert.doesNotMatch(await el("#view").innerText(), /For the remote worker only|No assignments/)
  await shot("worker-node", 360)
  await viewport()
  await click("#net-clear-master")
  await commit()
  await wait("#net-appoint")
  assert.equal((await read()).find((t) => t.id === privateJob.id)?.status, "assigned")
  await second("channels.master", { channel })
}
