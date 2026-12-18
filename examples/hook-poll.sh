#!/usr/bin/env bash
# Muse-side hook example: poll the Worker's public /health pending count every
# ~5s; wake the agent when messages are waiting. Adapt the wake/silent calls to
# your agent runtime's hook API.
#
# `pending` is fresh messages only; `stale_claimed` counts claimed/replying rows
# whose 10-minute lease expired. Those are reclaimed by the next /queue/claim,
# so a message whose claimant died (VM restart, killed worker) is only picked up
# if the hook wakes the agent for it — hence total = pending + stale_claimed.
#
# Wake coalescing: the hook cannot claim (it has no connector credentials), so
# waking again while the previous worker is still claiming only spawns an idle
# worker. Wake when the total grew since the last poll, or when it stayed > 0
# for REWAKE_AFTER_S without being claimed (the previous worker is probably
# gone). State lives on tmpfs and resets on reboot, which is exactly right.
set -euo pipefail
HEALTH_URL="https://<your-domain>/health"   # custom domain bound to the Worker
STATE="${TMPDIR:-/tmp}/dingtalk-relay-hook.state"   # "<total seen last poll> <last_wake_epoch>"
REWAKE_AFTER_S=60

health="$(curl --fail --silent --max-time 10 "$HEALTH_URL" 2>/dev/null || true)"
if [ -z "$health" ]; then
  echo "dingtalk queue health unreachable, will retry" >&2
  exit 0
fi
pending="$(printf '%s' "$health" | jq -r '.pending // 0')"
stale="$(printf '%s' "$health" | jq -r '.stale_claimed // 0')"
if ! [ "$pending" -gt 0 ] 2>/dev/null; then pending=0; fi
if ! [ "$stale" -gt 0 ] 2>/dev/null; then stale=0; fi
total=$((pending + stale))
last_seen=0; last_wake=0
[ -f "$STATE" ] && read -r last_seen last_wake < "$STATE" || true
now=$(date +%s)
if [ "$total" -eq 0 ]; then
  printf '%s %s\n' 0 "$last_wake" > "$STATE"   # baseline resets, so the next message counts as growth
  echo "healthy, nothing pending"
  exit 0
fi

reason=""
if [ "$total" -gt "$last_seen" ] 2>/dev/null; then
  reason="new messages"
elif [ $((now - last_wake)) -ge "$REWAKE_AFTER_S" ]; then
  reason="still pending ${REWAKE_AFTER_S}s after last wake (previous worker gone?)"
fi

if [ -n "$reason" ]; then
  echo "WAKE pending=$pending stale_claimed=$stale reason=$reason"   # <- call your runtime's wake(agent_prompt) here
  printf '%s %s\n' "$total" "$now" > "$STATE"
else
  printf '%s %s\n' "$total" "$last_wake" > "$STATE"
  echo "pending=$pending stale_claimed=$stale unchanged since last wake $(($now - last_wake))s ago; not waking again"
fi
