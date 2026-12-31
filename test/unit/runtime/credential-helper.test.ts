import assert from "node:assert/strict"
import { test } from "node:test"
import { join, dirname } from "node:path"
import {
  credentialEnvironment,
  KeychainBackend,
  CredentialStore,
  platformBackend,
  SecretServiceBackend,
} from "../../../src/runtime/credentials.js"

test("only OS and session variables reach credential helpers", () => {
  const file = join("system", "tools", "program")
  const env = credentialEnvironment(file, {
    HOME: "home",
    SystemRoot: "root",
    Path: "unrelated",
    DBUS_SESSION_BUS_ADDRESS: "fixture session",
    XDG_RUNTIME_DIR: "runtime",
    SYNTHETIC_PROVIDER: "not forwarded",
    OPENCOMMS_CONFIG_DIR: "private",
    NODE_OPTIONS: "custom",
  })
  assert.deepEqual(env, {
    PATH: dirname(file),
    HOME: "home",
    SystemRoot: "root",
    DBUS_SESSION_BUS_ADDRESS: "fixture session",
    XDG_RUNTIME_DIR: "runtime",
  })
})

test("Linux without secret-tool permits state reads and environment references only", async () => {
  const unavailable = platformBackend("linux", () => {
    throw new Error("missing system helper")
  })
  assert.equal(unavailable, null)
  const store = new CredentialStore(unavailable, { LOCAL_PROVIDER: "local-fixture-environment" })
  assert.deepEqual(await store.list(), [])
  assert.equal(await store.resolve({ source: "none" }), null)
  assert.equal(await store.resolve({ source: "env", name: "LOCAL_PROVIDER" }), "local-fixture-environment")
  await assert.rejects(store.resolve({ source: "store", name: "LOCAL_PROVIDER" }), /No protected storage/)
  await assert.rejects(store.set("fixture", "local-fixture-storage"), /No protected storage/)
  await assert.rejects(store.delete("fixture"), /No protected storage/)
  const present = platformBackend("linux", (name) => {
    assert.equal(name, "secret-tool")
    return "/usr/bin/secret-tool"
  })
  assert.equal(present?.id, "secret-service")
})

test("Secret Service removal only retires a credential after a successful clear", async () => {
  const ref = { source: "store", name: "fixture" } as const
  const secret = "local-fixture-removal-only"
  let exit: number | null = 1
  let lookups = 0
  const backend = new SecretServiceBackend(async (command, args, input) => {
    assert.equal(command, "secret-tool")
    assert.equal(input, "")
    assert.deepEqual(args.slice(1), ["service", "opencomms", "account", ref.name])
    if (args[0] === "lookup") {
      lookups++
      return { code: lookups === 1 ? 0 : 1, stdout: lookups === 1 ? secret : "", stderr: "" }
    }
    assert.equal(args[0], "clear")
    return { code: exit, stdout: secret, stderr: "private diagnostic" }
  })
  const store = new CredentialStore(backend, {})
  assert.equal(await store.resolve(ref), secret)
  const marker = store.marker(ref)
  assert.ok(marker)
  for (exit of [1, null]) {
    await assert.rejects(store.delete(ref.name), {
      name: "CredentialError",
      message: "The Secret Service could not confirm that the credential was deleted.",
    })
    assert.equal(store.marker(ref), marker)
    assert.deepEqual(store.activeSecrets(), [secret])
    assert.equal(await store.resolve(ref), secret)
    assert.equal(lookups, 1)
  }
  exit = 0
  await store.delete(ref.name)
  assert.equal(store.marker(ref), null)
  assert.deepEqual(store.activeSecrets(), [])
  assert.deepEqual(store.knownSecrets(), [secret])
  assert.equal(await store.resolve(ref), null)
  assert.equal(lookups, 2)
})

test("Keychain writes use one bounded stdin command and no secret in process arguments", async () => {
  let calls = 0
  let held = ""
  let name = ""
  const backend = new KeychainBackend(async (command, args, input) => {
    calls++
    assert.equal(command, "security")
    if (args[0] === "-i") {
      assert.deepEqual(args, ["-i"])
      assert.ok(Buffer.byteLength(input) < 4096)
      const match = /^add-generic-password -U -s opencomms -a ([A-Za-z_][A-Za-z0-9_]{0,127}) -X ([a-f0-9]+)\n$/.exec(
        input,
      )
      assert.ok(match)
      name = match[1]!
      held = Buffer.from(match[2]!, "hex").toString("utf8")
    } else {
      assert.equal(input, "")
      assert.deepEqual(args, ["find-generic-password", "-s", "opencomms", "-a", name, "-w"])
      return { code: 0, stdout: held + "\n", stderr: "" }
    }
    return { code: 0, stdout: "", stderr: "" }
  })
  const account = "_" + "Q".repeat(127)
  for (const value of ["fixture / quotes ' \" ` ; & $ and spaces =\\", "κλειδί 😀", "é".repeat(950)]) {
    await backend.set(account, value)
    assert.equal(name, account)
    assert.equal(await backend.get(account), value)
  }
  assert.equal(calls, 6)
  for (const value of ["", "abc\nvalue", "x\ry", "a\0b", "\ud800", "é".repeat(951), "a".repeat(1901)]) {
    await assert.rejects(backend.set(account, value), /Keychain/)
  }
  for (const invalid of ["name value", "bad\nname", "-flag", "b".repeat(129)])
    await assert.rejects(backend.set(invalid, "value"), /Credential names/)
  assert.equal(calls, 6)
})

test("a failed Keychain write never retries in argv, caches a new value or echoes diagnostics", async () => {
  let calls = 0
  const backend = new KeychainBackend(async (_binary, args, input) => {
    calls++
    assert.deepEqual(args, ["-i"])
    return { code: 1, stderr: input, stdout: "" }
  })
  const store = new CredentialStore(backend, {})
  await assert.rejects(store.set("fixture", "local-test-key-12345"), {
    message: "The Keychain refused the credential.",
  })
  assert.equal(calls, 1)
  assert.deepEqual(store.knownSecrets(), [])
})
