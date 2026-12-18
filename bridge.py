#!/usr/bin/env python3
"""DingTalk -> Muse relay bridge.

Runs on a machine you control (it holds the DingTalk Client Secret).
Receives DingTalk robot messages over Stream mode, queues them in SQLite,
and exposes a small HTTP API that Muse polls:

  GET  /health   -> {"ok": true, "pending": n}
  GET  /pending  -> {"pending": n}            (count only, no content)
  GET  /inbox    -> claim pending messages (session webhook never exposed)
  POST /reply    -> {"id": ..., "text": ...}  send reply back to DingTalk
  POST /reply-file -> {"id": ..., "path": ...} send a file (under the
                     workspace) to the sender via the robot OpenAPI;
                     does not mark the message replied, so a text
                     /reply can follow it
  POST /release  -> {"id": ...}               put a claimed message back
  POST /reply-stream -> {"id": ..., "text": ...} stream progress into the
                     AI card for that message (not final)
  POST /send     -> {"text": ..., "staff_id"?, "conversation_id"?,
                     "buttons"?} proactive DM/group message

Replies go through the message's sessionWebhook while it is valid
(about 90 minutes), otherwise through the robot OpenAPI
(oToMessages/batchSend for DM, groupMessages/send for groups).

Configuration is via environment variables; see .env.example / README.md.
Never commit a filled-in .env or the SQLite database: both are sensitive.
"""

from __future__ import annotations

import hmac
import json
import logging
import mimetypes
import os
import re
import sqlite3
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

logger = logging.getLogger("dingtalk-relay")

SESSION_WEBHOOK_HOSTS = {"api.dingtalk.com", "oapi.dingtalk.com"}
CHUNK_CHARS = 3500
CLAIM_TIMEOUT_SECS = 600
# DingTalk robot file messages (sampleFile): media upload caps at 20 MB.
# Extension allowlist keeps config/secret files from ever being sent.
MAX_FILE_BYTES = 20 * 1024 * 1024
FILE_EXTENSIONS = {
    "pdf", "doc", "docx", "xls", "xlsx", "ppt", "pptx", "zip", "rar",
    "txt", "md", "csv", "json", "png", "jpg", "jpeg", "gif",
    "webp", "bmp", "mp3", "wav", "mp4", "mov",
}


# --------------------------------------------------------------------------- #
# Logging with secret redaction (the SDK may log tickets / session webhooks)
# --------------------------------------------------------------------------- #
class RedactingFilter(logging.Filter):
    _patterns = [
        re.compile(r"(sessionWebhook[\"']?\s*[:=]\s*[\"']?)[^\"'\s,}]+", re.I),
        re.compile(r"(ticket=)[^&\s\"']+", re.I),
        re.compile(r"(access_token=)[^&\s\"']+", re.I),
        re.compile(r"((?:client_secret|appSecret|accessToken)[\"']?\s*[:=]\s*[\"']?)[^\"'\s,}]+", re.I),
    ]

    def filter(self, record: logging.LogRecord) -> bool:
        try:
            msg = record.getMessage()
        except Exception:
            return True
        redacted = msg
        for pat in self._patterns:
            redacted = pat.sub(r"\1<redacted>", redacted)
        if redacted != msg:
            record.msg = redacted
            record.args = ()
        return True


def setup_logging() -> logging.Logger:
    handler = logging.StreamHandler()
    handler.setFormatter(logging.Formatter("%(asctime)s %(levelname)s %(name)s: %(message)s"))
    handler.addFilter(RedactingFilter())
    root = logging.getLogger()
    root.handlers = [handler]
    root.setLevel(logging.INFO)
    # The SDK logs connection tickets at INFO; keep it quieter.
    logging.getLogger("dingtalk_stream.client").setLevel(logging.WARNING)
    return logging.getLogger("dingtalk-relay")


# --------------------------------------------------------------------------- #
# Config
# --------------------------------------------------------------------------- #
def _csv_env(name: str) -> set[str]:
    return {v.strip() for v in os.environ.get(name, "").split(",") if v.strip()}


def _bool_env(name: str, default: bool) -> bool:
    raw = os.environ.get(name)
    if raw is None:
        return default
    return raw.strip().lower() in {"1", "true", "yes", "on"}


class Config:
    def __init__(self) -> None:
        self.client_id = os.environ.get("DINGTALK_CLIENT_ID", "").strip()
        self.client_secret = os.environ.get("DINGTALK_CLIENT_SECRET", "").strip()
        self.robot_code = os.environ.get("DINGTALK_ROBOT_CODE", "").strip() or self.client_id
        self.bind = os.environ.get("RELAY_BIND", "127.0.0.1").strip()
        self.port = int(os.environ.get("RELAY_PORT", "8765"))
        self.token = os.environ.get("RELAY_TOKEN", "").strip()
        self.allowed_ips = _csv_env("RELAY_ALLOWED_IPS")
        self.allowed_staff_ids = _csv_env("ALLOWED_STAFF_IDS")
        self.allowed_conversation_ids = _csv_env("ALLOWED_CONVERSATION_IDS")
        self.ack_enabled = _bool_env("ACK_ENABLED", True)
        self.ack_text = os.environ.get("ACK_TEXT", "收到，正在处理，稍等")
        # ACK_MODE: emotion (default, 🤔 on the user's bubble, recalled after
        # the reply), text (legacy "收到" message), or off.
        self.ack_mode = os.environ.get("ACK_MODE", "emotion").strip().lower()
        if self.ack_mode not in {"emotion", "text", "off"}:
            self.ack_mode = "emotion"
        self.db_path = os.environ.get("RELAY_DB", "relay.db")
        self.public_pending = _bool_env("PUBLIC_PENDING", True)
        # /reply-file may only send files under this directory.
        self.file_root = os.path.realpath(
            os.environ.get("RELAY_FILE_ROOT", os.path.expanduser("~/workspace"))
        )
        # Broker mode: the DingTalk secret lives in a Cloudflare Worker.
        # This bridge only receives short-lived Stream tickets / access
        # tokens, delivered to its loopback API by broker_helper.py.
        self.broker_url = os.environ.get("BROKER_URL", "").strip().rstrip("/")
        # AI streaming card (DingTalk public template by default). Needs
        # Card.Instance.Write + Card.Streaming.Write permissions; any card
        # failure falls back to plain text replies.
        # CARD_MODE: on_demand (default; plain text bubble for normal
        # replies, card only for buttons / explicit streaming, so the
        # template's border and thumbs up/down footer don't show on every
        # message), always (card placeholder on every inbound message),
        # or off.
        self.card_enabled = _bool_env("CARD_ENABLED", True)
        self.card_mode = os.environ.get("CARD_MODE", "on_demand").strip().lower()
        if self.card_mode not in {"on_demand", "always", "off"}:
            self.card_mode = "on_demand"
        if not self.card_enabled:
            self.card_mode = "off"
        self.card_template_id = os.environ.get(
            "CARD_TEMPLATE_ID", "382e4302-551d-4880-bf29-a30acfab2e71.schema"
        ).strip()
        # Minimal self-built choice-card template (no title, no thumbs
        # up/down footer): variables content (markdown) + btns (JSON
        # string). Button/choice cards use this; streaming progress
        # keeps the public AI template above.
        self.choice_card_template_id = os.environ.get(
            "CHOICE_CARD_TEMPLATE_ID",
            "0c6a1fd5-6c6b-47b5-b578-080212174c3f.schema",
        ).strip()

    @property
    def broker_mode(self) -> bool:
        return bool(self.broker_url)

    def validate(self) -> None:
        if self.broker_mode:
            if not self.broker_url.startswith("https://"):
                raise SystemExit("BROKER_URL must be an https:// URL.")
            if not self.robot_code:
                raise SystemExit(
                    "Broker mode needs DINGTALK_ROBOT_CODE (or DINGTALK_CLIENT_ID) "
                    "for OpenAPI fallback replies."
                )
        elif not self.client_id or not self.client_secret:
            raise SystemExit(
                "Missing DINGTALK_CLIENT_ID / DINGTALK_CLIENT_SECRET, "
                "or set BROKER_URL for ticket-broker mode (see README.md)."
            )
        loopback = self.bind in {"127.0.0.1", "::1", "localhost"}
        if not loopback and not self.token and not self.allowed_ips:
            raise SystemExit(
                "Refusing to bind %s without RELAY_TOKEN or RELAY_ALLOWED_IPS: "
                "the inbox API would be open to your network." % self.bind
            )
        if not self.allowed_staff_ids:
            logger.warning(
                "ALLOWED_STAFF_IDS is empty: messages from ANY sender in the org will be queued. "
                "Send yourself a test message, read sender_staff_id from /inbox, set "
                "ALLOWED_STAFF_IDS to it, and restart."
            )


