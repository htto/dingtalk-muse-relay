#!/usr/bin/env python3
"""Regression tests for queue_poller error surfacing and wire shapes.

Runs anywhere: the Muse-only connector helper (dynamic_credentials) is
stubbed before the poller is imported, and HTTP is a local stub server.
Run: python3 -m unittest test_queue_poller
"""
import contextlib
import http.server
import io
import json
import os
import socket
import sys
import threading
import types
import unittest
import urllib.error
import urllib.parse

# Muse injects this on the VM; stub it so the tests run on any machine.
_stub = types.ModuleType("dynamic_credentials")
_stub.add_surrogate_to_request = lambda *a, **k: None
_stub.read_json_response = lambda r: json.load(r)
sys.modules["dynamic_credentials"] = _stub
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import queue_poller  # noqa: E402

DEFAULT_BODY = b'{"error":"reply failed","detail":"dingtalk error 130101: rate limited"}'


def make_http_error(code, body: bytes):
    return urllib.error.HTTPError(
        "https://example.test/reply", code, "err", hdrs=None,
        fp=io.BytesIO(body))


class HttpErrorDetailTest(unittest.TestCase):
    def test_worker_error_and_detail_preserved(self):
        exc = make_http_error(
            409, b'{"error":"stale claim token; message was reclaimed"}')
        self.assertEqual(
            queue_poller.http_error_detail(exc),
            "HTTP 409 stale claim token; message was reclaimed")

    def test_error_plus_detail_joined(self):
        exc = make_http_error(
            502, b'{"error":"reply failed","detail":"dingtalk HTTP 500"}')
        self.assertEqual(
            queue_poller.http_error_detail(exc),
            "HTTP 502 reply failed: dingtalk HTTP 500")

    def test_non_json_body_truncated(self):
        exc = make_http_error(500, b"x" * 900)
        detail = queue_poller.http_error_detail(exc)
        self.assertTrue(detail.startswith("HTTP 500 "))
        self.assertLessEqual(len(detail), 510)


class _StubHandler(http.server.BaseHTTPRequestHandler):
    status = 502
    body = DEFAULT_BODY

    def _answer(self):
        n = int(self.headers.get("Content-Length", "0"))
        body = self.rfile.read(n) if n else b""
        _StubHandler.last = {"method": self.command, "path": self.path,
                             "ctype": self.headers.get("Content-Type", ""), "body": body,
                             "headers": {k.lower(): v for k, v in self.headers.items()}}
        self.send_response(self.status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(self.body)))
        self.end_headers()
        self.wfile.write(self.body)

    do_GET = do_POST = _answer

    def log_message(self, *a):
        pass


class _Server:
    def __enter__(self):
        self.srv = http.server.HTTPServer(("127.0.0.1", 0), _StubHandler)
        self.url = f"http://127.0.0.1:{self.srv.server_address[1]}"
        threading.Thread(target=self.srv.serve_forever, daemon=True).start()
        return self

    def __exit__(self, *a):
        self.srv.shutdown()
        self.srv.server_close()


def run_main(*argv):
    buf, old = io.StringIO(), sys.argv
    sys.argv = ["queue_poller.py", *argv]
    try:
        with contextlib.redirect_stdout(buf):
            rc = queue_poller.main()
    finally:
        sys.argv = old
    return rc, json.loads(buf.getvalue())


