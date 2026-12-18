#!/usr/bin/env python3
"""Tests for examples/task_state.py: context pack (unchanged semantics) plus
crash/restart safety. Runs on any OS (fcntl or msvcrt).
Run: python3 -m unittest test_task_state -v
"""
import importlib.util
import contextlib
import io
import json
import os
import subprocess
import sys
import tempfile
import unittest

TMP = tempfile.mkdtemp(prefix="task-state-test-")
os.environ["TASK_STATE_FILE"] = os.path.join(TMP, "active-tasks.json")
ROOT = os.path.dirname(os.path.abspath(__file__))
SCRIPT = os.path.join(ROOT, "examples", "task_state.py")
spec = importlib.util.spec_from_file_location("task_state", SCRIPT)
ts = importlib.util.module_from_spec(spec)
spec.loader.exec_module(ts)


def run(*argv):
    """Run main() in-process with argv; return (rc, parsed stdout JSON)."""
    buf, old = io.StringIO(), sys.argv
    sys.argv = ["task_state.py", *argv]
    try:
        with contextlib.redirect_stdout(buf):
            rc = ts.main() or 0
    except SystemExit as e:
        rc = e.code if isinstance(e.code, int) else 1
    finally:
        sys.argv = old
    return rc, json.loads(buf.getvalue())


def start(tid="T1", conv="cidA", sender="staff-1", **kw):
    argv = ["start", "--id", tid, "--title", "deploy X"]
    if conv is not None:
        argv += ["--conversation", conv, "--sender", sender]
    for k, v in kw.items():
        argv += [f"--{k.replace('_', '-')}", v]
    return run(*argv)


class RegistryTest(unittest.TestCase):
    def setUp(self):
        for f in os.listdir(TMP):
            os.unlink(os.path.join(TMP, f))
        ts._boot_id = "boot-A"

    def test_context_pack_and_directives_roundtrip(self):
        rc, out = start(plan="1;2;3", background="B", goal="G", constraints="C", cards="c1,c2")
        self.assertEqual((rc, out["ok"]), (0, True))
        rc, t = run("check", "--id", "T1")
        self.assertEqual(t["context"], {"background": "B", "goal": "G", "constraints": "C", "cards": ["c1", "c2"]})
        rc, out = run("update", "--id", "T1", "--stage", "step 2", "--cards", "c3",
                      "--checkpoint", "built artefact A", "--note", "halfway")
        self.assertEqual((rc, out["stage"]), (0, "step 2"))
        rc, out = run("directive", "--id", "T1", "--kind", "supplement", "--text", "also do Y",
                      "--from-msg", "msg-9")
        self.assertEqual(rc, 0)
        rc, t = run("check", "--id", "T1")
        self.assertEqual(t["context"]["cards"], ["c1", "c2", "c3"], "cards still append like before")
        self.assertEqual(t["checkpoint"], "built artefact A")
        self.assertEqual([d for d in t["directives"] if not d["applied_at"]][0]["text"], "also do Y")
        rc, out = run("applied", "--id", "T1", "--at", str(t["directives"][0]["at"]))
        self.assertEqual(rc, 0)
        self.assertEqual(run("check", "--id", "T1")[1]["directives"][0]["applied_at"] is None, False)
        # done without --status deletes, exactly as before
        self.assertEqual(run("done", "--id", "T1")[0], 0)
        self.assertEqual(run("check", "--id", "T1")[0], 1)
        # done --status keeps a record (hidden from list unless --all)
        start(tid="T2")
        run("done", "--id", "T2", "--status", "cancelled", "--note", "user stopped it")
        self.assertEqual(run("list")[1], {})
        self.assertEqual(run("list", "--all")[1]["T2"]["note"], "user stopped it")

    def test_one_running_task_per_thread(self):
        self.assertEqual(start()[0], 0)
        rc, out = start(tid="T2")
        self.assertEqual(rc, 1)
        self.assertIn("already running", out["error"])
        self.assertEqual(start(tid="T3", sender="staff-2")[0], 0)

    def test_orphan_on_vm_restart_and_on_stale_heartbeat(self):
        start()
        ts._boot_id = "boot-B"  # the VM rebooted: the owner cannot be alive
        rc, items = run("list", "--conversation", "cidA")
        self.assertEqual(items["T1"]["status"], "orphaned")
        self.assertEqual(items["T1"]["orphaned_reason"], "restart")
        # same boot, missed heartbeat => orphaned, but the owner checking in revives it
        ts._boot_id = "boot-A"
        with open(ts.PATH, encoding="utf-8") as fh:
            data = json.load(fh)
        data["tasks"]["T1"]["heartbeat_at"] -= ts.LEASE_S + 1
        with open(ts.PATH, "w", encoding="utf-8") as fh:
            json.dump(data, fh)
        self.assertEqual(run("list")[1]["T1"]["status"], "orphaned")
        self.assertEqual(run("check", "--id", "T1")[1]["status"], "running")

    def test_resume_from_orphan_supersedes_it_and_keeps_context(self):
        start(background="B", cards="c1")
        run("update", "--id", "T1", "--stage", "step 2", "--checkpoint", "built A")
        ts._boot_id = "boot-B"
        run("list")  # sweeps T1 -> orphaned
        rc, out = start(tid="T2", resume_from="T1")
        self.assertEqual(rc, 0)
        t = run("check", "--id", "T2")[1]
        self.assertEqual((t["checkpoint"], t["stage"], t["context"]["cards"]), ("built A", "step 2", ["c1"]))
        self.assertEqual(t["owner_boot_id"], "boot-B")
        self.assertEqual(run("list", "--all")[1]["T1"]["superseded_by"], "T2")
        self.assertEqual(start(tid="T3", resume_from="T2")[0], 1, "cannot resume a running task")

    def test_atomic_write_and_separate_lock_file(self):
        start()
        self.assertNotEqual(ts.LOCK, ts.PATH)
        self.assertTrue(os.path.exists(ts.LOCK))
        self.assertEqual([f for f in os.listdir(TMP) if f.endswith(".tmp")], [])
        with open(ts.PATH, encoding="utf-8") as fh:
            json.load(fh)

    def test_corrupt_file_is_backed_up_not_silently_wiped(self):
        with open(ts.PATH, "w", encoding="utf-8") as fh:
            fh.write('{"tasks": {"T1": {"title": "x", "status": "run')  # crash mid-dump
        with contextlib.redirect_stderr(io.StringIO()):
            rc, items = run("list")
        self.assertEqual((rc, items), (0, {}))
        self.assertEqual(len([f for f in os.listdir(TMP) if ".corrupt." in f]), 1)

    def test_concurrent_directives_from_several_workers_are_all_kept(self):
        start()
        env = dict(os.environ)
        procs = [subprocess.Popen([sys.executable, SCRIPT, "directive", "--id", "T1", "--kind", "question",
                                   "--text", f"q{i}"], env=env, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)
                 for i in range(4)]
        for p in procs:
            _, err = p.communicate(timeout=60)
            self.assertEqual(p.returncode, 0, err.decode("utf-8", "replace"))
        t = run("check", "--id", "T1")[1]
        self.assertEqual(sorted(d["text"] for d in t["directives"]), ["q0", "q1", "q2", "q3"], "no lost update under the lock")


if __name__ == "__main__":
    unittest.main()