class BrokerState:
    """Short-lived credentials delivered by broker_helper.py (broker mode).

    Tickets and access tokens are held in memory only, never written to
    disk or logs.
    """

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._ticket: dict | None = None
        self._access_token: str | None = None
        self._access_token_expires_at = 0.0
        self.needs_ticket = True

    def deliver_ticket(self, endpoint: str, ticket: str) -> None:
        with self._lock:
            self._ticket = {"endpoint": endpoint, "ticket": ticket}
            self.needs_ticket = False

    def take_ticket(self) -> dict | None:
        with self._lock:
            ticket, self._ticket = self._ticket, None
            if ticket is None:
                self.needs_ticket = True
            return ticket

    def mark_needs_ticket(self) -> None:
        with self._lock:
            self.needs_ticket = True

    def deliver_access_token(self, token: str, expire_in: int) -> None:
        with self._lock:
            self._access_token = token
            self._access_token_expires_at = time.time() + max(60, int(expire_in))

    def access_token(self) -> str | None:
        with self._lock:
            if self._access_token and time.time() < self._access_token_expires_at - 120:
                return self._access_token
            return None

    def status(self) -> dict:
        with self._lock:
            return {
                "needs_ticket": self.needs_ticket and self._ticket is None,
                "has_access_token": bool(
                    self._access_token and time.time() < self._access_token_expires_at - 120
                ),
                "needs_access_token": not (
                    self._access_token and time.time() < self._access_token_expires_at - 120
                ),
            }


