# Watchdog & proactive reminders (examples)

## Queue watchdog (every ~10 min)
Check `GET https://<your-domain>/health`:
- unreachable or `queue:false` → alert the owner via another channel / log it;
- `pending` stuck > 0 for a long time → the agent side is not claiming;
- `stale_claimed` > 0 → a claim lease expired (agent died mid-task);
- `dead` growing → messages dead-lettered after 5 attempts, inspect `error`;
  check the hook/agent, do not restart any Stream bridge (there is none).
Messages wait safely in D1 while the agent side is down; nothing is lost,
they are claimed when it recovers.

## Quota / status reminder (proactive DM)
Any scheduled job can DM the owner through the same path, e.g. a weekly
usage check that only speaks up past a threshold:
`python3 queue_poller.py send --broker-url https://<worker>.workers.dev --text "..."`
Send at most once per cycle (keep a small state file with the last cycle id),
and never resend on an ambiguous network result.
