#!/usr/bin/env python3
"""Behavioural test for examples/hook-poll.sh (wake coalescing state machine).
curl and jq are stubbed with exported bash functions, so no network and no jq
needed. Skipped when bash is unavailable.
Run: python3 -m unittest test_hook_poll -v
"""
import os
import shutil
import subprocess
import tempfile
import unittest

ROOT = os.path.dirname(os.path.abspath(__file__))
HOOK = os.path.join(ROOT, "examples", "hook-poll.sh").replace("\\", "/")

STUBS = r"""
curl() { printf '%s' "$FAKE_HEALTH"; }
jq()   { local v; case "$*" in *pending*) v="$FAKE_PENDING";; *stale_claimed*) v="$FAKE_STALE";; esac; printf '%s\n' "${v:-0}"; }
export -f curl jq
"""


def _find_bash():
    """A bash that actually works: on Windows `bash` on PATH may be the WSL
    launcher (no distro => UTF-16 error, exit 1), so probe candidates."""
    cands = [os.environ.get("BASH"), shutil.which("bash"),
             os.path.join(os.environ.get("ProgramFiles", "C:\\Program Files"), "Git", "bin", "bash.exe"),
             os.path.join(os.environ.get("EXEPATH", ""), "bin", "bash.exe")]
    for c in cands:
        if c and os.path.exists(c):
            try:
                r = subprocess.run([c, "-c", "echo ok"], capture_output=True, text=True, timeout=15)
                if r.returncode == 0 and r.stdout.strip() == "ok":
                    return c
            except (OSError, subprocess.SubprocessError):
                pass
    return None


BASH = _find_bash()


@unittest.skipUnless(BASH, "no working bash (Git Bash / MSYS) available")
class HookPollTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="hook-poll-test-")
        self.n = 0

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)

    def poll_with_state(self, pending, stale=0):
        """Run the hook once against a fake /health; return its first stdout line."""
        self.n += 1
        # Source the hook in the same shell: exported functions do not reliably
        # cross a native-Windows -> MSYS bash spawn, definitions in-file do.
        script = STUBS + f'''
export TMPDIR="{self.tmp}"
export FAKE_HEALTH='{{"ok":true}}' FAKE_PENDING={pending} FAKE_STALE={stale}
source "{HOOK}"
'''
        r = subprocess.run([BASH, "-c", script], capture_output=True, text=True, timeout=30)
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        return (r.stdout.strip().splitlines() or [""])[0]

    def backdate_last_wake(self, seconds):
        p = os.path.join(self.tmp, "dingtalk-relay-hook.state")
        with open(p) as fh:
            seen, wake = fh.read().split()
        with open(p, "w", newline="\n") as fh:  # the hook reads it with bash: LF only
            fh.write(f"{seen} {int(wake) - seconds}\n")

    def test_wake_coalescing(self):
        out = self.poll_with_state(1)
        self.assertIn("WAKE pending=1", out)
        self.assertIn("new messages", out)
        # worker is claiming: unchanged pending must not wake again
        out = self.poll_with_state(1)
        self.assertIn("not waking again", out)
        # a second message arriving is growth -> wake
        out = self.poll_with_state(2)
        self.assertIn("WAKE pending=2", out)
        # claimed: back to zero, quiet, and the baseline resets
        out = self.poll_with_state(0)
        self.assertEqual(out, "healthy, nothing pending")
        out = self.poll_with_state(1)
        self.assertIn("WAKE pending=1", out, "a message after a drain counts as growth")
        # unchanged but the previous worker died: re-wake after the window
        self.backdate_last_wake(61)
        out = self.poll_with_state(1)
        self.assertIn("WAKE pending=1", out)
        self.assertIn("previous worker gone", out)
        # a stale claim alone (previous worker died) is a reason to wake
        self.assertEqual(self.poll_with_state(0), "healthy, nothing pending")
        out = self.poll_with_state(0, stale=1)
        self.assertIn("WAKE pending=0 stale_claimed=1", out, "stale_claimed counts toward the total")
        out = self.poll_with_state(0, stale=1)
        self.assertIn("not waking again", out)
        out = self.poll_with_state(0)
        self.assertEqual(out, "healthy, nothing pending")


if __name__ == "__main__":
    unittest.main()
