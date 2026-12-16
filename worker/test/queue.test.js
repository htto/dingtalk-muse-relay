import { test } from "node:test";
import assert from "node:assert/strict";
import worker, {
  choiceCardData,
  normalizePayload,
  verifyRobotSignature,
} from "../src/index.js";

// Minimal in-memory D1 fake covering the SQL shapes the Worker uses.
class FakeD1 {
  constructor() {
    this.messages = new Map();
    this.media = new Map();
    this.cards = new Map();
  }
  prepare(sql) {
    const db = this;
    return {
      args: [],
      bind(...args) {
        this.args = args;
        return this;
      },
      async run() {
        const a = this.args;
        if (sql.startsWith("INSERT OR IGNORE INTO messages")) {
          const [id, msgId, type, staff, conv, convType, text, payload,
            created, cardId, mediaRef, webhook, expires, channel] = a;
          const dupeCard = type === "card_callback" && cardId &&
            [...db.messages.values()].some(
              (m) => m.type === "card_callback" && m.card_instance_id === cardId);
          if (db.messages.has(id) || dupeCard) return { meta: { changes: 0 } };
          db.messages.set(id, {
            id, msg_id: msgId, channel, type, sender_staff_id: staff,
            conversation_id: conv, conversation_type: convType, text,
            payload_json: payload, status: "pending", created_at: created,
            claimed_at: null, replied_at: null, error: null,
            card_instance_id: cardId, media_ref: mediaRef,
            session_webhook: webhook, session_expires_at: expires,
          });
          return { meta: { changes: 1 } };
        }
        if (sql.includes("SET status='pending', claimed_at=NULL WHERE status='claimed'")) {
          let n = 0;
          for (const m of db.messages.values()) {
            if (m.status === "claimed" && m.claimed_at < a[0]) {
              m.status = "pending"; m.claimed_at = null; n++;
            }
          }
          return { meta: { changes: n } };
        }
        if (sql.includes("SET status='claimed'")) {
          const m = db.messages.get(a[1]);
          if (m && m.status === "pending") {
            m.status = "claimed"; m.claimed_at = a[0];
            return { meta: { changes: 1 } };
          }
          return { meta: { changes: 0 } };
        }
        if (sql.includes("SET status='pending', claimed_at=NULL WHERE id=?")) {
          const m = db.messages.get(a[0]);
          if (m && m.status === "claimed") m.status = "pending";
          return { meta: { changes: 1 } };
        }
        if (sql.includes("SET status='replied'")) {
          const m = db.messages.get(a[1] || a[0]);
          if (m) { m.status = "replied"; m.replied_at = a[0]; }
          return { meta: { changes: 1 } };
        }
        if (sql.startsWith("INSERT OR REPLACE INTO cards")) {
          db.cards.set(a[0], { card_instance_id: a[0], text: a[1] });
          return { meta: { changes: 1 } };
        }
        if (sql.startsWith("INSERT OR REPLACE INTO media")) {
          db.media.set(a[0], { message_id: a[0], content_type: a[1], size: a[2], data: a[3] });
          return { meta: { changes: 1 } };
        }
        if (sql.includes("SET media_ref")) {
          const m = db.messages.get(a[1]);
          if (m) m.media_ref = a[0];
          return { meta: { changes: 1 } };
        }
        if (sql.includes("SET error=")) {
          const m = db.messages.get(a[1]);
          if (m) m.error = a[0];
          return { meta: { changes: 1 } };
        }
        return { meta: { changes: 0 } };
      },
      async first() {
        if (sql.includes("FROM messages WHERE id = ?")) {
          return db.messages.get(this.args[0]) || null;
        }
        if (sql.includes("FROM cards")) return db.cards.get(this.args[0]) || null;
        if (sql.includes("FROM media")) return db.media.get(this.args[0]) || null;
        if (sql.includes("COUNT(*)")) {
          return { n: [...db.messages.values()].filter((m) => m.status === "pending").length };
        }
        return null;
      },
      async all() {
        if (sql.includes("GROUP BY status")) {
          const counts = {};
          for (const m of db.messages.values()) counts[m.status] = (counts[m.status] || 0) + 1;
          return { results: Object.entries(counts).map(([status, n]) => ({ status, n })) };
        }
        const limit = this.args[0] || 10;
        return {
          results: [...db.messages.values()]
            .filter((m) => m.status === "pending")
            .sort((x, y) => x.created_at - y.created_at)
            .slice(0, limit),
        };
      },
    };
  }
}

function makeEnv() {
  return {
    DINGTALK_CLIENT_ID: "ding-test",
    DINGTALK_CLIENT_SECRET: "secret-test",
    BROKER_TOKEN: "broker-token-test",
    ALLOWED_STAFF_IDS: "staff-owner",
    DB: new FakeD1(),
  };
}

