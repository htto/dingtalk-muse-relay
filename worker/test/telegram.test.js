import { test } from "node:test";
import assert from "node:assert/strict";
import worker, {
  normalizeTelegramUpdate,
  telegramInlineKeyboard,
} from "../src/index.js";

// Minimal in-memory D1 fake covering the SQL shapes the Worker uses,
// including the channel column appended to the messages insert.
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
        if (sql.includes("COUNT(*)") && sql.includes("claimed_at < ?")) {
          return { n: [...db.messages.values()].filter(
            (m) => ["claimed", "replying"].includes(m.status) &&
              m.claimed_at < this.args[0]).length };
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

function makeEnv() {
  return {
    BROKER_TOKEN: "broker-token-test",
    TELEGRAM_BOT_TOKEN: "123456:test-bot-token",
    TELEGRAM_WEBHOOK_SECRET: "webhook-secret-test",
    TELEGRAM_ALLOWED_CHAT_IDS: "424242",
    DB: new FakeD1(),
  };
}

function mockFetch() {
  const calls = [];
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ url: String(url), init });
    if (String(url).includes("/file/bot")) {
      return new Response(new Uint8Array([0xff, 0xd8, 0xff]), {
        status: 200, headers: { "Content-Type": "image/jpeg" },
      });
    }
    let result = { message_id: 900 };
    if (String(url).includes("/getFile")) result = { file_path: "photos/x.jpg" };
    return new Response(JSON.stringify({ ok: true, result }), {
      status: 200, headers: { "Content-Type": "application/json" },
    });
  };
  return calls;
}

const ctx = { waitUntil(p) { this.pending = (this.pending || []).concat(p); } };
const auth = {
  Authorization: "Bearer broker-token-test",
  "Content-Type": "application/json",
};

function tgPost(env, update, secret = "webhook-secret-test") {
  return worker.fetch(new Request("https://x/telegram/callback", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-telegram-bot-api-secret-token": secret,
    },
    body: JSON.stringify(update),
  }), env, ctx);
}

const textUpdate = {
  update_id: 1,
  message: {
    message_id: 10,
    from: { id: 424242 },
    chat: { id: 424242, type: "private" },
    text: "你好",
  },
};

test("normalizeTelegramUpdate text / photo / callback", () => {
  const msg = normalizeTelegramUpdate(textUpdate);
  assert.equal(msg.channel, "telegram");
  assert.equal(msg.id, "tg:424242:10");
  assert.equal(msg.text, "你好");

  const photo = normalizeTelegramUpdate({
    message: {
      message_id: 11, from: { id: 424242 },
      chat: { id: 424242, type: "private" },
      photo: [{ file_id: "small" }, { file_id: "large" }],
      caption: "看图",
    },
  });
  assert.equal(photo.type, "picture");
  assert.equal(photo.download_code, "large");
  assert.equal(photo.media_ref, "tgfile:large");
  assert.equal(photo.text, "看图");

  const cb = normalizeTelegramUpdate({
    callback_query: {
      id: "cb1", from: { id: 424242 }, data: "confirm",
      message: { message_id: 12, chat: { id: 424242, type: "private" } },
    },
  });
  assert.equal(cb.type, "card_callback");
  assert.equal(cb.action, "confirm");
  assert.equal(cb.card_instance_id, "tg:424242:12");
});

test("telegramInlineKeyboard", () => {
  const kb = telegramInlineKeyboard([
    { text: "确认", action: "confirm" },
    { text: "打开", url: "https://example.test" },
  ]);
  assert.deepEqual(kb.inline_keyboard[0], [{ text: "确认", callback_data: "confirm" }]);
  assert.deepEqual(kb.inline_keyboard[1], [{ text: "打开", url: "https://example.test" }]);
});

test("secret check + allowlist + unconfigured rejects all", async () => {
  const env = makeEnv();
  mockFetch();
  let resp = await tgPost(env, textUpdate, "wrong-secret");
  assert.equal(resp.status, 401);
  assert.equal(env.DB.messages.size, 0);

  // Stranger chat: acknowledged, dropped.
  const stranger = structuredClone(textUpdate);
  stranger.message.chat.id = 999;
  stranger.message.from.id = 999;
  resp = await tgPost(env, stranger);
  assert.equal((await resp.json()).ignored, true);
  assert.equal(env.DB.messages.size, 0);

  // No allowlist configured: even the owner is rejected until set.
  const env2 = makeEnv();
  delete env2.TELEGRAM_ALLOWED_CHAT_IDS;
  resp = await tgPost(env2, textUpdate);
  assert.equal((await resp.json()).ignored, true);
  assert.equal(env2.DB.messages.size, 0);

  // No bot token / secret: endpoint disabled.
  const env3 = makeEnv();
  delete env3.TELEGRAM_BOT_TOKEN;
  resp = await tgPost(env3, textUpdate);
  assert.equal(resp.status, 503);
});