# --------------------------------------------------------------------------- #
# Queue (SQLite)
# --------------------------------------------------------------------------- #
class Queue:
    def __init__(self, db_path: str) -> None:
        self._lock = threading.Lock()
        self._conn = sqlite3.connect(db_path, check_same_thread=False)
        self._conn.row_factory = sqlite3.Row
        with self._lock, self._conn:
            self._conn.execute(
                """
                CREATE TABLE IF NOT EXISTS messages (
                    id TEXT PRIMARY KEY,
                    received_at REAL NOT NULL,
                    sender_staff_id TEXT,
                    sender_nick TEXT,
                    conversation_id TEXT,
                    conversation_type TEXT,
                    conversation_title TEXT,
                    message_type TEXT,
                    text TEXT,
                    session_webhook TEXT,
                    session_expires_at INTEGER,
                    robot_code TEXT,
                    status TEXT NOT NULL DEFAULT 'pending',
                    claimed_at REAL,
                    reply_text TEXT,
                    replied_at REAL,
                    error TEXT
                )
                """
            )
            cols = {r[1] for r in self._conn.execute("PRAGMA table_info(messages)")}
            if "card_instance_id" not in cols:
                self._conn.execute(
                    "ALTER TABLE messages ADD COLUMN card_instance_id TEXT"
                )

    def add(self, msg: dict) -> bool:
        """Insert a message; returns False if it is a duplicate delivery."""
        with self._lock, self._conn:
            cur = self._conn.execute(
                """
                INSERT OR IGNORE INTO messages
                (id, received_at, sender_staff_id, sender_nick, conversation_id,
                 conversation_type, conversation_title, message_type, text,
                 session_webhook, session_expires_at, robot_code, card_instance_id)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    msg["id"], time.time(), msg.get("sender_staff_id"), msg.get("sender_nick"),
                    msg.get("conversation_id"), msg.get("conversation_type"),
                    msg.get("conversation_title"), msg.get("message_type"), msg.get("text"),
                    msg.get("session_webhook"), msg.get("session_expires_at"), msg.get("robot_code"),
                    msg.get("card_instance_id"),
                ),
            )
            return cur.rowcount > 0

    def pending_count(self) -> int:
        with self._lock:
            row = self._conn.execute(
                "SELECT COUNT(*) AS n FROM messages WHERE status IN ('pending','claimed')"
            ).fetchone()
            return int(row["n"])

    def claim(self, limit: int = 10) -> list[dict]:
        now = time.time()
        with self._lock, self._conn:
            rows = self._conn.execute(
                """
                SELECT * FROM messages
                WHERE status = 'pending'
                   OR (status = 'claimed' AND claimed_at < ?)
                ORDER BY received_at ASC LIMIT ?
                """,
                (now - CLAIM_TIMEOUT_SECS, limit),
            ).fetchall()
            out = []
            for row in rows:
                self._conn.execute(
                    "UPDATE messages SET status='claimed', claimed_at=? WHERE id=?", (now, row["id"])
                )
                item = dict(row)
                item.pop("session_webhook", None)  # never expose the reply credential
                item["status"] = "claimed"
                out.append(item)
            return out

    def has_card_callback(self, card_instance_id: str | None) -> bool:
        """True if a button click for this card was already queued.

        A card's buttons are a single choice: repeat clicks (or clicking
        the other button afterwards) must not queue a second action.
        """
        if not card_instance_id:
            return False
        with self._lock:
            row = self._conn.execute(
                "SELECT 1 FROM messages WHERE message_type='card_callback' "
                "AND card_instance_id=? LIMIT 1",
                (card_instance_id,),
            ).fetchone()
            return row is not None

    def set_card(self, msg_id: str, card_instance_id: str) -> None:
        with self._lock, self._conn:
            self._conn.execute(
                "UPDATE messages SET card_instance_id=? WHERE id=?",
                (card_instance_id, msg_id),
            )

    def get(self, msg_id: str) -> dict | None:
        with self._lock:
            row = self._conn.execute("SELECT * FROM messages WHERE id=?", (msg_id,)).fetchone()
            return dict(row) if row else None

    def mark_replied(self, msg_id: str, reply_text: str) -> None:
        with self._lock, self._conn:
            self._conn.execute(
                "UPDATE messages SET status='replied', reply_text=?, replied_at=?, error=NULL WHERE id=?",
                (reply_text, time.time(), msg_id),
            )

    def mark_failed(self, msg_id: str, error: str) -> None:
        with self._lock, self._conn:
            self._conn.execute(
                "UPDATE messages SET status='failed', error=? WHERE id=?", (error[:500], msg_id)
            )

    def release(self, msg_id: str) -> bool:
        with self._lock, self._conn:
            cur = self._conn.execute(
                "UPDATE messages SET status='pending', claimed_at=NULL "
                "WHERE id=? AND status='claimed'",
                (msg_id,),
            )
            return cur.rowcount > 0


# --------------------------------------------------------------------------- #
# Sending replies to DingTalk
# --------------------------------------------------------------------------- #
class AmbiguousSendError(RuntimeError):
    """The request may have reached DingTalk but the response was lost.

    Retrying (or falling back to another channel) would send a duplicate,
    so callers must treat the message as replied and not retry.
    """


def _post_json(url: str, payload: dict, headers: dict | None = None, timeout: int = 15,
               method: str = "POST") -> dict:
    data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
    req = urllib.request.Request(url, data=data, method=method)
    req.add_header("Content-Type", "application/json")
    req.add_header("User-Agent", "dingtalk-relay/1.0")
    for k, v in (headers or {}).items():
        req.add_header(k, v)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            body = resp.read().decode("utf-8", "replace")
    except urllib.error.HTTPError as exc:
        detail = exc.read().decode("utf-8", "replace")[:300]
        raise RuntimeError("HTTP %s: %s" % (exc.code, detail)) from exc
    try:
        return json.loads(body) if body else {}
    except json.JSONDecodeError:
        return {"raw": body[:500]}


def _chunks(text: str, size: int = CHUNK_CHARS) -> list[str]:
    text = text.strip()
    return [text[i:i + size] for i in range(0, len(text), size)] or [""]


class DingTalkSender:
    def __init__(self, config: Config, broker_state: BrokerState | None = None) -> None:
        self.config = config
        self.broker_state = broker_state
        self._token: str | None = None
        self._token_expires_at = 0.0
        self._lock = threading.Lock()
        # Last text shown on a button card, so a click can re-render the
        # same card without buttons instead of blanking the question.
        self._card_texts: dict[str, str] = {}
        # card_instance_id -> "choice" | "ai", so updates use the right
        # template variables. outTrackId prefixes (choice-/ai-) carry
        # the same information across bridge restarts.
        self._card_kinds: dict[str, str] = {}

    # -- session webhook (preferred, no extra permission needed) ---------- #
    def _send_session_webhook(self, row: dict, text: str) -> dict:
        url = row.get("session_webhook") or ""
        parsed = urllib.parse.urlparse(url)
        if parsed.scheme != "https" or parsed.hostname not in SESSION_WEBHOOK_HOSTS:
            raise ValueError("session webhook host not allowed")
        last: dict = {}
        for chunk in _chunks(text):
            payload = {"msgtype": "text", "text": {"content": chunk}}
            if row.get("conversation_type") == "2" and row.get("sender_staff_id"):
                payload["at"] = {"atUserIds": [row["sender_staff_id"]]}
            last = _post_json(url, payload)
            if last.get("errcode") not in (None, 0):
                raise RuntimeError("session webhook errcode=%s" % last.get("errcode"))
        return last

    # -- OpenAPI fallback (after the session webhook expires) ------------- #
    def _access_token(self) -> str:
        if self.config.broker_mode:
            token = self.broker_state.access_token() if self.broker_state else None
            if not token:
                raise RuntimeError(
                    "no broker access token yet; run broker_helper.py access-token"
                )
            return token
        with self._lock:
            if self._token and time.time() < self._token_expires_at - 120:
                return self._token
            resp = _post_json(
                "https://api.dingtalk.com/v1.0/oauth2/accessToken",
                {"appKey": self.config.client_id, "appSecret": self.config.client_secret},
            )
            token = resp.get("accessToken")
            if not token:
                raise RuntimeError("could not get DingTalk access token")
            self._token = token
            self._token_expires_at = time.time() + int(resp.get("expireIn") or 7200)
            return token

    def _send_openapi_message(self, row: dict, msg_key: str, msg_param: dict) -> dict:
        headers = {"x-acs-dingtalk-access-token": self._access_token()}
        robot_code = row.get("robot_code") or self.config.robot_code
        if row.get("conversation_type") == "2":
            url = "https://api.dingtalk.com/v1.0/robot/groupMessages/send"
            payload = {
                "robotCode": robot_code,
                "openConversationId": row.get("conversation_id"),
                "msgKey": msg_key,
                "msgParam": json.dumps(msg_param, ensure_ascii=False),
            }
        else:
            url = "https://api.dingtalk.com/v1.0/robot/oToMessages/batchSend"
            payload = {
                "robotCode": robot_code,
                "userIds": [row.get("sender_staff_id")],
                "msgKey": msg_key,
                "msgParam": json.dumps(msg_param, ensure_ascii=False),
            }
        resp = _post_json(url, payload, headers=headers)
        if isinstance(resp, dict) and resp.get("code"):
            raise RuntimeError(
                "openapi error %s: %s" % (resp.get("code"), str(resp.get("message"))[:200])
            )
        return resp

    def _send_openapi(self, row: dict, text: str) -> dict:
        last: dict = {}
        for chunk in _chunks(text):
            msg_param: dict = {"content": chunk}
            if row.get("conversation_type") == "2" and row.get("sender_staff_id"):
                msg_param["atUserIds"] = [row["sender_staff_id"]]
            last = self._send_openapi_message(row, "sampleText", msg_param)
        return last

    # -- emotion ack (🤔 on the user's bubble, recalled after reply) ----- #
    EMOTIONS = {
        "thinking": ("2659900", "🤔思考中"),
        "done": ("133501", "👌搞定啦"),
    }

    def _emotion(self, row: dict, action: str, kind: str = "thinking") -> None:
        if not row.get("id") or not row.get("conversation_id"):
            return
        emotion_id, emotion_name = self.EMOTIONS.get(kind, self.EMOTIONS["thinking"])
        payload = {
            "robotCode": row.get("robot_code") or self.config.robot_code,
            "openMsgId": row["id"],
            "openConversationId": row["conversation_id"],
            "emotionType": 2,
            "emotionName": emotion_name,
            "textEmotion": {
                "emotionId": emotion_id,
                "emotionName": emotion_name,
                "text": emotion_name,
                "backgroundId": "im_bg_1",
            },
        }
        resp = _post_json(
            "https://api.dingtalk.com/v1.0/robot/emotion/" + action,
            payload,
            headers={"x-acs-dingtalk-access-token": self._access_token()},
            timeout=5,
        )
        if isinstance(resp, dict) and resp.get("code"):
            raise RuntimeError(
                "emotion %s error %s: %s"
                % (action, resp.get("code"), str(resp.get("message"))[:200])
            )

    def add_emotion(self, row: dict) -> None:
        self._emotion(row, "reply")

    def recall_emotion(self, row: dict) -> None:
        self._emotion(row, "recall")

    def emotion_async(self, row: dict, action: str, kind: str = "thinking") -> None:
        def _run():
            try:
                self._emotion(row, action, kind)
                logger.info("emotion %s %s ok for %s", kind, action, row.get("id"))
            except Exception as exc:
                logger.warning("emotion %s %s failed: %s", kind, action, exc)
        threading.Thread(target=_run, daemon=True, name="emotion-" + action).start()

    def emotion_done_async(self, row: dict) -> None:
        """After a successful reply: recall 🤔, then add 👌搞定啦."""
        def _run():
            for action, kind in (("recall", "thinking"), ("reply", "done")):
                try:
                    self._emotion(row, action, kind)
                    logger.info("emotion %s %s ok for %s", kind, action, row.get("id"))
                except Exception as exc:
                    logger.warning("emotion %s %s failed: %s", kind, action, exc)
        threading.Thread(target=_run, daemon=True, name="emotion-done").start()

    # -- AI streaming card ------------------------------------------------ #
    def _card_headers(self) -> dict:
        return {"x-acs-dingtalk-access-token": self._access_token()}

    @staticmethod
    def _card_data(text: str, flow_status: int, buttons: list | None = None) -> dict:
        sys_obj: dict = {"order": ["msgTitle", "msgContent", "staticMsgContent",
                                   "msgTextList", "msgImages", "msgSlider", "msgButtons"]}
        if buttons:
            sys_obj["msgButtons"] = buttons
        return {
            "msgContent": text,
            "staticMsgContent": "",
            "flowStatus": str(flow_status),
            "sys_full_json_obj": json.dumps(sys_obj, ensure_ascii=False),
        }

    @staticmethod
    def _choice_button(btn: dict) -> dict:
        """One button in the minimal template's btns JSON format."""
        action = str(btn.get("action") or btn.get("id") or btn.get("text") or "")
        text = str(btn.get("text") or action)
        color = str(btn.get("color") or "")
        if action in {"confirm", "approve", "allow", "yes", "ok"} or \
                text in {"确认", "确定", "同意", "允许", "是", "好"}:
            color = "blue"
        elif action in {"cancel", "deny", "reject", "no"} or \
                text in {"取消", "拒绝", "不", "否"}:
            color = "gray"
        elif color not in {"blue", "gray"}:
            color = "blue"
        if btn.get("url"):
            event = {"type": "openLink", "params": {"url": str(btn["url"])}}
        else:
            event = {"type": "sendCardRequest",
                     "params": {"actionId": action,
                                "params": {"action": action}}}
        return {"text": text, "color": color, "status": "normal",
                "event": event}

    @classmethod
    def _choice_card_data(cls, text: str, buttons: list | None = None) -> dict:
        btns = [cls._choice_button(b) for b in (buttons or [])]
        return {"content": text,
                "btns": json.dumps(btns, ensure_ascii=False)}

    def _card_kind(self, card_instance_id: str) -> str:
        kind = self._card_kinds.get(card_instance_id)
        if kind:
            return kind
        if str(card_instance_id).startswith("choice"):
            return "choice"
        return "ai"

    @staticmethod
    def normalize_buttons(raw) -> list:
        buttons = []
        for item in (raw or [])[:6]:
            if not isinstance(item, dict) or not str(item.get("text") or "").strip():
                continue
            btn = {"text": str(item["text"])[:30], "color": str(item.get("color") or "blue")}
            if item.get("url"):
                btn["url"] = str(item["url"])
            else:
                # Callback button: the public AI-card template only sends a
                # Stream callback when the button carries id + request=true
                # (see dingtalk_stream CarouselCardInstance). A bare
                # "action" field renders but clicking does nothing.
                action = str(item.get("action") or item["text"])
                btn["id"] = action
                btn["request"] = True
                btn["action"] = action
                btn["params"] = {"action": action}
            buttons.append(btn)
        return buttons

    def create_ai_card(self, row: dict) -> str:
        """Create+deliver an AI card placeholder; returns outTrackId."""
        return self._create_card(row, "ai", self.config.card_template_id,
                                 self._card_data("", 1))

    def create_choice_card(self, row: dict, text: str,
                           buttons: list | None = None) -> str:
        """Create+deliver a minimal choice card; returns outTrackId."""
        card_id = self._create_card(
            row, "choice", self.config.choice_card_template_id,
            self._choice_card_data(text, buttons))
        if buttons:
            self._card_texts[card_id] = text
        return card_id

    def _create_card(self, row: dict, kind: str, template_id: str,
                     param_map: dict) -> str:
        out_track_id = kind + uuid.uuid4().hex
        body = {
            "cardTemplateId": template_id,
            "outTrackId": out_track_id,
            "cardData": {"cardParamMap": param_map},
            "callbackType": "STREAM",
            "imGroupOpenSpaceModel": {"supportForward": True},
            "imRobotOpenSpaceModel": {"supportForward": True},
        }
        if row.get("conversation_type") == "2" and row.get("conversation_id"):
            body["openSpaceId"] = "dtv1.card//IM_GROUP." + str(row["conversation_id"])
            body["imGroupOpenDeliverModel"] = {
                "robotCode": row.get("robot_code") or self.config.robot_code}
        elif row.get("sender_staff_id"):
            body["openSpaceId"] = "dtv1.card//IM_ROBOT." + str(row["sender_staff_id"])
            body["imRobotOpenDeliverModel"] = {"spaceType": "IM_ROBOT"}
        else:
            raise ValueError("card needs sender_staff_id or group conversation_id")
        resp = _post_json(
            "https://api.dingtalk.com/v1.0/card/instances/createAndDeliver",
            body, headers=self._card_headers(), timeout=15)
        if isinstance(resp, dict) and resp.get("code"):
            raise RuntimeError("card create error %s: %s"
                               % (resp.get("code"), str(resp.get("message"))[:200]))
        self._card_kinds[out_track_id] = kind
        return out_track_id

    def stream_ai_card(self, card_instance_id: str, text: str,
                       finished: bool = False) -> None:
        resp = _post_json(
            "https://api.dingtalk.com/v1.0/card/streaming",
            {"outTrackId": card_instance_id, "guid": str(uuid.uuid4()),
             "key": "msgContent", "content": text, "isFull": True,
             "isFinalize": finished, "isError": False},
            headers=self._card_headers(), timeout=15, method="PUT")
        if isinstance(resp, dict) and resp.get("code"):
            raise RuntimeError("card streaming error %s: %s"
                               % (resp.get("code"), str(resp.get("message"))[:200]))

    def clear_card_buttons(self, card_instance_id: str) -> None:
        """Re-render a button card without buttons (first click wins).

        Keeps the original card text when known and appends a received
        note; the agent's final reply overwrites the card afterwards.
        """
        base = self._card_texts.get(card_instance_id, "").strip()
        text = (base + "\n\n" if base else "") + "已收到你的选择，处理中…"
        if self._card_kind(card_instance_id) == "choice":
            param_map = self._choice_card_data(text, None)
        else:
            param_map = self._card_data(text, 3, None)
        resp = _post_json(
            "https://api.dingtalk.com/v1.0/card/instances",
            {"outTrackId": card_instance_id,
             "cardData": {"cardParamMap": param_map}},
            headers=self._card_headers(), timeout=15, method="PUT")
        if isinstance(resp, dict) and resp.get("code"):
            raise RuntimeError("card button-clear error %s: %s"
                               % (resp.get("code"), str(resp.get("message"))[:200]))

    def finish_ai_card(self, card_instance_id: str, text: str,
                       buttons: list | None = None) -> None:
        """Finalize a card with the variables of its own template."""
        if buttons:
            self._card_texts[card_instance_id] = text
        if self._card_kind(card_instance_id) == "choice":
            param_map = self._choice_card_data(text, buttons)
        else:
            self.stream_ai_card(card_instance_id, text, finished=True)
            param_map = self._card_data(text, 3, buttons)
        resp = _post_json(
            "https://api.dingtalk.com/v1.0/card/instances",
            {"outTrackId": card_instance_id,
             "cardData": {"cardParamMap": param_map}},
            headers=self._card_headers(), timeout=15, method="PUT")
        if isinstance(resp, dict) and resp.get("code"):
            raise RuntimeError("card finish error %s: %s"
                               % (resp.get("code"), str(resp.get("message"))[:200]))

    def send_proactive(self, text: str, staff_id: str | None = None,
                       conversation_id: str | None = None,
                       buttons: list | None = None) -> str:
        row = {"sender_staff_id": staff_id, "conversation_id": conversation_id,
               "conversation_type": "2" if conversation_id else "1",
               "robot_code": self.config.robot_code}
        if buttons and self.config.card_mode != "off":
            try:
                self.create_choice_card(row, text, buttons)
                return "choice_card"
            except Exception as exc:
                logger.warning("proactive choice card failed, text fallback: %s", exc)
        self._send_openapi(row, text)
        return "openapi"

    # -- file messages (OpenAPI only; session webhook cannot send files) -- #
    def _upload_media(self, path: str, filename: str) -> str:
        """Upload a file to DingTalk media storage; returns media_id."""
        boundary = "----dingtalk-relay-" + uuid.uuid4().hex
        safe_name = re.sub(r'["\r\n]', "_", filename)
        content_type = mimetypes.guess_type(filename)[0] or "application/octet-stream"
        with open(path, "rb") as fh:
            data = fh.read()
        body = b"".join([
            ("--%s\r\n" % boundary).encode(),
            (
                'Content-Disposition: form-data; name="media"; filename="%s"\r\n'
                % safe_name
            ).encode("utf-8"),
            ("Content-Type: %s\r\n\r\n" % content_type).encode(),
            data,
            ("\r\n--%s--\r\n" % boundary).encode(),
        ])
        # The legacy media/upload endpoint takes the token as a query
        # parameter; never log this URL.
        url = "https://oapi.dingtalk.com/media/upload?%s" % urllib.parse.urlencode(
            {"access_token": self._access_token(), "type": "file"}
        )
        req = urllib.request.Request(url, data=body, method="POST")
        req.add_header("Content-Type", "multipart/form-data; boundary=%s" % boundary)
        req.add_header("User-Agent", "dingtalk-relay/1.0")
        with urllib.request.urlopen(req, timeout=60) as resp:
            result = json.loads(resp.read().decode("utf-8", "replace") or "{}")
        if result.get("errcode") not in (None, 0):
            raise RuntimeError(
                "media upload errcode=%s: %s"
                % (result.get("errcode"), str(result.get("errmsg"))[:200])
            )
        media_id = result.get("media_id")
        if not media_id:
            raise RuntimeError("media upload returned no media_id")
        return media_id

    def download_media(self, row: dict, download_code: str,
                       filename: str | None = None) -> str:
        """Download inbound media via robot messageFiles API; returns path."""
        resp = _post_json(
            "https://api.dingtalk.com/v1.0/robot/messageFiles/download",
            {"downloadCode": download_code, "robotCode": row.get("robot_code") or self.config.robot_code},
            headers={"x-acs-dingtalk-access-token": self._access_token()},
            timeout=15,
        )
        url = resp.get("downloadUrl") if isinstance(resp, dict) else None
        if not url:
            raise RuntimeError("messageFiles/download returned no downloadUrl: %s" % str(resp)[:200])
        req = urllib.request.Request(url, headers={"User-Agent": "dingtalk-relay/1.0"})
        with urllib.request.urlopen(req, timeout=30) as r:
            data = r.read()
            ctype = r.headers.get_content_type() or ""
        ext = os.path.splitext(filename or "")[1].lower()
        if not re.fullmatch(r"\.[a-z0-9]{1,8}", ext or ""):
            ext = {"image/png": ".png", "image/gif": ".gif", "image/webp": ".webp",
                   "audio/amr": ".amr", "audio/mpeg": ".mp3", "video/mp4": ".mp4",
                   "application/pdf": ".pdf"}.get(ctype, ".bin")
        media_dir = os.path.join(os.path.dirname(os.path.abspath(self.config.db_path)), "inbox-media")
        os.makedirs(media_dir, exist_ok=True)
        safe_id = re.sub(r"[^A-Za-z0-9_-]", "_", str(row.get("id") or uuid.uuid4().hex))[:80]
        path = os.path.join(media_dir, safe_id + ext)
        with open(path, "wb") as fh:
            fh.write(data)
        return path

    def download_image(self, row: dict, download_code: str) -> str:
        return self.download_media(row, download_code)

    def send_file(self, row: dict, path: str, filename: str) -> str:
        """Upload and send a file to the message sender; returns channel."""
        media_id = self._upload_media(path, filename)
        logger.info("media upload ok for %s; sending file message", filename)
        file_type = filename.rsplit(".", 1)[-1].lower() if "." in filename else ""
        try:
            self._send_openapi_message(
                row,
                "sampleFile",
                {"mediaId": media_id, "fileName": filename, "fileType": file_type},
            )
        except (ValueError, RuntimeError, urllib.error.HTTPError):
            raise
        except Exception as exc:
            raise AmbiguousSendError(
                "file send outcome unknown (%s)" % type(exc).__name__
            ) from exc
        return "openapi_file"

    def send_reply(self, row: dict, text: str) -> str:
        """Send a reply; returns which channel was used."""
        expires_ms = row.get("session_expires_at")
        session_valid = bool(row.get("session_webhook")) and (
            not expires_ms or time.time() * 1000 < int(expires_ms) - 60_000
        )
        if session_valid:
            try:
                self._send_session_webhook(row, text)
                return "session_webhook"
            except (ValueError, RuntimeError, urllib.error.HTTPError) as exc:
                # Definitive rejection: safe to fall through to OpenAPI.
                logger.warning("session webhook reply failed (%s); trying OpenAPI", type(exc).__name__)
            except Exception as exc:
                # Network error after the request was sent: DingTalk may
                # already have delivered it. Falling back would duplicate.
                raise AmbiguousSendError(
                    "session webhook outcome unknown (%s)" % type(exc).__name__
                ) from exc
        try:
            self._send_openapi(row, text)
        except (ValueError, RuntimeError, urllib.error.HTTPError):
            raise
        except Exception as exc:
            raise AmbiguousSendError(
                "openapi outcome unknown (%s)" % type(exc).__name__
            ) from exc
        return "openapi"


