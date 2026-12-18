#!/usr/bin/env python3
"""Append-only per-conversation log (JSONL) for the DingTalk dispatcher.

Every worker that handles a message from conversation C reads the tail before
answering and appends one line afterwards, so a fresh agent (each wake is a new
run, and the memory injection is a boot-time snapshot) has the same context as
whichever worker came before. Files live under ~/workspace/dingtalk-relay/
conversations/ (persistent volume); one file per conversation, append-only, so
a crash can at worst lose the last line, never the history.

Usage:
  convo_log.py append --conversation <cid> [--sender <sid>] [--msg-id <id>]
                      [--in "what the user said"] [--out "what was replied"] [--task <task-id>]
  convo_log.py tail   --conversation <cid> [--last 20]

Both commands print JSON. `tail` returns the last N entries oldest-first; a
trailing partial line (crash mid-append) is ignored.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import sys
import time

try:
    import fcntl
except ImportError:  # Windows dev machines only
    fcntl = None
    import msvcrt

ROOT = os.environ.get("CONVO_LOG_DIR") or os.path.join(
    os.path.expanduser("~/workspace"), "dingtalk-relay", "conversations")
_SAFE = re.compile(r"[^A-Za-z0-9_-]+")  # no dots either: never a ".." fragment


def _path(cid: str) -> str:
    name = _SAFE.sub("_", str(cid or "")).strip("_") or "_unknown"
    return os.path.join(ROOT, name + ".jsonl")


class _Lock:
    def __init__(self, path: str):
        self.path = path + ".lock"

    def __enter__(self):
        os.makedirs(os.path.dirname(self.path), exist_ok=True)
        self.f = open(self.path, "a+b")
        if fcntl:
            fcntl.flock(self.f.fileno(), fcntl.LOCK_EX)
        else:
            self.f.seek(0)
            msvcrt.locking(self.f.fileno(), msvcrt.LK_LOCK, 1)
        return self

    def __exit__(self, *exc):
        try:
            if fcntl:
                fcntl.flock(self.f.fileno(), fcntl.LOCK_UN)
            else:
                self.f.seek(0)
                msvcrt.locking(self.f.fileno(), msvcrt.LK_UNLCK, 1)
        finally:
            self.f.close()


def _read(path: str) -> list:
    try:
        with open(path, encoding="utf-8") as fh:
            lines = fh.read().split("\n")
    except FileNotFoundError:
        return []
    entries = []
    for line in lines[:-1]:  # a trailing partial line (crash mid-append) is dropped
        # everything but a trailing partial line
        if not line.strip():
            continue
        try:
            entries.append(json.loads(line))
        except ValueError:
            continue
    return entries


def main() -> int:
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = p.add_subparsers(dest="cmd", required=True)
    s = sub.add_parser("append")
    s.add_argument("--conversation", required=True)
    s.add_argument("--sender", default=None)
    s.add_argument("--msg-id", dest="msg_id", default=None)
    s.add_argument("--in", dest="text_in", default="")
    s.add_argument("--out", dest="text_out", default="")
    s.add_argument("--task", default=None)
    s = sub.add_parser("tail")
    s.add_argument("--conversation", required=True)
    s.add_argument("--last", type=int, default=20)
    a = p.parse_args()

    path = _path(a.conversation)
    if a.cmd == "append":
        entry = {"ts": int(time.time()), "msg_id": a.msg_id, "sender": a.sender,
                 "in": a.text_in, "out": a.text_out, "task": a.task}
        with _Lock(path):
            os.makedirs(os.path.dirname(path), exist_ok=True)
            with open(path, "a", encoding="utf-8") as fh:
                fh.write(json.dumps(entry, ensure_ascii=False) + "\n")
                fh.flush()
                os.fsync(fh.fileno())
        print(json.dumps({"ok": True, "path": path, "entry": entry}, ensure_ascii=False))
        return 0

    with _Lock(path):
        entries = _read(path)
    print(json.dumps({"ok": True, "path": path, "total": len(entries),
                      "entries": entries[-a.last:] if a.last > 0 else []}, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