test("text queues, claim carries channel, reply routes to telegram", async () => {
  const env = makeEnv();
  const calls = mockFetch();
  let resp = await tgPost(env, textUpdate);
  assert.equal((await resp.json()).queued, true);
  resp = await tgPost(env, textUpdate); // duplicate delivery
  assert.equal((await resp.json()).queued, false);
  assert.equal(env.DB.messages.size, 1);
  await Promise.all(ctx.pending || []);
  assert.ok(calls.some((c) => c.url.includes("/setMessageReaction")));

  resp = await worker.fetch(new Request("https://x/queue/claim", {
    method: "POST", headers: auth, body: JSON.stringify({ limit: 10 }),
  }), env, ctx);
  const claimed = await resp.json();
  assert.equal(claimed.messages.length, 1);
  assert.equal(claimed.messages[0].channel, "telegram");
  assert.equal(claimed.messages[0].id, "tg:424242:10");

  resp = await worker.fetch(new Request("https://x/reply", {
    method: "POST", headers: auth,
    body: JSON.stringify({
      id: "tg:424242:10", text: "老大好，选一个",
      claim_token: claimed.messages[0].claim_token,
      buttons: [{ text: "确认", action: "confirm" }, { text: "取消", action: "cancel" }],
    }),
  }), env, ctx);
  const body = await resp.json();
  assert.equal(resp.status, 200);
  assert.equal(body.channel, "telegram_buttons");
  const send = calls.find((c) => c.url.includes("/sendMessage"));
  const sendBody = JSON.parse(send.init.body);
  assert.equal(sendBody.chat_id, "424242");
  assert.deepEqual(sendBody.reply_markup.inline_keyboard[0],
    [{ text: "确认", callback_data: "confirm" }]);
  assert.equal(env.DB.messages.get("tg:424242:10").status, "replied");
});

test("button callback first click wins, reply clears markup", async () => {
  const env = makeEnv();
  const calls = mockFetch();
  const click = (id, action) => tgPost(env, {
    callback_query: {
      id, from: { id: 424242 }, data: action,
      message: { message_id: 12, chat: { id: 424242, type: "private" } },
    },
  });
  assert.equal((await (await click("cb1", "confirm")).json()).queued, true);
  assert.equal((await (await click("cb2", "cancel")).json()).queued, false);
  assert.equal(env.DB.messages.size, 1);
  await Promise.all(ctx.pending || []);
  assert.ok(calls.some((c) => c.url.includes("/answerCallbackQuery")));
  assert.ok(calls.some((c) => c.url.includes("/editMessageReplyMarkup")));

  const claimResp = await worker.fetch(new Request("https://x/queue/claim", {
    method: "POST", headers: auth, body: JSON.stringify({ limit: 10 }),
  }), env, ctx);
  const claimed = await claimResp.json();
  const resp = await worker.fetch(new Request("https://x/reply", {
    method: "POST", headers: auth,
    body: JSON.stringify({
      id: "tg:cb:cb1", text: "已确认",
      claim_token: claimed.messages[0].claim_token,
    }),
  }), env, ctx);
  assert.equal((await resp.json()).channel, "telegram");
  assert.ok(calls.some((c) => c.url.includes("/sendMessage")));
});

test("photo media downloaded into D1", async () => {
  const env = makeEnv();
  mockFetch();
  const resp = await tgPost(env, {
    message: {
      message_id: 11, from: { id: 424242 },
      chat: { id: 424242, type: "private" },
      photo: [{ file_id: "large" }],
    },
  });
  assert.equal((await resp.json()).queued, true);
  await Promise.all(ctx.pending || []);
  const media = env.DB.media.get("tg:424242:11");
  assert.ok(media, "media stored");
  assert.equal(media.size, 3);
  assert.equal(env.DB.messages.get("tg:424242:11").media_ref, "d1:tg:424242:11");
});