# --------------------------------------------------------------------------- #
# HTTP API for Muse
# --------------------------------------------------------------------------- #
def make_handler(
    config: Config, queue: Queue, sender: DingTalkSender, broker_state: BrokerState | None = None
):
    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, fmt, *args):  # keep logs free of query strings
            logger.info("%s %s", self.command, urllib.parse.urlparse(self.path).path)

        # -- helpers ------------------------------------------------------ #
        def _send(self, code: int, obj: dict) -> None:
            body = json.dumps(obj, ensure_ascii=False).encode("utf-8")
            self.send_response(code)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def _ip_allowed(self) -> bool:
            if not config.allowed_ips:
                return True
            return self.client_address[0] in config.allowed_ips

        def _loopback(self) -> bool:
            return self.client_address[0] in {"127.0.0.1", "::1"}

        def _authorized(self) -> bool:
            if not self._ip_allowed():
                return False
            if not config.token:
                return True
            header = self.headers.get("Authorization", "")
            return hmac.compare_digest(header, "Bearer " + config.token)

        def _body(self) -> dict:
            length = int(self.headers.get("Content-Length") or 0)
            if length <= 0 or length > 1_000_000:
                return {}
            try:
                return json.loads(self.rfile.read(length).decode("utf-8"))
            except (ValueError, UnicodeDecodeError):
                return {}

        def _reply_file(self, body: dict, msg_id: str) -> None:
            raw_path = str(body.get("path") or "").strip()
            if not raw_path:
                return self._send(400, {"error": "path required"})
            path = os.path.realpath(
                raw_path if os.path.isabs(raw_path)
                else os.path.join(config.file_root, raw_path)
            )
            if os.path.commonpath([path, config.file_root]) != config.file_root:
                return self._send(403, {"error": "path outside file root"})
            if not os.path.isfile(path):
                return self._send(404, {"error": "file not found"})
            filename = os.path.basename(str(body.get("filename") or path))
            ext = filename.rsplit(".", 1)[-1].lower() if "." in filename else ""
            if ext not in FILE_EXTENSIONS:
                return self._send(400, {"error": "file type not allowed: %s" % ext})
            if os.path.getsize(path) > MAX_FILE_BYTES:
                return self._send(400, {"error": "file exceeds 20MB"})
            row = queue.get(msg_id)
            if row is None:
                return self._send(404, {"error": "unknown message id"})
            if row["status"] == "replied":
                return self._send(409, {"error": "already replied"})
            try:
                channel = sender.send_file(row, path, filename)
            except AmbiguousSendError as exc:
                logger.warning("file send outcome unknown for %s: %s", msg_id, exc)
                return self._send(
                    502, {"error": "file send outcome unknown; do not retry blindly"}
                )
            except Exception as exc:
                logger.error("file send failed for %s: %s", msg_id, exc)
                return self._send(502, {"error": "dingtalk file send failed: %s" % exc})
            # Not marked replied: a text /reply for the same id can follow.
            return self._send(200, {"ok": True, "channel": channel, "fileName": filename})

        # -- routes ------------------------------------------------------- #
        def do_GET(self):
            path = urllib.parse.urlparse(self.path).path
            if path == "/health":
                if not self._ip_allowed():
                    return self._send(403, {"error": "forbidden"})
                return self._send(200, {"ok": True, "pending": queue.pending_count()})
            if path == "/status":
                if not self._ip_allowed():
                    return self._send(403, {"error": "forbidden"})
                body = {"ok": True, "pending": queue.pending_count(), "broker_mode": config.broker_mode}
                if broker_state is not None:
                    body.update(broker_state.status())
                return self._send(200, body)
            if path == "/pending":
                if not config.public_pending and not self._authorized():
                    return self._send(401, {"error": "unauthorized"})
                if not self._ip_allowed():
                    return self._send(403, {"error": "forbidden"})
                return self._send(200, {"pending": queue.pending_count()})
            if path == "/inbox":
                if not self._authorized():
                    return self._send(401, {"error": "unauthorized"})
                query = urllib.parse.parse_qs(urllib.parse.urlparse(self.path).query)
                try:
                    limit = max(1, min(50, int(query.get("limit", ["10"])[0])))
                except ValueError:
                    limit = 10
                return self._send(200, {"messages": queue.claim(limit)})
            return self._send(404, {"error": "not found"})

        def do_POST(self):
            path = urllib.parse.urlparse(self.path).path
            if path in {"/ticket", "/access-token"}:
                # Short-lived credential delivery from broker_helper.py.
                # Loopback only: these values must never cross the network.
                if broker_state is None or not self._loopback():
                    return self._send(403, {"error": "forbidden"})
                body = self._body()
                if path == "/ticket":
                    endpoint = str(body.get("endpoint") or "")
                    ticket = str(body.get("ticket") or "")
                    if not endpoint.startswith("wss://") or not ticket:
                        return self._send(400, {"error": "endpoint/ticket required"})
                    broker_state.deliver_ticket(endpoint, ticket)
                else:
                    token = str(body.get("accessToken") or "")
                    if not token:
                        return self._send(400, {"error": "accessToken required"})
                    broker_state.deliver_access_token(token, int(body.get("expireIn") or 7200))
                return self._send(200, {"ok": True})
            if path not in {"/reply", "/reply-file", "/release", "/reply-stream", "/send"}:
                return self._send(404, {"error": "not found"})
            if not self._authorized():
                return self._send(401, {"error": "unauthorized"})
            body = self._body()
            msg_id = str(body.get("id") or "")
            if path == "/send":
                text = str(body.get("text") or "").strip()
                if not text:
                    return self._send(400, {"error": "text required"})
                staff_id = str(body.get("staff_id") or "").strip() or None
                conversation_id = str(body.get("conversation_id") or "").strip() or None
                if not staff_id and not conversation_id:
                    staff_id = next(iter(sorted(config.allowed_staff_ids)), None)
                if not staff_id and not conversation_id:
                    return self._send(400, {"error": "staff_id or conversation_id required"})
                if config.allowed_staff_ids and staff_id and staff_id not in config.allowed_staff_ids:
                    return self._send(403, {"error": "staff_id not allowlisted"})
                try:
                    channel = sender.send_proactive(
                        text, staff_id, conversation_id,
                        sender.normalize_buttons(body.get("buttons")))
                except Exception as exc:
                    logger.error("proactive send failed: %s", exc)
                    return self._send(502, {"error": "dingtalk send failed: %s" % exc})
                return self._send(200, {"ok": True, "channel": channel})
            if not msg_id:
                return self._send(400, {"error": "id required"})
            if path == "/release":
                return self._send(200, {"released": queue.release(msg_id)})
            if path == "/reply-stream":
                row = queue.get(msg_id)
                if row is None:
                    return self._send(404, {"error": "unknown message id"})
                if not row.get("card_instance_id"):
                    # on_demand mode: the card is created only now that
                    # streaming progress was explicitly requested.
                    if config.card_mode == "off" \
                            or not hasattr(sender, "create_ai_card"):
                        return self._send(409, {"error": "AI card disabled"})
                    try:
                        card_id = sender.create_ai_card(row)
                    except Exception as exc:
                        return self._send(
                            502, {"error": "card create failed: %s" % exc})
                    queue.set_card(msg_id, card_id)
                    row["card_instance_id"] = card_id
                try:
                    sender.stream_ai_card(row["card_instance_id"],
                                          str(body.get("text") or ""))
                except Exception as exc:
                    return self._send(502, {"error": "card streaming failed: %s" % exc})
                return self._send(200, {"ok": True, "channel": "ai_card"})
            if path == "/reply-file":
                return self._reply_file(body, msg_id)
            # /reply
            text = str(body.get("text") or "").strip()
            if not text:
                return self._send(400, {"error": "text required"})
            row = queue.get(msg_id)
            if row is None:
                return self._send(404, {"error": "unknown message id"})
            if row["status"] == "replied":
                return self._send(409, {"error": "already replied"})
            buttons = sender.normalize_buttons(body.get("buttons")) \
                if hasattr(sender, "normalize_buttons") else []
            channel = None
            # Card only when one already exists (streaming / always mode /
            # button callback) or buttons were requested; otherwise this
            # is a plain text bubble with no template border/footer.
            if config.card_mode != "off" \
                    and (row.get("card_instance_id") or buttons) \
                    and hasattr(sender, "finish_ai_card"):
                try:
                    card_id = row.get("card_instance_id")
                    # A card that already produced a callback is spent:
                    # its buttons were a single choice, and repeat
                    # callbacks for that card are ignored. If this reply
                    # asks a NEW question with buttons, deliver a fresh
                    # choice card (new card id) instead of re-arming the
                    # spent card, or the new buttons' clicks would be
                    # dropped as repeats and never queue.
                    spent = row.get("message_type") == "card_callback"
                    if buttons and (not card_id or spent) and \
                            hasattr(sender, "create_choice_card"):
                        card_id = sender.create_choice_card(row, text, buttons)
                        queue.set_card(msg_id, card_id)
                        channel = "choice_card"
                    else:
                        if not card_id:
                            card_id = sender.create_ai_card(row)
                            queue.set_card(msg_id, card_id)
                        sender.finish_ai_card(card_id, text, buttons)
                        channel = "ai_card"
                except Exception as exc:
                    logger.warning("AI card finish failed, falling back to text: %s", exc)
            if channel is None:
                try:
                    channel = sender.send_reply(row, text)
                except AmbiguousSendError as exc:
                    # May already be delivered; never retry or it duplicates.
                    queue.mark_replied(msg_id, text)
                    if config.ack_mode == "emotion" and hasattr(sender, "emotion_done_async"):
                        sender.emotion_done_async(row)
                    logger.warning("reply outcome unknown for %s: %s", msg_id, exc)
                    return self._send(200, {"ok": True, "channel": "uncertain"})
                except Exception as exc:
                    queue.mark_failed(msg_id, "%s: %s" % (type(exc).__name__, exc))
                    logger.error("reply failed for %s: %s", msg_id, type(exc).__name__)
                    return self._send(502, {"error": "dingtalk send failed"})
            queue.mark_replied(msg_id, text)
            if config.ack_mode == "emotion" and hasattr(sender, "emotion_done_async"):
                sender.emotion_done_async(row)
            return self._send(200, {"ok": True, "channel": channel})

    return Handler


