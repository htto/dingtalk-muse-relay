#!/usr/bin/env python3
"""Offline tests for bridge.py (no DingTalk credentials needed).

Run:  python3 -m unittest test_bridge -v
"""

import json
import os
import tempfile
import threading
import unittest
import unittest.mock
import urllib.error
import urllib.request
from http.server import ThreadingHTTPServer
from types import SimpleNamespace

os.environ.setdefault("DINGTALK_CLIENT_ID", "test-client")
os.environ.setdefault("DINGTALK_CLIENT_SECRET", "test-secret")

import bridge


def fake_incoming(**overrides):
    data = dict(
        message_id="msg-1",
        sender_staff_id="staff-pauline",
        sender_nick="Pauline",
        conversation_id="cid-1",
        conversation_type="1",
        conversation_title=None,
        message_type="text",
        session_webhook="https://oapi.dingtalk.com/robot/send?access_token=secret",
        session_webhook_expired_time=9999999999999,
        robot_code="test-client",
    )
    data.update(overrides)
    obj = SimpleNamespace(**data)
    obj.get_text_list = lambda: [overrides.get("_text", "你好 Muse")]
    return obj


class FakeSender:
    normalize_buttons = staticmethod(bridge.DingTalkSender.normalize_buttons)

    def __init__(self):
        self.sent = []
        self.files = []
        self.cards_created = []
        self.choice_cards_created = []
        self.cards_finished = []
        self.cards_streamed = []

    def create_ai_card(self, row):
        self.cards_created.append(row["id"])
        return "card-" + row["id"]

    def create_choice_card(self, row, text, buttons=None):
        self.choice_cards_created.append((row["id"], text, buttons))
        return "choice-" + row["id"]

    def finish_ai_card(self, card_id, text, buttons=None):
        self.cards_finished.append((card_id, text, buttons))

    def stream_ai_card(self, card_id, text, finished=False):
        self.cards_streamed.append((card_id, text))

    def send_reply(self, row, text):
        self.sent.append((row["id"], text))
        return "session_webhook"

    def send_file(self, row, path, filename):
        self.files.append((row["id"], path, filename))
        return "openapi_file"


class QueueTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.queue = bridge.Queue(os.path.join(self.tmp.name, "relay.db"))

    def tearDown(self):
        self.tmp.cleanup()

    def test_add_dedup_claim_hides_webhook(self):
        row = bridge.message_to_row(fake_incoming())
        self.assertTrue(self.queue.add(row))
        self.assertFalse(self.queue.add(row))  # duplicate delivery
        self.assertEqual(self.queue.pending_count(), 1)
        claimed = self.queue.claim()
        self.assertEqual(len(claimed), 1)
        self.assertEqual(claimed[0]["text"], "你好 Muse")
        self.assertNotIn("session_webhook", claimed[0])
        # second claim returns nothing while the first claim is fresh
        self.assertEqual(self.queue.claim(), [])

    def test_group_mention_stripped(self):
        row = bridge.message_to_row(
            fake_incoming(conversation_type="2", _text="@Muse助手 帮我查一下")
        )
        self.assertEqual(row["text"], "帮我查一下")

    def test_picture_placeholder(self):
        incoming = fake_incoming(message_type="picture", _text="")
        incoming.get_text_list = lambda: None
        row = bridge.message_to_row(incoming)
        self.assertIn("图片", row["text"])


class AllowlistTest(unittest.TestCase):
    def test_staff_allowlist(self):
        config = bridge.Config()
        config.allowed_staff_ids = {"staff-pauline"}
        config.allowed_conversation_ids = set()
        self.assertTrue(bridge.sender_allowed(config, {"sender_staff_id": "staff-pauline"}))
        self.assertFalse(bridge.sender_allowed(config, {"sender_staff_id": "someone-else"}))


class HttpApiTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.config = bridge.Config()
        self.config.token = "relay-token"
        self.config.allowed_ips = set()
        self.queue = bridge.Queue(os.path.join(self.tmp.name, "relay.db"))
        self.sender = FakeSender()
        self.server = ThreadingHTTPServer(
            ("127.0.0.1", 0), bridge.make_handler(self.config, self.queue, self.sender)
        )
        self.port = self.server.server_address[1]
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.queue.add(bridge.message_to_row(fake_incoming()))

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()
        self.tmp.cleanup()

    def _req(self, method, path, body=None, token=None):
        req = urllib.request.Request(
            "http://127.0.0.1:%d%s" % (self.port, path),
            method=method,
            data=json.dumps(body).encode() if body is not None else None,
            headers={"Content-Type": "application/json"},
        )
        if token:
            req.add_header("Authorization", "Bearer " + token)
        try:
            with urllib.request.urlopen(req, timeout=5) as resp:
                return resp.status, json.loads(resp.read())
        except urllib.error.HTTPError as e:
            return e.code, json.loads(e.read())

    def test_pending_is_count_only(self):
        status, body = self._req("GET", "/pending")
        self.assertEqual(status, 200)
        self.assertEqual(body, {"pending": 1})

    def test_inbox_requires_token(self):
        status, _ = self._req("GET", "/inbox")
        self.assertEqual(status, 401)
        status, body = self._req("GET", "/inbox", token="relay-token")
        self.assertEqual(status, 200)
        self.assertEqual(body["messages"][0]["id"], "msg-1")

    def test_reply_flow_and_idempotency(self):
        self._req("GET", "/inbox", token="relay-token")
        status, body = self._req(
            "POST", "/reply", {"id": "msg-1", "text": "你好，我是 Muse"}, token="relay-token"
        )
        self.assertEqual(status, 200)
        self.assertEqual(self.sender.sent, [("msg-1", "你好，我是 Muse")])
        status, _ = self._req(
            "POST", "/reply", {"id": "msg-1", "text": "重复"}, token="relay-token"
        )
        self.assertEqual(status, 409)
        status, body = self._req("GET", "/pending")
        self.assertEqual(body["pending"], 0)

    def test_plain_reply_creates_no_card(self):
        # on_demand default: no template border / thumbs footer on
        # ordinary replies.
        self.assertEqual(self.config.card_mode, "on_demand")
        status, body = self._req(
            "POST", "/reply", {"id": "msg-1", "text": "纯文字"}, token="relay-token"
        )
        self.assertEqual(status, 200)
        self.assertEqual(body["channel"], "session_webhook")
        self.assertEqual(self.sender.cards_created, [])
        self.assertEqual(self.sender.cards_finished, [])

    def test_button_reply_creates_card_on_demand(self):
        status, body = self._req(
            "POST", "/reply",
            {"id": "msg-1", "text": "确认吗？",
             "buttons": [{"text": "确认", "action": "confirm"}]},
            token="relay-token",
        )
        self.assertEqual(status, 200)
        self.assertEqual(body["channel"], "choice_card")
        self.assertEqual(self.sender.cards_created, [])
        self.assertEqual(self.sender.choice_cards_created[0][0], "msg-1")
        self.assertEqual(
            self.sender.choice_cards_created[0][2][0]["action"], "confirm")
        self.assertEqual(self.sender.sent, [])

    def test_button_reply_to_callback_uses_fresh_card(self):
        # The clicked card is spent (repeat callbacks for it are
        # ignored), so a follow-up question with buttons must go out as
        # a NEW choice card, not re-arm the old one.
        self.queue.add({
            "id": "cb-1",
            "sender_staff_id": "staff-pauline",
            "conversation_id": "cid-1",
            "conversation_type": "1",
            "message_type": "card_callback",
            "text": "[卡片按钮] action=confirm_docs",
            "card_instance_id": "choice-old",
        })
        status, body = self._req(
            "POST", "/reply",
            {"id": "cb-1", "text": "再确认一次？",
             "buttons": [{"text": "确认继续", "action": "confirm_docs_proceed"},
                         {"text": "取消", "action": "cancel"}]},
            token="relay-token",
        )
        self.assertEqual(status, 200)
        self.assertEqual(body["channel"], "choice_card")
        self.assertEqual(self.sender.choice_cards_created[0][0], "cb-1")
        self.assertEqual(self.sender.cards_finished, [])
        # ...while a plain final reply still updates the clicked card.
        self.queue.add({
            "id": "cb-2",
            "sender_staff_id": "staff-pauline",
            "conversation_id": "cid-1",
            "conversation_type": "1",
            "message_type": "card_callback",
            "text": "[卡片按钮] action=confirm",
            "card_instance_id": "choice-old2",
        })
        status, body = self._req(
            "POST", "/reply", {"id": "cb-2", "text": "好的，已处理"},
            token="relay-token",
        )
        self.assertEqual(status, 200)
        self.assertEqual(self.sender.cards_finished,
                         [("choice-old2", "好的，已处理", [])])

    def test_reply_stream_creates_card_on_demand(self):
        status, body = self._req(
            "POST", "/reply-stream", {"id": "msg-1", "text": "处理中…"},
            token="relay-token",
        )
        self.assertEqual(status, 200)
        self.assertEqual(self.sender.cards_created, ["msg-1"])
        self.assertEqual(self.sender.cards_streamed, [("card-msg-1", "处理中…")])

    def test_reply_file_flow_and_path_guard(self):
        self.config.file_root = self.tmp.name
        with open(os.path.join(self.tmp.name, "report.pdf"), "wb") as fh:
            fh.write(b"%PDF-test")
        self._req("GET", "/inbox", token="relay-token")
        status, body = self._req(
            "POST", "/reply-file", {"id": "msg-1", "path": "report.pdf"},
            token="relay-token",
        )
        self.assertEqual(status, 200)
        self.assertEqual(body["fileName"], "report.pdf")
        self.assertEqual(self.sender.files[0][2], "report.pdf")
        # file send does not mark replied; text reply can still follow
        status, _ = self._req(
            "POST", "/reply", {"id": "msg-1", "text": "文件发了"}, token="relay-token"
        )
        self.assertEqual(status, 200)
        # path escape and disallowed types are rejected
        status, _ = self._req(
            "POST", "/reply-file", {"id": "msg-1", "path": "../secret.pdf"},
            token="relay-token",
        )
        self.assertEqual(status, 403)
        with open(os.path.join(self.tmp.name, "x.env"), "w") as fh:
            fh.write("SECRET=1")
        status, _ = self._req(
            "POST", "/reply-file", {"id": "msg-1", "path": "x.env"},
            token="relay-token",
        )
        self.assertEqual(status, 400)


