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
    this.chunks = [];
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
            attempts: 0, claim_token: null,
            card_instance_id: cardId, media_ref: mediaRef,
            session_webhook: webhook, session_expires_at: expires,
          });
          return { meta: { changes: 1 } };
        }
        // --- retention cleanup (cleanupOldData); specific prefixes first ---
        if (sql.startsWith("DELETE FROM messages WHERE status IN ('replied','dead')")) {
          let n = 0;
          for (const [k, m] of [...db.messages]) {
            if (["replied", "dead"].includes(m.status) && (m.replied_at || m.created_at) < a[0]) { db.messages.delete(k); n++; }
          }
          return { meta: { changes: n } };
        }
        if (sql.startsWith("UPDATE messages SET session_webhook=NULL, session_expires_at=NULL WHERE session_webhook IS NOT NULL")) {
          let n = 0;
          for (const m of db.messages.values()) {
            if (m.session_webhook && m.session_expires_at < a[0]) { m.session_webhook = null; m.session_expires_at = null; n++; }
          }
          return { meta: { changes: n } };
        }
        const inflight = (id) => {
          const m = db.messages.get(id);
          return Boolean(m) && ["pending", "claimed", "replying"].includes(m.status);
        };
        // Faithful to the SQL: in-flight protection exists only when the
        // statement carries the NOT EXISTS clause (so dropping it in the
        // Worker is caught here, like the NULL-guard case).
        const guardsInFlight = (sql) => sql.includes("NOT EXISTS");
        if (sql.startsWith("DELETE FROM media WHERE created_at")) {
          const guard = guardsInFlight(sql);
          let n = 0;
          for (const [k, v] of [...db.media]) if (v.created_at < a[0] && !(guard && inflight(k))) { db.media.delete(k); n++; }
          return { meta: { changes: n } };
        }
        if (sql.startsWith("DELETE FROM media_chunks WHERE created_at")) {
          const guard = guardsInFlight(sql);
          const before = db.chunks.length;
          db.chunks = db.chunks.filter((c) => !(c.created_at < a[0] && !(guard && inflight(c.message_id))));
          return { meta: { changes: before - db.chunks.length } };
        }
        if (sql.startsWith("DELETE FROM cards WHERE created_at")) {
          let n = 0;
          for (const [k, v] of [...db.cards]) if (v.created_at < a[0]) { db.cards.delete(k); n++; }
          return { meta: { changes: n } };
        }
        if (sql.includes("status='dead'") && sql.includes("status='replying'")) {
          let n = 0;
          for (const m of db.messages.values()) {
            if (m.status === "replying" && m.claimed_at < a[0]) {
              m.status = "dead"; m.claim_token = null;
              m.error = "reply outcome unknown after lease expiry"; n++;
            }
          }
          return { meta: { changes: n } };
        }
        if (sql.includes("attempts = COALESCE") && sql.includes("claimed_at < ?")) {
          let n = 0;
          for (const m of db.messages.values()) {
            if (m.status === "claimed" && m.claimed_at < a[1]) {
              m.attempts = (m.attempts || 0) + 1;
              m.status = m.attempts >= a[0] ? "dead" : "pending";
              m.claimed_at = null; m.claim_token = null; n++;
            }
          }
          return { meta: { changes: n } };
        }
        if (sql.includes("attempts = COALESCE") && sql.includes("WHERE id=?")) {
          const m = db.messages.get(a[2]);
          if (m && m.status === "claimed") {
            m.attempts = (m.attempts || 0) + 1;
            m.status = m.attempts >= a[0] ? "dead" : "pending";
            if (m.status === "dead") m.error = "dead-lettered after max attempts";
            m.claimed_at = null; m.claim_token = null;
            return { meta: { changes: 1 } };
          }
          return { meta: { changes: 0 } };
        }
        if (sql.includes("RETURNING *")) {
          // claim {by_conversation}: a[0]=now a[1]=batch claim_token a[2]=grace a[4]=hard cap.
          // Same faithful three-valued NULL semantics as the default path below.
          const nullGuard = sql.includes("media_ref IS NULL");
          const ok = (m) => {
            if (m.status !== "pending") return false;
            if (m.media_ref == null) return nullGuard || m.created_at <= a[2];
            return !((m.media_ref.startsWith("download:") || m.media_ref.startsWith("tgfile:")) &&
              m.created_at > a[2]);
          };
          const oldest = [...db.messages.values()].filter(ok).sort((x, y) => x.created_at - y.created_at)[0];
          if (!oldest) return { meta: { changes: 0 } };
          const conv = oldest.conversation_id || "";
          const rows = [...db.messages.values()].filter((m) => ok(m) && (m.conversation_id || "") === conv)
            .sort((x, y) => x.created_at - y.created_at).slice(0, a[4]);
          for (const m of rows) { m.status = "claimed"; m.claimed_at = a[0]; m.claim_token = a[1]; }
          return { meta: { changes: rows.length }, results: rows };
        }
        if (sql.includes("SET status='claimed', claimed_at=? WHERE id=? AND status='replying'")) {
          const m = db.messages.get(a[1]);
          if (!m || m.status !== "replying") return { meta: { changes: 0 } };
          m.status = "claimed"; m.claimed_at = a[0]; return { meta: { changes: 1 } };   // progress reply
        }
        if (sql.includes("SET status='claimed'")) {
          const m = db.messages.get(a[2]);
          if (m && m.status === "pending") {
            m.status = "claimed"; m.claimed_at = a[0]; m.claim_token = a[1];
            return { meta: { changes: 1 } };
          }
          return { meta: { changes: 0 } };
        }
        if (sql.includes("SET status='replying'")) {
          const m = db.messages.get(a[0]);
          if (m && m.status === "claimed") {
            m.status = "replying"; return { meta: { changes: 1 } };
          }
          return { meta: { changes: 0 } };
        }
        if (sql.includes("SET status='claimed', error=")) {
          const m = db.messages.get(a[1]);
          if (m && m.status === "replying") {
            m.status = "claimed"; m.error = a[0];
            return { meta: { changes: 1 } };
          }
          return { meta: { changes: 0 } };
        }
        if (sql.includes("SET claimed_at=?")) {
          const m = db.messages.get(a[1]);
          if (m && m.status === "claimed") {
            m.claimed_at = a[0]; return { meta: { changes: 1 } };
          }
          return { meta: { changes: 0 } };
        }
        if (sql.includes("SET status='replied'")) {
          const m = db.messages.get(a[1] || a[0]);
          if (m) {
            m.status = "replied"; m.replied_at = a[0]; m.claim_token = null;
            if (sql.includes("error=NULL")) m.error = null;
          }
          return { meta: { changes: 1 } };
        }
        if (sql.startsWith("INSERT OR REPLACE INTO cards")) {
          db.cards.set(a[0], {
            card_instance_id: a[0], text: a[1], created_at: a[2],
            allowed_actions: a[3], recipient_staff_id: a[4], expires_at: a[5],
          });
          return { meta: { changes: 1 } };
        }
        if (sql.startsWith("UPDATE media_chunks SET size")) {
          // streamed download whose total was unknown up front: stamp every row
          for (const c of db.chunks) if (c.message_id === a[1]) c.size = a[0];
          return { meta: { changes: db.chunks.filter((c) => c.message_id === a[1]).length } };
        }
        if (sql.startsWith("DELETE FROM media_chunks")) {
          db.chunks = db.chunks.filter((c) => c.message_id !== a[0]);
          return { meta: { changes: 1 } };
        }
        if (sql.startsWith("INSERT INTO media_chunks")) {
          db.chunks.push({
            message_id: a[0], idx: a[1], content_type: a[2],
            size: a[3], data: a[4], created_at: a[5],
          });
          return { meta: { changes: 1 } };
        }
        if (sql.startsWith("INSERT OR REPLACE INTO media")) {
          db.media.set(a[0], { message_id: a[0], content_type: a[1], size: a[2], data: a[3] });
          return { meta: { changes: 1 } };
        }
        if (sql.includes("SET media_ref = ?, error = ?")) {
          const m = db.messages.get(a[2]);
          if (m) { m.media_ref = a[0]; m.error = a[1]; }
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
        if (sql.includes("COUNT(*)") && sql.includes("claimed_at < ?")) {
          return { n: [...db.messages.values()].filter(
            (m) => ["claimed", "replying"].includes(m.status) &&
              m.claimed_at < this.args[0]).length };
        }
        if (sql.includes("COUNT(*)") && sql.includes("COALESCE(conversation_id, '') = ?")) {
          // remaining rows of the thread just claimed (same claimable predicate)
          const nullGuard = sql.includes("media_ref IS NULL");
          return { n: [...db.messages.values()].filter((m) => {
            if (m.status !== "pending" || (m.conversation_id || "") !== this.args[1]) return false;
            if (m.media_ref == null) return nullGuard || m.created_at <= this.args[0];
            return !((m.media_ref.startsWith("download:") || m.media_ref.startsWith("tgfile:")) &&
              m.created_at > this.args[0]);
          }).length };
        }
        if (sql.includes("COUNT(*)")) {
          return { n: [...db.messages.values()].filter((m) => m.status === "pending").length };
        }
        return null;
      },
      async all() {
        if (sql.includes("FROM media_chunks")) {
          return {
            results: db.chunks
              .filter((c) => c.message_id === this.args[0])
              .sort((x, y) => x.idx - y.idx),
          };
        }
        if (sql.includes("GROUP BY status")) {
          const counts = {};
          for (const m of db.messages.values()) counts[m.status] = (counts[m.status] || 0) + 1;
          return { results: Object.entries(counts).map(([status, n]) => ({ status, n })) };
        }
        if (sql.includes("FROM messages WHERE claim_token=?")) {
          return { results: [...db.messages.values()].filter((m) => m.claim_token === this.args[0])
            .sort((x, y) => x.created_at - y.created_at) };
        }
        const cutoff = this.args.length > 1 ? this.args[0] : 0;
        const limit = this.args.length > 1 ? this.args[1] : (this.args[0] || 10);
        // Faithful SQL semantics: `NOT (media_ref LIKE ... AND fresh)`
        // is NULL (row filtered out) when media_ref IS NULL, unless the
        // query carries an explicit `media_ref IS NULL` guard. Do NOT
        // coerce null to "" here — that masked the 30s text-delay bug.
        const nullGuard = sql.includes("media_ref IS NULL");
        return {
          results: [...db.messages.values()]
            .filter((m) => m.status === "pending")
            .filter((m) => {
              if (m.media_ref == null) return nullGuard || m.created_at <= cutoff;
              return !(
                (m.media_ref.startsWith("download:") ||
                 m.media_ref.startsWith("tgfile:")) &&
                m.created_at > cutoff);
            })
            .sort((x, y) => x.created_at - y.created_at)
            .slice(0, limit),
        };
      },
    };
  }
}