# --------------------------------------------------------------------------- #
# DingTalk Stream receiver
# --------------------------------------------------------------------------- #
def extract_text(incoming) -> str:
    texts = []
    try:
        texts = incoming.get_text_list() or []
    except Exception:
        texts = []
    text = "\n".join(t for t in texts if t).strip()
    if getattr(incoming, "conversation_type", None) == "2":
        text = re.sub(r"^@\S+\s*", "", text)  # strip the @robot mention
    if not text:
        if getattr(incoming, "message_type", None) == "picture":
            text = "[图片消息：转发桥接暂不支持图片，请用文字描述或到 Muse 里发图]"
        else:
            text = "[非文本消息：%s]" % (getattr(incoming, "message_type", None) or "unknown")
    return text


def message_to_row(incoming) -> dict:
    return {
        "id": getattr(incoming, "message_id", None) or uuid.uuid4().hex,
        "sender_staff_id": getattr(incoming, "sender_staff_id", None),
        "sender_nick": getattr(incoming, "sender_nick", None),
        "conversation_id": getattr(incoming, "conversation_id", None),
        "conversation_type": getattr(incoming, "conversation_type", None),
        "conversation_title": getattr(incoming, "conversation_title", None),
        "message_type": getattr(incoming, "message_type", None),
        "text": extract_text(incoming),
        "session_webhook": getattr(incoming, "session_webhook", None),
        "session_expires_at": getattr(incoming, "session_webhook_expired_time", None),
        "robot_code": getattr(incoming, "robot_code", None),
    }


