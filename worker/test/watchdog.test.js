import { test } from "node:test";
import assert from "node:assert/strict";
import { checkBacklogWatchdog } from "../src/index.js";

function envWithAge(ageMin, extra = {}) {
  const now = 1_800_000_000_000;
  return {
    now,
    env: {
      BACKLOG_ALERT_MINUTES: "5",
      ALLOWED_STAFF_IDS: "staff-1",
      DB: {
        prepare: () => ({
          bind: () => ({
            first: async () => ({ n: 2, oldest_ms: now - ageMin * 60000 }),
          }),
        }),
      },
      ...extra,
    },
  };
}

test("watchdog is off when BACKLOG_ALERT_MINUTES is unset", async () => {
  const { env, now } = envWithAge(60, { BACKLOG_ALERT_MINUTES: undefined });
  const sent = [];
  const r = await checkBacklogWatchdog(env, now, async (...a) => sent.push(a));
  assert.equal(r.skipped, "watchdog not configured");
  assert.equal(sent.length, 0);
});

test("watchdog alerts in first window, quiet between, re-alerts after repeat", async () => {
  for (const [age, alerted] of [[4, false], [6, true], [12, false], [36, true], [42, false], [66, true]]) {
    const { env, now } = envWithAge(age);
    const sent = [];
    const r = await checkBacklogWatchdog(env, now, async (e, row, text) => sent.push(text));
    assert.equal(r.alerted, alerted, `age ${age}`);
    assert.equal(sent.length, alerted ? 1 : 0, `age ${age}`);
    if (alerted) assert.match(sent[0], /老大/);
  }
});
