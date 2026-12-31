#!/usr/bin/env python3
"""Linux PTY smoke test for a local OpenComms build. No provider is started."""

import fcntl
import json
import os
from pathlib import Path
import pty
import re
import select
import shutil
import signal
import struct
import subprocess
import tempfile
import termios
import time

ROOT = Path(__file__).resolve().parent.parent
NODE = shutil.which("node")
CLI = ROOT / "dist/cli/main.js"
CHANNEL = "design"
BANNER = b"\x1b[?1049h\x1b[?25l\x1b[?2004h"
RESTORE = b"\x1b[?2004l\x1b[?25h\x1b[?1049l"
SEED = """
import { createChannel, sendOperatorMessage } from "./dist/core/engine.js"
import { StateStore } from "./dist/core/store.js"
const [dir,channel] = process.argv.slice(1)
const store = new StateStore(dir)
const state = store.load()
function check(result) {
  if (!result.ok) throw Error(result.message)
}
check(createChannel(state, {
  channel, session_id: "reviewer", role: "Reviewer", role_prompt: "Fixture",
  host: "codex", surface: "mcp", delivery_mode: "pull",
  project_id: "fixture", worktree: dir, rate_limit: 1000,
}))
for (let i = 0; i < 510; i++)
  check(sendOperatorMessage(state, {channel,to:"reviewer",content:"entry-"+i}))
store.save(state)
"""


def resize(fd, width, height):
    size = struct.pack("HHHH", height, width, 0, 0)
    fcntl.ioctl(fd, termios.TIOCSWINSZ, size)


def exercise(cmd, project, env, interrupt):
    master, terminal = pty.openpty()
    resize(terminal, 80, 24)
    initial = termios.tcgetattr(terminal)
    child = None

    def expect(marker):
        deadline = time.monotonic() + 15
        data = bytearray()
        while marker not in data:
            remaining = deadline - time.monotonic()
            if remaining <= 0 or not select.select([master], [], [], remaining)[0]:
                tail = re.sub(rb"\x1b\[[0-9;?]*[A-Za-z]", b"", bytes(data[-300:]))
                raise RuntimeError(f"Missing {marker!r}. Last fixture output {tail!r}")
            data.extend(os.read(master, 8192))
            if len(data) > 1_048_576:
                raise RuntimeError("Unexpected volume of terminal output")
        return data

    def key(stroke, marker):
        data = memoryview(stroke)
        while data:
            data = data[os.write(master, data):]
        return expect(marker)

    try:
        child = subprocess.Popen(
            [*cmd, "tui", "--no-color", "--project", str(project)],
            cwd=project, env=env, stdin=terminal, stdout=terminal, stderr=terminal,
            start_new_session=True,
        )
        first = expect(b"0 Chat")
        if BANNER not in first or termios.tcgetattr(terminal)[3] & termios.ICANON:
            raise AssertionError("Missing alternate screen, bracketed paste or raw input")
        if interrupt:
            key(b"\x03", RESTORE)
            code = 130
        else:
            # Digits are text while the draft has focus. Tab first leaves Chat.
            key(b"\t", b"1 Overview")
            # No controlling terminal is shared with the calling user. Signal
            # the isolated child after changing its private terminal size.
            for width, height, marker in [(33, 9, b"enlarge"), (120, 32, b"1 Overview")]:
                resize(terminal, width, height)
                child.send_signal(signal.SIGWINCH)
                expect(marker)
            key(b"3", b"3 Channels")
            key(b"h", b"510 matches")
            key(b"[", b"page 2")
            key(b"]", b"page 1")
            key(b"[", b"page 2")
            key(b"/", b"Search")
            key(b"\x1b[200~entry-509\x1b[201~\r", b"entry-509")
            key(b"7", b"7 Integrations")
            key(b"/", b"Search")
            key(b"\x1b[200~" + b"x" * 201 + b"\x1b[201~", b"Input rejected")
            key(b"\x1b", b"Search")
            key(b"\x1b", b"Integrations")
            key(b"q", RESTORE)
            code = 0
        if child.wait(timeout=8) != code or termios.tcgetattr(terminal) != initial:
            raise AssertionError("Wrong exit code or terminal attributes changed")
    finally:
        if child and child.poll() is None:
            child.kill()
            child.wait()
        os.close(terminal)
        os.close(master)


def main():
    if not NODE or not CLI.is_file():
        raise RuntimeError("Build OpenComms with npm run build before starting the PTY check.")
    targets = [("CLI", [NODE, str(CLI)])]
    if os.environ.get("OPENCOMMS_TEST_STANDALONE") == "1":
        targets.append(("standalone", [str(ROOT / "dist-release/opencomms")]))
    with tempfile.TemporaryDirectory(prefix="oc-pty-") as name:
        root = Path(name)
        project = root / "project with spaces"
        project.mkdir()
        env = {
            "HOME": name, "PATH": str(root / "no-programs"),
            "TMPDIR": name, "TERM": "xterm-256color", "LANG": "C.UTF-8",
            "OPENCOMMS_CONFIG_DIR": str(root / "config"), "OPENCOMMS_NO_SPAWN": "1",
            "OPENCOMMS_NO_WIZARD": "1", "NO_COLOR": "1",
        }
        subprocess.run([NODE, "--input-type=module", "-e", SEED, str(project), CHANNEL],
                       cwd=ROOT, env=env, check=True, timeout=30)
        state = project / ".opencomms/state.json"
        before = json.loads(state.read_text(encoding="utf-8"))
        for label, cmd in targets:
            for interrupt in (False, True):
                exercise(cmd, project, env, interrupt)
            after = json.loads(state.read_text(encoding="utf-8"))
            for field in ("messages", "queues"):
                if before[field] != after[field] or len(after["messages"]) != 510:
                    raise AssertionError("Browsing modified the synthetic message queue")
            print(label, "Linux PTY resize, paging, search, overflow, normal and interrupted exit passed")


if __name__ == "__main__":
    main()