def extract_download_code(incoming) -> str | None:
    image = getattr(incoming, "image_content", None)
    if image is not None and getattr(image, "download_code", None):
        return image.download_code
    rich = getattr(incoming, "rich_text_content", None)
    for item in (getattr(rich, "rich_text_list", None) or []):
        if isinstance(item, dict) and item.get("downloadCode"):
            return item["downloadCode"]
    return None


def sender_allowed(config: Config, row: dict) -> bool:
    if config.allowed_staff_ids and row.get("sender_staff_id") not in config.allowed_staff_ids:
        return False
    if config.allowed_conversation_ids and row.get("conversation_id") not in config.allowed_conversation_ids:
        return False
    return True


def run_stream(
    config: Config, queue: Queue, sender: DingTalkSender, broker_state: BrokerState | None = None
) -> None:
    import dingtalk_stream
    from dingtalk_stream import AckMessage

    class RelayHandler(dingtalk_stream.ChatbotHandler):
        async def process(self, callback):
            incoming = dingtalk_stream.ChatbotMessage.from_dict(callback.data)
            row = message_to_row(incoming)
            if not sender_allowed(config, row):
                logger.info("ignored message from non-allowlisted sender")
                return AckMessage.STATUS_OK, "ignored"
            if row.get("conversation_type") == "2" and not getattr(incoming, "is_in_at_list", False):
                logger.info("ignored group message without @robot")
                return AckMessage.STATUS_OK, "ignored"
            content = {}
            if isinstance(callback.data, dict):
                content = callback.data.get("content") or {}
            download_code = extract_download_code(incoming) or content.get("downloadCode")
            if download_code:
                msgtype = row.get("message_type") or "picture"
                filename = content.get("fileName") or content.get("filename")
                try:
                    path = sender.download_media(row, download_code, filename)
                    caption = "" if row["text"].startswith("[") else row["text"] + chr(10)
                    hints = {
                        "picture": "请用 muse.read 查看这张图片",
                        "audio": "语音消息，请先转文字（transcribe 技能/工具）再回答",
                        "video": "视频消息，请抽帧/转写后回答",
                        "file": "文件消息，请读取该文件后回答",
                    }
                    label = {"picture": "图片", "audio": "语音", "video": "视频",
                             "file": "文件"}.get(msgtype, msgtype)
                    row["text"] = caption + "[%s消息，已保存到 %s，%s]" % (
                        label, path, hints.get(msgtype, "请查看该文件"))
                    logger.info("downloaded inbound %s to %s", msgtype, path)
                except Exception as exc:
                    logger.warning("inbound media download failed: %s", exc)
                    row["text"] = "[媒体消息下载失败：%s，请让老大重发或到 Muse 里发]" % type(exc).__name__
            if queue.add(row):
                logger.info(
                    "queued message %s from %s (conversation_type=%s)",
                    row["id"], row.get("sender_nick"), row.get("conversation_type"),
                )
                if config.card_mode == "always":
                    try:
                        card_id = sender.create_ai_card(row)
                        queue.set_card(row["id"], card_id)
                        row["card_instance_id"] = card_id
                        logger.info("AI card created for %s", row["id"])
                    except Exception as exc:
                        logger.warning("AI card create failed, text fallback: %s", exc)
                if config.ack_enabled and config.ack_mode == "emotion":
                    sender.emotion_async(row, "reply")
                elif config.ack_enabled and config.ack_mode == "text":
                    try:
                        sender.send_reply(row, config.ack_text)
                    except Exception:
                        logger.warning("ack reply failed")
            else:
                logger.info("duplicate delivery ignored: %s", row["id"])
            return AckMessage.STATUS_OK, "OK"

    sdk_logger = logging.getLogger("dingtalk_stream.client")
    if config.broker_mode:
        # No DingTalk secret on this machine: connection tickets and access
        # tokens arrive via the loopback API from broker_helper.py.
        class BrokerStreamClient(dingtalk_stream.DingTalkStreamClient):
            def open_connection(self):
                ticket = broker_state.take_ticket() if broker_state else None
                if ticket is None:
                    logger.info("waiting for a Stream ticket from the broker helper")
                return ticket

            def get_access_token(self):
                return broker_state.access_token() if broker_state else None

        credential = dingtalk_stream.Credential(config.client_id or "broker", "")
        client = BrokerStreamClient(credential, logger=sdk_logger)
    else:
        credential = dingtalk_stream.Credential(config.client_id, config.client_secret)
        client = dingtalk_stream.DingTalkStreamClient(credential, logger=sdk_logger)
    class CardCallbackHandler(dingtalk_stream.CallbackHandler):
        async def process(self, callback):
            try:
                msg = dingtalk_stream.CardCallbackMessage.from_dict(callback.data)
            except Exception:
                logger.warning("unparsable card callback")
                return AckMessage.STATUS_OK, "ignored"
            raw = callback.data if isinstance(callback.data, dict) else {}
            content = msg.content
            if isinstance(content, str):
                try:
                    content = json.loads(content)
                except Exception:
                    content = {}
            if not isinstance(content, dict):
                content = {}
            private = content.get("cardPrivateData") or {}
            if not isinstance(private, dict):
                private = {}
            params = private.get("params") or content.get("params") or {}
            if not isinstance(params, dict):
                params = {}
            action_ids = (private.get("actionIds") or private.get("actionIdList")
                          or content.get("actionIds") or content.get("actionIdList")
                          or [])
            if isinstance(action_ids, str):
                action_ids = [action_ids]
            action = (params.get("action")
                      or (action_ids[0] if action_ids else "")
                      or content.get("action") or content.get("actionId") or "")
            logger.info(
                "card callback received action=%s allowlisted=%s "
                "content_keys=%s private_keys=%s",
                action,
                (not config.allowed_staff_ids
                 or msg.user_id in config.allowed_staff_ids),
                sorted(content.keys()), sorted(private.keys()))
            if config.allowed_staff_ids and msg.user_id not in config.allowed_staff_ids:
                logger.info("ignored card callback from non-allowlisted user")
                return AckMessage.STATUS_OK, {}
            if queue.has_card_callback(msg.card_instance_id):
                logger.info("ignored repeat card callback action=%s card=%s",
                            action, msg.card_instance_id)
                return AckMessage.STATUS_OK, {}
            row = {
                "id": uuid.uuid4().hex,
                "sender_staff_id": msg.user_id,
                "sender_nick": None,
                "conversation_id": raw.get("spaceId") or msg.space_id or None,
                "conversation_type": "1",
                "conversation_title": None,
                "message_type": "card_callback",
                "text": "[卡片按钮] action=%s params=%s card=%s" % (
                    action, json.dumps(params, ensure_ascii=False),
                    msg.card_instance_id),
                "session_webhook": None,
                "session_expires_at": None,
                "robot_code": config.robot_code,
                "card_instance_id": msg.card_instance_id or None,
            }
            if queue.add(row):
                logger.info("queued card callback action=%s", action)
                # Remove the buttons right away so the choice visibly
                # registers; repeat clicks are ignored above regardless.
                if msg.card_instance_id and hasattr(sender, "clear_card_buttons"):
                    def _clear(card_id=msg.card_instance_id):
                        try:
                            sender.clear_card_buttons(card_id)
                            logger.info("card buttons cleared card=%s", card_id)
                        except Exception as exc:
                            logger.warning("card button-clear failed: %s", exc)
                    threading.Thread(target=_clear, daemon=True,
                                     name="card-clear").start()
            return AckMessage.STATUS_OK, {}

    client.register_callback_handler(
        dingtalk_stream.chatbot.ChatbotMessage.TOPIC, RelayHandler()
    )
    client.register_callback_handler(
        dingtalk_stream.Card_Callback_Router_Topic, CardCallbackHandler()
    )
    logger.info("connecting to DingTalk Stream ...")
    client.start_forever()  # reconnects internally


