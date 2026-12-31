/**
 * A disposable owner for the interruption tests (OC21-A44-R). Not a test, never started by the service, the CLI or any
 * script: the test spawns it over a disposable service folder, an authenticated operator drives one request, and the
 * process ends itself (a hard kill, no cleanup) at the named durable step.
 *
 * It listens on a loopback port with real TLS, announces {port, selector, key, incarnation} on its first stdout line, and
 * then waits. Its write guard is a stub: the election is not what is under test here, the durable steps are.
 */
import { randomBytes } from "node:crypto"
import type { WriteGuard } from "../../../src/runtime/ownership.js"
import { RegistryRecovery } from "../../../src/service/registry-recovery.js"
import { SecureAuthority } from "../../../src/service/secure-authority.js"
import { SecureListener } from "../../../src/service/secure-transport.js"
import { readState } from "../../../src/service/state.js"
import { WorkspaceRegistry } from "../../../src/service/workspaces.js"

const [dir, failpoint] = process.argv.slice(2)
if (!dir) throw new Error("a service folder is required")
const identity = readState(dir)
if (identity === "missing" || identity === "malformed") throw new Error("the service identity is not usable")

const guard: WriteGuard = { fenced: (write) => write(), owns: () => true }
const registry = WorkspaceRegistry.open({ dir, guard, integrated: true })
const incarnation = randomBytes(16).toString("hex")
const recovery = new RegistryRecovery(registry, dir, identity.service_id, incarnation, {
  failpoint: (step) => {
    if (step !== failpoint) return
    // The process ends here, as a crash would: nothing after this step runs.
    process.kill(process.pid, "SIGKILL")
    process.exit(137)
  },
})
const selector = randomBytes(16).toString("hex")
const key = randomBytes(32)
const authority = new SecureAuthority({ selector, psk: key })
const listener = new SecureListener(
  {
    identity: () => ({ serviceId: identity.service_id, generation: identity.generation }),
    incarnation,
    stopping: false,
    leaseHeld: () => true,
    accessFresh: () => true,
    begin() {},
    end() {},
  },
  authority,
  { registry: recovery },
)
const port = await listener.listen()
process.stdout.write(JSON.stringify({ port, selector, key: key.toString("base64url"), incarnation }) + "\n")
setInterval(() => undefined, 1000)