function makeEnv(overrides = {}) {
  return {
    DINGTALK_CLIENT_ID: "ding-test",
    DINGTALK_CLIENT_SECRET: "secret-test",
    BROKER_TOKEN: "broker-token-test",
    ALLOWED_STAFF_IDS: "staff-owner",
    DB: new FakeD1(),
    ...overrides,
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
    body: JSON.stringify({ id: "m1", text: "老大好", claim_token: claimed.messages[0].claim_token }),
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

// --- Audit-fix regressions -------------------------------------------------

function seedRow(env, over = {}) {
  const row = {
    id: "seed1", msg_id: "seed1", channel: "dingtalk", type: "text",
    sender_staff_id: "staff-owner", conversation_id: "c1",
    conversation_type: "1", text: "hi", payload_json: "{}",
    status: "pending", created_at: Date.now(), claimed_at: null,
    replied_at: null, error: null, attempts: 0, claim_token: null,
    card_instance_id: null, media_ref: null, session_webhook: null,
    session_expires_at: null, ...over,
  };
  env.DB.messages.set(row.id, row);
  return row;
}
const authH = {
  Authorization: "Bearer broker-token-test", "Content-Type": "application/json",
};
const api = (env, path, body) => worker.fetch(
  new Request("https://x" + path, {
    method: "POST", headers: authH, body: JSON.stringify(body || {}),
  }), env, ctx);

test("release counts attempts and dead-letters at max", async () => {
  const env = makeEnv();
  mockFetch(() => ({ accessToken: "at-1", expireIn: 7200 }));
  seedRow(env, { status: "claimed", claimed_at: Date.now(), claim_token: "tok", attempts: 3 });
  let resp = await api(env, "/queue/release", { id: "seed1", claim_token: "tok" });
  let body = await resp.json();
  assert.equal(body.status, "pending");
  assert.equal(body.attempts, 4);
  // Claim again, release once more: attempts hits 5 -> dead, no more claims.
  body = await (await api(env, "/queue/claim", {})).json();
  resp = await api(env, "/queue/release",
    { id: "seed1", claim_token: body.messages[0].claim_token });
  body = await resp.json();
  assert.equal(body.status, "dead");
  assert.equal(body.attempts, 5);
  body = await (await api(env, "/queue/claim", {})).json();
  assert.equal(body.messages.length, 0);
});

test("stale claim reclaim rotates token; old token cannot reply", async () => {
  const env = makeEnv();
  const calls = mockFetch((url) =>
    url.includes("accessToken") ? { accessToken: "at-1", expireIn: 7200 } : {});
  seedRow(env);
  let body = await (await api(env, "/queue/claim", {})).json();
  const oldToken = body.messages[0].claim_token;
  assert.ok(oldToken);
  // Lease expires; next claim reclaims (attempts+1) with a fresh token.
  env.DB.messages.get("seed1").claimed_at = Date.now() - 11 * 60 * 1000;
  body = await (await api(env, "/queue/claim", {})).json();
  assert.equal(body.messages.length, 1);
  assert.equal(body.messages[0].attempts, 1);
  assert.notEqual(body.messages[0].claim_token, oldToken);
  // Stale agent wakes up and tries to reply: rejected, nothing sent.
  let resp = await api(env, "/reply", { id: "seed1", text: "stale", claim_token: oldToken });
  assert.equal(resp.status, 409);
  assert.ok(!calls.some((c) => String(c.url).includes("batchSend")));
  // Extend renews lease for the current owner.
  resp = await api(env, "/queue/extend",
    { id: "seed1", claim_token: body.messages[0].claim_token });
  assert.equal(resp.status, 200);
  resp = await api(env, "/reply",
    { id: "seed1", text: "fresh", claim_token: body.messages[0].claim_token });
  assert.equal(resp.status, 200);
  assert.equal(env.DB.messages.get("seed1").status, "replied");
});

test("health reports counts, stale claimed, dead, version", async () => {
  const env = makeEnv();
  seedRow(env, { id: "a" });
  seedRow(env, { id: "b", status: "claimed", claimed_at: Date.now() - 11 * 60 * 1000 });
  seedRow(env, { id: "c", status: "dead", attempts: 5 });
  const resp = await worker.fetch(new Request("https://x/health"), env, ctx);
  const body = await resp.json();
  assert.equal(body.pending, 1);
  assert.equal(body.counts.claimed, 1);
  assert.equal(body.stale_claimed, 1);
  assert.equal(body.dead, 1);
  assert.ok(body.version);
});

test("reply-file marks replied; mark_replied=false leaves claimed", async () => {
  const env = makeEnv();
  mockFetch((url) => {
    if (url.includes("accessToken")) return { accessToken: "at-1", expireIn: 7200 };
    if (url.includes("media/upload")) return { media_id: "mid1" };
    return {};
  });
  seedRow(env, { status: "claimed", claimed_at: Date.now(), claim_token: "tok" });
  const file = {
    id: "seed1", filename: "a.txt", claim_token: "tok",
    content_base64: Buffer.from("hello").toString("base64"),
  };
  let resp = await api(env, "/reply-file", { ...file, mark_replied: false });
  assert.equal(resp.status, 200);
  assert.equal(env.DB.messages.get("seed1").status, "claimed");
  resp = await api(env, "/reply-file", file);
  assert.equal(resp.status, 200);
  assert.equal(env.DB.messages.get("seed1").status, "replied");
  resp = await api(env, "/reply-file", file);
  assert.equal(resp.status, 409);
});

test("claim returns fresh NULL media_ref text immediately (no 30s wait)", async () => {
  const env = makeEnv();
  // Plain text / card clicks have media_ref NULL and created_at = now.
  // Regression: SQL three-valued logic held these for MEDIA_WAIT_MS.
  seedRow(env, { type: "text", media_ref: null });
  const body = await (await api(env, "/queue/claim", {})).json();
  assert.equal(body.messages.length, 1);
  assert.equal(body.messages[0].media_ref, null);
});

test("claim waits for in-flight media, then claims with marker", async () => {
  const env = makeEnv();
  seedRow(env, { type: "picture", media_ref: "download:code1" });
  let body = await (await api(env, "/queue/claim", {})).json();
  assert.equal(body.messages.length, 0);
  env.DB.messages.get("seed1").created_at = Date.now() - 31 * 1000;
  body = await (await api(env, "/queue/claim", {})).json();
  assert.equal(body.messages.length, 1);
  assert.equal(body.messages[0].media_ref, "download:code1");
});

test("media download failure marks media_failed on the row", async () => {
  const env = makeEnv();
  mockFetch((url) => {
    if (url.includes("accessToken")) return { accessToken: "at-1", expireIn: 7200 };
    if (url.includes("messageFiles/download")) return { code: "bad", message: "expired" };
    return {};
  });
  const headers = await signHeaders(env);
  const resp = await worker.fetch(new Request("https://x/dingtalk/callback", {
    method: "POST", headers,
    body: JSON.stringify({
      msgId: "pic1", msgtype: "picture", content: { downloadCode: "code1" },
      senderStaffId: "staff-owner", conversationId: "c1", conversationType: "1",
    }),
  }), env, ctx);
  assert.equal((await resp.json()).queued, true);
  await Promise.all(ctx.pending || []);
  const row = env.DB.messages.get("pic1");
  assert.ok(row.media_ref.startsWith("media_failed:"), row.media_ref);
  assert.ok(row.error.includes("media download failed"));
  // Failed marker is resolved state: claim does not wait for it.
  const body = await (await api(env, "/queue/claim", {})).json();
  assert.equal(body.messages.length, 1);
});

test("sendText chunk failure falls back with remainder only", async () => {
  const env = makeEnv();
  let webhookCalls = 0;
  const openApiTexts = [];
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    if (u.includes("oapi.dingtalk.com/robot/send")) {
      webhookCalls++;
      const data = webhookCalls === 1 ? { errcode: 0 } : { errcode: 310000 };
      return new Response(JSON.stringify(data),
        { headers: { "Content-Type": "application/json" } });
    }
    if (u.includes("accessToken")) {
      return new Response(JSON.stringify({ accessToken: "at-1", expireIn: 7200 }),
        { headers: { "Content-Type": "application/json" } });
    }
    if (u.includes("batchSend")) {
      openApiTexts.push(JSON.parse(JSON.parse(init.body).msgParam).content);
      return new Response(JSON.stringify({ processQueryKey: "k" }),
        { headers: { "Content-Type": "application/json" } });
    }
    return new Response(JSON.stringify({}),
      { headers: { "Content-Type": "application/json" } });
  };
  seedRow(env, {
    status: "claimed", claimed_at: Date.now(), claim_token: "tok",
    session_webhook: "https://oapi.dingtalk.com/robot/send?access_token=x",
    session_expires_at: Date.now() + 3600_000,
  });
  const text = "a".repeat(1800) + "b".repeat(1800) + "c".repeat(400);
  const resp = await api(env, "/reply", { id: "seed1", text, claim_token: "tok" });
  assert.equal(resp.status, 200);
  assert.equal(webhookCalls, 2);
  // Only chunks 2-3 via OpenAPI; chunk 1 already delivered by webhook.
  assert.deepEqual(openApiTexts, ["b".repeat(1800), "c".repeat(400)]);
});

test("choiceCardData: buttons always show full text, never bare numbers", () => {
  const data = choiceCardData("选一个方案", [
    { text: "把 CI 加到 PR 分支试跑并迭代到跑通", action: "ci" },
    { text: "先不用 CI 照修正版手动跑测试", action: "manual" },
    { text: "两个都不要先放着以后再说", action: "later" },
  ]);
  const btns = JSON.parse(data.btns);
  assert.deepEqual(btns.map((b) => b.text), [
    "把 CI 加到 PR 分支试跑并迭代到跑通",
    "先不用 CI 照修正版手动跑测试",
    "两个都不要先放着以后再说",
  ]);
  assert.equal(btns[0].event.params.params.action, "ci");
  // Short confirm/cancel stays as-is.
  const short = choiceCardData("确认吗", [
    { text: "确认", action: "confirm" }, { text: "取消", action: "cancel" },
  ]);
  assert.deepEqual(JSON.parse(short.btns).map((b) => b.text), ["确认", "取消"]);
});

test("choiceCardData: single newlines become Markdown paragraph breaks", () => {
  // Template content is Markdown: a lone "\n" renders as a space, so
  // option lines ran together until each line got a blank line after it.
  const data = choiceCardData(
    "部署完选一个：\n• 已部署，帮我验证\n• 晚点再部署", []);
  assert.equal(data.content,
    "部署完选一个：\n\n• 已部署，帮我验证\n\n• 晚点再部署");
  // Existing blank lines collapse to one; code fences/tables stay tight.
  assert.equal(choiceCardData("a\n\n\nb", []).content, "a\n\nb");
  assert.equal(choiceCardData("前\n```\nx\n\ny\n```\n后", []).content,
    "前\n\n```\nx\n\ny\n```\n\n后");
  assert.equal(choiceCardData("|a|\n|-|\n|1|\n尾", []).content,
    "|a|\n|-|\n|1|\n\n尾");
});

test("media: no host allowlist, http upgraded, private hosts rejected", async () => {
  // downloadUrl comes from DingTalk's API for an allowlisted sender; its
  // OSS/CDN host must not need allowlisting. DingTalk returns richText
  // images as plain http://wukong-file-… URLs: upgrade to https instead
  // of rejecting. Private/reserved hosts still fail closed, http or not.
  for (const [id, downloadUrl, ok] of [
    ["oss1", "https://wukong-file-im.example-oss.aliyuncs.com/pic.jpg", true],
    ["priv1", "https://192.168.1.1/pic.jpg", false],
    ["plain1", "http://wukong-file-im.example-oss.aliyuncs.com/pic.jpg", true],
    ["privhttp1", "http://192.168.1.1/pic.jpg", false],
  ]) {
    const env = makeEnv();
    const fetched = [];
    globalThis.fetch = async (url) => {
      const u = String(url);
      if (u.includes("pic.jpg")) fetched.push(u);
      if (u.includes("accessToken")) {
        return new Response(JSON.stringify({ accessToken: "at-1", expireIn: 7200 }),
          { headers: { "Content-Type": "application/json" } });
      }
      if (u.includes("messageFiles/download")) {
        return new Response(JSON.stringify({ downloadUrl }),
          { headers: { "Content-Type": "application/json" } });
      }
      if (u.includes("pic.jpg")) {
        return new Response(new Uint8Array([1, 2, 3]),
          { headers: { "Content-Type": "image/jpeg" } });
      }
      return new Response(JSON.stringify({}),
        { headers: { "Content-Type": "application/json" } });
    };
    const headers = await signHeaders(env);
    const resp = await worker.fetch(new Request("https://x/dingtalk/callback", {
      method: "POST", headers,
      body: JSON.stringify({
        msgId: id, msgtype: "picture", content: { downloadCode: "code1" },
        senderStaffId: "staff-owner", conversationId: "c1", conversationType: "1",
      }),
    }), env, ctx);
    assert.equal((await resp.json()).queued, true);
    await Promise.all(ctx.pending || []);
    const ref = env.DB.messages.get(id).media_ref;
    if (ok) {
      assert.ok(!ref.startsWith("media_failed:"), ref);
      // The actual fetch must go over https even when DingTalk minted http.
      assert.ok(fetched.length > 0 && fetched.every((u) => u.startsWith("https://")), fetched);
    } else assert.ok(ref.startsWith("media_failed:"), ref);
  }
});

test("large picture (>1.5MB) chunked in D1 and reassembled", async () => {
  const env = makeEnv();
  const size = 1_600_000;
  const bytes = new Uint8Array(size);
  for (let i = 0; i < size; i++) bytes[i] = i % 251;
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes("accessToken")) {
      return new Response(JSON.stringify({ accessToken: "at-1", expireIn: 7200 }),
        { headers: { "Content-Type": "application/json" } });
    }
    if (u.includes("messageFiles/download")) {
      return new Response(JSON.stringify(
        { downloadUrl: "https://api.dingtalk.com/media/big.jpg" }),
        { headers: { "Content-Type": "application/json" } });
    }
    if (u.includes("/media/big.jpg")) {
      return new Response(bytes, { headers: { "Content-Type": "image/jpeg" } });
    }
    return new Response(JSON.stringify({}),
      { headers: { "Content-Type": "application/json" } });
  };
  const headers = await signHeaders(env);
  const resp = await worker.fetch(new Request("https://x/dingtalk/callback", {
    method: "POST", headers,
    body: JSON.stringify({
      msgId: "big1", msgtype: "picture", content: { downloadCode: "code1" },
      senderStaffId: "staff-owner", conversationId: "c1", conversationType: "1",
    }),
  }), env, ctx);
  assert.equal((await resp.json()).queued, true);
  await Promise.all(ctx.pending || []);
  const row = env.DB.messages.get("big1");
  assert.ok(row.media_ref.startsWith("d1chunks:big1:1600000:"), row.media_ref);
  assert.ok(env.DB.chunks.length >= 2);
  const got = await worker.fetch(new Request("https://x/media/big1", {
    headers: { Authorization: `Bearer ${env.BROKER_TOKEN}` },
  }), env, ctx);
  assert.equal(got.status, 200);
  const back = new Uint8Array(await got.arrayBuffer());
  assert.equal(back.length, size);
  assert.equal(back[0], 0);
  assert.equal(back[size - 1], (size - 1) % 251);
});

