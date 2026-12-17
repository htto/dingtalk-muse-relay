#!/usr/bin/env python3
"""Rolling conversation summary + choice-card registry for the dispatcher.

Each DingTalk/Telegram message wakes a fresh dispatcher agent, so anything
not written down is lost between messages (pronoun referents, what a
button on an old card meant, open questions). This file is that memory:

  conversation-summary.json  recent topics, open questions, last referent,
                             last few turns (capped, oldest dropped)
  card-registry.json         card_instance_id -> question text, button
                             action meanings, related task id

Both live next to this script (override dir: CONTEXT_STATE_DIR), are
guarded by an flock, and are size-capped so they cannot grow unbounded.

Usage:
  context_state.py summary                      # print summary JSON
  context_state.py summary-update --turn "她问X；已答Y" \
      [--topic T] [--referent "指代对象"] \
      [--open-add "未决问题"] [--open-done "已解决的问题(子串匹配)"]
  context_state.py card-register --card-id <id> --text "问题原文" \
      --buttons '[{"text":"确认","action":"confirm"}]' [--task <task-id>]
      [--channel dingtalk|telegram] [--context "背景"]
  context_state.py card-lookup --card-id <id>   # or --action <action>
  context_state.py card-list [--limit 20]
"""
import argparse, fcntl, json, os, sys, time

DIR = os.environ.get("CONTEXT_STATE_DIR") or os.path.dirname(
    os.path.abspath(__file__))
SUMMARY_PATH = os.path.join(DIR, "conversation-summary.json")
REGISTRY_PATH = os.path.join(DIR, "card-registry.json")

MAX_TURNS = 12          # rolling turns kept
MAX_TOPICS = 8
MAX_OPEN = 10
MAX_TURN_CHARS = 300
MAX_CARDS = 100         # registry entries kept (newest first)
CARD_TTL_SECS = 14 * 24 * 3600


def _locked(path, fn):
    with open(path, "a+", encoding="utf-8") as f:
        fcntl.flock(f, fcntl.LOCK_EX)
        f.seek(0)
        raw = f.read()
        data = json.loads(raw) if raw.strip() else None
        result, data = fn(data)
        if data is not None:
            f.seek(0); f.truncate()
            json.dump(data, f, ensure_ascii=False, indent=1)
        return result


def summary_get():
    def fn(data):
        return data or {"topics": [], "open_questions": [],
                        "last_referent": "", "turns": [],
                        "updated_at": 0}, None
    return _locked(SUMMARY_PATH, fn)


def summary_update(turn="", topic="", referent="",
                   open_add="", open_done=""):
    def fn(data):
        s = data or {"topics": [], "open_questions": [],
                     "last_referent": "", "turns": [], "updated_at": 0}
        now = int(time.time())
        if turn:
            s["turns"].append({"at": now, "text": turn[:MAX_TURN_CHARS]})
            s["turns"] = s["turns"][-MAX_TURNS:]
        if topic:
            s["topics"] = [t for t in s["topics"] if t != topic]
            s["topics"].append(topic[:120])
            s["topics"] = s["topics"][-MAX_TOPICS:]
        if referent:
            s["last_referent"] = referent[:300]
        if open_add and open_add not in s["open_questions"]:
            s["open_questions"].append(open_add[:300])
            s["open_questions"] = s["open_questions"][-MAX_OPEN:]
        if open_done:
            s["open_questions"] = [q for q in s["open_questions"]
                                   if open_done not in q]
        s["updated_at"] = now
        return s, s
    return _locked(SUMMARY_PATH, fn)


