#!/usr/bin/env python3
"""Shared active-task state for DingTalk dispatcher mode.

Long tasks register here with a context pack; later messages (supplements/
vetoes/stops) append directives; workers must `check` before irreversible
steps and obey. State file: active-tasks.json next to this script (override:
TASK_STATE_FILE), i.e. on the persistent ~/workspace volume.

Crash/restart safety (the VM may reboot at any time, and every wake is a
fresh agent):
  * the lock file is separate from the data file and never replaced, so the
    flock keeps serialising writers while the data file is swapped atomically
    (locking the data file itself breaks mutual exclusion once it is renamed);
    the data file is written tmp -> fsync -> os.replace, never truncate+dump
  * boot_id (/proc/sys/kernel/random/boot_id, else a tmpfs uuid) + heartbeat_at:
    a task whose owner is from another boot, or silent for TASK_LEASE_S, is
    reported as `orphaned` instead of `running`, so a later message can resume
    it from its checkpoint instead of appending directives nobody will read;
    an owner that checks in from the same boot is revived (long tool call)
  * one running task per (conversation, sender) thread; `start --resume-from`
    supersedes an orphaned task and copies its checkpoint/context

Commands (all print JSON; exit 1 on error):
  start     --id --title [--agent] [--background --goal --constraints --cards]
            [--conversation --sender --plan --checkpoint] [--resume-from <id>]
  update    --id --stage [--background --goal --constraints --cards]
            [--note --checkpoint]          (also the heartbeat)
  directive --id --kind veto|stop|supplement|question --text [--from-msg <msg-id>]
  check     --id                            -> task (heartbeat + unapplied directives)
  applied   --id --at <directive ts>        mark a directive applied
  done      --id                            delete the task (as before)
  done      --id --status done|failed|cancelled [--note]   keep it as a record
  list      [--conversation <cid>] [--all]  -> {id: task}, orphans marked
  sweep                                      mark zombies orphaned
"""

from __future__ import annotations

import argparse
import json
import os
import sys
import time
import uuid

try:
    import fcntl  # POSIX (the Muse VM)
except ImportError:  # Windows dev machines only
    fcntl = None
    import msvcrt

PATH = os.environ.get("TASK_STATE_FILE") or os.path.join(
    os.path.dirname(os.path.abspath(__file__)), "active-tasks.json")
LOCK = os.environ.get("TASK_STATE_LOCK") or PATH + ".lock"
LEASE_S = int(os.environ.get("TASK_LEASE_S") or 900)  # >= longest single tool call
RUNNING, ORPHANED = "running", "orphaned"
TERMINAL = ("done", "failed", "cancelled")
DIR_KINDS = ("veto", "stop", "supplement", "question")

_boot_id = None


def boot_id() -> str:
    """Changes on every VM boot: /proc/sys/kernel/random/boot_id where present,
    else a uuid written to tmpfs (which a restart clears) on first use."""
    global _boot_id
    if _boot_id:
        return _boot_id
    try:
        with open("/proc/sys/kernel/random/boot_id", encoding="utf-8") as fh:
            _boot_id = fh.read().strip()
            return _boot_id
    except OSError:
        pass
    p = "/tmp/dingtalk-relay.boot_id"
    try:
        with open(p, encoding="utf-8") as fh:
            _boot_id = fh.read().strip()
    except OSError:
        _boot_id = uuid.uuid4().hex
        try:
            with open(p, "w", encoding="utf-8") as fh:
                fh.write(_boot_id)
        except OSError:
            pass
    return _boot_id


class _Lock:
    """Exclusive lock on LOCK (never renamed); every operation is milliseconds,
    so readers take it too (on Windows an open file cannot be replaced)."""

    def __enter__(self):
        os.makedirs(os.path.dirname(LOCK), exist_ok=True)
        self.f = open(LOCK, "a+b")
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


def load() -> dict:
    try:
        with open(PATH, encoding="utf-8") as fh:
            raw = fh.read()
    except FileNotFoundError:
        return {"tasks": {}}
    if not raw.strip():
        return {"tasks": {}}
    try:
        return json.loads(raw)
    except ValueError:
        # Cannot happen with atomic replace; keep the evidence, start over.
        backup = f"{PATH}.corrupt.{int(time.time())}"
        os.replace(PATH, backup)
        print(f"task_state: {PATH} was corrupt; moved to {backup}", file=sys.stderr)
        return {"tasks": {}}