test("send rejects staff outside allowlist; signature window 5min", async () => {
  const env = makeEnv();
  mockFetch(() => ({ accessToken: "at-1", expireIn: 7200 }));
  const resp = await api(env, "/send", { text: "hi", staff_id: "staff-other" });
  assert.equal(resp.status, 403);
  const old = await signHeaders(env, String(Date.now() - 10 * 60 * 1000));
  assert.equal(await verifyRobotSignature(env, old.timestamp, old.sign), false);
});

// --- dispatcher support: thread-affine claim, progress replies ---------------

test("claim {by_conversation:true} takes the whole oldest thread, one batch per arrival", async () => {
  const env = makeEnv();
  mockFetch(() => ({ processQueryKey: "k" }));
  // Interleaved arrivals from three conversations: A B A C A
  let t = Date.now() - 60_000;
  for (const [id, conv] of [["a1", "A"], ["b1", "B"], ["a2", "A"], ["c1", "C"], ["a3", "A"]]) {
    seedRow(env, { id, msg_id: id, conversation_id: conv, created_at: t++ });
  }
  let body = await (await api(env, "/queue/claim", { limit: 10, by_conversation: true })).json();
  assert.equal(body.by_conversation, true);
  assert.deepEqual(body.messages.map((m) => m.id), ["a1", "a2", "a3"], "thread A whole, oldest first");
  assert.equal(body.remaining, 0);
  assert.equal(new Set(body.messages.map((m) => m.claim_token)).size, 1, "one batch token for the claim");
  assert.ok(body.messages[0].claim_token, "token issued");
  body = await (await api(env, "/queue/claim", { limit: 10, by_conversation: true })).json();
  assert.deepEqual(body.messages.map((m) => m.id), ["b1"]);
  body = await (await api(env, "/queue/claim", { limit: 10, by_conversation: true })).json();
  assert.deepEqual(body.messages.map((m) => m.id), ["c1"]);
  body = await (await api(env, "/queue/claim", { limit: 10, by_conversation: true })).json();
  assert.deepEqual(body.messages, []);
  // A supplement/veto arriving AFTER the batch is a new pending row: the next
  // wake claims exactly it, the running task's batch does not swallow it.
  seedRow(env, { id: "a4", msg_id: "a4", conversation_id: "A", created_at: t++ });
  body = await (await api(env, "/queue/claim", { limit: 10, by_conversation: true })).json();
  assert.deepEqual(body.messages.map((m) => m.id), ["a4"]);
  // limit never splits a thread: 3 pending with limit 2 => all 3 in one batch
  for (const [id, conv] of [["x1", "X"], ["x2", "X"], ["x3", "X"]]) {
    seedRow(env, { id, msg_id: id, conversation_id: conv, created_at: t++ });
  }
  body = await (await api(env, "/queue/claim", { limit: 2, by_conversation: true })).json();
  assert.deepEqual(body.messages.map((m) => m.id), ["x1", "x2", "x3"], "whole thread despite limit");
  assert.equal(body.remaining, 0);
  // A fresh in-flight download in the oldest conversation is skipped exactly
  // like the default path (and a fresh plain-text row is NOT held back).
  seedRow(env, { id: "y0", msg_id: "y0", conversation_id: "Y", created_at: Date.now(), media_ref: "download:dc" });
  seedRow(env, { id: "y1", msg_id: "y1", conversation_id: "Y", created_at: Date.now(), media_ref: null });
  body = await (await api(env, "/queue/claim", { limit: 10, by_conversation: true })).json();
  assert.deepEqual(body.messages.map((m) => m.id), ["y1"], "fresh NULL media_ref text claimed at once, download held");
  assert.equal(body.remaining, 0, "the held download is not counted as remaining");
  // default path unchanged
  body = await (await api(env, "/queue/claim", {})).json();
  assert.deepEqual(body.messages, []);
});

