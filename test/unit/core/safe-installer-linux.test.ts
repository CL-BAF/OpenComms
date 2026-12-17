import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { basename, dirname, join } from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"

const windows = process.platform === "win32"
const shell = windows ? join(process.env.ProgramFiles ?? "C:\\Program Files", "Git", "bin", "bash.exe") : "/bin/sh"
const skip = !["linux", "win32"].includes(process.platform) || !existsSync(shell)

function sourceRoot() {
  let dir = dirname(fileURLToPath(import.meta.url))
  while (dirname(dir) !== dir) {
    if (
      existsSync(join(dir, "scripts", "install.sh")) &&
      existsSync(join(dir, "installer", "linux", "opencomms.service"))
    )
      return dir
    dir = dirname(dir)
  }
  throw new Error("Cannot find Linux installation sources.")
}

test("Linux console template keeps whole paths literal and quotes only ExecStart arguments", () => {
  const project = "/home/owner/My Projects/demo & lab | #1"
  const bin = "/home/owner/Local Bin/opencomms"
  const lines = readFileSync(join(sourceRoot(), "installer", "linux", "opencomms.service"), "utf8")
    .replaceAll("@PROJECT_DIR@", project)
    .replaceAll("@BIN@", bin)
    .split(/\r?\n/)
  assert.deepEqual(
    lines.filter((line) => /^(AssertPathIsDirectory|WorkingDirectory|ExecStart)=/.test(line)),
    [
      "AssertPathIsDirectory=" + project,
      "WorkingDirectory=" + project,
      'ExecStart="' + bin + '" gui --project "' + project + '" --server --no-open',
    ],
  )
})

