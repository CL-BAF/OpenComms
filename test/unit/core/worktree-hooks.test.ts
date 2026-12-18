/** Managed worktree creation must never run the repository's own hooks. */
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { agentWorktreeDir } from "../../../src/orchestrator/runtime.js"
import { createManagedWorktree } from "../../../src/orchestrator/worktrees.js"

function git(dir: string, args: string[]): string {
  return execFileSync("git", ["-C", dir, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
    shell: false,
    env: {
      ...process.env,
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
    },
  }).trim()
}

test("managed worktree creation never runs the repository's post-checkout hook", (t) => {
  const project = mkdtempSync(join(tmpdir(), "oc-worktree-hooks-"))
  const markers = mkdtempSync(join(tmpdir(), "oc-worktree-hook-markers-"))
  t.after(() => {
    rmSync(project, { recursive: true, force: true })
    rmSync(markers, { recursive: true, force: true })
  })
  git(project, ["init"])
  writeFileSync(join(project, "source.txt"), "committed source")
  git(project, ["add", "source.txt"])
  git(project, ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-m", "fixture source"])
  // The hook writes one marker per checkout, named after the checkout directory.
  writeFileSync(
    join(project, ".git", "hooks", "post-checkout"),
    `#!/bin/sh\n: > "${markers.replace(/\\/g, "/")}/HOOK_\$(basename "\$PWD")"\n`,
    { encoding: "utf8", mode: 0o755 },
  )
  // Control: a plain `git worktree add` must run the hook.
  git(project, ["worktree", "add", "--detach", join(project, "control"), "HEAD"])
  if (!existsSync(join(markers, "HOOK_control"))) {
    t.skip("control post-checkout hook did not run; no usable sh is available for Git hooks")
    return
  }
  const agentId = "agt_" + "2".repeat(24)
  const before = new Set(readdirSync(markers))
  createManagedWorktree(project, agentWorktreeDir(project, agentId))
  const after = new Set(readdirSync(markers))
  const newMarkers = [...after].filter((name) => !before.has(name))
  assert.equal(
    newMarkers.length,
    0,
    `managed worktree creation ran the repository's post-checkout hook (markers: ${newMarkers.join(", ")})`,
  )
})