test("claim {by_conversation:true}: fresh NULL media_ref text is not held for MEDIA_WAIT_MS", async () => {
  // Regression for the SQL three-valued-logic bug fixed on the default path in
  // 5160f90: NOT (NULL LIKE ... AND fresh) is NULL, so without the explicit
  // IS NULL guard a plain text message was unclaimable for 30s on this path too.
  const env = makeEnv();
  mockFetch(() => ({ processQueryKey: "k" }));
  seedRow(env, { id: "fresh-text", msg_id: "fresh-text", conversation_id: "c1",
    created_at: Date.now() - 5_000, media_ref: null });
  const body = await (await api(env, "/queue/claim", { limit: 10, by_conversation: true })).json();
  assert.deepEqual(body.messages.map((m) => m.id), ["fresh-text"]);
});

test("reply {progress:true} acks without finishing: claimed + token kept, lease restarted, no 👌", async () => {
  const env = makeEnv();
  const calls = mockFetch((url) =>
    url.includes("accessToken") ? { accessToken: "at-1", expireIn: 7200 } : { processQueryKey: "k" });
  seedRow(env, { status: "claimed", claimed_at: Date.now() - 5 * 60 * 1000, claim_token: "tok" });
  let resp = await api(env, "/reply", { id: "seed1", text: "收到，开始处理", progress: true, claim_token: "tok" });
  assert.equal(resp.status, 200);
  assert.equal((await resp.json()).progress, true);
  await Promise.all(ctx.pending || []);
  const row = env.DB.messages.get("seed1");
  assert.equal(row.status, "claimed", "not finalised");
  assert.equal(row.claim_token, "tok", "token kept for the final reply");
  assert.ok(row.claimed_at > Date.now() - 60_000, "lease restarted");
  assert.ok(calls.some((c) => String(c.url).includes("oToMessages/batchSend")), "text went out");
  assert.ok(!calls.some((c) => String(c.url).includes("/robot/emotion/")), "thinking emoji stays, no done yet");
  // progress with buttons is a request-shape error and leaves the row untouched
  resp = await api(env, "/reply", { id: "seed1", text: "x", progress: true, claim_token: "tok",
    buttons: [{ text: "ok", action: "ok" }] });
  assert.equal(resp.status, 400);
  assert.equal(env.DB.messages.get("seed1").status, "claimed");
  // the final reply with the same token closes it
  resp = await api(env, "/reply", { id: "seed1", text: "done", claim_token: "tok" });
  assert.equal(resp.status, 200);
  assert.equal(env.DB.messages.get("seed1").status, "replied");
});