def card_register(card_id, text, buttons, task="", channel="dingtalk",
                  context=""):
    """Register a sent choice card. card_id may be '' when the Worker
    path returns no id (older /reply, Telegram): the entry is then keyed
    by a synthetic pending id and found via card_lookup(action=...)."""
    now = int(time.time())
    key = card_id or f"pending:{now}:{buttons[0].get('action','') if buttons else ''}"
    entry = {
        "card_instance_id": card_id or None,
        "channel": channel,
        "text": (text or "")[:1000],
        "buttons": [{"text": b.get("text", ""), "action": b.get("action", "")}
                    for b in (buttons or [])],
        "task": task or "",
        "context": (context or "")[:500],
        "created_at": now,
        "clicked_action": None,
    }

    def fn(data):
        reg = data or {"cards": {}}
        cards = reg["cards"]
        cards[key] = entry
        cutoff = now - CARD_TTL_SECS
        cards = {k: v for k, v in cards.items()
                 if v.get("created_at", 0) >= cutoff}
        if len(cards) > MAX_CARDS:
            keep = sorted(cards.items(),
                          key=lambda kv: kv[1].get("created_at", 0),
                          reverse=True)[:MAX_CARDS]
            cards = dict(keep)
        reg["cards"] = cards
        return {"ok": True, "key": key}, reg
    return _locked(REGISTRY_PATH, fn)


def card_lookup(card_id="", action="", mark_clicked=True):
    """Find a card by instance id; fall back to newest unclicked card
    carrying that action (covers cards sent before registration existed
    in the reply path / without a returned id)."""
    def fn(data):
        reg = data or {"cards": {}}
        cards = reg["cards"]
        hit_key = None
        if card_id and card_id in cards:
            hit_key = card_id
        elif action:
            cands = [(k, v) for k, v in cards.items()
                     if any(b.get("action") == action
                            for b in v.get("buttons", []))]
            cands.sort(key=lambda kv: (kv[1].get("clicked_action") is not None,
                                       -kv[1].get("created_at", 0)))
            if cands:
                hit_key = cands[0][0]
        if hit_key is None:
            return {"found": False, "card_id": card_id or None,
                    "action": action or None}, None
        entry = cards[hit_key]
        changed = None
        if mark_clicked and action and not entry.get("clicked_action"):
            entry["clicked_action"] = action
            entry["clicked_at"] = int(time.time())
            changed = reg
        return {"found": True, "key": hit_key, **entry}, changed
    return _locked(REGISTRY_PATH, fn)


def card_list(limit=20):
    def fn(data):
        cards = (data or {"cards": {}})["cards"]
        items = sorted(cards.values(),
                       key=lambda v: -v.get("created_at", 0))[:limit]
        return items, None
    return _locked(REGISTRY_PATH, fn)


def main():
    p = argparse.ArgumentParser()
    sub = p.add_subparsers(dest="cmd", required=True)
    sub.add_parser("summary")
    s = sub.add_parser("summary-update")
    s.add_argument("--turn", default=""); s.add_argument("--topic", default="")
    s.add_argument("--referent", default="")
    s.add_argument("--open-add", default=""); s.add_argument("--open-done", default="")
    s = sub.add_parser("card-register")
    s.add_argument("--card-id", default=""); s.add_argument("--text", default="")
    s.add_argument("--buttons", default="[]"); s.add_argument("--task", default="")
    s.add_argument("--channel", default="dingtalk"); s.add_argument("--context", default="")
    s = sub.add_parser("card-lookup")
    s.add_argument("--card-id", default=""); s.add_argument("--action", default="")
    s = sub.add_parser("card-list"); s.add_argument("--limit", type=int, default=20)
    a = p.parse_args()
    if a.cmd == "summary":
        out = summary_get()
    elif a.cmd == "summary-update":
        out = summary_update(a.turn, a.topic, a.referent, a.open_add, a.open_done)
    elif a.cmd == "card-register":
        out = card_register(a.card_id, a.text, json.loads(a.buttons),
                            a.task, a.channel, a.context)
    elif a.cmd == "card-lookup":
        out = card_lookup(a.card_id, a.action)
    else:
        out = card_list(a.limit)
    print(json.dumps(out, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
