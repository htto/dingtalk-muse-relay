#!/usr/bin/env python3
"""Muse-side poller for the Cloudflare Worker + D1 queue (DingTalk + Telegram).

Replaces the Stream bridge's local queue: messages are stored in D1 by
the Worker the moment DingTalk delivers them, so this poller can die,
restart, or wait for a VM replacement without losing anything.

Usage (run by Muse / hook / watchdog, not as a daemon):
  python3 queue_poller.py status  --broker-url https://<worker>.workers.dev
  python3 queue_poller.py claim   --broker-url https://<worker>.workers.dev [--limit 10]
  python3 queue_poller.py reply   --broker-url ... --id <msg-id> --text "..."
                                  [--buttons '[{"text":"确认","action":"confirm"}]']
  python3 queue_poller.py reply-file --broker-url ... --id <msg-id> --file <path>
                                  [--claim-token <token>] [--then-text]
                                  (workspace file, <=20MB; marks replied,
                                   --then-text leaves it claimed for a
                                   following text reply)
  python3 queue_poller.py release --broker-url ... --id <msg-id> [--claim-token <token>]
                                  (attempts+1; dead-letters at 5)
  python3 queue_poller.py ack     --broker-url ... --id <msg-id> [--claim-token <token>]
  python3 queue_poller.py extend  --broker-url ... --id <msg-id> --claim-token <token>
                                  (renew the 10-minute claim lease during
                                   long tasks; claim output carries the token,
                                   pass it to reply/reply-file/release/ack)
  python3 queue_poller.py send    --broker-url ... --text "..." [--buttons ...]
                                  [--channel telegram [--chat-id <id>]]
                                  (default channel: dingtalk; claim output
                                   carries each message's channel, and
                                   reply/reply-file route by it automatically)
  python3 queue_poller.py media   --broker-url ... --id <msg-id> --out <path>
  python3 queue_poller.py telegram-setup --broker-url ...
                                  [--webhook-url https://<worker>/telegram/callback]
                                  (Worker calls setWebhook from its own
                                   Secrets; token/secret never leave it)
  python3 queue_poller.py telegram-webhook-info --broker-url ...

The BROKER_TOKEN never appears here: requests carry a connector
surrogate that Muse swaps for the real token on the approved HTTPS
request to the Worker host (same pattern as broker_helper.py).
"""

from __future__ import annotations

import argparse
import base64
import json
import os
import sys
import urllib.error
import urllib.parse
import urllib.request

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
try:
    import context_state  # rolling summary + card registry (same dir)
except Exception:  # registry is best-effort, never block a reply
    context_state = None

sys.path.insert(0, "/opt/muse/skills/custom-connector-setup/bin")
from dynamic_credentials import add_surrogate_to_request, read_json_response


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args):
        raise RuntimeError("redirect refused, verify the endpoint")


def http_error_detail(exc: urllib.error.HTTPError) -> str:
    """Worker error body as text: keep error/detail, never dump headers."""
    try:
        raw = exc.read().decode("utf-8", "replace")
    except Exception:
        raw = ""
    detail = raw.strip()
    try:
        parsed = json.loads(raw)
        if isinstance(parsed, dict):
            parts = [str(parsed[k]) for k in ("error", "detail") if parsed.get(k)]
            if parts:
                detail = ": ".join(parts)
    except (ValueError, TypeError):
        pass
    return f"HTTP {exc.code}" + (f" {detail[:500]}" if detail else "")


def call(broker_url: str, path: str, credential: str,
         payload: dict | None = None, method: str = "POST") -> dict:
    url = broker_url.rstrip("/") + path
    host = urllib.parse.urlparse(url).hostname
    data = json.dumps(payload or {}).encode("utf-8") if method == "POST" else None
    request = urllib.request.Request(url, data=data, method=method)
    request.add_header("Content-Type", "application/json")
    # Cloudflare rejects the default Python-urllib user agent with 403.
    request.add_header("User-Agent", "dingtalk-relay-queue-poller/1.0")
    add_surrogate_to_request(request, credential, allowed_hosts=[host])
    try:
        with urllib.request.build_opener(NoRedirect()).open(request, timeout=60) as response:
            return read_json_response(response)
    except urllib.error.HTTPError as exc:
        raise SystemExit(f"queue_poller {path}: {http_error_detail(exc)}") from None
    except urllib.error.URLError as exc:
        raise SystemExit(f"queue_poller {path}: network error {exc.reason}") from None


def download_media(broker_url: str, msg_id: str, credential: str, out: str) -> dict:
    url = broker_url.rstrip("/") + "/media/" + urllib.parse.quote(msg_id, safe="")
    host = urllib.parse.urlparse(url).hostname
    request = urllib.request.Request(url, method="GET")
    request.add_header("User-Agent", "dingtalk-relay-queue-poller/1.0")
    add_surrogate_to_request(request, credential, allowed_hosts=[host])
    try:
        with urllib.request.build_opener(NoRedirect()).open(request, timeout=60) as response:
            data = response.read()
    except urllib.error.HTTPError as exc:
        raise SystemExit(f"queue_poller media: {http_error_detail(exc)}") from None
    except urllib.error.URLError as exc:
        raise SystemExit(f"queue_poller media: network error {exc.reason}") from None
    if len(data) > 21 * 1024 * 1024:
        raise SystemExit("queue_poller media: over 21MB cap, not saved")
    with open(out, "wb") as fh:
        fh.write(data)
    return {"ok": True, "path": out, "size": len(data)}