test("reply-file: raw binary body + query params (hand-built multipart); legacy JSON kept", async () => {
  const env = makeEnv();
  const calls = mockFetch((url) => {
    const u = String(url);
    if (u.includes("accessToken")) return { accessToken: "at-1", expireIn: 7200 };
    if (u.includes("/media/upload")) return { media_id: "med-1" };
    return { processQueryKey: "k" };
  });
  seedRow(env, { status: "claimed", claimed_at: Date.now(), claim_token: "tok" });
  const bytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);
  // The claim token travels in a header (X-Claim-Token); the query form is the
  // deprecated fallback.
  const post = (query, body, token) => worker.fetch(new Request("https://x/reply-file?" + query, {
    method: "POST", body,
    headers: { Authorization: "Bearer broker-token-test", "Content-Type": "application/octet-stream",
      ...(token ? { "X-Claim-Token": token } : {}) },
  }), env, ctx);
  // mark_replied=0 (poller --then-text): file goes out, row stays claimed for the text reply
  let resp = await post(new URLSearchParams({ id: "seed1", filename: "照片.pdf", mark_replied: "0" }), bytes, "tok");
  assert.ok(!String(calls[0].url).includes("tok="), "token not in any URL the Worker fetches");
  assert.equal(resp.status, 200);
  assert.equal((await resp.json()).channel, "openapi_file");
  const upload = calls.find((c) => String(c.url).includes("/media/upload"));
  assert.match(upload.init.headers["Content-Type"], /^multipart\/form-data; boundary=/);
  const wire = new TextDecoder().decode(new Uint8Array(upload.init.body));
  assert.ok(wire.includes('name="media"; filename="照片.pdf"'));
  assert.ok(wire.includes("filename*=UTF-8''" + encodeURIComponent("照片.pdf")));
  assert.ok(calls.some((c) => String(c.url).includes("oToMessages/batchSend") && c.init.body.includes("sampleFile")));
  assert.equal(env.DB.messages.get("seed1").status, "claimed");
  // default: a file reply is a reply
  resp = await post(new URLSearchParams({ id: "seed1", filename: "b.pdf" }), bytes, "tok");
  assert.equal(resp.status, 200);
  assert.equal(env.DB.messages.get("seed1").status, "replied");
  assert.equal(env.DB.messages.get("seed1").claim_token, null);
  // stale token (header) is rejected on the binary path too; missing token as well
  seedRow(env, { id: "s2", msg_id: "s2", status: "claimed", claimed_at: Date.now(), claim_token: "new" });
  resp = await post(new URLSearchParams({ id: "s2", filename: "b.pdf" }), bytes, "old");
  assert.equal(resp.status, 409);
  resp = await post(new URLSearchParams({ id: "s2", filename: "b.pdf" }), bytes);
  assert.equal(resp.status, 409);
  // deprecated query form still accepted for older pollers
  resp = await post(new URLSearchParams({ id: "s2", filename: "b.pdf", claim_token: "new" }), bytes);
  assert.equal(resp.status, 200);
  assert.equal(env.DB.messages.get("s2").status, "replied");
  seedRow(env, { id: "s3", msg_id: "s3", status: "claimed", claimed_at: Date.now(), claim_token: "new" });
  env.DB.messages.get("s2").status = "claimed"; env.DB.messages.get("s2").claim_token = "new";
  // legacy JSON form still works (same path, same cap)
  resp = await api(env, "/reply-file", { id: "s2", filename: "c.pdf", claim_token: "new",
    content_base64: Buffer.from(bytes).toString("base64") });
  assert.equal(resp.status, 200);
  assert.equal(env.DB.messages.get("s2").status, "replied");
  assert.equal(env.DB.messages.get("s3").status, "claimed", "untouched");
});