test("proactive send routes by channel", async () => {
  const env = makeEnv();
  const calls = mockFetch();
  const resp = await worker.fetch(new Request("https://x/send", {
    method: "POST", headers: auth,
    body: JSON.stringify({ channel: "telegram", text: "任务完成" }),
  }), env, ctx);
  assert.equal((await resp.json()).channel, "telegram");
  const send = calls.find((c) => c.url.includes("/sendMessage"));
  assert.equal(JSON.parse(send.init.body).chat_id, "424242");
});

test("telegram setup: auth, setWebhook params, no secret echo", async () => {
  const env = makeEnv();
  const calls = mockFetch();
  // No Bearer -> 401, Telegram never called.
  let resp = await worker.fetch(new Request("https://x/telegram/setup", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: "{}",
  }), env, ctx);
  assert.equal(resp.status, 401);
  assert.equal(calls.length, 0);

  // Default url derives from request origin.
  resp = await worker.fetch(new Request(
    "https://dingtalk-ticket-broker.example.workers.dev/telegram/setup", {
      method: "POST", headers: auth, body: "{}",
    }), env, ctx);
  assert.equal(resp.status, 200);
  const body = await resp.json();
  assert.equal(body.ok, true);
  assert.equal(body.url,
    "https://dingtalk-ticket-broker.example.workers.dev/telegram/callback");
  const call = calls.find((c) => c.url.includes("/setWebhook"));
  const payload = JSON.parse(call.init.body);
  assert.equal(payload.url, body.url);
  assert.equal(payload.secret_token, "webhook-secret-test");
  assert.deepEqual(payload.allowed_updates, ["message", "callback_query"]);
  assert.ok(!JSON.stringify(body).includes("webhook-secret-test"));
  assert.ok(!JSON.stringify(body).includes("test-bot-token"));

  // Explicit url wins; non-https rejected.
  resp = await worker.fetch(new Request("https://x/telegram/setup", {
    method: "POST", headers: auth,
    body: JSON.stringify({ url: "http://example.test/telegram/callback" }),
  }), env, ctx);
  assert.equal(resp.status, 400);

  // Missing secret -> 503, no Telegram call.
  const env2 = makeEnv();
  delete env2.TELEGRAM_WEBHOOK_SECRET;
  const before = calls.length;
  resp = await worker.fetch(new Request("https://x/telegram/setup", {
    method: "POST", headers: auth, body: "{}",
  }), env2, ctx);
  assert.equal(resp.status, 503);
  assert.equal(calls.length, before);
});

test("telegram webhook-info: auth, strips secret_token", async () => {
  const env = makeEnv();
  globalThis.fetch = async () => new Response(JSON.stringify({
    ok: true,
    result: {
      url: "https://example.test/telegram/callback",
      pending_update_count: 0,
      secret_token: "webhook-secret-test",
    },
  }), { status: 200, headers: { "Content-Type": "application/json" } });

  let resp = await worker.fetch(
    new Request("https://x/telegram/webhook-info"), env, ctx);
  assert.equal(resp.status, 401);

  resp = await worker.fetch(new Request("https://x/telegram/webhook-info", {
    headers: { Authorization: "Bearer broker-token-test" },
  }), env, ctx);
  assert.equal(resp.status, 200);
  const body = await resp.json();
  assert.equal(body.info.url, "https://example.test/telegram/callback");
  assert.ok(!("secret_token" in body.info));
  assert.ok(!JSON.stringify(body).includes("webhook-secret-test"));

  const env2 = makeEnv();
  delete env2.TELEGRAM_BOT_TOKEN;
  resp = await worker.fetch(new Request("https://x/telegram/webhook-info", {
    headers: { Authorization: "Bearer broker-token-test" },
  }), env2, ctx);
  assert.equal(resp.status, 503);
});

test("normalizeTelegramUpdate animation/sticker/location not blank", () => {
  const base = { chat: { id: 42, type: "private" }, from: { id: 7 } };
  const anim = normalizeTelegramUpdate({ message: {
    ...base, message_id: 1, animation: { file_id: "a1" } } });
  assert.equal(anim.download_code, "a1");
  const sticker = normalizeTelegramUpdate({ message: {
    ...base, message_id: 2, sticker: { file_id: "s1" } } });
  assert.equal(sticker.download_code, "s1");
  const loc = normalizeTelegramUpdate({ message: {
    ...base, message_id: 3, location: { latitude: 1, longitude: 2 } } });
  assert.ok(loc.text.includes("location"), loc.text);
});