async function signHeaders(env, timestamp = String(Date.now())) {
  const key = await crypto.subtle.importKey(
    "raw", new TextEncoder().encode(env.DINGTALK_CLIENT_SECRET),
    { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign(
    "HMAC", key,
    new TextEncoder().encode(`${timestamp}\n${env.DINGTALK_CLIENT_SECRET}`));
  const sign = btoa(String.fromCharCode(...new Uint8Array(sig)));
  return { timestamp, sign, "Content-Type": "application/json" };
}

function mockFetch(handler) {
  const calls = [];
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ url, init });
    const data = handler(url, init);
    return new Response(JSON.stringify(data), {
      status: 200, headers: { "Content-Type": "application/json" },
    });
  };
  return calls;
}

const ctx = { waitUntil(p) { this.pending = (this.pending || []).concat(p); } };

test("normalizePayload text + card callback", () => {
  const msg = normalizePayload({
    msgId: "m1", msgtype: "text", text: { content: " 你好 " },
    senderStaffId: "staff-owner", conversationId: "c1", conversationType: "1",
  });
  assert.equal(msg.text, "你好");
  const card = normalizePayload({
    outTrackId: "choiceabc", userId: "staff-owner",
    content: { cardPrivateData: { params: { action: "confirm" } } },
  });
  assert.equal(card.type, "card_callback");
  assert.equal(card.text, "[卡片按钮] action=confirm");
});

test("choiceCardData colors", () => {
  const data = choiceCardData("选一个", [
    { text: "确认", action: "confirm" },
    { text: "取消", action: "cancel" },
  ]);
  const btns = JSON.parse(data.btns);
  assert.equal(btns[0].color, "blue");
  assert.equal(btns[1].color, "gray");
  assert.equal(btns[0].event.params.params.action, "confirm");
});

test("verifyRobotSignature", async () => {
  const env = makeEnv();
  const headers = await signHeaders(env);
  assert.equal(await verifyRobotSignature(env, headers.timestamp, headers.sign), true);
  assert.equal(await verifyRobotSignature(env, headers.timestamp, "bad"), false);
  const old = await signHeaders(env, String(Date.now() - 7200_000));
  assert.equal(await verifyRobotSignature(env, old.timestamp, old.sign), false);
});

test("callback queues, dedupes, allowlist, claim + reply", async () => {
  const env = makeEnv();
  const calls = mockFetch((url) => {
    if (url.includes("accessToken")) return { accessToken: "at-1", expireIn: 7200 };
    return { processQueryKey: "k1" };
  });
  const payload = {
    msgId: "m1", msgtype: "text", text: { content: "你好" },
    senderStaffId: "staff-owner", conversationId: "c1", conversationType: "1",
  };
  const headers = await signHeaders(env);
  const post = (body, hdrs = headers) =>
    worker.fetch(new Request("https://x/dingtalk/callback", {
      method: "POST", headers: hdrs, body: JSON.stringify(body),
    }), env, ctx);

  let resp = await post(payload);
  assert.equal(resp.status, 200);
  assert.equal((await resp.json()).queued, true);
  resp = await post(payload); // duplicate delivery
  assert.equal((await resp.json()).queued, false);
  assert.equal(env.DB.messages.size, 1);

  // Stranger is acknowledged but dropped.
  resp = await post({ ...payload, msgId: "m2", senderStaffId: "staff-other" });
  assert.equal((await resp.json()).ignored, true);
  assert.equal(env.DB.messages.size, 1);

  // Bad signature rejected.
  resp = await post({ ...payload, msgId: "m3" },
    { timestamp: headers.timestamp, sign: "bad" });
  assert.equal(resp.status, 401);

  await Promise.all(ctx.pending || []);
  // 🤔 emotion was posted by waitUntil.
  assert.ok(calls.some((c) => String(c.url).includes("/robot/emotion/reply")));

  const auth = { Authorization: "Bearer broker-token-test", "Content-Type": "application/json" };
  resp = await worker.fetch(new Request("https://x/queue/claim", {
    method: "POST", headers: auth, body: JSON.stringify({ limit: 10 }),
  }), env, ctx);
  const claimed = await resp.json();
  assert.equal(claimed.messages.length, 1);
  assert.equal(claimed.messages[0].text, "你好");

  resp = await worker.fetch(new Request("https://x/reply", {
    method: "POST", headers: auth,
    body: JSON.stringify({ id: "m1", text: "老大好" }),
  }), env, ctx);
  assert.equal(resp.status, 200);
  assert.equal(env.DB.messages.get("m1").status, "replied");
  assert.ok(calls.some((c) => String(c.url).includes("oToMessages/batchSend")));

  // Second reply conflicts.
  resp = await worker.fetch(new Request("https://x/reply", {
    method: "POST", headers: auth,
    body: JSON.stringify({ id: "m1", text: "again" }),
  }), env, ctx);
  assert.equal(resp.status, 409);
});

test("card callback first click wins", async () => {
  const env = makeEnv();
  mockFetch((url) => {
    if (url.includes("accessToken")) return { accessToken: "at-1", expireIn: 7200 };
    return {};
  });
  const headers = await signHeaders(env);
  const click = (action) => worker.fetch(new Request("https://x/dingtalk/callback", {
    method: "POST", headers,
    body: JSON.stringify({
      outTrackId: "choiceabc", userId: "staff-owner",
      content: { cardPrivateData: { params: { action } } },
    }),
  }), env, ctx);
  assert.equal((await (await click("confirm")).json()).queued, true);
  assert.equal((await (await click("cancel")).json()).queued, false);
  assert.equal(env.DB.messages.size, 1);
});