test("reply-file cap: REPLY_FILE_MAX_BYTES applies to both forms (413)", async () => {
  const env = makeEnv({ REPLY_FILE_MAX_BYTES: "1000" });
  mockFetch((url) => String(url).includes("accessToken") ? { accessToken: "at-1", expireIn: 7200 } : {});
  seedRow(env, { status: "claimed", claimed_at: Date.now(), claim_token: "tok" });
  let resp = await worker.fetch(new Request("https://x/reply-file?id=seed1&filename=a.pdf&claim_token=tok", {
    method: "POST", body: new Uint8Array(1001),
    headers: { Authorization: "Bearer broker-token-test", "Content-Type": "application/octet-stream" },
  }), env, ctx);
  assert.equal(resp.status, 413);
  assert.equal((await resp.json()).limit, 1000);
  resp = await api(env, "/reply-file", { id: "seed1", filename: "a.pdf", claim_token: "tok",
    content_base64: Buffer.alloc(1001).toString("base64") });
  assert.equal(resp.status, 413);
  assert.equal(env.DB.messages.get("seed1").status, "claimed", "nothing sent, nothing marked");
});

test("inbound media streams into pieces; a download killed mid-way is never served truncated", async () => {
  const env = makeEnv();
  // 2.5MB delivered in 64KB reads; record how many pieces exist mid-stream.
  let midStreamPieces = null;
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes("accessToken")) return new Response(JSON.stringify({ accessToken: "at-1", expireIn: 7200 }), { headers: { "Content-Type": "application/json" } });
    if (u.includes("messageFiles/download")) return new Response(JSON.stringify({ downloadUrl: "https://api.dingtalk.com/media/big.jpg" }), { headers: { "Content-Type": "application/json" } });
    if (u.includes("/media/big.jpg")) {
      const size = 2_500_000;
      let sent = 0;
      const stream = new ReadableStream({
        pull(controller) {
          if (sent >= size) { controller.close(); return; }
          const n = Math.min(64 * 1024, size - sent);
          controller.enqueue(new Uint8Array(n));
          sent += n;
          if (sent >= 1_000_000 && midStreamPieces === null) midStreamPieces = env.DB.chunks.length;
        },
      });
      return new Response(stream, { headers: { "Content-Type": "image/jpeg" } }); // no content-length
    }
    return new Response(JSON.stringify({}), { headers: { "Content-Type": "application/json" } });
  };
  const headers = await signHeaders(env);
  await worker.fetch(new Request("https://x/dingtalk/callback", { method: "POST", headers,
    body: JSON.stringify({ msgId: "big1", msgtype: "picture", content: { downloadCode: "code1" },
      senderStaffId: "staff-owner", conversationId: "c1", conversationType: "1" }) }), env, ctx);
  await Promise.all(ctx.pending || []);
  const row = env.DB.messages.get("big1");
  assert.ok(row.media_ref.startsWith("d1chunks:big1:2500000:"), row.media_ref);
  assert.ok(midStreamPieces >= 1, "pieces are written while the download is still running, not buffered whole");
  assert.ok(env.DB.chunks.every((c) => c.size === 2_500_000), "total stamped on every row afterwards");
  let resp = await worker.fetch(new Request("https://x/media/big1", { headers: { Authorization: `Bearer ${env.BROKER_TOKEN}` } }), env, ctx);
  assert.equal((await resp.arrayBuffer()).byteLength, 2_500_000);
  // Killed mid-way: some pieces, total never stamped, media_ref still the code.
  env.DB.chunks.push({ message_id: "half1", idx: 0, content_type: "image/jpeg", size: 0, data: new Uint8Array(900_000), created_at: Date.now() });
  seedRow(env, { id: "half1", msg_id: "half1", media_ref: "download:code2", created_at: Date.now() - 60_000 });
  resp = await worker.fetch(new Request("https://x/media/half1", { headers: { Authorization: `Bearer ${env.BROKER_TOKEN}` } }), env, ctx);
  assert.equal(resp.status, 502, "not a truncated 200");
  assert.equal((await resp.json()).error, "media chunks incomplete");
});

