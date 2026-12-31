import assert from "node:assert/strict"
import { test, type TestContext } from "node:test"
import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { startGuiServer } from "../../../src/gui/server.js"
import { ConsoleNetwork } from "../../../src/gui/network.js"
import { resolveAction } from "../../../src/gui/contracts.js"
import { OpenCommsClient, operationId } from "../../../src/api.js"
import { dispatchBridgeCommand } from "../../../src/orchestrator/bridge.js"
import { freePort, sandbox } from "./fixtures.js"

function profile(t: TestContext) {
  const fixture = sandbox(t)
  const old = process.env.OPENCOMMS_CONFIG_DIR
  const config = fixture.folder("private")
  process.env.OPENCOMMS_CONFIG_DIR = config
  t.after(() => {
    if (old === undefined) delete process.env.OPENCOMMS_CONFIG_DIR
    else process.env.OPENCOMMS_CONFIG_DIR = old
  })
  return { ...fixture, config }
}
const local = { hostname: "127.0.0.1", port: 0 }
type Fields = Record<string, unknown>

test("a browser, a projectless desktop and a terminal share one protected node and the original project gates", async (t) => {
  const { folder, config, nodes } = profile(t)
  const web = await startGuiServer(local)
  nodes.push(web)
  const bootstrap = folder("bootstrap")
  const other = await startGuiServer({ ...local, listen: false, bridgeStorageDir: bootstrap })
  nodes.push(other)
  const bridge = other.bridgeDeps()
  assert.ok(bridge)
  const request = async (cmd: string, args: Fields = {}, component: "desktop" | "tui" = "desktop") =>
    dispatchBridgeCommand(bridge, { cmd, args, id: operationId() }, component) as Promise<any>
  const base = "http://127.0.0.1:" + web.port
  const http = (path: string, body?: Fields, key = web.token, epoch?: string) =>
    fetch(base + path, {
      headers: {
        Authorization: "Bearer " + key,
        Origin: base,
        "Content-Type": "application/json",
        ...(epoch ? { "X-OpenComms-Project": epoch } : {}),
      },
      method: body ? "POST" : "GET",
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(10000),
    })
  const route = "/api/network"
  const invoke = async (path: string, body?: Fields) => {
    const id = operationId()
    const target = resolveAction(route + path, body ? "POST" : "GET", {
      ...(body ? { ...body, request_id: id } : {}),
      operation_id: id,
      __workspace_epoch: bridge.projectEpoch,
    })
    assert.ok(target)
    return request(target.command, target.args)
  }
  const query = async (path = "", body?: Fields, status = 200, epoch?: string) => {
    const res = await http(route + path, body, web.token, epoch)
    const result = (await res.json()) as any
    assert.equal(res.status, status, result.message)
    assert.equal(res.headers.get("cache-control"), "no-store")
    assert.equal(result.ok, status === 200, result.message)
    return result
  }
  for (const body of [undefined, { method: "node.init", params: { name: "missing", confirm: true }, policy: "new" }]) {
    const denied = await http(route, body, "invalid")
    assert.equal(denied.status, 401)
    assert.ok(!(await denied.text()).includes("private"))
  }
  await query("?unexpected=true", undefined, 400)
  await query("/history?policy=new&policy=new", undefined, 400)
  await query("?policy=new", {}, 400)
  const start = (await query()).data
  assert.equal(start.policy, "new")
  assert.deepEqual((await request("network_status")).data, start)
  const nativeSetup = await invoke("")
  assert.equal(nativeSetup.ok, true, nativeSetup.message)
  assert.deepEqual(nativeSetup.data, start)
  assert.equal((await request("network_status", { operation_id: "bad value" })).ok, false)
  assert.ok(!existsSync(join(config, "network", "node.json")))
  assert.equal((await request("tasks_list")).code, "not_configured")
  for (const method of ["messages.send", "node.status", "profiles.export", "other", "toString"]) {
    const invalid = { method, params: { confirm: true }, policy: "new" }
    await query("", invalid, 400)
    assert.equal((await request("network_action", invalid)).ok, false)
  }
  const setup = { method: "node.init", params: { name: "lab", port: await freePort() }, policy: "new" }
  await query("", setup, 403)
  const initial = (await query("", { ...setup, params: { ...setup.params, confirm: true } })).data
  assert.equal(initial.name, "lab")
  const mutate = async (method: string, params: Fields = {}, expected = 200, policy?: string) => {
    const snapshot = policy ?? (await query()).data.policy
    const answer = await query("", { method, params: { ...params, confirm: true }, policy: snapshot }, expected)
    return answer.data
  }
  const change = { method: "node.start", params: { confirm: true }, policy: initial.policy }
  assert.equal((await request("network_action", { ...change, operation_id: "one", request_id: "another" })).ok, false)
  assert.equal((await request("network_action", change, "tui")).data.listening, true)
  assert.equal((await query()).data.external, true)
  const stale = await query("", change, 409)
  assert.equal(stale.code, "snapshot_changed")
  assert.equal(stale.error.state, "temporarily_unavailable")
  assert.equal((await request("network_action", change)).error.state, "temporarily_unavailable")
  await mutate("node.stop", {}, 409)
  const author = await mutate("agents.register", { agent: "author" })
  const second = await mutate("agents.register", { agent: "reader" })
  const key = JSON.parse(readFileSync(author.file, "utf8")).key
  const status = (await query()).data
  assert.ok(!JSON.stringify(status).includes(author.file))
  assert.ok(!JSON.stringify(status).includes(key))
  assert.equal(status.clients.codex, "Codex")
  const params = { agent: "author", client: "codex", policy: status.policy }
  const url = "/profile?" + new URLSearchParams(params)
  const settings = (await query(url)).data
  assert.deepEqual((await invoke(url)).data, settings)
  assert.deepEqual(settings, (await request("network_profile", params)).data)
  assert.equal(settings.format, "toml")
  assert.ok(!JSON.stringify(settings).includes(key))
  assert.ok(settings.args.includes(author.file))
  const client = new OpenCommsClient({ credential: author.file })
  t.after(() => client.close())
  assert.equal((await client.call("identity.get")).agent, author.agent)
  assert.deepEqual((await client.call("channels.list")).channels, [])
  const channel = "lab/review"
  await mutate("channels.create", { channel })
  await query(url, undefined, 409)
  for (const [member, access] of [
    [author.agent, "write"],
    [second.agent, "read"],
  ]) {
    const policy = (await query()).data.policy
    const granted = await invoke("", {
      method: "permissions.grant",
      params: { channel, member, access, confirm: true },
      policy,
    })
    assert.equal(granted.ok, true, granted.message)
  }
  const sent = await client.call("messages.send", {
    operation_id: operationId(),
    channel,
    to: "reader",
    text: "Review <pending> token=do-not-display",
  })
  const policy = (await query()).data.policy
  const filtered = "/tasks?" + new URLSearchParams({ channel, policy, filter: "decisions" })
  assert.deepEqual((await query(filtered)).data, (await invoke(filtered)).data)
  await query(filtered + "&filter=open", undefined, 400)
  await query(filtered.replace("/tasks", "/history"), undefined, 400)
  for (const endpoint of ["history", "tasks"]) {
    const view = (await query("/" + endpoint + "?" + new URLSearchParams({ channel, policy, limit: "1" }))).data
    const native = (await request("network_" + endpoint, { channel, limit: 1, policy }, "tui")).data
    assert.deepEqual(native, view)
    if (endpoint === "tasks") assert.deepEqual(view.items, [])
    else {
      assert.equal(view.items[0].id, sent.ids[0])
      assert.equal(view.items[0].provenance, "untrusted_peer")
      assert.match(view.items[0].framed, /<pending>/)
      assert.doesNotMatch(view.items[0].framed, /do-not-display/)
    }
  }
  const project = folder("independent")
  const switched = await http("/api/workspace", { path: project })
  assert.equal(switched.status, 200)
  assert.equal((await query()).data.node, initial.node)
  await web.close()
  assert.equal((await client.call("identity.get")).agent, author.agent)
  assert.ok(!existsSync(join(bootstrap, ".opencomms", "network")))
  assert.ok(!existsSync(join(project, ".opencomms", "network")))
  await other.close()
  await assert.rejects(client.call("identity.get"))
})

test("console close drains an in-flight listener start without leaving an active reservation", async (t) => {
  const { nodes } = profile(t)
  const service = new ConsoleNetwork()
  nodes.push(service)
  const params = { confirm: true, port: await freePort(), name: "first" }
  const created = await service.request("network_action", { method: "node.init", policy: "new", params })
  assert.equal(created.ok, true, created.message)
  const start = service.request("network_action", {
    method: "node.start",
    params: { confirm: true },
    policy: (created.data as Fields).policy,
  })
  const drain = service.close()
  assert.equal((await start).ok, true)
  await drain
  assert.equal((await service.request("network_status", {})).ok, false)
  const next = new ConsoleNetwork()
  nodes.push(next)
  const snapshot = (await next.request("network_status", {})).data as Fields
  assert.equal(snapshot.external, false)
  assert.equal(snapshot.recovery_id, null)
  const active = await next.request("network_action", {
    method: "node.start",
    params: { confirm: true },
    policy: snapshot.policy,
  })
  assert.equal(active.ok, true, active.message)
})