test("unsigned HTTP card callback accepted only for known card + owner", async () => {
  const env = makeEnv();
  mockFetch((url) => {
    if (url.includes("accessToken")) return { accessToken: "at-1", expireIn: 7200 };
    return {};
  });
  env.DB.cards.set("choiceknown", { card_instance_id: "choiceknown", text: "选" });
  const click = (outTrackId, userId) => worker.fetch(
    new Request("https://x/dingtalk/callback", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        outTrackId, userId,
        content: JSON.stringify({
          cardPrivateData: { params: { action: "confirm" } },
        }),
      }),
    }), env, ctx);
  // Known card, allowlisted user, content as JSON string: queued.
  let resp = await click("choiceknown", "staff-owner");
  assert.equal(resp.status, 200);
  assert.equal((await resp.json()).queued, true);
  // Unknown card id: rejected.
  resp = await click("choiceunknown", "staff-owner");
  assert.equal(resp.status, 401);
  // Known card but stranger: rejected.
  resp = await click("choiceknown", "staff-other");
  assert.equal(resp.status, 401);
});

test("choice card registers callback route and sends routeKey", async () => {
  const env = makeEnv();
  env.CARD_CALLBACK_URL = "https://example.test/dingtalk/callback";
  const calls = mockFetch((url) => {
    if (url.includes("accessToken")) return { accessToken: "at-1", expireIn: 7200 };
    return { result: {}, success: true };
  });
  const auth = { Authorization: "Bearer broker-token-test", "Content-Type": "application/json" };
  const resp = await worker.fetch(new Request("https://x/send", {
    method: "POST", headers: auth,
    body: JSON.stringify({
      text: "选一个",
      buttons: [{ text: "确认", action: "confirm" }],
    }),
  }), env, ctx);
  assert.equal(resp.status, 200);
  const register = calls.find((c) => String(c.url).includes("/card/callbacks/register"));
  assert.ok(register, "callback route registered");
  const regBody = JSON.parse(register.init.body);
  assert.equal(regBody.callbackRouteKey, "muse-choice-card");
  assert.equal(regBody.callbackUrl, "https://example.test/dingtalk/callback");
  const create = calls.find((c) => String(c.url).includes("createAndDeliver"));
  const createBody = JSON.parse(create.init.body);
  assert.equal(createBody.callbackType, "HTTP");
  assert.equal(createBody.callbackRouteKey, "muse-choice-card");
});

test("queue api requires bearer", async () => {
  const env = makeEnv();
  const resp = await worker.fetch(
    new Request("https://x/queue/claim", { method: "POST", body: "{}" }), env, ctx);
  assert.equal(resp.status, 401);
});

test("callback address-validation probes", async () => {
  const env = makeEnv();
  // GET probe (console checks the URL is reachable).
  let resp = await worker.fetch(
    new Request("https://x/dingtalk/callback"), env, ctx);
  assert.equal(resp.status, 200);
  assert.equal(await resp.text(), "success");

  // POST empty body probe, no signature.
  resp = await worker.fetch(new Request("https://x/dingtalk/callback", {
    method: "POST", body: "",
  }), env, ctx);
  assert.equal(resp.status, 200);
  assert.equal(await resp.text(), "success");

  // POST plaintext check_url, no msgId, no signature.
  for (const body of [{ EventType: "check_url" }, { eventType: "check_url" }]) {
    resp = await worker.fetch(new Request("https://x/dingtalk/callback", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }), env, ctx);
    assert.equal(resp.status, 200);
    assert.equal(await resp.text(), "success");
  }
  assert.equal(env.DB.messages.size, 0);

  // Real message without a valid signature is still rejected, even if it
  // also carries a check_url marker.
  resp = await worker.fetch(new Request("https://x/dingtalk/callback", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      EventType: "check_url", msgId: "m9", msgtype: "text",
      text: { content: "hi" }, senderStaffId: "staff-owner",
    }),
  }), env, ctx);
  assert.equal(resp.status, 401);
  assert.equal(env.DB.messages.size, 0);
});

test("media download converts D1 blob array back to bytes", async () => {
  const env = makeEnv();
  // D1 reads BLOB columns back as a plain number[], not an ArrayBuffer.
  env.DB.media.set("m-pic", {
    message_id: "m-pic", content_type: "image/jpeg", size: 4,
    data: [0xff, 0xd8, 0xff, 0xe0],
  });
  const resp = await worker.fetch(new Request("https://x/media/m-pic", {
    headers: { Authorization: `Bearer ${env.BROKER_TOKEN}` },
  }), env, ctx);
  assert.equal(resp.status, 200);
  assert.equal(resp.headers.get("Content-Type"), "image/jpeg");
  assert.deepEqual(
    [...new Uint8Array(await resp.arrayBuffer())],
    [0xff, 0xd8, 0xff, 0xe0]);
});
