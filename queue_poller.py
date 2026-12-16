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
                                  (workspace file, <=20MB; does not mark replied,
                                   follow with a text reply)
  python3 queue_poller.py release --broker-url ... --id <msg-id>
  python3 queue_poller.py ack     --broker-url ... --id <msg-id>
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
import urllib.parse
import urllib.request

sys.path.insert(0, "/opt/muse/skills/custom-connector-setup/bin")
from dynamic_credentials import add_surrogate_to_request, read_json_response


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args):
        raise RuntimeError("redirect refused, verify the endpoint")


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
    with urllib.request.build_opener(NoRedirect()).open(request, timeout=60) as response:
        return read_json_response(response)


def download_media(broker_url: str, msg_id: str, credential: str, out: str) -> dict:
    url = broker_url.rstrip("/") + "/media/" + urllib.parse.quote(msg_id, safe="")
    host = urllib.parse.urlparse(url).hostname
    request = urllib.request.Request(url, method="GET")
    request.add_header("User-Agent", "dingtalk-relay-queue-poller/1.0")
    add_surrogate_to_request(request, credential, allowed_hosts=[host])
    with urllib.request.build_opener(NoRedirect()).open(request, timeout=60) as response:
        data = response.read()
    with open(out, "wb") as fh:
        fh.write(data)
    return {"ok": True, "path": out, "size": len(data)}


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument(
        "command",
        choices=["status", "claim", "reply", "reply-file", "release", "ack", "send", "media",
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
    parser.add_argument("--webhook-url", help="telegram-setup webhook url "
                        "(default: <broker-url>/telegram/callback)")
    args = parser.parse_args()

    buttons = json.loads(args.buttons) if args.buttons else None
    if args.command == "status":
        result = call(args.broker_url, "/queue/status", args.credential, method="GET")
    elif args.command == "claim":
        result = call(args.broker_url, "/queue/claim", args.credential,
                      {"limit": args.limit})
    elif args.command == "reply":
        payload = {"id": args.id, "text": args.text}
        if buttons:
            payload["buttons"] = buttons
        result = call(args.broker_url, "/reply", args.credential, payload)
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
        result = call(args.broker_url, "/reply-file", args.credential, {
            "id": args.id,
            "filename": os.path.basename(path),
            "content_base64": base64.b64encode(data).decode("ascii"),
        })
    elif args.command == "release":
        result = call(args.broker_url, "/queue/release", args.credential,
                      {"id": args.id})
    elif args.command == "ack":
        result = call(args.broker_url, "/queue/ack", args.credential,
                      {"id": args.id})
    elif args.command == "send":
        payload = {"text": args.text, "channel": args.channel}
        if args.chat_id:
            payload["chat_id"] = args.chat_id
        if buttons:
            payload["buttons"] = buttons
        result = call(args.broker_url, "/send", args.credential, payload)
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