def register_card(result: dict, text: str, buttons, channel: str,
                  task: str = "", context: str = "") -> None:
    """Record a sent choice card so a later button click can be mapped
    back to the question/options. Worker /send (DingTalk) returns
    card_instance_id; /reply and Telegram return it once the Worker
    build with that field is deployed. Without an id the entry is
    keyed pending:<ts>:<action> and found by action fallback."""
    if not buttons or context_state is None:
        return
    try:
        card_id = (result or {}).get("card_instance_id") or ""
        reg = context_state.card_register(card_id, text, buttons,
                                          task=task, channel=channel,
                                          context=context)
        result["card_registered"] = reg.get("key")
    except Exception as exc:  # never fail the send over bookkeeping
        result["card_register_error"] = str(exc)[:200]


def enrich_claim(result: dict) -> dict:
    """Attach card_context to claimed card_callback messages."""
    if context_state is None:
        return result
    for msg in result.get("messages", []) or []:
        if msg.get("type") != "card_callback":
            continue
        action = msg.get("action") or ""
        if not action:
            text = msg.get("text") or ""
            action = text.split("action=", 1)[1].strip() if "action=" in text else ""
        try:
            hit = context_state.card_lookup(
                msg.get("card_instance_id") or "", action)
        except Exception:
            hit = {"found": False}
        msg["card_context"] = hit
    return result


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument(
        "command",
        choices=["status", "claim", "reply", "reply-file", "release", "ack", "extend", "send", "media",
                 "telegram-setup", "telegram-webhook-info"],
    )
    parser.add_argument("--broker-url", required=True)
    parser.add_argument("--credential", default="custom.dingtalk-broker")
    parser.add_argument("--id")
    parser.add_argument("--text", default="")
    parser.add_argument("--buttons", help="JSON list of {text, action|url}")
    parser.add_argument("--limit", type=int, default=10)
    parser.add_argument("--out")
    parser.add_argument("--file", help="local file path for reply-file")
    parser.add_argument("--channel", choices=["dingtalk", "telegram"],
                        default="dingtalk", help="channel for send")
    parser.add_argument("--chat-id", help="telegram chat id for send "
                        "(default: first TELEGRAM_ALLOWED_CHAT_IDS entry)")
    parser.add_argument("--claim-token", help="claim_token from claim output; "
                        "pass to reply/reply-file/release/ack/extend so a "
                        "stale agent cannot act after lease reclaim")
    parser.add_argument("--then-text", action="store_true",
                        help="reply-file: do not mark replied, a text reply follows")
    parser.add_argument("--card-task", default="",
                        help="task id a choice card belongs to (registry)")
    parser.add_argument("--card-context", default="",
                        help="background note stored with the card registry")
    parser.add_argument("--webhook-url", help="telegram-setup webhook url "
                        "(default: <broker-url>/telegram/callback)")
    args = parser.parse_args()

    buttons = json.loads(args.buttons) if args.buttons else None
    if args.command == "status":
        result = call(args.broker_url, "/queue/status", args.credential, method="GET")
    elif args.command == "claim":
        result = enrich_claim(call(args.broker_url, "/queue/claim",
                                   args.credential, {"limit": args.limit}))
    elif args.command == "reply":
        payload = {"id": args.id, "text": args.text}
        if args.claim_token:
            payload["claim_token"] = args.claim_token
        if buttons:
            payload["buttons"] = buttons
        result = call(args.broker_url, "/reply", args.credential, payload)
        register_card(result, args.text, buttons,
                      result.get("channel", "dingtalk"),
                      args.card_task, args.card_context)
    elif args.command == "reply-file":
        # Same guards as the old bridge: workspace-confined, size cap,
        # extension allowlist so config/secret files can never be sent.
        root = os.path.realpath(os.path.expanduser("~/workspace"))
        path = os.path.realpath(os.path.expanduser(args.file or ""))
        ext = path.rsplit(".", 1)[-1].lower() if "." in os.path.basename(path) else ""
        allowed = {"pdf", "doc", "docx", "xls", "xlsx", "ppt", "pptx", "zip",
                   "rar", "txt", "md", "csv", "json", "png", "jpg", "jpeg", "gif"}
        if not path.startswith(root + os.sep) or ext not in allowed:
            raise SystemExit("reply-file: file must be under ~/workspace with an allowed extension")
        with open(path, "rb") as fh:
            data = fh.read()
        if not data or len(data) > 20 * 1024 * 1024:
            raise SystemExit("reply-file: file empty or over 20MB")
        payload = {
            "id": args.id,
            "filename": os.path.basename(path),
            "content_base64": base64.b64encode(data).decode("ascii"),
        }
        if args.claim_token:
            payload["claim_token"] = args.claim_token
        if args.then_text:
            payload["mark_replied"] = False
        result = call(args.broker_url, "/reply-file", args.credential, payload)
    elif args.command in ("release", "ack", "extend"):
        payload = {"id": args.id}
        if args.claim_token:
            payload["claim_token"] = args.claim_token
        result = call(args.broker_url, f"/queue/{args.command}",
                      args.credential, payload)
    elif args.command == "send":
        payload = {"text": args.text, "channel": args.channel}
        if args.chat_id:
            payload["chat_id"] = args.chat_id
        if buttons:
            payload["buttons"] = buttons
        result = call(args.broker_url, "/send", args.credential, payload)
        register_card(result, args.text, buttons, args.channel,
                      args.card_task, args.card_context)
    elif args.command == "telegram-setup":
        payload = {}
        if args.webhook_url:
            payload["url"] = args.webhook_url
        result = call(args.broker_url, "/telegram/setup", args.credential, payload)
    elif args.command == "telegram-webhook-info":
        result = call(args.broker_url, "/telegram/webhook-info",
                      args.credential, method="GET")
    elif args.command == "media":
        result = download_media(args.broker_url, args.id, args.credential, args.out)
    print(json.dumps(result, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
