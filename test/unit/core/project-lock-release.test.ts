import { test, type TestContext } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { withProjectLock, withProjectLockSync } from "../../../src/core/project-lock.js"

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "oc-lock-release-"))
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }))
  return { dir, lock: join(dir, ".state.lock") }
}

// Replace the lock with a different owner so the current lease loses ownership
// and release() throws.
function loseOwnership(lock: string): void {
  renameSync(lock, lock + ".former")
  writeFileSync(lock, "other-owner")
}

test("withProjectLock: a failed body with a healthy release keeps the body error", async (t) => {
  const { dir } = fixture(t)
  const original = new Error("original failure")
  await assert.rejects(
    withProjectLock(dir, async () => {
      throw original
    }),
    (thrown) => {
      const err = thrown as Error
      assert.equal(err, original)
      assert.equal(err.message, "original failure")
      assert.equal(err.cause, undefined)
      return true
    },
  )
})

test("withProjectLock: a failed body keeps its error and records the release error as cause", async (t) => {
  const { dir, lock } = fixture(t)
  const original = new Error("original failure")
  await assert.rejects(
    withProjectLock(dir, async () => {
      loseOwnership(lock)
      throw original
    }),
    (thrown) => {
      const err = thrown as Error
      assert.equal(err, original)
      assert.equal(err.message, "original failure")
      assert.ok(err.cause != null)
      assert.match((err.cause as Error).message, /lost project lock ownership/)
      return true
    },
  )
})

test("withProjectLock: a body error with an existing cause is not replaced by the release error", async (t) => {
  const { dir, lock } = fixture(t)
  const existingCause = new Error("existing cause")
  const original = new Error("original failure", { cause: existingCause })
  await assert.rejects(
    withProjectLock(dir, async () => {
      loseOwnership(lock)
      throw original
    }),
    (thrown) => {
      const err = thrown as Error
      assert.equal(err, original)
      assert.equal(err.cause, existingCause)
      return true
    },
  )
})

test("withProjectLock: a healthy body with a failed release surfaces the release error", async (t) => {
  const { dir, lock } = fixture(t)
  await assert.rejects(
    withProjectLock(dir, async () => {
      loseOwnership(lock)
      return "value"
    }),
    (thrown) => {
      const err = thrown as Error
      assert.match(err.message, /lost project lock ownership/)
      return true
    },
  )
})

test("withProjectLockSync: a failed body keeps its error and records the release error as cause", (t) => {
  const { dir, lock } = fixture(t)
  const original = new Error("original failure")
  assert.throws(
    () =>
      withProjectLockSync(dir, () => {
        loseOwnership(lock)
        throw original
      }),
    (thrown) => {
      const err = thrown as Error
      assert.equal(err, original)
      assert.equal(err.message, "original failure")
      assert.ok(err.cause != null)
      assert.match((err.cause as Error).message, /lost project lock ownership/)
      return true
    },
  )
})

test("withProjectLockSync: a healthy body with a failed release surfaces the release error", (t) => {
  const { dir, lock } = fixture(t)
  assert.throws(
    () =>
      withProjectLockSync(dir, () => {
        loseOwnership(lock)
        return "value"
      }),
    (thrown) => {
      const err = thrown as Error
      assert.match(err.message, /lost project lock ownership/)
      return true
    },
  )
})

test("withProjectLockSync: a failed body with a healthy release keeps the body error", (t) => {
  const { dir } = fixture(t)
  const original = new Error("original failure")
  assert.throws(
    () =>
      withProjectLockSync(dir, () => {
        throw original
      }),
    (thrown) => {
      const err = thrown as Error
      assert.equal(err, original)
      assert.equal(err.message, "original failure")
      assert.equal(err.cause, undefined)
      return true
    },
  )
})

test("withProjectLock: a non-Error body keeps its value when the release fails", async (t) => {
  const { dir, lock } = fixture(t)
  await assert.rejects(
    withProjectLock(dir, async () => {
      loseOwnership(lock)
      throw "string failure"
    }),
    (thrown) => {
      assert.equal(thrown, "string failure")
      return true
    },
  )
})

test("withProjectLock: a body that throws undefined keeps rejecting with undefined", async (t) => {
  const { dir, lock } = fixture(t)
  await assert.rejects(
    withProjectLock(dir, async () => {
      loseOwnership(lock)
      throw undefined
    }),
    (thrown) => {
      assert.equal(thrown, undefined)
      return true
    },
  )
})

test("withProjectLock: a body error with a non-writable cause is not masked by the release error", async (t) => {
  const { dir, lock } = fixture(t)
  const original = new Error("original failure")
  Object.defineProperty(original, "cause", { value: undefined, writable: false, configurable: false })
  await assert.rejects(
    withProjectLock(dir, async () => {
      loseOwnership(lock)
      throw original
    }),
    (thrown) => {
      assert.equal(thrown, original)
      assert.equal((thrown as Error).cause, undefined)
      return true
    },
  )
})
