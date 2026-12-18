#!/usr/bin/env python3
"""Unit tests for examples/convo_log.py (tmp dir per run).
Run: python3 -m unittest test_convo_log -v
"""
import importlib.util
import io
import json
import contextlib
import os
import subprocess
import sys
import tempfile
import unittest

TMP = tempfile.mkdtemp(prefix="convo-log-test-")
os.environ["CONVO_LOG_DIR"] = os.path.join(TMP, "conversations")
ROOT = os.path.dirname(os.path.abspath(__file__))
SCRIPT = os.path.join(ROOT, "examples", "convo_log.py")
spec = importlib.util.spec_from_file_location("convo_log", SCRIPT)
cl = importlib.util.module_from_spec(spec)
spec.loader.exec_module(cl)


def run(*argv):
    buf, old = io.StringIO(), sys.argv
    sys.argv = ["convo_log.py", *argv]
    try:
        with contextlib.redirect_stdout(buf):
            rc = cl.main()
    finally:
        sys.argv = old
    return rc, json.loads(buf.getvalue())


class ConvoLogTest(unittest.TestCase):
    def setUp(self):
        import shutil
        shutil.rmtree(os.environ["CONVO_LOG_DIR"], ignore_errors=True)

    def test_append_and_tail_roundtrip_with_last(self):
        for i in range(5):
            rc, out = run("append", "--conversation", "cidA", "--msg-id", f"m{i}",
                          "--in", f"question {i}", "--out", f"answer {i}", "--task", "T1" if i == 2 else None)
            self.assertEqual(rc, 0)
            self.assertEqual(out["entry"]["in"], f"question {i}")
        rc, out = run("tail", "--conversation", "cidA")
        self.assertEqual((rc, out["total"]), (0, 5))
        self.assertEqual([e["msg_id"] for e in out["entries"]], ["m0", "m1", "m2", "m3", "m4"], "oldest first")
        self.assertEqual(out["entries"][2]["task"], "T1")
        rc, out = run("tail", "--conversation", "cidA", "--last", "2")
        self.assertEqual([e["msg_id"] for e in out["entries"]], ["m3", "m4"])
        rc, out = run("tail", "--conversation", "cidA", "--last", "0")
        self.assertEqual(out["entries"], [])
        rc, out = run("tail", "--conversation", "never-seen")
        self.assertEqual((rc, out["total"]), (0, 0))

    def test_filename_is_sanitised_and_lock_file_is_separate(self):
        rc, out = run("append", "--conversation", "cid/../evil x", "--in", "hi")
        self.assertEqual(rc, 0)
        self.assertTrue(os.path.exists(out["path"]))
        self.assertNotIn("..", out["path"])
        self.assertNotIn(" ", os.path.basename(out["path"]))
        self.assertTrue(os.path.exists(out["path"] + ".lock"))
        self.assertNotEqual(out["path"], out["path"] + ".lock")

    def test_trailing_partial_line_is_ignored(self):
        run("append", "--conversation", "cidA", "--in", "complete line")
        path = cl._path("cidA")
        with open(path, "a", encoding="utf-8") as fh:
            fh.write('{"ts": 1, "in": "crashed mid')  # no newline
        rc, out = run("tail", "--conversation", "cidA")
        self.assertEqual(out["total"], 1)
        self.assertEqual(out["entries"][0]["in"], "complete line")

    def test_concurrent_appends_are_all_kept(self):
        env = dict(os.environ)
        procs = [subprocess.Popen([sys.executable, SCRIPT, "append", "--conversation", "cidA",
                                   "--msg-id", f"m{i}", "--in", f"q{i}"], env=env,
                                  stdout=subprocess.DEVNULL, stderr=subprocess.PIPE) for i in range(4)]
        for p in procs:
            _, err = p.communicate(timeout=60)
            self.assertEqual(p.returncode, 0, err.decode("utf-8", "replace"))
        rc, out = run("tail", "--conversation", "cidA")
        self.assertEqual(sorted(e["msg_id"] for e in out["entries"]), ["m0", "m1", "m2", "m3"])


if __name__ == "__main__":
    unittest.main()