class SenderTest(unittest.TestCase):
    def test_session_webhook_host_allowlist(self):
        config = bridge.Config()
        sender = bridge.DingTalkSender(config)
        row = {
            "session_webhook": "https://evil.example.com/hook",
            "session_expires_at": 9999999999999,
            "conversation_type": "1",
            "sender_staff_id": "staff-pauline",
        }
        with self.assertRaises(Exception):
            sender._send_session_webhook(row, "hi")

    def test_send_file_uses_sample_file(self):
        config = bridge.Config()
        sender = bridge.DingTalkSender(config)
        sender._upload_media = lambda path, filename: "@media-123"
        calls = []

        def fake_post(url, payload, headers=None, timeout=15):
            calls.append((url, payload))
            return {"processQueryKey": "q1"}

        row = {"conversation_type": "1", "sender_staff_id": "staff-pauline",
               "robot_code": "test-client"}
        with unittest.mock.patch.object(bridge, "_post_json", fake_post):
            with unittest.mock.patch.object(
                sender, "_access_token", lambda: "token-x"
            ):
                channel = sender.send_file(row, "/tmp/report.pdf", "report.pdf")
        self.assertEqual(channel, "openapi_file")
        url, payload = calls[0]
        self.assertIn("oToMessages/batchSend", url)
        self.assertEqual(payload["msgKey"], "sampleFile")
        self.assertEqual(
            json.loads(payload["msgParam"]),
            {"mediaId": "@media-123", "fileName": "report.pdf", "fileType": "pdf"},
        )