def save(data: dict) -> None:
    """Atomic: tmp in the same dir, fsync, rename over PATH, fsync the dir."""
    d = os.path.dirname(PATH) or "."
    os.makedirs(d, exist_ok=True)
    tmp = os.path.join(d, f".{os.path.basename(PATH)}.{os.getpid()}.tmp")
    with open(tmp, "w", encoding="utf-8") as fh:
        json.dump(data, fh, ensure_ascii=False, indent=1)
        fh.flush()
        os.fsync(fh.fileno())
    os.replace(tmp, PATH)
    if hasattr(os, "O_DIRECTORY"):
        dfd = os.open(d, os.O_RDONLY | os.O_DIRECTORY)
        try:
            os.fsync(dfd)
        finally:
            os.close(dfd)


def sweep(tasks: dict, now: int) -> int:
    """running -> orphaned when the owner cannot be alive: a different VM boot,
    or no heartbeat for TASK_LEASE_S."""
    n = 0
    for t in tasks.values():
        if t.get("status") != RUNNING:
            continue
        reason = None
        if t.get("owner_boot_id") != boot_id():
            reason = "restart"
        elif now - int(t.get("heartbeat_at") or 0) > LEASE_S:
            reason = "heartbeat"
        if reason:
            t["status"] = ORPHANED
            t["orphaned_at"] = now
            t["orphaned_reason"] = reason
            n += 1
    return n


def thread_key(t: dict) -> tuple:
    return (t.get("conversation_id"), t.get("sender_staff_id"))


def out(obj) -> None:
    print(json.dumps(obj, ensure_ascii=False))


def revive_if_owner(t: dict, now: int) -> None:
    """A task marked orphaned by a missed heartbeat whose owner is in this very
    boot is demonstrably alive (it just ran a long tool call): let it continue."""
    if t.get("status") == ORPHANED and t.get("owner_boot_id") == boot_id():
        t["status"] = RUNNING
        t.pop("orphaned_at", None)
        t.pop("orphaned_reason", None)
        t["revived_at"] = now


def merge_context(t: dict, a) -> None:
    ctx = t.setdefault("context", {"background": "", "goal": "", "constraints": "", "cards": []})
    for field in ("background", "goal", "constraints"):
        v = getattr(a, field, "")
        if v:
            ctx[field] = v[:2000]
    cards = getattr(a, "cards", "")
    if cards:
        for c in cards.split(","):
            c = c.strip()
            if c and c not in ctx["cards"]:
                ctx["cards"].append(c)


