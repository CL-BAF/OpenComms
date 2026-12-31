/** The operator command for rework answers with durable IDs, also when an identical request is repeated. */
import assert from "node:assert/strict"
import { test } from "node:test"
import { reworkProject } from "./rework-fixture.js"

test("rework answers with the saved replacement on the first call, a replay and a restart", async (t) => {
  const p = await reworkProject(t)
  const worker = p.deploy("Dev")
  const id = await p.rejected("Build", worker, p.deploy("Review", "verifier"))
  const request = {
    action: "rework",
    task_id: id,
    agent_id: worker,
    note: "Fix it",
    operation_id: "op-1",
    expected_task: await p.revision(id),
  }
  for (const missing of [
    { expected_task: undefined },
    { expected_task: "wrong" },
    { expected_task: undefined, replay_only: "false" },
  ]) {
    assert.equal((await p.task({ ...request, ...missing })).ok, false)
    assert.equal(p.tasks().length, 1)
  }
  const first = await p.task(request)
  assert.equal(first.ok, true, first.message)
  const replacement = p.find(id).verification.replaced_by
  assert.deepEqual(first.data, { task_id: replacement, rework_of: id })
  assert.equal(p.find(replacement).rework_of, id)
  assert.deepEqual(await p.task(request), first)
  await p.reopen()
  assert.deepEqual(await p.task(request), first)
  assert.equal(p.tasks().length, 2)
})

test("a replay names the replacement that request made, even after that one was replaced too", async (t) => {
  const p = await reworkProject(t)
  const worker = p.deploy("Dev")
  const id = await p.failed("Break it", worker)
  const request = {
    action: "rework",
    task_id: id,
    agent_id: worker,
    note: "Try again",
    operation_id: "op-1",
    expected_task: await p.revision(id),
  }
  const first = await p.task(request)
  const second = p.find(id).verification.replaced_by as string
  await p.until(second, (v) => v.status === "failed")
  const next = await p.task({
    ...request,
    task_id: second,
    operation_id: "op-2",
    expected_task: await p.revision(second),
  })
  const third = p.find(second).verification.replaced_by as string
  assert.deepEqual(next.data, { task_id: third, rework_of: second })
  assert.deepEqual(await p.task(request), first)
  assert.deepEqual(first.data, { task_id: second, rework_of: id })
})

test("a refused rework carries no IDs and changes nothing", async (t) => {
  const p = await reworkProject(t)
  const worker = p.deploy("Dev")
  const id = await p.cancelled("Stop here", worker)
  const request = {
    action: "rework",
    task_id: id,
    agent_id: worker,
    note: "Again",
    confirm_stopped: true,
    expected_task: await p.revision(id),
  }
  for (const [change, message] of [
    [{ confirm_stopped: undefined }, /Check any previous effects/],
    [{ confirm_stopped: "true" }, /Check any previous effects/],
    [{ note: " " }, /Explain what needs to change/],
    [{ note: "x".repeat(4001) }, /too long/],
    [{ agent_id: "master" }, /Choose a worker/],
    [{ task_id: "task_missing" }, /No task/],
  ] as const) {
    const refused = await p.task({ ...request, ...change })
    assert.equal(refused.ok, false, JSON.stringify(change))
    assert.match(refused.message, message)
    assert.equal("data" in refused, false)
  }
  assert.equal(p.tasks().length, 1)
  const done = await p.task({ ...request, operation_id: "op-1" })
  assert.equal(done.ok, true, done.message)
  const conflict = await p.task({ ...request, note: "Different", operation_id: "op-1" })
  assert.equal(conflict.ok, false)
  assert.match(conflict.message, /already used/)
  assert.equal("data" in conflict, false)
  assert.equal(p.tasks().length, 2)
})

test("an ordinary assignment keeps its answer without replacement IDs", async (t) => {
  const p = await reworkProject(t)
  const worker = p.deploy("Dev")
  const made = await p.task({ action: "create", title: "Later", description: "x", criteria: [] })
  assert.equal(made.ok, true, made.message)
  const answer = await p.task({ action: "assign", task_id: p.tasks()[0]!.id, agent_id: worker, note: "Go" })
  assert.equal(answer.ok, true, answer.message)
  assert.equal("data" in answer, false)
})
