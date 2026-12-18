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
Worker 4xx/5xx answers are printed as JSON {"ok":false,"http_status":n,
"error":...,"hint":...} on stdout with exit code 1, so the agent can read the
reason and decide whether a retry is safe (409 = do not resend). reply-file
is sent as a raw binary body (no base64/JSON on either side: the Worker's
Free-plan CPU budget is 10ms per request), with the claim token in an
X-Claim-Token header rather than the URL.
"""

from __future__ import annotations

import argparse
import json
import os
import sys
import urllib.error
import urllib.parse
import urllib.request
import socket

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


class BrokerError(Exception):
    """Worker answered non-2xx, or the request never completed. `detail` is
    http_error_detail() output; `hint` tells the agent whether retrying is
    safe instead of leaving it to parse a traceback."""

    def __init__(self, http_status: int, detail: str):
        super().__init__(detail)
        self.http_status = http_status
        self.detail = detail


def _hint(http_status: int) -> str:
    return {
        0: "request did not complete; if this was reply/send the result is unknown - run `status` before resending",
        401: "BROKER_TOKEN / connector credential rejected - not retryable",
        404: "not found / not ready / unavailable on the Worker (see error); media not stored => ask the sender to resend",
        409: "already replied / not claimed / stale claim token / dead-lettered - do NOT resend; claim again if still pending",
        413: "payload too large - shorten the text or split the file",
        501: "feature not configured on the Worker (see README) - fall back to plain text",
        502: "Worker/upstream (DingTalk/Telegram) failed; the message is back in `claimed` - release to retry later or reply with shorter text",
    }.get(http_status, "inspect `error`; do not blindly retry")


def _request(url: str, credential: str, payload=None, method: str = "POST", headers=None):
    """Build and open the request; turn every failure into BrokerError."""
    host = urllib.parse.urlparse(url).hostname
    # bytes payload => raw upload (reply-file); anything else => JSON body.
    raw = isinstance(payload, (bytes, bytearray))
    data = bytes(payload) if raw else (json.dumps(payload or {}).encode("utf-8") if method == "POST" else None)
    request = urllib.request.Request(url, data=data, method=method)
    request.add_header("Content-Type", "application/octet-stream" if raw else "application/json")
    # Cloudflare rejects the default Python-urllib user agent with 403.
    request.add_header("User-Agent", "dingtalk-relay-queue-poller/1.0")
    for k, v in (headers or {}).items():
        request.add_header(k, v)
    add_surrogate_to_request(request, credential, allowed_hosts=[host])
    try:
        return urllib.request.build_opener(NoRedirect()).open(request, timeout=60)
    except urllib.error.HTTPError as exc:
        try:
            raise BrokerError(exc.code, http_error_detail(exc)) from None
        finally:
            exc.close()  # HTTPError wraps a live socket; release it
    except urllib.error.URLError as exc:
        if isinstance(exc.reason, (TimeoutError, socket.timeout)):
            raise BrokerError(0, f"timeout after 60s, result unknown: {exc.reason}") from None
        raise BrokerError(0, f"network error, request not sent: {exc.reason}") from None
    except (TimeoutError, socket.timeout) as exc:
        raise BrokerError(0, f"timeout after 60s, result unknown: {exc}") from None


def post_raw(url: str, credential: str, body: bytes, headers: dict | None = None) -> dict:
    """POST a raw binary body to a full URL (reply-file). `call()` takes a path
    and a JSON payload; passing a full URL to it appends the path argument.
    Extra headers (e.g. the claim token) never go in the URL, which ends up
    in access logs."""
    with _request(url, credential, body, "POST", headers) as response:
        return read_json_response(response)


def call(broker_url: str, path: str, credential: str,
         payload: dict | None = None, method: str = "POST") -> dict:
    with _request(broker_url.rstrip("/") + path, credential, payload, method) as response:
        return read_json_response(response)


def download_media(broker_url: str, msg_id: str, credential: str, out: str) -> dict:
    url = broker_url.rstrip("/") + "/media/" + urllib.parse.quote(msg_id, safe="")
    with _request(url, credential, method="GET") as response:
        try:
            data = response.read()
        except (TimeoutError, socket.timeout) as exc:
            raise BrokerError(0, f"timeout while downloading media, nothing written: {exc}") from None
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
    parser.add_argument("--by-conversation", action="store_true",
                        help="claim: take the whole oldest conversation in one atomic batch "
                             "(never split by --limit; leftovers reported as `remaining`)")
    parser.add_argument("--progress", action="store_true",
                        help="reply: progress update, not the final answer (message stays claimed)")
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

    try:
        result = dispatch(args)
    except BrokerError as exc:
        print(json.dumps({"ok": False, "http_status": exc.http_status,
                          "error": exc.detail, "hint": _hint(exc.http_status)},
                         ensure_ascii=False))
        return 1
    print(json.dumps(result, ensure_ascii=False))
    return 0


def dispatch(args) -> dict:
    buttons = json.loads(args.buttons) if args.buttons else None
    if args.command == "status":
        return call(args.broker_url, "/queue/status", args.credential, method="GET")
    if args.command == "claim":
        payload = {"limit": args.limit}
        if args.by_conversation:
            payload["by_conversation"] = True
        return enrich_claim(call(args.broker_url, "/queue/claim", args.credential, payload))
    if args.command == "reply":
        payload = {"id": args.id, "text": args.text}
        if args.claim_token:
            payload["claim_token"] = args.claim_token
        if buttons:
            payload["buttons"] = buttons
        if args.progress:
            payload["progress"] = True
        result = call(args.broker_url, "/reply", args.credential, payload)
        register_card(result, args.text, buttons,
                      result.get("channel", "dingtalk"),
                      args.card_task, args.card_context)
        return result
    if args.command == "reply-file":
        # Same guards as the old bridge: workspace-confined, size cap,
        # extension allowlist so config/secret files can never be sent.
        root = os.path.realpath(os.path.expanduser("~/workspace"))
        path = os.path.realpath(os.path.expanduser(args.file or ""))
        ext = path.rsplit(".", 1)[-1].lower() if "." in os.path.basename(path) else ""
        allowed = {"pdf", "doc", "docx", "xls", "xlsx", "ppt", "pptx", "zip",
                   "rar", "txt", "md", "csv", "json", "png", "jpg", "jpeg", "gif",
                   "webp", "bmp", "mp3", "wav", "mp4", "mov"}
        if not path.startswith(root + os.sep) or ext not in allowed:
            raise SystemExit("reply-file: file must be under ~/workspace with an allowed extension")
        if os.path.getsize(path) > 20 * 1024 * 1024:
            raise SystemExit("reply-file: file empty or over 20MB")
        with open(path, "rb") as fh:
            data = fh.read(20 * 1024 * 1024 + 1)
        if not data or len(data) > 20 * 1024 * 1024:
            raise SystemExit("reply-file: file empty or over 20MB")
        # Raw body + query params (id/filename/mark_replied in the URL, bytes as
        # the body); the Worker caps it at REPLY_FILE_MAX_BYTES.
        query = {"id": args.id or "", "filename": os.path.basename(path)}
        if args.then_text:
            query["mark_replied"] = "0"
        # The claim token travels in a header, never in the URL (access logs).
        headers = {"X-Claim-Token": args.claim_token} if args.claim_token else {}
        url = args.broker_url.rstrip("/") + "/reply-file?" + urllib.parse.urlencode(query)
        return post_raw(url, args.credential, data, headers)
    if args.command in ("release", "ack", "extend"):
        payload = {"id": args.id}
        if args.claim_token:
            payload["claim_token"] = args.claim_token
        return call(args.broker_url, f"/queue/{args.command}", args.credential, payload)
    if args.command == "send":
        payload = {"text": args.text, "channel": args.channel}
        if args.chat_id:
            payload["chat_id"] = args.chat_id
        if buttons:
            payload["buttons"] = buttons
        result = call(args.broker_url, "/send", args.credential, payload)
        register_card(result, args.text, buttons, args.channel,
                      args.card_task, args.card_context)
        return result
    if args.command == "telegram-setup":
        payload = {}
        if args.webhook_url:
            payload["url"] = args.webhook_url
        return call(args.broker_url, "/telegram/setup", args.credential, payload)
    if args.command == "telegram-webhook-info":
        return call(args.broker_url, "/telegram/webhook-info", args.credential, method="GET")
    return download_media(args.broker_url, args.id, args.credential, args.out)  # media


if __name__ == "__main__":
    raise SystemExit(main())