def run_stream_forever(config, queue, sender, broker_state=None, retry_delay=5, _run=None, _sleep=None):
    """Keep the bridge process (and its loopback API) alive across Stream drops.

    The SDK normally reconnects internally, but a network exception can make
    start_forever() raise/return; without this loop that killed the whole
    bridge, so /status vanished and no ticket could be delivered to recover.
    On each drop we flag needs_ticket so the hook wakes an agent to deliver a
    fresh ticket via the broker helper, then retry.
    """
    run = _run or run_stream
    sleep = _sleep or time.sleep
    while True:
        try:
            run(config, queue, sender, broker_state)
            logger.warning("DingTalk Stream stopped; restarting in %ss", retry_delay)
        except KeyboardInterrupt:
            raise
        except Exception:
            logger.exception("DingTalk Stream crashed; restarting in %ss", retry_delay)
        if broker_state is not None:
            broker_state.mark_needs_ticket()
        sleep(retry_delay)


def main() -> None:
    setup_logging()
    config = Config()
    config.validate()
    queue = Queue(config.db_path)
    broker_state = BrokerState() if config.broker_mode else None
    sender = DingTalkSender(config, broker_state)
    server = ThreadingHTTPServer(
        (config.bind, config.port), make_handler(config, queue, sender, broker_state)
    )
    thread = threading.Thread(target=server.serve_forever, daemon=True, name="relay-http")
    thread.start()
    logger.info("relay API listening on %s:%s", config.bind, config.port)
    try:
        run_stream_forever(config, queue, sender, broker_state)
    except KeyboardInterrupt:
        logger.info("stopping")
    finally:
        server.shutdown()


if __name__ == "__main__":
    main()