class BrokerErrorTest(unittest.TestCase):
    def tearDown(self):
        _StubHandler.status, _StubHandler.body = 502, DEFAULT_BODY

    def test_http_error_surfaces_worker_detail(self):
        with _Server() as s:
            with self.assertRaises(queue_poller.BrokerError) as cm:
                queue_poller.call(s.url, "/reply", "custom.dingtalk-broker", {"id": "m1", "text": "x"})
        self.assertEqual(cm.exception.http_status, 502)
        self.assertIn("rate limited", cm.exception.detail)

    def test_main_prints_json_with_hint_and_exit_1_on_409(self):
        _StubHandler.status, _StubHandler.body = 409, b'{"error":"stale claim token; message was reclaimed"}'
        with _Server() as s:
            rc, out = run_main("reply", "--broker-url", s.url, "--id", "m1", "--text", "x")
        self.assertEqual(rc, 1)
        self.assertEqual(out["ok"], False)
        self.assertEqual(out["http_status"], 409)
        self.assertIn("stale claim token", out["error"])
        self.assertIn("do NOT resend", out["hint"])

    def test_success_path_still_plain_json_exit_0(self):
        _StubHandler.status, _StubHandler.body = 200, b'{"ok":true,"pending":0}'
        with _Server() as s:
            rc, out = run_main("status", "--broker-url", s.url)
        self.assertEqual((rc, out), (0, {"ok": True, "pending": 0}))

    def test_connection_refused_is_network_error_not_sent(self):
        probe = socket.socket()
        probe.bind(("127.0.0.1", 0))
        port = probe.getsockname()[1]
        probe.close()
        with self.assertRaises(queue_poller.BrokerError) as cm:
            queue_poller.call(f"http://127.0.0.1:{port}", "/queue/status", "custom.dingtalk-broker", method="GET")
        self.assertEqual(cm.exception.http_status, 0)
        self.assertIn("request not sent", cm.exception.detail)

    def test_wire_shapes_by_conversation_progress_extend(self):
        cases = [
            (("claim", "--by-conversation", "--limit", "3"), "/queue/claim", {"limit": 3, "by_conversation": True}),
            (("claim",), "/queue/claim", {"limit": 10}),
            (("reply", "--id", "m1", "--text", "ack", "--progress", "--claim-token", "tok"),
             "/reply", {"id": "m1", "text": "ack", "claim_token": "tok", "progress": True}),
            (("reply", "--id", "m1", "--text", "done"), "/reply", {"id": "m1", "text": "done"}),
            (("extend", "--id", "m1", "--claim-token", "tok"), "/queue/extend", {"id": "m1", "claim_token": "tok"}),
        ]
        _StubHandler.status, _StubHandler.body = 200, b'{"ok":true,"messages":[]}'
        with _Server() as s:
            for argv, path, expected in cases:
                rc, _ = run_main(*argv, "--broker-url", s.url)
                self.assertEqual(rc, 0, argv)
                req = _StubHandler.last
                self.assertEqual((req["path"], req["ctype"]), (path, "application/json"), argv)
                self.assertEqual(json.loads(req["body"]), expected, argv)

    def test_reply_file_is_a_raw_binary_upload_with_metadata_in_the_query(self):
        import tempfile
        ws = os.path.join(os.path.expanduser("~"), "workspace")
        os.makedirs(ws, exist_ok=True)
        fd, path = tempfile.mkstemp(prefix="relay-test-", suffix=".pdf", dir=ws)
        payload = bytes(range(256)) * 40
        with os.fdopen(fd, "wb") as fh:
            fh.write(payload)
        _StubHandler.status, _StubHandler.body = 200, b'{"ok":true,"channel":"openapi_file"}'
        try:
            with _Server() as s:
                rc, out = run_main("reply-file", "--broker-url", s.url, "--id", "m1", "--file", path,
                                   "--claim-token", "tok", "--then-text")
        finally:
            os.unlink(path)
        self.assertEqual((rc, out), (0, {"ok": True, "channel": "openapi_file"}))
        req = _StubHandler.last
        q = urllib.parse.parse_qs(urllib.parse.urlsplit(req["path"]).query)
        self.assertEqual(req["path"].split("?")[0], "/reply-file")
        self.assertEqual(q["id"], ["m1"])
        self.assertEqual(q["filename"], [os.path.basename(path)])
        self.assertNotIn("claim_token", q, "the claim token never goes in the URL (access logs)")
        self.assertEqual(req["headers"].get("x-claim-token"), "tok", "it travels in a header")
        self.assertEqual(q["mark_replied"], ["0"], "--then-text => mark_replied=0")
        self.assertEqual(req["ctype"], "application/octet-stream")
        self.assertEqual(req["body"], payload, "bytes go on the wire verbatim, no base64/JSON")


if __name__ == "__main__":
    unittest.main()