test(
  "Linux installer isolates ownership, rejects invalid setups before replacement and recovers failed upgrades" +
    (windows ? " (Git Bash fixture)" : ""),
  { skip, timeout: 120_000 },
  (t) => {
    const temp = realpathSync(tmpdir())
    const root = mkdtempSync(join(temp, "opencomms-shell-"))
    t.after(() => {
      assert.equal(dirname(realpathSync(root)), temp)
      assert.ok(basename(root).startsWith("opencomms-shell-"))
      rmSync(root, { recursive: true, force: true })
    })
    const repo = sourceRoot()
    const home = join(root, "home")
    const dir = join(home, "Test Bin")
    const target = join(dir, "opencomms")
    const unit = join(home, ".config", "systemd", "user", "opencomms.service")
    const receipt = join(dir, ".opencomms-install")
    const mock = join(root, "payload")
    const sentinel = join(dir, "notes.txt")
    const tools = join(root, "tools")
    mkdirSync(tools)
    mkdirSync(home)
    mkdirSync(join(root, "Project Folder"))
    writeFileSync(
      join(root, "install.sh"),
      readFileSync(join(repo, "scripts", "install.sh"), "utf8").replaceAll("\r\n", "\n"),
    )
    writeFileSync(
      join(root, "opencomms.service"),
      readFileSync(join(repo, "installer", "linux", "opencomms.service"), "utf8").replaceAll("\r\n", "\n"),
    )
    if (windows)
      writeFileSync(
        join(tools, "uname"),
        '#!/bin/sh\ncase "$1" in -s) echo Linux ;; -m) echo x86_64 ;; *) exit 1 ;; esac\n',
        { mode: 0o755 },
      )
    for (const name of ["curl", "wget", "systemctl", "loginctl"])
      writeFileSync(join(tools, name), "#!/bin/sh\necho unexpected > attempted-external-action\nexit 1\n", {
        mode: 0o755,
      })
    const launch = [
      'export HOME="$PWD/home" XDG_CONFIG_HOME="$PWD/home/.config" PATH="$PWD/tools:/usr/bin:/bin"',
      'export OPENCOMMS_INSTALL_DIR="$PWD/home/Test Bin"',
      '[ "$(command -v curl)" = "$PWD/tools/curl" ] && [ "$(command -v wget)" = "$PWD/tools/wget" ] || exit 35',
      'exec sh ./install.sh "$@"',
    ].join("\n")
    function run(args: string[], expected?: RegExp) {
      const child = spawnSync(
        shell,
        [...(windows ? ["--noprofile", "--norc"] : []), "-c", launch, "fixture", ...args],
        {
          cwd: root,
          encoding: "utf8",
          timeout: 20_000,
          windowsHide: true,
          env: { ...process.env, SUDO_USER: "", OPENCOMMS_ALLOW_DOWNGRADE: "0", BASH_ENV: "", ENV: "" },
        },
      )
      assert.ifError(child.error)
      assert.equal(child.status, expected ? 1 : 0, args.join(" ") + "\n" + child.stderr + child.stdout)
      if (expected) assert.match(child.stderr, expected)
      assert.ok(!existsSync(join(root, "attempted-external-action")))
    }
    const args = ["--exe", "./payload", "--no-path-edit"]
    function version(value: string, postFails = false, duringProbe = "") {
      writeFileSync(
        mock,
        "#!/bin/sh\n" +
          (duringProbe ? 'case "$0" in */opencomms) ' + duringProbe + " ;; esac\n" : "") +
          (postFails ? 'case "$0" in */opencomms) exit 19 ;; esac\n' : "") +
          'case "$1" in version) echo "opencomms ' +
          value +
          ' (state schema v2)" ;; doctor) exit 0 ;; *) exit 1 ;; esac\n',
      )
      chmodSync(mock, 0o600)
    }
    version("1.6.0")
    run([...args, "--service"], /--project/)
    run([...args, "--node-daemon", "wss://invalid.example"], /unsupported/)
    run([...args, "--version", "v1.6.0/other"], /expected a stable/)
    run([...args, "--bin-dir", "/tmp/$(unsafe)"], /Unsafe path/)
    run(["--uninstall", "--bin-dir", "./first", "--bin-dir", "./second"], /--bin-dir only once/)
    run([...args, "--exe", "./payload"], /--exe only once/)
    run([...args, "--version", "v1.6.0", "--version", "v1.6.0"], /--version only once/)
    run([...args, "--service", "--project", ".", "--project", "Project Folder"], /--project only once/)
    for (const invalid of ["Specifier %u", "$HOME"]) {
      mkdirSync(join(root, invalid))
      run([...args, "--service", "--project", invalid], /Unsafe path/)
    }
    if (!windows) {
      mkdirSync(join(root, "trimmed "))
      run([...args, "--service", "--project", "trimmed "], /cannot end in whitespace/)
    }
    assert.ok(!existsSync(dir))
    run([...args, "--service", "--project", "Project Folder"])
    const original = readFileSync(target, "utf8")
    const originalUnit = readFileSync(unit, "utf8")
    const selected = /--project "([^"]+\/Project Folder)"/.exec(originalUnit)?.[1]
    assert.ok(selected)
    for (const key of ["AssertPathIsDirectory", "WorkingDirectory"])
      assert.ok(originalUnit.split(/\r?\n/).includes(key + "=" + selected))
    assert.match(
      originalUnit,
      /^ExecStart=".*Test Bin\/opencomms" gui --project ".*Project Folder" --server --no-open$/m,
    )
    if (!windows) assert.equal(statSync(mock).mode & 0o777, 0o600)
    const ownership = readFileSync(receipt, "utf8")
    writeFileSync(sentinel, "unchanged")
    version("1.4.0")
    run(args, /Refusing downgrade/)
    run([...args, "--version", "v2.0.0"], /does not match/)
    version("1.7.0", true)
    run(args, /Restored previous/)
    assert.equal(readFileSync(receipt, "utf8"), ownership)
    assert.equal(readFileSync(target, "utf8"), original)
    assert.equal(readFileSync(unit, "utf8"), originalUnit)
    for (const [file, saved, path] of [
      [receipt, ownership, "$OPENCOMMS_INSTALL_DIR/.opencomms-install"],
      [unit, originalUnit, "$XDG_CONFIG_HOME/systemd/user/opencomms.service"],
    ] as const) {
      version("1.7.0", false, 'printf changed > "' + path + '"')
      run([...args, "--service", "--project", "Project Folder"], /changed during installation/)
      assert.equal(readFileSync(target, "utf8"), original)
      assert.equal(readFileSync(file, "utf8"), "changed")
      writeFileSync(file, saved)
    }
    version("1.7.0")
    run(args)
    assert.equal(readFileSync(target, "utf8"), readFileSync(mock, "utf8"))
    writeFileSync(unit, "user service")
    run(["--uninstall"], /modified service/)
    assert.ok(existsSync(target))
    writeFileSync(unit, originalUnit)
    run(["--uninstall"])
    assert.ok(!existsSync(unit))
    assert.equal(readFileSync(sentinel, "utf8"), "unchanged")
    assert.deepEqual(readdirSync(dir), ["notes.txt"])
    assert.ok(!existsSync(join(home, ".profile")))
    // Exercise download and extraction without using networking or a real binary.
    const asset = "opencomms-linux-1.7.0-x86_64.tar.gz"
    const packed = join(root, asset)
    mkdirSync(join(root, "opencomms"))
    writeFileSync(join(root, "opencomms", "opencomms"), readFileSync(mock))
    const tar = windows ? join(process.env.SystemRoot!, "System32", "tar.exe") : "tar"
    execFileSync(tar, ["-czf", packed, "-C", root, "opencomms"], { windowsHide: true })
    const manifest = createHash("sha256").update(readFileSync(packed)).digest("hex") + "  " + asset + "\n"
    writeFileSync(
      join(tools, "curl"),
      [
        "#!/bin/sh",
        'while [ "$1" != -o ]; do shift; done',
        'case "$3" in',
        '  https://api.github.com/repos/CL-BAF/OpenComms/releases/latest) echo \x27{"tag_name":"v1.7.0"}\x27 > "$2" ;;',
        '  https://github.com/CL-BAF/OpenComms/releases/download/v1.7.0/SHA256SUMS) cp SHA256SUMS "$2" ;;',
        "  https://github.com/CL-BAF/OpenComms/releases/download/v1.7.0/" + asset + ") cp " + asset + ' "$2" ;;',
        "  *) exit 1 ;;",
        "esac\n",
      ].join("\n"),
    )
    writeFileSync(join(root, "SHA256SUMS"), manifest + manifest)
    run(["--no-path-edit"], /exactly one entry/)
    assert.ok(!existsSync(target))
    writeFileSync(join(root, "SHA256SUMS"), manifest)
    run(["--no-path-edit"])
    assert.equal(readFileSync(target, "utf8"), readFileSync(mock, "utf8"))
    run(["--uninstall"])
    if (!windows) {
      symlinkSync(sentinel, target)
      run(args, /linked file/)
      rmSync(target)
    }
    writeFileSync(target, "foreign file")
    run(args, /Untracked executable/)
    run(["--uninstall"], /Untracked executable/)
    assert.equal(readFileSync(target, "utf8"), "foreign file")
  },
)
