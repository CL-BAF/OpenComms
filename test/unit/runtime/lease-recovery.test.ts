/** Hold a real lock across a refusal. Only the timing of the refusal is controlled.
 * Each child uses the paths in this test's temporary folder and has a bounded lifetime. */
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { once } from "node:events"
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { setTimeout as wait } from "node:timers/promises"
import { RuntimeHost } from "../../../src/runtime/host.js"
import { NativeRuntime } from "../../../src/runtime/runtime.js"
import { handleRuntimeCommand } from "../../../src/runtime/operations.js"
import { scriptedDeps } from "./rework-fixture.js"

const mutexScript = `
import {withProjectLockSync} from ${JSON.stringify(new URL("../../../src/core/project-lock.js", import.meta.url).href)}
import {existsSync,writeFileSync} from "node:fs"
withProjectLockSync(process.env.OC_RUNTIME,()=>{
  writeFileSync(process.env.OC_READY,"ready")
  const signal=new Int32Array(new SharedArrayBuffer(4))
  for(let i=0;i<600&&!existsSync(process.env.OC_DONE);i++)Atomics.wait(signal,0,0,20)
})
`

const fileScript = `
$ErrorActionPreference="Stop"
$share=[IO.FileShare]$env:OC_SHARE
$f=[IO.File]::Open($env:OC_HELD,[IO.FileMode]::Open,[IO.FileAccess]::Read,$share)
try{
  [IO.File]::WriteAllText($env:OC_READY,"ready")
  for($i=0;$i -lt 600 -and ![IO.File]::Exists($env:OC_DONE);$i++){
    [Threading.Thread]::Sleep(20)
  }
}finally{$f.Dispose()}
`

for (const mode of ["mutex", ...(process.platform === "win32" ? ["ReadWrite", "None"] : [])]) {
  test(
    "a refused deployment recovers automatically after a separate process blocks lease release · " + mode,
    async (t) => {
      const root = mkdtempSync(join(tmpdir(), "oc-lease-return-"))
      const project = join(root, "test project")
      mkdirSync(project)
      const host = new RuntimeHost({ deps: scriptedDeps() })
      const dir = join(project, ".opencomms", "runtime")
      const lock = join(dir, "runtime.lock"),
        ready = join(root, "ready"),
        done = join(root, "release")
      let exit: Promise<unknown[]> | undefined
      t.after(async () => {
        if (!existsSync(done)) writeFileSync(done, "ok")
        if (exit) await exit
        await host.close()
        rmSync(root, { recursive: true, force: true, maxRetries: 3 })
      })
      await host.select(project)
      const deploy = NativeRuntime.prototype.deploy
      t.mock.method(
        NativeRuntime.prototype,
        "deploy",
        function (this: NativeRuntime, ...args: Parameters<typeof deploy>) {
          try {
            return deploy.apply(this, args)
          } finally {
            const child =
              mode === "mutex"
                ? [process.execPath, "--input-type=module", "-e", mutexScript]
                : ["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", fileScript]
            const holder = spawn(child[0]!, child.slice(1), {
              env: { ...process.env, OC_RUNTIME: dir, OC_HELD: lock, OC_READY: ready, OC_DONE: done, OC_SHARE: mode },
              windowsHide: true,
              stdio: ["ignore", "ignore", "inherit"],
            })
            exit = once(holder, "close")
            const signal = new Int32Array(new SharedArrayBuffer(4))
            for (let i = 0; i < 300 && !existsSync(ready); i++) Atomics.wait(signal, 0, 0, 20)
          }
        },
        { times: 1 },
      )
      const worker = { action: "deploy", name: "Reader", template: "general" }
      const refused = await handleRuntimeCommand(host, "runtime_agent", { ...worker, template: "missing" })
      assert.ok(existsSync(ready), "the second process took its lock before release")
      assert.equal((refused.data as { deployment: string }).deployment, "refused", refused.message)
      assert.equal(host.open, null)
      assert.ok(existsSync(lock))
      await wait(260)
      assert.ok(existsSync(lock), "still held despite a background attempt")
      writeFileSync(done, "ok")
      assert.ok(exit)
      assert.equal((await exit)[0], 0)
      for (let i = 0; i < 230 && existsSync(lock); i++) await wait(20)
      assert.equal(existsSync(lock), false)
      assert.equal(existsSync(join(dir, "state.json")), false)
      const success = await handleRuntimeCommand(host, "runtime_agent", worker)
      assert.equal(success.ok, true, success.message)
      const state = await handleRuntimeCommand(host, "runtime_state", {})
      assert.equal(
        (state.data as { agents: { name: string }[] }).agents.filter((agent) => agent.name === "Reader").length,
        1,
      )
    },
  )
}