def main():
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = p.add_subparsers(dest="cmd", required=True)
    for name in ("start", "update", "directive", "check", "applied", "done"):
        s = sub.add_parser(name); s.add_argument("--id", required=True)
        if name == "start":
            s.add_argument("--title", required=True); s.add_argument("--agent", default="")
            # Context pack: everything a fresh dispatcher/worker needs to
            # understand the task without the original conversation.
            s.add_argument("--background", default="")
            s.add_argument("--goal", default="")
            s.add_argument("--constraints", default="")
            s.add_argument("--cards", default="", help="comma-separated card_instance_ids")
            s.add_argument("--conversation", default=None, help="thread key (one running task per conversation+sender)")
            s.add_argument("--sender", default=None)
            s.add_argument("--plan", default="")
            s.add_argument("--checkpoint", default=None)
            s.add_argument("--resume-from", dest="resume_from", default=None)
        if name == "update":
            s.add_argument("--stage", required=True)
            s.add_argument("--background", default="")
            s.add_argument("--goal", default="")
            s.add_argument("--constraints", default="")
            s.add_argument("--cards", default="")
            s.add_argument("--note", default=None)
            s.add_argument("--checkpoint", default=None)
        if name == "directive":
            s.add_argument("--kind", choices=DIR_KINDS, required=True)
            s.add_argument("--text", required=True)
            s.add_argument("--from-msg", dest="from_msg", default=None)
        if name == "applied":
            s.add_argument("--at", type=int, required=True, help="the directive's `at`")
        if name == "done":
            s.add_argument("--status", choices=TERMINAL, default=None,
                           help="keep the task as a record with this status instead of deleting it")
            s.add_argument("--note", default=None)
    s = sub.add_parser("list")
    s.add_argument("--conversation", default=None)
    s.add_argument("--all", action="store_true", help="include done/failed/cancelled records")
    sub.add_parser("sweep")
    a = p.parse_args()

    now = int(time.time())
    with _Lock():
        data = load()
        tasks = data.setdefault("tasks", {})
        swept = sweep(tasks, now)

        if a.cmd == "sweep":
            if swept:
                save(data)
            out({"ok": True, "orphaned": swept}); return

        if a.cmd == "list":
            if swept:
                save(data)
            items = {k: t for k, t in tasks.items()
                     if (a.all or t.get("status") not in TERMINAL)
                     and (not a.conversation or t.get("conversation_id") == a.conversation)}
            out(items); return

        if a.cmd == "start":
            alive = [k for k, t in tasks.items()
                     if t.get("status") == RUNNING and thread_key(t) == (a.conversation, a.sender)]
            if alive:
                out({"error": "a task is already running for this thread; directive it instead",
                     "id": alive[0]}); sys.exit(1)
            t = {"title": a.title, "agent": a.agent, "stage": "started",
                 "context": {"background": a.background[:2000], "goal": a.goal[:1000],
                             "constraints": a.constraints[:1000],
                             "cards": [c.strip() for c in a.cards.split(",") if c.strip()]},
                 "directives": [], "started_at": now, "updated_at": now,
                 "conversation_id": a.conversation, "sender_staff_id": a.sender,
                 "plan": a.plan, "note": None, "checkpoint": a.checkpoint,
                 "status": RUNNING, "owner_boot_id": boot_id(), "heartbeat_at": now}
            if a.resume_from:
                old = tasks.get(a.resume_from)
                if old:
                    if old.get("status") == RUNNING:
                        out({"error": "cannot resume a running task; directive it instead",
                             "id": a.resume_from}); sys.exit(1)
                    for k in ("context", "plan", "stage", "checkpoint", "note"):
                        if old.get(k) is not None:
                            t[k] = old[k]
                    t["resumed_from"] = a.resume_from
                    old["superseded_by"] = a.id
                    old["updated_at"] = now
            tasks[a.id] = t
            save(data)
            out({"ok": True, "id": a.id}); return

        t = tasks.get(a.id)
        if t is None:
            out({"error": "unknown task", "id": a.id}); sys.exit(1)
        if a.cmd == "update":
            revive_if_owner(t, now)
            t["stage"] = a.stage; t["updated_at"] = now
            merge_context(t, a)
            if a.note is not None:
                t["note"] = a.note
            if a.checkpoint is not None:
                t["checkpoint"] = a.checkpoint
            t["heartbeat_at"] = now
        elif a.cmd == "directive":
            if t.get("status") in TERMINAL:
                out({"error": f"task is {t['status']}; nobody will read this", "id": a.id}); sys.exit(1)
            t["directives"].append({"kind": a.kind, "text": a.text, "at": now,
                                    "from_msg_id": a.from_msg, "applied_at": None})
            t["updated_at"] = now
        elif a.cmd == "check":
            revive_if_owner(t, now)
            t["heartbeat_at"] = now
        elif a.cmd == "applied":
            hit = 0
            for d in t["directives"]:
                if d.get("at") == a.at and not d.get("applied_at"):
                    d["applied_at"] = now; hit += 1
            if not hit:
                out({"error": "no such unapplied directive", "id": a.id, "at": a.at}); sys.exit(1)
            t["heartbeat_at"] = now
        elif a.cmd == "done":
            if a.status:
                t["status"] = a.status; t["finished_at"] = now
                if a.note is not None:
                    t["note"] = a.note
            else:
                del tasks[a.id]  # as before: no record kept
        save(data)
        if a.cmd == "check":
            out(t); return
        out({"ok": True, "id": a.id, "status": t.get("status") if "status" in t else None,
             "stage": t.get("stage")})


if __name__ == "__main__":
    main()
