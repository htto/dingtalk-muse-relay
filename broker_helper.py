#!/usr/bin/env python3
"""Fetch a short-lived DingTalk credential from the ticket broker and hand
it to the local bridge, without ever printing it.

Runs on Muse's machine, invoked by Muse (not by the bridge service).
The broker token lives in Muse's secure connector storage; this helper
only ever sees a surrogate that Muse swaps for the real token on the
approved HTTPS request to the broker host.

Usage:
  python3 broker_helper.py ticket       --broker-url https://<worker>.workers.dev
  python3 broker_helper.py access-token --broker-url https://<worker>.workers.dev

Options:
  --credential   connector name (default: custom.dingtalk-broker)
  --bridge-url   local bridge API (default: http://127.0.0.1:8765)
"""

from __future__ import annotations

import argparse
import json
import sys
import urllib.parse
import urllib.request

sys.path.insert(0, "/opt/muse/skills/custom-connector-setup/bin")
from dynamic_credentials import add_surrogate_to_request, read_json_response


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args):
        raise RuntimeError("redirect refused, verify the endpoint")


def fetch_from_broker(broker_url: str, path: str, credential: str) -> dict:
    url = broker_url.rstrip("/") + path
    host = urllib.parse.urlparse(url).hostname
    request = urllib.request.Request(url, data=b"{}", method="POST")
    request.add_header("Content-Type", "application/json")
    # Cloudflare rejects the default Python-urllib user agent with 403.
    request.add_header("User-Agent", "dingtalk-relay-broker-helper/1.0")
    add_surrogate_to_request(request, credential, allowed_hosts=[host])
    with urllib.request.build_opener(NoRedirect()).open(request, timeout=30) as response:
        return read_json_response(response)


def deliver_to_bridge(bridge_url: str, path: str, payload: dict) -> None:
    request = urllib.request.Request(
        bridge_url.rstrip("/") + path,
        data=json.dumps(payload).encode("utf-8"),
        method="POST",
    )
    request.add_header("Content-Type", "application/json")
    # Loopback only; make sure no proxy is involved.
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    with opener.open(request, timeout=10) as response:
        if response.status != 200:
            raise RuntimeError("bridge rejected credential delivery")


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("kind", choices=["ticket", "access-token"])
    parser.add_argument("--broker-url", required=True)
    parser.add_argument("--credential", default="custom.dingtalk-broker")
    parser.add_argument("--bridge-url", default="http://127.0.0.1:8765")
    args = parser.parse_args()

    path = "/" + args.kind
    payload = fetch_from_broker(args.broker_url, path, args.credential)
    if args.kind == "ticket" and not (payload.get("endpoint") and payload.get("ticket")):
        print(json.dumps({"ok": False, "error": "broker ticket response incomplete"}))
        return 1
    if args.kind == "access-token" and not payload.get("accessToken"):
        print(json.dumps({"ok": False, "error": "broker access-token response incomplete"}))
        return 1
    deliver_to_bridge(args.bridge_url, path, payload)
    # Never print the ticket/token itself.
    print(json.dumps({"ok": True, "kind": args.kind}))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
