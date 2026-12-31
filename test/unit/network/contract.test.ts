import assert from "node:assert/strict"
import { test } from "node:test"
import {
  AGENT_METHODS,
  OWNER_METHODS,
  METHODS,
  isAgentMethod,
  isOwnerMethod,
  NetworkError,
  schema,
  selectVersion,
  validate,
  type ParametersFor,
} from "../../../src/network/contract.js"

test("one catalog with disjoint agent and operator methods and closed JSON schemas", () => {
  for (const [name, spec] of Object.entries(METHODS)) {
    assert.notEqual(isAgentMethod(name), isOwnerMethod(name))
    const input = schema(spec)
    assert.equal(input.additionalProperties, false)
    assert.deepEqual(Object.keys(input.properties), Object.keys(spec.fields))
    assert.deepEqual(
      input.required,
      Object.keys(spec.fields).filter((k) => !spec.fields[k]?.optional),
    )
    if (
      isOwnerMethod(name) &&
      !["node.status", "node.history", "node.tasks", "node.audit", "profiles.export"].includes(name)
    )
      assert.ok(input.required.includes("confirm"), name)
    if (isAgentMethod(name)) assert.equal("confirm" in input.properties, false)
    assert.throws(() => validate(name, { unrecognized: "ignored?" }), /Unexpected parameter/)
  }
  assert.equal(Object.keys(METHODS).length, Object.keys(AGENT_METHODS).length + Object.keys(OWNER_METHODS).length)
  for (const name of ["__proto__", "constructor", "toString", "node.exec", "agent.run"]) {
    assert.equal(isAgentMethod(name), false)
    assert.equal(isOwnerMethod(name), false)
    assert.throws(() => validate(name, {}), NetworkError)
  }
})
test("validation uses exact roles, bounded UTF-8, explicit recipients and domain-qualified channels", () => {
  const valid: ParametersFor<"messages.send"> = {
    channel: "studio/review",
    to: "helper",
    text: "Review the article",
    operation_id: "request-315",
    priority: "high",
  }
  validate("messages.send", valid)
  validate("messages.send", { ...valid, to: "*" })
  validate("messages.send", { ...valid, to: "reviewer@" + "a".repeat(32) })
  for (const changes of [
    { text: " " },
    { text: "\u202e" },
    { text: "a\u0000" },
    { text: "👋".repeat(1025) },
    { to: undefined },
    { to: "me@another" },
    { channel: "studio" },
    { channel: "A/b" },
    { channel: "../a" },
    { operation_id: "tiny" },
    { priority: "important" },
    { from: "admin" },
    { command: "read" },
    { confirm: true },
  ])
    assert.throws(() => validate("messages.send", { ...valid, ...changes }), NetworkError)
  assert.throws(() => validate("identity.get", null), NetworkError)
  assert.throws(() => validate("identity.get", []), NetworkError)
  assert.throws(() => validate("identity.get", Object.create({ from: "any" })), NetworkError)
  assert.throws(() => validate("presence.set", { status: "connected" }), NetworkError)
})
test("operator mutations require affirmative authorization and bounded values", () => {
  const init: ParametersFor<"node.init"> = { name: "studio", confirm: true, port: 25360, ttl: 72, queue: 0, rate: 20 }
  validate("node.init", init)
  for (const changes of [
    { confirm: false },
    { confirm: "true" },
    { queue: -1 },
    { ttl: 1.1 },
    { port: 65536 },
    { rate: Infinity },
    { rate: "1" },
  ])
    assert.throws(() => validate("node.init", { ...init, ...changes }), NetworkError)
  assert.throws(() => validate("agents.rotate", { agent: "dev" }), NetworkError)
  assert.throws(() => validate("channels.create", { channel: "a/b", confirm: true, members: 33 }), NetworkError)
  assert.throws(
    () =>
      validate("peers.accept", {
        peer: "a".repeat(32),
        file: "../invite-" + "a".repeat(32) + ".json",
        host: "127.0.0.1",
        port: 443,
        confirm: true,
      }),
    NetworkError,
  )
})
test("select the highest supported API version and fail closed on invalid or disjoint ranges", () => {
  assert.equal(selectVersion({ min: 1, max: 1 }), 1)
  assert.equal(selectVersion({ min: 1, max: 8 }), 1)
  for (const value of [
    undefined,
    {},
    null,
    { min: 1, max: 0 },
    { min: 0, max: 1 },
    { min: 1, max: 1.1 },
    { min: 2, max: 3 },
    { min: 1, max: "2" },
  ]) {
    assert.throws(() => selectVersion(value), { code: "incompatible" })
  }
})
