#!/usr/bin/env python3
"""Shared active-task state for DingTalk dispatcher mode.

Long tasks register here; later messages (supplements/vetoes) append
directives; workers must `check` before irreversible steps and obey.
State file: active-tasks.json next to this script (override: TASK_STATE_FILE).
"""
import argparse, fcntl, json, os, sys, time

PATH = os.environ.get("TASK_STATE_FILE") or os.path.join(
    os.path.dirname(os.path.abspath(__file__)), "active-tasks.json")

def load(f):
    f.seek(0)
    raw = f.read()
    return json.loads(raw) if raw.strip() else {"tasks": {}}

def save(f, data):
    f.seek(0); f.truncate()
    json.dump(data, f, ensure_ascii=False, indent=1)

def main():
    p = argparse.ArgumentParser()
    sub = p.add_subparsers(dest="cmd", required=True)
    for name in ("start", "update", "directive", "check", "done"):
        s = sub.add_parser(name); s.add_argument("--id", required=True)
        if name == "start":
            s.add_argument("--title", required=True); s.add_argument("--agent", default="")
            # Context pack: everything a fresh dispatcher/worker needs to
            # understand the task without the original conversation.
            s.add_argument("--background", default="")
            s.add_argument("--goal", default="")
            s.add_argument("--constraints", default="")
            s.add_argument("--cards", default="",
                           help="comma-separated card_instance_ids")
        if name == "update":
            s.add_argument("--stage", required=True)
            s.add_argument("--background", default="")
            s.add_argument("--goal", default="")
            s.add_argument("--constraints", default="")
            s.add_argument("--cards", default="")
        if name == "directive":
            s.add_argument("--kind", choices=["veto", "stop", "supplement"], required=True)
            s.add_argument("--text", required=True)
    sub.add_parser("list")
    a = p.parse_args()
    with open(PATH, "a+", encoding="utf-8") as f:
        fcntl.flock(f, fcntl.LOCK_EX)
        data = load(f); tasks = data["tasks"]; now = int(time.time())
        if a.cmd == "list":
            print(json.dumps(tasks, ensure_ascii=False)); return
        t = tasks.get(a.id)
        if a.cmd == "start":
            tasks[a.id] = {"title": a.title, "agent": a.agent, "stage": "started",
                           "context": {"background": a.background[:2000],
                                       "goal": a.goal[:1000],
                                       "constraints": a.constraints[:1000],
                                       "cards": [c.strip() for c in
                                                 a.cards.split(",") if c.strip()]},
                           "directives": [], "started_at": now, "updated_at": now}
        elif t is None:
            print(json.dumps({"error": "unknown task", "id": a.id})); sys.exit(1)
        elif a.cmd == "update":
            t["stage"] = a.stage; t["updated_at"] = now
            ctx = t.setdefault("context", {"background": "", "goal": "",
                                           "constraints": "", "cards": []})
            for field in ("background", "goal", "constraints"):
                if getattr(a, field):
                    ctx[field] = getattr(a, field)[:2000]
            if a.cards:
                for c in a.cards.split(","):
                    c = c.strip()
                    if c and c not in ctx["cards"]:
                        ctx["cards"].append(c)
        elif a.cmd == "directive":
            t["directives"].append({"kind": a.kind, "text": a.text, "at": now})
            t["updated_at"] = now
        elif a.cmd == "check":
            print(json.dumps(t, ensure_ascii=False)); return
        elif a.cmd == "done":
            del tasks[a.id]
        save(f, data)
        print(json.dumps({"ok": True, "id": a.id}, ensure_ascii=False))

if __name__ == "__main__":
    main()
