#!/usr/bin/env python3
"""Tests for examples/context_state.py + task_state context pack."""
import importlib.util
import json
import os
import subprocess
import sys
import tempfile
import unittest

ROOT = os.path.dirname(os.path.abspath(__file__))


def load(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


class ContextStateTest(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.mkdtemp()
        os.environ["CONTEXT_STATE_DIR"] = self.dir
        self.cs = load("context_state",
                       os.path.join(ROOT, "examples", "context_state.py"))

    def test_card_register_and_lookup_by_id(self):
        self.cs.card_register(
            "choiceabc", "保留还是删除？",
            [{"text": "保留", "action": "media_keep"},
             {"text": "删除", "action": "media_del"}], task="t1")
        hit = self.cs.card_lookup("choiceabc", "media_keep")
        self.assertTrue(hit["found"])
        self.assertEqual(hit["text"], "保留还是删除？")
        self.assertEqual(hit["task"], "t1")
        self.assertEqual(hit["clicked_action"], "media_keep")

    def test_card_lookup_action_fallback_without_id(self):
        self.cs.card_register("", "上游怎么处理？",
                              [{"text": "跟随", "action": "upstream_x"}])
        hit = self.cs.card_lookup("", "upstream_x")
        self.assertTrue(hit["found"])
        self.assertEqual(hit["text"], "上游怎么处理？")

    def test_card_lookup_miss(self):
        self.assertFalse(self.cs.card_lookup("nope", "nope")["found"])

    def test_summary_caps_and_open_questions(self):
        for i in range(20):
            self.cs.summary_update(turn=f"turn {i}", topic=f"topic{i}")
        s = self.cs.summary_get()
        self.assertEqual(len(s["turns"]), self.cs.MAX_TURNS)
        self.assertEqual(len(s["topics"]), self.cs.MAX_TOPICS)
        self.cs.summary_update(referent="它=Cloudflare登录",
                               open_add="部署迁移")
        s = self.cs.summary_get()
        self.assertIn("Cloudflare", s["last_referent"])
        self.assertEqual(s["open_questions"], ["部署迁移"])
        self.cs.summary_update(open_done="部署")
        self.assertEqual(self.cs.summary_get()["open_questions"], [])


class TaskStateContextTest(unittest.TestCase):
    def test_context_pack_roundtrip(self):
        state = os.path.join(tempfile.mkdtemp(), "tasks.json")
        env = {**os.environ, "TASK_STATE_FILE": state}
        script = os.path.join(ROOT, "examples", "task_state.py")

        def run(*args):
            out = subprocess.run([sys.executable, script, *args],
                                 capture_output=True, text=True, env=env)
            self.assertEqual(out.returncode, 0, out.stderr)
            return json.loads(out.stdout)

        run("start", "--id", "demo", "--title", "T", "--background", "B",
            "--goal", "G", "--constraints", "C", "--cards", "card1,card2")
        t = run("check", "--id", "demo")
        self.assertEqual(t["context"],
                         {"background": "B", "goal": "G",
                          "constraints": "C", "cards": ["card1", "card2"]})
        run("update", "--id", "demo", "--stage", "s2", "--cards", "card3")
        t = run("check", "--id", "demo")
        self.assertEqual(t["context"]["cards"], ["card1", "card2", "card3"])


if __name__ == "__main__":
    unittest.main()