class BrokerModeTest(unittest.TestCase):
    def test_broker_state_ticket_lifecycle(self):
        state = bridge.BrokerState()
        self.assertTrue(state.status()["needs_ticket"])
        self.assertIsNone(state.take_ticket())
        state.deliver_ticket("wss://example/connect", "ticket-1")
        self.assertFalse(state.status()["needs_ticket"])
        self.assertEqual(state.take_ticket()["ticket"], "ticket-1")
        # ticket is single-use; next take reports needing a new one
        self.assertIsNone(state.take_ticket())
        self.assertTrue(state.status()["needs_ticket"])

    def test_broker_state_access_token(self):
        state = bridge.BrokerState()
        self.assertIsNone(state.access_token())
        state.deliver_access_token("at-1", 7200)
        self.assertEqual(state.access_token(), "at-1")
        self.assertTrue(state.status()["has_access_token"])

    def test_broker_config_needs_no_secret(self):
        with unittest.mock.patch.dict(
            os.environ,
            {"BROKER_URL": "https://broker.example.workers.dev", "DINGTALK_ROBOT_CODE": "ding-x"},
            clear=False,
        ):
            config = bridge.Config()
            config.client_secret = ""
            config.validate()  # must not raise
            self.assertTrue(config.broker_mode)

    def test_ticket_delivery_endpoint_loopback(self):
        tmp = tempfile.TemporaryDirectory()
        try:
            config = bridge.Config()
            config.broker_url = "https://broker.example.workers.dev"
            config.token = ""
            config.allowed_ips = set()
            queue = bridge.Queue(os.path.join(tmp.name, "relay.db"))
            state = bridge.BrokerState()
            server = ThreadingHTTPServer(
                ("127.0.0.1", 0),
                bridge.make_handler(config, queue, FakeSender(), state),
            )
            port = server.server_address[1]
            threading.Thread(target=server.serve_forever, daemon=True).start()
            try:
                req = urllib.request.Request(
                    "http://127.0.0.1:%d/ticket" % port,
                    method="POST",
                    data=json.dumps(
                        {"endpoint": "wss://example/connect", "ticket": "t-1"}
                    ).encode(),
                    headers={"Content-Type": "application/json"},
                )
                with urllib.request.urlopen(req, timeout=5) as resp:
                    self.assertEqual(resp.status, 200)
                self.assertFalse(state.status()["needs_ticket"])
                with urllib.request.urlopen(
                    "http://127.0.0.1:%d/status" % port, timeout=5
                ) as resp:
                    body = json.loads(resp.read())
                self.assertTrue(body["broker_mode"])
                self.assertFalse(body["needs_ticket"])
            finally:
                server.shutdown()
                server.server_close()
        finally:
            tmp.cleanup()


class StreamRestartTest(unittest.TestCase):
    def test_stream_drop_flags_needs_ticket_and_retries(self):
        state = bridge.BrokerState()
        state.deliver_ticket("wss://example/connect", "t-1")
        state.take_ticket()
        self.assertFalse(state.status()["needs_ticket"])
        calls = []

        def flaky(config, queue, sender, broker_state):
            calls.append(1)
            if len(calls) == 1:
                raise ConnectionError("no close frame received or sent")
            raise KeyboardInterrupt

        with self.assertRaises(KeyboardInterrupt):
            bridge.run_stream_forever(
                None, None, None, state, retry_delay=0,
                _run=flaky, _sleep=lambda _: None,
            )
        self.assertEqual(len(calls), 2)
        self.assertTrue(state.status()["needs_ticket"])


if __name__ == "__main__":
    unittest.main()


