#!/usr/bin/env python3
"""Regression tests for queue_poller error surfacing (audit fix #3).

Run: python3 -m unittest test_queue_poller
"""
import io
import unittest
import urllib.error

import queue_poller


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


if __name__ == "__main__":
    unittest.main()
