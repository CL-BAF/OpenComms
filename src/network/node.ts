import { API_VERSION, DEFAULT_PORT, isOwnerMethod, operation, requireThat, type Fields } from "./contract.js"
import { auditPage, checkPolicy, initialState, ownerAccess, ownerView } from "./access.js"
import { NetworkStore } from "./store.js"
import { expireMessages, ownerHistory, traffic } from "./messages.js"
import { Connections, hasOwner } from "./connections.js"
import { changePeer, readInvitation, stagedInvitations } from "./enrolment.js"
import type { State } from "./model.js"
import { decideTask, designate, listTasks, workflowStatus } from "./tasks.js"

export interface NodeOptions {
  /** Controlled tests can run the same durable queue manually. */
  automatic?: boolean
  directory?: string
  /** Local time source, supplied by controlled tests only. */
  clock?: () => number
  /** Elapsed milliseconds for pacing. Persistent deadlines continue to use the wall clock. */
  elapsed?: () => number
}

/** Local operator capability. Never exposed as an agent or peer transport. */
export class NetworkNode {
  readonly store: NetworkStore
  private readonly connections: Connections
  private readonly now: () => number
  constructor(options: NodeOptions = {}) {
    this.store = new NetworkStore(options.directory)
    this.now = options.clock ?? Date.now
    this.connections = new Connections(
      this.store,
      this.now,
      options.automatic !== false,
      options.elapsed ?? (() => performance.now()),
    )
  }
  async close() {
    await this.connections.close()
  }
  private status(s: State) {
    const now = this.now()
    return {
      version: API_VERSION,
      ...ownerView(s, this.store.dir, now),
      traffic: traffic(s),
      receipts: this.store.receipts.view(s),
      staged: stagedInvitations(s, this.store.dir),
      tasks: workflowStatus(s),
      ...this.connections.view(s, now),
    }
  }
  async owner(method: string, params: unknown = {}, expectedPolicy?: string): Promise<Fields> {
    requireThat(isOwnerMethod(method), "denied", "Unknown operator method.")
    const op = operation(method, params)
    if (op.method === "node.status" || op.method === "node.recover" || op.method === "node.init") {
      const pending = this.store.pendingSetup()
      if (pending) {
        if (op.method === "node.recover") {
          requireThat(
            expectedPolicy === undefined || expectedPolicy === pending.id,
            "conflict",
            "Refresh the setup record.",
          )
          return this.status(await this.store.finishSetup(op.params.id, this.now()))
        }
        requireThat(op.method === "node.status", "conflict", "Finish the interrupted setup first.")
        return {
          initialized: false,
          pending_setup: true,
          recovery_id: pending.id,
          policy: pending.id,
          name: pending.name,
          host: pending.host,
          port: pending.port,
          version: API_VERSION,
          folder: this.store.dir,
        }
      }
    }
    if (op.method === "node.status" && !this.store.exists()) {
      return {
        initialized: false,
        version: API_VERSION,
        folder: this.store.dir,
        host: "127.0.0.1",
        port: DEFAULT_PORT,
        policy: "new",
      }
    }
    if (op.method === "node.status" && op.params.receipt_check === "all") {
      // The immutable archives can be large. Check their contents without holding the writer lease.
      // The normal status transaction below rechecks file versions against the current manifest.
      const snapshot = await this.store.lockedSnapshot()
      checkPolicy(snapshot, expectedPolicy)
      this.store.receipts.inspectAll(snapshot)
    }
    if (op.method === "node.init") {
      requireThat(
        expectedPolicy === undefined || expectedPolicy === "new",
        "conflict",
        "Review the selected profile before initializing.",
      )
      const state = initialState(op.params, this.now())
      await this.store.initialize(state)
      return this.status(state)
    }
    if (op.method === "node.start") return this.connections.start(expectedPolicy)
    if (op.method === "node.recover") return this.connections.recover(op.params.id, expectedPolicy)
    if (op.method === "node.sync") return this.connections.sync(expectedPolicy)
    if (op.method === "node.stop") return this.connections.stop(expectedPolicy)
    if (op.method === "peers.check") return this.connections.checkPeer(op.params.peer, expectedPolicy)
    const imported = op.method === "peers.accept" ? readInvitation(this.store.dir, op.params.file) : undefined
    return this.store.transact((s) => {
      checkPolicy(s, expectedPolicy, op.method === "tasks.decide" ? op.params : undefined)
      expireMessages(s, this.now())
      if (op.method === "node.status") return this.status(s)
      if (op.method === "node.configure" && (op.params.host !== undefined || op.params.port !== undefined))
        requireThat(!hasOwner(s), "conflict", "Stop the listener before changing its endpoint.")
      if (
        op.method === "peers.invite" ||
        op.method === "peers.accept" ||
        op.method === "peers.revoke" ||
        op.method === "peers.configure"
      )
        return changePeer(s, this.store.dir, op, this.now(), imported)
      if (op.method === "node.history") return ownerHistory(s, op.params)
      if (op.method === "node.audit") return auditPage(s, op.params)
      if (op.method === "channels.master") return designate(s, op.params, this.now())
      if (op.method === "node.tasks") return listTasks(s, op.params)
      if (op.method === "tasks.decide") return decideTask(s, op.params, this.now())
      return ownerAccess(s, this.store.dir, op, this.now())
    })
  }
}