test("inbound media cap: MEDIA_MAX_BYTES lower than the constant => oversize marker, nothing stored", async () => {
  const env = makeEnv({ MEDIA_MAX_BYTES: "1000000" });
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes("accessToken")) return new Response(JSON.stringify({ accessToken: "at-1", expireIn: 7200 }), { headers: { "Content-Type": "application/json" } });
    if (u.includes("messageFiles/download")) return new Response(JSON.stringify({ downloadUrl: "https://api.dingtalk.com/media/big.jpg" }), { headers: { "Content-Type": "application/json" } });
    if (u.includes("/media/big.jpg")) return new Response(new Uint8Array(1_100_000), { headers: { "Content-Type": "image/jpeg" } });
    return new Response(JSON.stringify({}), { headers: { "Content-Type": "application/json" } });
  };
  const headers = await signHeaders(env);
  await worker.fetch(new Request("https://x/dingtalk/callback", { method: "POST", headers,
    body: JSON.stringify({ msgId: "big2", msgtype: "picture", content: { downloadCode: "code3" },
      senderStaffId: "staff-owner", conversationId: "c1", conversationType: "1" }) }), env, ctx);
  await Promise.all(ctx.pending || []);
  assert.match(env.DB.messages.get("big2").media_ref, /^oversize:code3:/);
  assert.equal(env.DB.chunks.length, 0, "pieces written before the cap hit are removed");
  assert.equal(env.DB.media.size, 0);
});

test("streamed media: a truncated or failed download leaves no orphan pieces and is marked failed", async () => {
  const post = async (env, msgId) => {
    const headers = await signHeaders(env);
    await worker.fetch(new Request("https://x/dingtalk/callback", { method: "POST", headers,
      body: JSON.stringify({ msgId, msgtype: "picture", content: { downloadCode: "dc" },
        senderStaffId: "staff-owner", conversationId: "c1", conversationType: "1" }) }), env, ctx);
    await Promise.all(ctx.pending || []);
  };
  const stub = (download) => async (url) => {
    const u = String(url);
    if (u.includes("accessToken")) return new Response(JSON.stringify({ accessToken: "at-1", expireIn: 7200 }), { headers: { "Content-Type": "application/json" } });
    if (u.includes("messageFiles/download")) return new Response(JSON.stringify({ downloadUrl: "https://api.dingtalk.com/media/x.jpg" }), { headers: { "Content-Type": "application/json" } });
    return download();
  };
  // 1) content-length promises 2MB, the stream ends after 1.2MB (truncated)
  let env = makeEnv();
  globalThis.fetch = stub(async () => {
    let sent = 0;
    const stream = new ReadableStream({ pull(c) {
      if (sent >= 1_200_000) { c.close(); return; }
      c.enqueue(new Uint8Array(64 * 1024)); sent += 64 * 1024;
    } });
    return new Response(stream, { headers: { "Content-Type": "image/jpeg", "Content-Length": "2000000" } });
  });
  await post(env, "trunc1");
  assert.match(env.DB.messages.get("trunc1").media_ref, /^media_failed:.*truncated/);
  // (the stream reader prefetches, so the received count is 1.2MB-ish; what
  // matters is that it is below the declared size and the download failed)
  const m = /received (\d+)/.exec(env.DB.messages.get("trunc1").error);
  assert.ok(m && Number(m[1]) < 2_000_000, env.DB.messages.get("trunc1").error);
  assert.equal(env.DB.chunks.length, 0, "pieces written before the mismatch are removed");
  // 2) the stream errors mid-way after a full piece was written
  env = makeEnv();
  globalThis.fetch = stub(async () => {
    let sent = 0;
    const stream = new ReadableStream({ pull(c) {
      if (sent >= 1_000_000) { c.error(new Error("connection reset")); return; }
      c.enqueue(new Uint8Array(64 * 1024)); sent += 64 * 1024;
    } });
    return new Response(stream, { headers: { "Content-Type": "image/jpeg" } });
  });
  await post(env, "fail1");
  assert.match(env.DB.messages.get("fail1").media_ref, /^media_failed:/);
  assert.equal(env.DB.chunks.length, 0, "no orphan piece rows after a failure");
  assert.equal(env.DB.media.size, 0);
});

