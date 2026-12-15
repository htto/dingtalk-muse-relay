#!/usr/bin/env bash
# Muse-side hook example: poll the Worker's public /health pending count
# every ~10s; wake the agent when messages are waiting.
# Adapt the wake/silent calls to your agent runtime's hook API.
set -euo pipefail
HEALTH_URL="https://<your-domain>/health"   # custom domain bound to the Worker
health="$(curl --fail --silent --max-time 10 "$HEALTH_URL" 2>/dev/null || true)"
if [ -z "$health" ]; then
  echo "dingtalk queue health unreachable, will retry" >&2
  exit 0
fi
pending="$(printf '%s' "$health" | jq -r '.pending // 0')"
if [ "$pending" -gt 0 ] 2>/dev/null; then
  echo "WAKE pending=$pending"   # <- call your runtime's wake(agent_prompt) here
else
  echo "healthy, nothing pending"
fi