class EmotionCardTest(unittest.TestCase):
    def test_done_emotion_payload(self):
        config = bridge.Config()
        sender = bridge.DingTalkSender(config)
        row = {"id": "m1", "conversation_id": "c1", "robot_code": "rc"}
        with unittest.mock.patch.object(bridge, "_post_json", return_value={}) as post, \
                unittest.mock.patch.object(sender, "_access_token", return_value="tok"):
            sender._emotion(row, "reply", "done")
        payload = post.call_args[0][1]
        self.assertEqual(payload["textEmotion"]["emotionId"], "133501")
        self.assertEqual(payload["emotionName"], "👌搞定啦")

    def test_normalize_buttons(self):
        buttons = bridge.DingTalkSender.normalize_buttons([
            {"text": "确认", "action": "confirm"},
            {"text": "打开", "url": "https://example.com"},
            {"text": ""}, "junk",
        ])
        self.assertEqual(buttons[0]["action"], "confirm")
        self.assertEqual(buttons[0]["id"], "confirm")
        self.assertTrue(buttons[0]["request"])
        self.assertEqual(buttons[0]["params"], {"action": "confirm"})
        self.assertEqual(buttons[1]["url"], "https://example.com")
        self.assertEqual(len(buttons), 2)

    def test_card_data_buttons(self):
        data = bridge.DingTalkSender._card_data("hi", 3, [{"text": "确认", "action": "confirm"}])
        self.assertEqual(data["flowStatus"], "3")
        self.assertIn("msgButtons", json.loads(data["sys_full_json_obj"]))

    def test_create_ai_card_payload(self):
        config = bridge.Config()
        sender = bridge.DingTalkSender(config)
        row = {"sender_staff_id": "staff-pauline", "conversation_type": "1"}
        with unittest.mock.patch.object(bridge, "_post_json", return_value={}) as post, \
                unittest.mock.patch.object(sender, "_access_token", return_value="tok"):
            card_id = sender.create_ai_card(row)
        self.assertTrue(card_id)
        body = post.call_args[0][1]
        self.assertEqual(body["cardTemplateId"], config.card_template_id)
        self.assertTrue(body["openSpaceId"].endswith("staff-pauline"))


class ChoiceCardTests(unittest.TestCase):
    def test_choice_card_data_buttons(self):
        buttons = bridge.DingTalkSender.normalize_buttons([
            {"text": "取消", "action": "cancel"},
            {"text": "确认", "action": "confirm"},
        ])
        data = bridge.DingTalkSender._choice_card_data("继续吗？", buttons)
        self.assertEqual(data["content"], "继续吗？")
        btns = json.loads(data["btns"])
        self.assertEqual(btns[0]["color"], "gray")
        self.assertEqual(btns[1]["color"], "blue")
        self.assertEqual(btns[1]["event"]["type"], "sendCardRequest")
        self.assertEqual(btns[1]["event"]["params"]["actionId"], "confirm")
        self.assertEqual(btns[1]["event"]["params"]["params"],
                         {"action": "confirm"})

    def test_create_choice_card_payload(self):
        config = bridge.Config()
        sender = bridge.DingTalkSender(config)
        row = {"sender_staff_id": "staff-x", "conversation_type": "1"}
        buttons = bridge.DingTalkSender.normalize_buttons(
            [{"text": "确认", "action": "confirm"}])
        with unittest.mock.patch.object(bridge, "_post_json",
                                        return_value={}) as post, \
                unittest.mock.patch.object(sender, "_access_token",
                                           return_value="tok"):
            card_id = sender.create_choice_card(row, "问题", buttons)
        self.assertTrue(card_id.startswith("choice"))
        body = post.call_args[0][1]
        self.assertEqual(body["cardTemplateId"],
                         config.choice_card_template_id)
        param_map = body["cardData"]["cardParamMap"]
        self.assertEqual(param_map["content"], "问题")
        self.assertEqual(json.loads(param_map["btns"])[0]["text"], "确认")

    def test_clear_and_finish_choice_card_use_choice_vars(self):
        config = bridge.Config()
        sender = bridge.DingTalkSender(config)
        sender._card_texts["choiceabc"] = "原问题"
        with unittest.mock.patch.object(bridge, "_post_json",
                                        return_value={}) as post, \
                unittest.mock.patch.object(sender, "_access_token",
                                           return_value="tok"):
            sender.clear_card_buttons("choiceabc")
            sender.finish_ai_card("choiceabc", "最终答复")
        clear_map = post.call_args_list[0][0][1]["cardData"]["cardParamMap"]
        self.assertEqual(json.loads(clear_map["btns"]), [])
        self.assertIn("原问题", clear_map["content"])
        finish_map = post.call_args_list[1][0][1]["cardData"]["cardParamMap"]
        self.assertEqual(finish_map["content"], "最终答复")
        self.assertNotIn("msgContent", finish_map)
