#!/usr/bin/env bash
# macOS / Linux launcher: loads .env next to this script, then runs the bridge.
set -euo pipefail
cd "$(dirname "$0")"
if [ -f .env ]; then
  set -a
  # shellcheck disable=SC1091
  . ./.env
  set +a
fi
if [ -x .venv/bin/python ]; then
  exec .venv/bin/python bridge.py
else
  exec python3 bridge.py
fi