test("schema mismatch (missing column) is reported with the migrations to run, not as a chat-platform fault", async () => {
  const env = makeEnv();
  const real = env.DB.prepare.bind(env.DB);
  env.DB.prepare = (sql) => {
    if (/FROM messages|INTO messages/.test(sql)) throw new Error("D1_ERROR: no such table: messages: SQLITE_ERROR");
    return real(sql);
  };
  // /health would otherwise report a quiet all-zero count
  let resp = await worker.fetch(new Request("https://x/health"), env, ctx);
  assert.equal(resp.status, 500);
  let body = await resp.json();
  assert.equal(body.error, "schema mismatch");
  assert.match(body.detail, /missing "messages".*migrations\//);
  resp = await api(env, "/queue/claim", {});
  assert.equal(resp.status, 502);
  assert.match((await resp.json()).detail, /migrations\/ .*schema\.sql/);
  // a column only the queue API references is reported there, by name
  const env2 = makeEnv();
  const real2 = env2.DB.prepare.bind(env2.DB);
  env2.DB.prepare = (sql) => {
    if (/claim_token/.test(sql)) throw new Error("D1_ERROR: no such column: claim_token: SQLITE_ERROR");
    return real2(sql);
  };
  resp = await api(env2, "/queue/claim", {});
  assert.equal(resp.status, 502);
  assert.match((await resp.json()).detail, /missing "claim_token".*002-attempts-claim-token/);
  assert.equal((await worker.fetch(new Request("https://x/health"), env2, ctx)).status, 200, "health queries do not reference the column");
});

// --- retention: daily cron / POST /queue/cleanup --------------------------------

test("retention cleanup deletes only terminal rows past 7 days; in-flight rows and their media survive", async () => {
  const env = makeEnv();
  const now = Date.now();
  const old = now - 8 * 86400000;
  const fresh = now - 6 * 86400000;
  seedRow(env, { id: "old-replied", status: "replied", replied_at: old, created_at: old });
  seedRow(env, { id: "old-dead", status: "dead", created_at: old });
  seedRow(env, { id: "old-pending", status: "pending", created_at: old });            // stuck, must survive
  seedRow(env, { id: "old-claimed", status: "claimed", claimed_at: old, created_at: old });
  seedRow(env, { id: "old-replying", status: "replying", claimed_at: old, created_at: old });
  seedRow(env, { id: "fresh-replied", status: "replied", replied_at: fresh, created_at: old }); // replied recently: keep
  env.DB.media.set("old-replied", { message_id: "old-replied", created_at: old });
  env.DB.media.set("old-pending", { message_id: "old-pending", created_at: old });   // protected (in flight)
  env.DB.media.set("orphan", { message_id: "gone", created_at: old });               // message already deleted
  env.DB.media.set("fresh", { message_id: "fresh-replied", created_at: fresh });
  env.DB.chunks.push({ message_id: "old-replied", idx: 0, created_at: old },
                     { message_id: "old-claimed", idx: 0, created_at: old },
                     { message_id: "fresh", idx: 0, created_at: fresh });
  env.DB.cards.set("card-old", { card_instance_id: "card-old", created_at: old });
  env.DB.cards.set("card-new", { card_instance_id: "card-new", created_at: fresh });
  seedRow(env, { id: "hook-old", session_webhook: "https://oapi.dingtalk.com/robot/send?access_token=x",
    session_expires_at: now - 1000, created_at: fresh });
  seedRow(env, { id: "hook-live", session_webhook: "https://oapi.dingtalk.com/robot/send?access_token=y",
    session_expires_at: now + 3600_000, created_at: fresh });

  // manual run reports what it removed
  let resp = await api(env, "/queue/cleanup", {});
  assert.equal(resp.status, 200);
  let body = await resp.json();
  assert.equal(body.retention_days, 7);
  assert.deepEqual(body.deleted, { messages: 2, media: 2, media_chunks: 1, cards: 1 });
  assert.equal(body.webhooks_cleared, 1);
  assert.deepEqual([...env.DB.messages.keys()].sort(),
    ["fresh-replied", "hook-live", "hook-old", "old-claimed", "old-pending", "old-replying"]);
  assert.deepEqual([...env.DB.media.keys()].sort(), ["fresh", "old-pending"]);
  assert.deepEqual(env.DB.chunks.map((c) => c.message_id).sort(), ["fresh", "old-claimed"]);
  assert.deepEqual([...env.DB.cards.keys()], ["card-new"]);
  assert.equal(env.DB.messages.get("hook-old").session_webhook, null);
  assert.ok(env.DB.messages.get("hook-live").session_webhook, "live webhook kept");
  // the cron handler runs the same job and is idempotent
  const waits = [];
  await worker.scheduled({}, env, { waitUntil: (p) => waits.push(p) });
  await Promise.all(waits);
  resp = await api(env, "/queue/cleanup", {});
  body = await resp.json();
  assert.deepEqual(body.deleted, { messages: 0, media: 0, media_chunks: 0, cards: 0 });
  assert.equal(body.webhooks_cleared, 0);
});

test("richText multi-attachment: all queued, redirect followed, unknown type labelled", async () => {
  // Same-class audit after the media host allowlist removal: richText
  // used to keep only the first downloadCode, media redirects were
  // rejected outright, and unknown msgtypes queued as silent blanks.
  const env = makeEnv();
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes("accessToken")) {
      return new Response(JSON.stringify({ accessToken: "at-1", expireIn: 7200 }),
        { headers: { "Content-Type": "application/json" } });
    }
    if (u.includes("messageFiles/download")) {
      return new Response(JSON.stringify(
        { downloadUrl: "https://cdn.example.com/redir.jpg" }),
        { headers: { "Content-Type": "application/json" } });
    }
    if (u.includes("redir.jpg")) {
      return new Response(null, {
        status: 302, headers: { Location: "https://oss.example.com/real.jpg" },
      });
    }
    if (u.includes("real.jpg")) {
      return new Response(new Uint8Array([9, 9]),
        { headers: { "Content-Type": "image/jpeg" } });
    }
    return new Response(JSON.stringify({}),
      { headers: { "Content-Type": "application/json" } });
  };
  const headers = await signHeaders(env);
  const resp = await worker.fetch(new Request("https://x/dingtalk/callback", {
    method: "POST", headers,
    body: JSON.stringify({
      msgId: "rich1", msgtype: "richText",
      content: { richText: [
        { text: "看这两张" }, { downloadCode: "c1" }, { downloadCode: "c2" },
      ] },
      senderStaffId: "staff-owner", conversationId: "c1", conversationType: "1",
    }),
  }), env, ctx);
  assert.equal((await resp.json()).queued, true);
  await Promise.all(ctx.pending || []);
  const main = env.DB.messages.get("rich1");
  assert.ok(main.text.includes("共2个附件"), main.text);
  assert.ok(!main.media_ref.startsWith("media_failed:"), main.media_ref);
  const extra = env.DB.messages.get("rich1#2");
  assert.ok(extra, "second attachment queued as sibling row");
  assert.ok(!extra.media_ref.startsWith("media_failed:"), extra.media_ref);

  const unknown = normalizePayload({
    msgId: "u1", msgtype: "markdown", content: {},
    senderStaffId: "staff-owner", conversationId: "c1",
  });
  assert.ok(unknown.text.includes("未支持的消息类型: markdown"), unknown.text);
});
