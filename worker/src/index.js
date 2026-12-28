// DingTalk relay Worker for Cloudflare Workers (v2: webhook + D1 queue).
//
// Two roles in one Worker:
//   1. Ticket broker (legacy Stream bridge fallback):
//        POST /ticket, POST /access-token   (Bearer BROKER_TOKEN)
//   2. Webhook queue (new main path, no long connection on the VM):
//        GET|POST /dingtalk/callback  DingTalk robot HTTP callback -> D1 queue
//                        (GET / check_url probe = address validation)
//        POST /telegram/callback  Telegram Bot webhook -> same D1 queue
//                        (messages.channel = 'dingtalk' | 'telegram')
//        POST /telegram/setup     (Bearer) setWebhook from Worker Secrets
//        GET  /telegram/webhook-info (Bearer) getWebhookInfo
//        GET  /queue/status       (Bearer) pending counts
//        POST /queue/claim        (Bearer) claim pending messages
//        POST /queue/release      (Bearer) return a claimed message
//                                 (attempts+1; dead-letter at MAX_ATTEMPTS)
//        POST /queue/extend       (Bearer) renew a claim lease (claim_token)
//        POST /queue/ack          (Bearer) mark handled without replying
//        POST /reply              (Bearer) reply text / choice-card buttons
//        POST /reply-file         (Bearer) reply with a file (base64)
//        POST /send               (Bearer) proactive DM / group message
//        GET  /media/:id          (Bearer) download stored inbound media
//        GET  /health             (no auth)
//
// This Worker is the ONLY place that holds the DingTalk Client Secret
// (as a Worker Secret, never in code). Messages land in D1 first, so a
// VM restart on the Muse side no longer loses DingTalk messages: the
// poller claims them whenever it comes back.
//
// Required Worker Secrets:
//   DINGTALK_CLIENT_ID, DINGTALK_CLIENT_SECRET, BROKER_TOKEN
// Required binding:
//   DB  (D1 database, schema in worker/schema.sql)
// Optional vars/secrets:
//   ALLOWED_STAFF_IDS       comma-separated staff ids allowed to talk
//   CHOICE_CARD_TEMPLATE_ID minimal choice-card template id
//   CARD_CALLBACK_TYPE      "HTTP" (default) or "STREAM"
//   CARD_CALLBACK_ROUTE_KEY route key for HTTP card callbacks
//                           (default "muse-choice-card")
//   CARD_CALLBACK_URL       public URL DingTalk posts card clicks to;
//                           when set, the Worker (re)registers
//                           routeKey -> URL via
//                           POST /v1.0/card/callbacks/register before
//                           creating a card. Without a registered
//                           routeKey, HTTP card clicks go nowhere:
//                           callbackType=HTTP alone is not enough.
//   CARD_CALLBACK_API_SECRET optional apiSecret sent at registration
//   CALLBACK_TOKEN, CALLBACK_AES_KEY
//                           only for encrypted event-subscription style
//                           callbacks; the robot HTTP callback itself is
//                           plain JSON signed with the Client Secret.
// Telegram (optional, all Secrets; unset = /telegram/callback disabled):
//   TELEGRAM_BOT_TOKEN      BotFather token, only in Worker Secrets
//   TELEGRAM_WEBHOOK_SECRET random string, also passed as secret_token
//                           to setWebhook; verified per request via the
//                           X-Telegram-Bot-Api-Secret-Token header
//   TELEGRAM_ALLOWED_CHAT_IDS
//                           comma-separated chat ids allowed to enqueue;
//                           unset/empty rejects every Telegram update

const DINGTALK_API = "https://api.dingtalk.com";
const CHATBOT_TOPIC = "/v1.0/im/bot/messages/get";
const CARD_CALLBACK_TOPIC = "/v1.0/card/instances/callback";
const DEFAULT_CHOICE_TEMPLATE = "0c6a1fd5-6c6b-47b5-b578-080212174c3f.schema";
const DEFAULT_CARD_CALLBACK_ROUTE_KEY = "muse-choice-card";
const SESSION_WEBHOOK_HOSTS = new Set([
  "oapi.dingtalk.com",
  "api.dingtalk.com",
]);
const CLAIM_LEASE_MS = 10 * 60 * 1000;
const MAX_ATTEMPTS = 5; // releases + expired claims before dead-letter
const BY_CONVERSATION_MAX = 50; // claim {by_conversation}: whole thread, capped here, never split
const MEDIA_WAIT_MS = 30 * 1000; // claim waits this long for media download
const WORKER_VERSION = "2026-12-28-markdown-watchdog";
const MEDIA_INLINE_LIMIT = 1_500_000; // D1 row cap is 2MB; stay below it
const MEDIA_MAX_BYTES = 20 * 1024 * 1024; // larger inbound media: oversize marker
// Both caps can be lowered per plan (env MEDIA_MAX_BYTES / REPLY_FILE_MAX_BYTES),
// never raised past the hard cap; the Free plan's 10ms CPU budget is the reason.
function mediaMaxBytes(env) {
  const n = Number(env.MEDIA_MAX_BYTES);
  return Number.isFinite(n) && n > 0 ? Math.min(Math.floor(n), MEDIA_MAX_BYTES) : MEDIA_MAX_BYTES;
}
const MEDIA_CHUNK_BYTES = 900_000; // media_chunks rows stay under the D1 cap
const CARD_TTL_MS = 7 * 24 * 3600 * 1000; // choice-card click validity
// Daily retention (Cron Trigger, see wrangler.toml [triggers]; also exposed
// as POST /queue/cleanup for a manual run). D1 has no TTL and nothing else
// ever deletes, so on the Free plan (5 GB total) inbound media alone fills
// the database eventually.
export const RETENTION_MS = 7 * 24 * 3600 * 1000;
const EMOTIONS = {
  thinking: ["2659900", "🤔思考中"],
  done: ["133501", "👌搞定啦"],
};

let cachedAccessToken = null; // { value, expiresAtMs } per isolate, best effort
let cardCallbackRegisteredFor = null; // routeKey@url registered this isolate

// A Worker deployed against a D1 table that predates a column it references
// fails every query with "no such column"; make that actionable (which
// migrations exist) instead of a bare 500/502 that looks like a chat-platform
// fault — or, on /health, a quiet all-zero count.
export function schemaMismatch(err) {
  const m = /no such (?:column|table): (\w+)/.exec(String((err && err.message) || ""));
  return m ? `D1 schema is missing "${m[1]}": apply the pending file(s) in worker/migrations/ (002-attempts-claim-token, 003-media-chunks-cards, 004-add-msg-id) before deploying this Worker, or schema.sql for a fresh database` : null;
}

// D1 hiccups keep /health quiet (null => hook stays quiet); a schema mismatch
// is persistent and must be visible, not swallowed.
function dbOrNull(err) {
  const s = schemaMismatch(err);
  if (s) throw new Error(s);
  return null;
}
function dbOrEmpty(err) {
  const s = schemaMismatch(err);
  if (s) throw new Error(s);
  return { results: [] };
}

// Only terminal rows go: replied/dead messages older than RETENTION_MS
// (by replied_at, else created_at), media/chunks/cards older than that, and
// expired session webhooks (capability URLs) regardless of age. In-flight
// rows (pending/claimed/replying) and their media are never touched, however
// old: a stuck row is something to investigate, not garbage.
export async function cleanupOldData(env, nowMs = Date.now()) {
  if (!env.DB) return { ok: true, skipped: "queue not configured" };
  const cutoff = nowMs - RETENTION_MS;
  const changes = async (sql, ...args) => {
    const r = await env.DB.prepare(sql).bind(...args).run();
    return (r.meta && r.meta.changes) || 0;
  };
  const inFlight = (alias) => `EXISTS (SELECT 1 FROM messages m WHERE m.id = ${alias}.message_id
     AND m.status IN ('pending','claimed','replying'))`;
  const deleted = {
    messages: await changes("DELETE FROM messages WHERE status IN ('replied','dead') AND COALESCE(replied_at, created_at) < ?", cutoff),
    media: await changes(`DELETE FROM media WHERE created_at < ? AND NOT ${inFlight("media")}`, cutoff),
    media_chunks: await changes(`DELETE FROM media_chunks WHERE created_at < ? AND NOT ${inFlight("media_chunks")}`, cutoff),
    cards: await changes("DELETE FROM cards WHERE created_at < ?", cutoff),
  };
  const webhooks_cleared = await changes(
    "UPDATE messages SET session_webhook=NULL, session_expires_at=NULL WHERE session_webhook IS NOT NULL AND session_expires_at < ?",
    nowMs);
  return { ok: true, retention_days: RETENTION_MS / 86400000, deleted, webhooks_cleared };
}

// Backlog watchdog (opt-in): the Worker cannot wake Muse, but it can tell
// the user in DingTalk that messages are sitting unclaimed, which is the
// one signal available while the Muse side is offline. Enable by setting
// BACKLOG_ALERT_MINUTES (e.g. "5") and adding a "*/5 * * * *" Cron
// Trigger; unset/0 keeps it fully off. No state table: an alert fires
// only while the oldest unhandled message's age is inside a window
// [threshold + k*repeat, threshold + k*repeat + interval) for k = 0,1,2,...
// (repeat = BACKLOG_ALERT_REPEAT_MINUTES, default 30), so a 5-minute cron
// alerts once when the backlog first crosses the threshold and then at
// most once per repeat period while it persists. If one cron run is
// missed, the next repeat window still alerts instead of staying silent
// for the whole episode. A claimed row counts from when
// its 10-minute lease expires (when it becomes reclaimable), not from
// claim time, so normal long tasks never trigger this.
export async function checkBacklogWatchdog(env, nowMs = Date.now(), sendFn = null) {
  const thresholdMin = Number(env.BACKLOG_ALERT_MINUTES);
  if (!env.DB || !Number.isFinite(thresholdMin) || thresholdMin <= 0) {
    return { ok: true, skipped: "watchdog not configured" };
  }
  const intervalMin = Number(env.BACKLOG_ALERT_INTERVAL_MINUTES) > 0
    ? Number(env.BACKLOG_ALERT_INTERVAL_MINUTES) : 5;
  const leaseMs = 10 * 60 * 1000;
  const row = await env.DB.prepare(
    `SELECT COUNT(*) AS n, MIN(since_ms) AS oldest_ms FROM (
       SELECT CASE WHEN status = 'pending' THEN created_at
                   ELSE claimed_at + ? END AS since_ms
       FROM messages
       WHERE status = 'pending'
          OR (status IN ('claimed', 'replying')
              AND claimed_at IS NOT NULL AND claimed_at < ?)
     )`,
  ).bind(leaseMs, nowMs - leaseMs).first();
  const n = (row && row.n) || 0;
  if (!n || !row.oldest_ms) return { ok: true, backlog: 0, alerted: false };
  const ageMin = (nowMs - row.oldest_ms) / 60000;
  const repeatMin = Number(env.BACKLOG_ALERT_REPEAT_MINUTES) > intervalMin
    ? Number(env.BACKLOG_ALERT_REPEAT_MINUTES) : 30;
  const inWindow = ageMin >= thresholdMin &&
    ((ageMin - thresholdMin) % repeatMin) < intervalMin;
  if (!inWindow) {
    return { ok: true, backlog: n, age_minutes: Math.floor(ageMin), alerted: false };
  }
  const staffId = [...allowedStaffIds(env)][0];
  if (!staffId) return { ok: true, backlog: n, alerted: false, skipped: "no allowed staff id" };
  const text =
    `⚠️ 老大，钉钉队列积压提醒：有 ${n} 条消息已等待约 ${Math.floor(ageMin)} 分钟未被领取，` +
    `Muse 可能下线或轮询中断。消息在队列里不会丢，恢复后会补处理；` +
    `这条由 Worker 看门狗发出，不代表 Muse 已收到。`;
  await (sendFn || sendText)(env, { sender_staff_id: staffId }, text);
  return { ok: true, backlog: n, age_minutes: Math.floor(ageMin), alerted: true };
}

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

// Constant-time comparison to avoid leaking the token via timing.
export function tokenMatches(provided, expected) {
  if (!provided || !expected) return false;
  const a = new TextEncoder().encode(provided);
  const b = new TextEncoder().encode(expected);
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

function authorized(request, env) {
  const header = request.headers.get("Authorization") || "";
  const match = header.match(/^Bearer\s+(.+)$/);
  return tokenMatches(match ? match[1] : "", env.BROKER_TOKEN || "");
}

function robotCode(env) {
  return env.DINGTALK_ROBOT_CODE || env.DINGTALK_CLIENT_ID;
}

function allowedStaffIds(env) {
  return new Set(
    String(env.ALLOWED_STAFF_IDS || "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
  );
}

// ---------------------------------------------------------------------------
// DingTalk API helpers
// ---------------------------------------------------------------------------

async function dingtalkPost(path, payload, headers = {}, method = "POST") {
  const resp = await fetch(DINGTALK_API + path, {
    method,
    headers: { "Content-Type": "application/json", Accept: "application/json", ...headers },
    body: JSON.stringify(payload),
  });
  const text = await resp.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error("dingtalk returned non-JSON");
  }
  if (!resp.ok) {
    // Do not echo DingTalk's body back: it may contain credential details.
    throw new Error(`dingtalk HTTP ${resp.status} ${data.code || ""}`.trim());
  }
  if (data && data.code) {
    throw new Error(`dingtalk error ${data.code}: ${String(data.message || "").slice(0, 160)}`);
  }
  return data;
}

export async function handleTicket(env) {
  const data = await dingtalkPost("/v1.0/gateway/connections/open", {
    clientId: env.DINGTALK_CLIENT_ID,
    clientSecret: env.DINGTALK_CLIENT_SECRET,
    subscriptions: [
      { type: "CALLBACK", topic: CHATBOT_TOPIC },
      { type: "CALLBACK", topic: CARD_CALLBACK_TOPIC },
    ],
    ua: "dingtalk-relay-broker/1.0",
  });
  if (!data.endpoint || !data.ticket) {
    throw new Error("dingtalk ticket response missing endpoint/ticket");
  }
  return { endpoint: data.endpoint, ticket: data.ticket };
}

export async function handleAccessToken(env) {
  const now = Date.now();
  if (cachedAccessToken && now < cachedAccessToken.expiresAtMs - 120_000) {
    return {
      accessToken: cachedAccessToken.value,
      expireIn: Math.floor((cachedAccessToken.expiresAtMs - now) / 1000),
    };
  }
  const data = await dingtalkPost("/v1.0/oauth2/accessToken", {
    appKey: env.DINGTALK_CLIENT_ID,
    appSecret: env.DINGTALK_CLIENT_SECRET,
  });
  if (!data.accessToken) {
    throw new Error("dingtalk access token response missing accessToken");
  }
  const expireIn = Number(data.expireIn) || 7200;
  cachedAccessToken = { value: data.accessToken, expiresAtMs: now + expireIn * 1000 };
  return { accessToken: data.accessToken, expireIn };
}

async function accessToken(env) {
  return (await handleAccessToken(env)).accessToken;
}

async function emotion(env, row, action, kind = "thinking") {
  if (!row.id || !row.conversation_id) return;
  const [emotionId, emotionName] = EMOTIONS[kind] || EMOTIONS.thinking;
  await dingtalkPost(
    "/v1.0/robot/emotion/" + action,
    {
      robotCode: robotCode(env),
      openMsgId: row.id,
      openConversationId: row.conversation_id,
      emotionType: 2,
      emotionName,
      textEmotion: {
        emotionId,
        emotionName,
        text: emotionName,
        backgroundId: "im_bg_1",
      },
    },
    { "x-acs-dingtalk-access-token": await accessToken(env) },
  );
}

function chunks(text, size = 1800) {
  const out = [];
  let rest = String(text || "");
  while (rest.length > size) {
    out.push(rest.slice(0, size));
    rest = rest.slice(size);
  }
  if (rest || !out.length) out.push(rest);
  return out;
}

async function sendOpenApiMessage(env, row, msgKey, msgParam) {
  const headers = { "x-acs-dingtalk-access-token": await accessToken(env) };
  if (String(row.conversation_type) === "2" && row.conversation_id) {
    return dingtalkPost(
      "/v1.0/robot/groupMessages/send",
      {
        robotCode: robotCode(env),
        openConversationId: row.conversation_id,
        msgKey,
        msgParam: JSON.stringify(msgParam),
      },
      headers,
    );
  }
  return dingtalkPost(
    "/v1.0/robot/oToMessages/batchSend",
    {
      robotCode: robotCode(env),
      userIds: [row.sender_staff_id],
      msgKey,
      msgParam: JSON.stringify(msgParam),
    },
    headers,
  );
}

function markdownTitle(text) {
  const first = String(text || "").split("\n").map((l) => l.replace(/^#+\s*/, "").replace(/[*_`>]/g, "").trim()).find(Boolean) || "Muse";
  return first.slice(0, 60);
}

async function sendText(env, row, text, format = "text") {
  const markdown = format === "markdown";
  // Prefer the session webhook while it is still valid (no extra
  // permission needed); fall back to the robot OpenAPI.
  const webhook = row.session_webhook || "";
  const expires = Number(row.session_expires_at || 0);
  if (webhook && expires > Date.now() + 30_000) {
    try {
      const hookUrl = new URL(webhook);
      if (hookUrl.protocol === "https:" && !hookUrl.username &&
          !hookUrl.password && (!hookUrl.port || hookUrl.port === "443") &&
          SESSION_WEBHOOK_HOSTS.has(hookUrl.hostname)) {
        const parts = chunks(text);
        let sent = 0;
        try {
        for (const chunk of parts) {
          const payload = markdown
            ? { msgtype: "markdown", markdown: { title: markdownTitle(chunk), text: chunk } }
            : { msgtype: "text", text: { content: chunk } };
          if (String(row.conversation_type) === "2" && row.sender_staff_id) {
            payload.at = { atUserIds: [row.sender_staff_id] };
          }
          const resp = await fetch(webhook, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(payload),
          });
          const data = await resp.json().catch(() => ({}));
          if (data.errcode) throw new Error(`session webhook errcode=${data.errcode}`);
          sent++;
        }
        return "session_webhook";
        } catch (err) {
          // Only the unsent remainder goes to OpenAPI; resending chunks
          // the webhook already delivered would duplicate them.
          console.error("session webhook failed, OpenAPI fallback for remainder:", err.message);
          for (const chunk of parts.slice(sent)) {
            const msgParam = markdown
              ? { title: markdownTitle(chunk), text: chunk }
              : { content: chunk };
            if (!markdown && String(row.conversation_type) === "2" && row.sender_staff_id) {
              msgParam.atUserIds = [row.sender_staff_id];
            }
            await sendOpenApiMessage(env, row, markdown ? "sampleMarkdown" : "sampleText", msgParam);
          }
          return "openapi";
        }
      }
    } catch (err) {
      console.error("session webhook failed, OpenAPI fallback:", err.message);
    }
  }
  for (const chunk of chunks(text)) {
    const msgParam = markdown
      ? { title: markdownTitle(chunk), text: chunk }
      : { content: chunk };
    if (!markdown && String(row.conversation_type) === "2" && row.sender_staff_id) {
      msgParam.atUserIds = [row.sender_staff_id];
    }
    await sendOpenApiMessage(env, row, markdown ? "sampleMarkdown" : "sampleText", msgParam);
  }
  return "openapi";
}

// ---------------------------------------------------------------------------
// Minimal choice card (content + btns), same shape as the Stream bridge
// ---------------------------------------------------------------------------

export function choiceButton(btn) {
  const action = String(btn.action || btn.id || btn.text || "");
  const text = String(btn.text || action);
  let color = String(btn.color || "");
  if (["confirm", "approve", "allow", "yes", "ok"].includes(action) ||
      ["确认", "确定", "同意", "允许", "是", "好"].includes(text)) {
    color = "blue";
  } else if (["cancel", "deny", "reject", "no"].includes(action) ||
      ["取消", "拒绝", "不", "否"].includes(text)) {
    color = "gray";
  } else if (!["blue", "gray"].includes(color)) {
    color = "blue";
  }
  const safeUrl = btn.url && String(btn.url).startsWith("https://") ? String(btn.url) : null;
  const event = safeUrl
    ? { type: "openLink", params: { url: safeUrl } }
    : { type: "sendCardRequest", params: { actionId: action, params: { action } } };
  return { text, color, status: "normal", event };
}

// The template's `content` variable is a Markdown component: a single
// "\n" is a soft break and renders as a space, so option lines written
// one per line collapsed into one run-on paragraph (owner, 2026-12-20).
// Promote each line to its own paragraph (blank line between) so every
// written line actually breaks. Fenced code blocks and Markdown table
// rows keep their single newlines, which those constructs require.
export function cardMarkdown(text) {
  const lines = String(text || "").replace(/\r\n?/g, "\n").split("\n");
  const out = [];
  let inFence = false;
  for (const raw of lines) {
    const line = raw.replace(/[ \t]+$/, "");
    const isFence = /^\s*```/.test(line);
    if (!inFence && !isFence && line.trim() === "") continue; // re-added below
    const prev = out[out.length - 1];
    if (prev !== undefined && prev !== "") {
      // Inside a fence (incl. its closing line) and between table rows,
      // single newlines are load-bearing; everywhere else add a blank.
      const keepTight = inFence ||
        (prev.trimStart().startsWith("|") && line.trimStart().startsWith("|"));
      out.push(keepTight ? line : "", ...(keepTight ? [] : [line]));
    } else {
      out.push(line);
    }
    if (isFence) inFence = !inFence;
  }
  return out.join("\n");
}

export function choiceCardData(text, buttons = null) {
  const list = (buttons || []).slice(0, 6);
  // Buttons always show their full option text (owner preference,
  // 2026-12-18): never shorten crowded/long labels to bare numbers like
  // "1"/"2" that force reading a numbered list in the body to decode.
  // Keep labels short at the call site; the ~362px template may still
  // truncate very long ones visually, but the text stays on the button.
  const content = cardMarkdown(text);
  const btns = list.map(choiceButton);
  return { content, btns: JSON.stringify(btns) };
}

export function cardCallbackRouteKey(env) {
  return env.CARD_CALLBACK_ROUTE_KEY || DEFAULT_CARD_CALLBACK_ROUTE_KEY;
}

// HTTP card clicks are routed by callbackRouteKey, which must first be
// registered against a public callback URL
// (POST /v1.0/card/callbacks/register, Card.Instance.Write). A card
// created with callbackType=HTTP but no callbackRouteKey displays
// fine, yet its button clicks are delivered nowhere.
async function ensureCardCallbackRegistered(env) {
  const url = env.CARD_CALLBACK_URL || "";
  if (!url) return; // route may already be registered out of band
  const routeKey = cardCallbackRouteKey(env);
  const cacheKey = routeKey + "@" + url;
  if (cardCallbackRegisteredFor === cacheKey) return;
  const payload = {
    callbackRouteKey: routeKey,
    callbackUrl: url,
    forceUpdate: true,
  };
  if (env.CARD_CALLBACK_API_SECRET) payload.apiSecret = env.CARD_CALLBACK_API_SECRET;
  await dingtalkPost("/v1.0/card/callbacks/register", payload, {
    "x-acs-dingtalk-access-token": await accessToken(env),
  });
  cardCallbackRegisteredFor = cacheKey;
}

async function createChoiceCard(env, row, text, buttons) {
  const outTrackId = "choice" + crypto.randomUUID().replaceAll("-", "");
  const callbackType = env.CARD_CALLBACK_TYPE || "HTTP";
  if (callbackType === "HTTP") {
    // Registration failure must not block sending the card; the click
    // may still route via a previously registered routeKey.
    await ensureCardCallbackRegistered(env).catch((err) =>
      console.error("card callback register failed:", err.message));
  }
  const body = {
    cardTemplateId: env.CHOICE_CARD_TEMPLATE_ID || DEFAULT_CHOICE_TEMPLATE,
    outTrackId,
    cardData: { cardParamMap: choiceCardData(text, buttons) },
    callbackType,
    imGroupOpenSpaceModel: { supportForward: false },
    imRobotOpenSpaceModel: { supportForward: false },
  };
  if (callbackType === "HTTP") body.callbackRouteKey = cardCallbackRouteKey(env);
  if (String(row.conversation_type) === "2" && row.conversation_id) {
    body.openSpaceId = "dtv1.card//IM_GROUP." + row.conversation_id;
    body.imGroupOpenDeliverModel = { robotCode: robotCode(env) };
  } else if (row.sender_staff_id) {
    body.openSpaceId = "dtv1.card//IM_ROBOT." + row.sender_staff_id;
    body.imRobotOpenDeliverModel = { spaceType: "IM_ROBOT" };
  } else {
    throw new Error("card needs sender_staff_id or group conversation_id");
  }
  await dingtalkPost("/v1.0/card/instances/createAndDeliver", body, {
    "x-acs-dingtalk-access-token": await accessToken(env),
  });
  if (env.DB) {
    const now = Date.now();
    await env.DB.prepare(
      `INSERT OR REPLACE INTO cards
         (card_instance_id, text, created_at, allowed_actions,
          recipient_staff_id, expires_at, used_at)
       VALUES (?, ?, ?, ?, ?, ?, NULL)`,
    ).bind(outTrackId, String(text || ""), now,
      JSON.stringify((buttons || []).map((b) => String(b.action || b.id || b.text || ""))),
      row.sender_staff_id || null, now + CARD_TTL_MS).run().catch(() => {});
  }
  return outTrackId;
}

async function updateChoiceCard(env, cardInstanceId, text, buttons = null) {
  await dingtalkPost(
    "/v1.0/card/instances",
    {
      outTrackId: cardInstanceId,
      cardData: { cardParamMap: choiceCardData(text, buttons) },
    },
    { "x-acs-dingtalk-access-token": await accessToken(env) },
    "PUT",
  );
}

async function clearCardButtons(env, cardInstanceId) {
  let base = "";
  if (env.DB) {
    const row = await env.DB.prepare(
      "SELECT text FROM cards WHERE card_instance_id = ?",
    ).bind(cardInstanceId).first().catch(() => null);
    base = (row && row.text) || "";
  }
  const text = (base ? base + "\n\n" : "") + "已收到你的选择，处理中…";
  await updateChoiceCard(env, cardInstanceId, text, null);
}

// ---------------------------------------------------------------------------
// Callback verification / decryption
// ---------------------------------------------------------------------------

function base64ToBytes(b64) {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

function bytesToBase64(bytes) {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}

async function hmacSha256Base64(secret, message) {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(message));
  return bytesToBase64(new Uint8Array(sig));
}

// Robot HTTP callback: plain JSON, headers timestamp + sign where
// sign = Base64(HmacSHA256(timestamp + "\n" + clientSecret, clientSecret)).
export async function verifyRobotSignature(env, timestamp, sign, nowMs = Date.now()) {
  if (!timestamp || !sign || !env.DINGTALK_CLIENT_SECRET) return false;
  const ts = Number(timestamp);
  if (!Number.isFinite(ts) || Math.abs(nowMs - ts) > 300_000) return false;
  const expected = await hmacSha256Base64(
    env.DINGTALK_CLIENT_SECRET,
    `${timestamp}\n${env.DINGTALK_CLIENT_SECRET}`,
  );
  return tokenMatches(sign, expected);
}

async function sha1Hex(text) {
  const digest = await crypto.subtle.digest("SHA-1", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// Encrypted event-subscription style callback (optional): body
// {"encrypt": "..."} with ?signature&timestamp&nonce. Signature is
// SHA1 of the sorted [token, timestamp, nonce, encrypt]. Plaintext is
// random16 + msgLen(4, BE) + msg + ownerKey, AES-256-CBC with
// key = base64decode(aesKey + "="), iv = key[0:16].
export async function decryptCallback(env, signature, timestamp, nonce, encrypt) {
  if (!env.CALLBACK_TOKEN || !env.CALLBACK_AES_KEY) {
    throw new Error("encrypted callback not configured");
  }
  const parts = [env.CALLBACK_TOKEN, String(timestamp), String(nonce), encrypt].sort();
  const expected = await sha1Hex(parts.join(""));
  if (!tokenMatches(String(signature || ""), expected)) {
    throw new Error("callback signature mismatch");
  }
  const keyBytes = base64ToBytes(env.CALLBACK_AES_KEY + "=");
  const key = await crypto.subtle.importKey("raw", keyBytes, "AES-CBC", false, [
    "decrypt",
    "encrypt",
  ]);
  const plain = new Uint8Array(
    await crypto.subtle.decrypt(
      { name: "AES-CBC", iv: keyBytes.slice(0, 16) },
      key,
      base64ToBytes(encrypt),
    ),
  );
  const msgLen = new DataView(plain.buffer, plain.byteOffset).getUint32(16, false);
  const msg = new TextDecoder().decode(plain.slice(20, 20 + msgLen));
  return msg;
}

export async function encryptCallbackReply(env, msg, timestamp, nonce) {
  const keyBytes = base64ToBytes(env.CALLBACK_AES_KEY + "=");
  const key = await crypto.subtle.importKey("raw", keyBytes, "AES-CBC", false, ["encrypt"]);
  const msgBytes = new TextEncoder().encode(msg);
  const owner = new TextEncoder().encode(env.DINGTALK_CLIENT_ID || "");
  const buf = new Uint8Array(16 + 4 + msgBytes.length + owner.length);
  crypto.getRandomValues(buf.slice(0, 16));
  new DataView(buf.buffer).setUint32(16, msgBytes.length, false);
  buf.set(msgBytes, 20);
  buf.set(owner, 20 + msgBytes.length);
  const cipher = await crypto.subtle.encrypt(
    { name: "AES-CBC", iv: keyBytes.slice(0, 16) },
    key,
    buf,
  );
  const encrypt = bytesToBase64(new Uint8Array(cipher));
  const parts = [env.CALLBACK_TOKEN, String(timestamp), String(nonce), encrypt].sort();
  return {
    msg_signature: await sha1Hex(parts.join("")),
    encrypt,
    timeStamp: String(timestamp),
    nonce: String(nonce),
  };
}

// ---------------------------------------------------------------------------
// Inbound normalization
// ---------------------------------------------------------------------------

function extractText(payload) {
  const type = payload.msgtype || payload.messageType || "";
  if (type === "text") return (payload.text && payload.text.content || "").trim();
  if (type === "richText") {
    const items = (payload.content && payload.content.richText) || [];
    return items.map((i) => i.text || "").join("").trim();
  }
  return "";
}

function extractDownloadCodes(payload) {
  // A richText message can carry several images/files; taking only the
  // first downloadCode silently dropped the rest (same class of loss as
  // the old media host allowlist). Return them all, in order, deduped.
  const content = payload.content || {};
  const codes = [];
  if (content.downloadCode) codes.push(content.downloadCode);
  const items = content.richText || [];
  for (const item of items) {
    if (item.downloadCode && !codes.includes(item.downloadCode)) {
      codes.push(item.downloadCode);
    }
  }
  return codes;
}

export function normalizePayload(payload) {
  // Card button callback shapes vary by delivery mode; accept the
  // Stream shape, the HTTP card shape and our own queued shape.
  // `content` may arrive as a JSON string (Stream SDK shape).
  let content = payload.content;
  if (typeof content === "string") {
    try { content = JSON.parse(content); } catch { content = {}; }
  }
  if (!content || typeof content !== "object") content = {};
  const privateData = content.cardPrivateData || {};
  const cardId =
    payload.outTrackId || payload.cardInstanceId || payload.card_instance_id || null;
  const cardParams =
    privateData.params ||
    content.params ||
    payload.params ||
    (payload.value && payload.value.params) ||
    null;
  let actionIds = privateData.actionIds || privateData.actionIdList ||
    content.actionIds || content.actionIdList || [];
  if (typeof actionIds === "string") actionIds = [actionIds];
  const action =
    (cardParams && (cardParams.action || cardParams.actionId)) ||
    actionIds[0] ||
    content.action ||
    content.actionId ||
    payload.actionId ||
    payload.action ||
    null;
  if (cardId && action) {
    return {
      channel: "dingtalk",
      kind: "card_callback",
      id: payload.msgId || `card:${cardId}:${action}`,
      type: "card_callback",
      sender_staff_id: payload.senderStaffId || payload.userId || payload.senderId || null,
      conversation_id: payload.conversationId || payload.openConversationId ||
        payload.spaceId || null,
      conversation_type: String(payload.conversationType || "1"),
      text: `[卡片按钮] action=${action}`,
      card_instance_id: cardId,
      action,
      session_webhook: payload.sessionWebhook || null,
      session_expires_at: payload.sessionWebhookExpiredTime || null,
      download_code: null,
    };
  }
  const type = payload.msgtype || payload.messageType || "text";
  const downloadCodes = extractDownloadCodes(payload);
  const downloadCode = downloadCodes[0] || null;
  let text = extractText(payload);
  if (!text && downloadCode) {
    const label = { picture: "图片", audio: "语音", video: "视频", file: "文件" }[type] || "媒体";
    text = `[${label}消息]`;
  }
  if (downloadCodes.length > 1) {
    // Extra attachments are queued as sibling rows (handleCallback);
    // say so on the main row so the count is never a surprise.
    text = `${text} [共${downloadCodes.length}个附件]`.trim();
  }
  if (!text) {
    // Unknown/unsupported msgtype: never queue a silent blank the agent
    // cannot tell apart from an empty message.
    text = `[未支持的消息类型: ${type}]`;
  }
  return {
    channel: "dingtalk",
    kind: "message",
    id: payload.msgId || payload.messageId || null,
    type,
    sender_staff_id: payload.senderStaffId || null,
    conversation_id: payload.conversationId || null,
    conversation_type: String(payload.conversationType || "1"),
    text,
    card_instance_id: null,
    action: null,
    session_webhook: payload.sessionWebhook || null,
    session_expires_at: payload.sessionWebhookExpiredTime || null,
    download_code: downloadCode,
    download_codes: downloadCodes,
  };
}

// ---------------------------------------------------------------------------
// Telegram Bot webhook (same D1 queue, channel='telegram')
// ---------------------------------------------------------------------------

const TELEGRAM_API = "https://api.telegram.org";

export function allowedTelegramChatIds(env) {
  return new Set(
    String(env.TELEGRAM_ALLOWED_CHAT_IDS || "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
  );
}

export function normalizeTelegramUpdate(update) {
  const cb = update && update.callback_query;
  if (cb) {
    const chat = (cb.message && cb.message.chat) || {};
    const action = String(cb.data || "");
    return {
      channel: "telegram",
      kind: "card_callback",
      id: `tg:cb:${cb.id}`,
      type: "card_callback",
      sender_staff_id: cb.from ? String(cb.from.id) : null,
      conversation_id: chat.id != null ? String(chat.id) : null,
      conversation_type: String(chat.type || "private"),
      text: `[按钮] action=${action}`,
      // First click wins per button message (unique index on
      // card_instance_id for card_callback rows); follow-up buttons go
      // on a fresh message, exactly like DingTalk fresh cards.
      card_instance_id: cb.message
        ? `tg:${chat.id}:${cb.message.message_id}`
        : null,
      action,
      session_webhook: null,
      session_expires_at: null,
      download_code: null,
      media_ref: null,
      telegram_callback_query_id: String(cb.id),
    };
  }
  const m = (update && update.message) || null;
  if (!m || !m.chat) return null;
  let type = "text";
  let fileId = null;
  if (Array.isArray(m.photo) && m.photo.length) {
    type = "picture";
    fileId = m.photo[m.photo.length - 1].file_id; // largest size last
  } else if (m.document) {
    type = "file";
    fileId = m.document.file_id;
  } else if (m.voice) {
    type = "audio";
    fileId = m.voice.file_id;
  } else if (m.audio) {
    type = "audio";
    fileId = m.audio.file_id;
  } else if (m.video) {
    type = "video";
    fileId = m.video.file_id;
  } else if (m.animation) {
    type = "video";
    fileId = m.animation.file_id;
  } else if (m.video_note) {
    type = "video";
    fileId = m.video_note.file_id;
  } else if (m.sticker) {
    type = "picture";
    fileId = m.sticker.file_id;
  }
  let text = String(m.text || m.caption || "").trim();
  if (!text && fileId) {
    const label = { picture: "图片", audio: "语音", video: "视频", file: "文件" }[type] || "媒体";
    text = `[${label}消息]`;
  }
  if (!text) {
    // Location/contact/poll/etc.: label it instead of queueing a blank.
    const kind = ["location", "contact", "poll", "dice", "venue", "game"]
      .find((k) => m[k]) || "unknown";
    text = `[未支持的 Telegram 消息类型: ${kind}]`;
  }
  return {
    channel: "telegram",
    kind: "message",
    id: `tg:${m.chat.id}:${m.message_id}`,
    type,
    sender_staff_id: m.from ? String(m.from.id) : null,
    conversation_id: String(m.chat.id),
    conversation_type: String(m.chat.type || "private"),
    text,
    card_instance_id: null,
    action: null,
    session_webhook: null,
    session_expires_at: null,
    download_code: fileId,
    media_ref: fileId ? `tgfile:${fileId}` : null,
  };
}

async function telegramApi(env, method, payload) {
  if (!env.TELEGRAM_BOT_TOKEN) throw new Error("telegram not configured");
  const resp = await fetch(`${TELEGRAM_API}/bot${env.TELEGRAM_BOT_TOKEN}/${method}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok || data.ok === false) {
    // Never echo the request URL (it contains the bot token).
    throw new Error(`telegram ${method} HTTP ${resp.status} ${data.description || ""}`.trim());
  }
  return data.result;
}

// Self-service webhook registration: bot token + webhook secret stay in
// Worker Secrets, so nobody has to paste them into chat or a curl command
// just to call setWebhook. Auth is the usual Bearer BROKER_TOKEN (checked
// by the router before dispatch). Responses never echo token/secret.
async function handleTelegramSetup(request, env) {
  if (!env.TELEGRAM_BOT_TOKEN || !env.TELEGRAM_WEBHOOK_SECRET) {
    return json({ error: "telegram not configured" }, 503);
  }
  const body = await request.json().catch(() => ({}));
  const url = String(body.url ||
    new URL("/telegram/callback", request.url).toString());
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return json({ error: "invalid webhook url" }, 400);
  }
  if (parsed.protocol !== "https:") {
    return json({ error: "webhook url must be https" }, 400);
  }
  const result = await telegramApi(env, "setWebhook", {
    url,
    secret_token: env.TELEGRAM_WEBHOOK_SECRET,
    allowed_updates: ["message", "callback_query"],
  });
  return json({ ok: true, url, result });
}

async function handleTelegramWebhookInfo(env) {
  if (!env.TELEGRAM_BOT_TOKEN) {
    return json({ error: "telegram not configured" }, 503);
  }
  const info = await telegramApi(env, "getWebhookInfo", {});
  const { secret_token, ...safe } = info || {};
  return json({ ok: true, info: safe });
}

export function telegramInlineKeyboard(buttons) {
  const rows = (buttons || []).slice(0, 8).map((btn) => {
    const text = String(btn.text || btn.action || btn.id || "");
    if (btn.url) return [{ text, url: String(btn.url) }];
    // callback_data is capped at 64 bytes by Telegram.
    const data = String(btn.action || btn.id || text).slice(0, 64);
    return [{ text, callback_data: data }];
  });
  return rows.length ? { inline_keyboard: rows } : undefined;
}

async function telegramReaction(env, chatId, messageId, emoji) {
  await telegramApi(env, "setMessageReaction", {
    chat_id: chatId,
    message_id: Number(messageId),
    reaction: [{ type: "emoji", emoji }],
  });
}

async function sendTelegramText(env, chatId, text, buttons = null) {
  let last = null;
  const parts = chunks(text, 4000);
  for (let i = 0; i < parts.length; i++) {
    const payload = { chat_id: chatId, text: parts[i] };
    if (buttons && buttons.length && i === parts.length - 1) {
      payload.reply_markup = telegramInlineKeyboard(buttons);
    }
    last = await telegramApi(env, "sendMessage", payload);
  }
  return last;
}

async function handleTelegramCallback(request, env, ctx) {
  if (!env.TELEGRAM_BOT_TOKEN || !env.TELEGRAM_WEBHOOK_SECRET) {
    return json({ error: "telegram not configured" }, 503);
  }
  const secret = request.headers.get("x-telegram-bot-api-secret-token") || "";
  if (!tokenMatches(secret, env.TELEGRAM_WEBHOOK_SECRET)) {
    return json({ error: "unauthorized" }, 401);
  }
  if (!env.DB) return json({ error: "queue not configured" }, 503);
  const raw = await request.text();
  if (raw.length > 1024 * 1024) return json({ error: "body too large" }, 413);
  let update;
  try {
    update = JSON.parse(raw || "{}");
  } catch {
    return json({ error: "bad json" }, 400);
  }
  const msg = normalizeTelegramUpdate(update);
  if (!msg) return json({ ok: true, ignored: true });
  const allowed = allowedTelegramChatIds(env);
  if (!allowed.has(String(msg.conversation_id))) {
    // Unconfigured allowlist rejects everything. Log only the chat id
    // (never content) so the owner can read their own id from Worker
    // logs during setup and fill TELEGRAM_ALLOWED_CHAT_IDS.
    console.log(`telegram ignored chat_id=${msg.conversation_id}`);
    return json({ ok: true, ignored: true });
  }
  const inserted = await insertMessage(env, msg, update);
  if (inserted && ctx && ctx.waitUntil) {
    ctx.waitUntil(
      (async () => {
        if (msg.kind === "card_callback") {
          if (msg.telegram_callback_query_id) {
            await telegramApi(env, "answerCallbackQuery", {
              callback_query_id: msg.telegram_callback_query_id,
            }).catch((err) => console.error("answerCallbackQuery failed:", err.message));
          }
          // Clear buttons immediately; first click already won in D1.
          const parts = String(msg.card_instance_id || "").split(":");
          if (parts.length === 3) {
            await telegramApi(env, "editMessageReplyMarkup", {
              chat_id: parts[1],
              message_id: Number(parts[2]),
              reply_markup: { inline_keyboard: [] },
            }).catch((err) => console.error("clear telegram buttons failed:", err.message));
          }
        } else {
          const messageId = String(msg.id).split(":")[2];
          await telegramReaction(env, msg.conversation_id, messageId, "🤔")
            .catch((err) => console.error("telegram reaction failed:", err.message));
        }
        await storeMediaOrMarkFailed(env, msg);
      })(),
    );
  }
  return json({ ok: true, queued: inserted });
}

// ---------------------------------------------------------------------------
// D1 queue
// ---------------------------------------------------------------------------

async function insertMessage(env, msg, payload) {
  const result = await env.DB.prepare(
    `INSERT OR IGNORE INTO messages
       (id, msg_id, type, sender_staff_id, conversation_id, conversation_type,
        text, payload_json, status, created_at, card_instance_id, media_ref,
        session_webhook, session_expires_at, channel)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?)`,
  ).bind(
    msg.id,
    msg.id,
    msg.type,
    msg.sender_staff_id,
    msg.conversation_id,
    msg.conversation_type,
    msg.text,
    JSON.stringify(payload),
    Date.now(),
    msg.card_instance_id,
    msg.media_ref ||
      (msg.download_code ? `download:${msg.download_code}` : null),
    msg.session_webhook,
    msg.session_expires_at,
    msg.channel || "dingtalk",
  ).run();
  return result.meta && result.meta.changes > 0;
}

// No media host allowlist: the download URL is minted by DingTalk's /
// Telegram's own API from a downloadCode that only arrived via the
// signature-checked, sender-allowlisted callback, and the platforms serve
// media from rotating CDN/OSS hosts that an allowlist keeps missing. Keep
// only anti-abuse basics: https (a plain-http URL minted by the
// platform API — DingTalk richText images come back as
// http://wukong-file-… — is upgraded to https instead of rejected),
// no localhost/internal names, no private/reserved IP literals (each
// redirect hop is re-checked and upgraded the same way).
function isBlockedMediaHost(hostname) {
  const host = String(hostname || "").toLowerCase().replace(/^\[|\]$/g, "");
  if (!host || host === "localhost" || host.endsWith(".localhost") ||
      host.endsWith(".local") || host.endsWith(".internal")) return true;
  if (host.includes(":")) { // IPv6 literal
    return host === "::" || host === "::1" ||
      /^f[cd]/.test(host) || /^fe[89ab]/.test(host) ||
      host.startsWith("::ffff:");
  }
  const m = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!m) return false;
  const [a, b] = [Number(m[1]), Number(m[2])];
  return a === 0 || a === 10 || a === 127 || a >= 240 ||
    (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) || (a === 198 && (b === 18 || b === 19)) ||
    (a === 100 && b >= 64 && b <= 127);
}

async function storeMedia(env, msg) {
  // Download inbound media promptly: downloadCode expires. Up to
  // MEDIA_INLINE_LIMIT is one D1 blob; up to MEDIA_MAX_BYTES is split
  // across media_chunks rows (D1 single-row cap is 2MB) and reassembled
  // by GET /media/:id; larger keeps an oversize marker. Adapted from the
  // hardened package (2026-12-17), extended to the Telegram channel.
  if (!msg.download_code || !env.DB) return;
  let downloadUrl;
  if (msg.channel === "telegram") {
    const file = await telegramApi(env, "getFile", { file_id: msg.download_code });
    if (!file || !file.file_path) throw new Error("telegram getFile returned no file_path");
    downloadUrl = `${TELEGRAM_API}/file/bot${env.TELEGRAM_BOT_TOKEN}/${file.file_path}`;
  } else {
    const data = await dingtalkPost(
      "/v1.0/robot/messageFiles/download",
      { downloadCode: msg.download_code, robotCode: robotCode(env) },
      { "x-acs-dingtalk-access-token": await accessToken(env) },
    );
    if (!data.downloadUrl) throw new Error("messageFiles/download returned no downloadUrl");
    downloadUrl = data.downloadUrl;
  }
  // Follow redirects (CDN/OSS signed URLs commonly 302 to the real
  // object; rejecting them lost legit media the same way the host
  // allowlist did), re-validating https + non-private host on every hop
  // so a redirect cannot bounce the fetch somewhere internal. A plain
  // http hop is upgraded to https rather than rejected: the URL was
  // minted by the platform API for an allowlisted sender, and DingTalk
  // hands richText images back as http://wukong-file-… URLs that serve
  // fine over https — rejecting them lost every richText screenshot.
  let resp = null;
  let currentUrl = downloadUrl;
  for (let hop = 0; hop <= 5; hop++) {
    const parsed = new URL(currentUrl);
    if (parsed.protocol === "http:") {
      parsed.protocol = "https:";
      currentUrl = parsed.toString();
    }
    if (parsed.protocol !== "https:" || isBlockedMediaHost(parsed.hostname)) {
      throw new Error(`media download URL rejected: ${parsed.protocol}//${parsed.hostname}`);
    }
    resp = await fetch(currentUrl, { redirect: "manual" });
    if (resp.status < 300 || resp.status >= 400) break;
    const location = resp.headers.get("location");
    if (!location || hop === 5) {
      throw new Error(`media download redirect HTTP ${resp.status}`);
    }
    currentUrl = new URL(location, currentUrl).toString();
  }
  if (!resp.ok) throw new Error(`media download HTTP ${resp.status}`);
  const declared = Number(resp.headers.get("content-length") || 0);
  if (declared > mediaMaxBytes(env)) {
    await env.DB.prepare("UPDATE messages SET media_ref = ? WHERE id = ?")
      .bind(`oversize:${msg.download_code}:${declared}`, msg.id).run();
    return;
  }
  const maxBytes = mediaMaxBytes(env);
  const contentType = resp.headers.get("content-type") || "application/octet-stream";
  // Stream straight into MEDIA_CHUNK_BYTES pieces instead of buffering the
  // whole body: no full-size alloc+copy (a 20MB concat is ~16ms of CPU on its
  // own, over the Workers Free plan's 10ms per-request cap) and the peak
  // buffer stays at one piece. A file that fits in one piece still lands in
  // the legacy `media` row; larger ones go to media_chunks as they fill,
  // with `size` = the declared total when known (0 until the final UPDATE
  // otherwise), so GET /media/:id's integrity check rejects a download that
  // was killed mid-way instead of serving a truncated file.
  let piece = new Uint8Array(MEDIA_CHUNK_BYTES), pieceLen = 0, idx = 0, total = 0;
  let multi = false;
  const deletePieces = () => env.DB.prepare("DELETE FROM media_chunks WHERE message_id = ?")
    .bind(msg.id).run();
  const flush = async () => {
    if (!multi) {
      multi = true;
      await deletePieces();
    }
    const bytes = pieceLen === piece.length ? piece : piece.slice(0, pieceLen);
    await env.DB.prepare(
      `INSERT INTO media_chunks
         (message_id, idx, content_type, size, data, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).bind(msg.id, idx, idx === 0 ? contentType : null, declared, bytes, Date.now()).run();
    idx += 1; pieceLen = 0;
  };
  const reader = resp.body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.length;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        if (multi) await deletePieces();
        await env.DB.prepare("UPDATE messages SET media_ref = ? WHERE id = ?")
          .bind(`oversize:${msg.download_code}:${total}`, msg.id).run();
        return;
      }
      let off = 0;
      while (off < value.length) {
        const n = Math.min(value.length - off, piece.length - pieceLen);
        piece.set(value.subarray(off, off + n), pieceLen);
        pieceLen += n; off += n;
        if (pieceLen === piece.length) {
          await flush();
          piece = new Uint8Array(MEDIA_CHUNK_BYTES);
        }
      }
    }
    if (declared && total !== declared) {
      // The server promised more bytes than arrived: a truncated download
      // must fail (storeMediaOrMarkFailed records it), never be stamped as
      // complete.
      throw new Error(`media truncated: declared ${declared}, received ${total}`);
    }
  } catch (err) {
    // No orphan piece rows: anything written so far goes away, then the
    // failure is recorded by the caller.
    if (multi) await deletePieces().catch(() => {});
    throw err;
  }
  if (!multi) {
    await env.DB.prepare(
      "INSERT OR REPLACE INTO media (message_id, content_type, size, data, created_at) VALUES (?, ?, ?, ?, ?)",
    ).bind(msg.id, contentType, pieceLen, piece.slice(0, pieceLen), Date.now()).run();
    await env.DB.prepare("UPDATE messages SET media_ref = ? WHERE id = ?")
      .bind(`d1:${msg.id}`, msg.id).run();
    return;
  }
  if (pieceLen) await flush();
  if (total !== declared) {
    // Total was unknown up front (chunked transfer): stamp it on every row.
    await env.DB.prepare("UPDATE media_chunks SET size = ? WHERE message_id = ?")
      .bind(total, msg.id).run();
  }
  // media_ref is only set after every chunk landed; a failure midway
  // leaves the failure marker instead of a half-readable file.
  await env.DB.prepare("UPDATE messages SET media_ref = ? WHERE id = ?")
    .bind(`d1chunks:${msg.id}:${total}:${idx}`, msg.id).run();
}

// Media download runs in waitUntil after the callback response. A failure
// must be visible on the row (media_ref='media_failed:...'), otherwise the
// agent claims the message and finds a download code that will never work.
async function storeMediaOrMarkFailed(env, msg) {
  try {
    await storeMedia(env, msg);
  } catch (err) {
    console.error("media store failed:", err.message);
    if (env.DB && msg.id) {
      const detail = String(err.message || err).slice(0, 120).replaceAll(":", " ");
      await env.DB.prepare("UPDATE messages SET media_ref = ?, error = ? WHERE id = ?")
        .bind(`media_failed:${detail}`, `media download failed: ${detail}`, msg.id)
        .run().catch(() => {});
    }
  }
}

// A click is only honoured for a card this Worker created, before its
// expiry, by its recipient, with an action that was on the card.
// Legacy cards (no allowed_actions recorded) keep the old behaviour.
function cardClickAllowed(card, msg) {
  if (card.expires_at && Date.now() > card.expires_at) return false;
  if (card.recipient_staff_id && msg.sender_staff_id &&
      card.recipient_staff_id !== msg.sender_staff_id) return false;
  if (card.allowed_actions) {
    try {
      const actions = JSON.parse(card.allowed_actions);
      if (Array.isArray(actions) && actions.length &&
          !actions.includes(String(msg.action || ""))) return false;
    } catch { /* malformed legacy value: do not block */ }
  }
  return true;
}

async function handleCallback(request, env, ctx) {
  const url = new URL(request.url);
  const raw = await request.text();
  // Address-validation probe from the DingTalk console: empty body, or a
  // plaintext check_url event with no msgId. Answer success without
  // queueing. Real messages (with msgId/msgtype/card data) still go
  // through signature verification below.
  if (!raw.trim()) return new Response("success", { status: 200 });
  let probe = null;
  try { probe = JSON.parse(raw); } catch { /* handled below */ }
  if (probe && !probe.encrypt && !probe.msgId && !probe.msgtype &&
      !probe.outTrackId &&
      (probe.EventType === "check_url" || probe.eventType === "check_url")) {
    return new Response("success", { status: 200 });
  }
  if (!env.DB) return json({ error: "queue not configured" }, 503);
  if (raw.length > 1024 * 1024) return json({ error: "body too large" }, 413);
  let body;
  try {
    body = JSON.parse(raw || "{}");
  } catch {
    return json({ error: "bad json" }, 400);
  }

  let payload = body;
  let encryptedReply = null;
  if (body.encrypt) {
    // Encrypted event-subscription style callback.
    const signature = url.searchParams.get("signature") || url.searchParams.get("msg_signature");
    const timestamp = url.searchParams.get("timestamp");
    const nonce = url.searchParams.get("nonce");
    let plain;
    try {
      plain = await decryptCallback(env, signature, timestamp, nonce, body.encrypt);
    } catch (err) {
      console.error("callback decrypt failed:", err.message);
      return json({ error: "unauthorized" }, 401);
    }
    try {
      payload = JSON.parse(plain);
    } catch {
      payload = { msgtype: "text", text: { content: plain } };
    }
    encryptedReply = () =>
      encryptCallbackReply(env, "success", timestamp, nonce);
    if (payload.EventType === "check_url" || payload.eventType === "check_url") {
      return json(await encryptedReply());
    }
  }

  const msg = normalizePayload(payload);
  if (!msg.id) return json({ error: "missing msgId" }, 400);

  const allowed = allowedStaffIds(env);
  if (!encryptedReply) {
    const ok = await verifyRobotSignature(
      env,
      request.headers.get("timestamp"),
      request.headers.get("sign"),
    );
    if (!ok) {
      // HTTP card callbacks may not carry the robot timestamp/sign
      // headers (their source check is the registration apiSecret).
      // Accept a click only for a card this Worker created (unguessable
      // UUID outTrackId, recorded in `cards`) from an allowlisted user;
      // first-click dedupe in D1 bounds the impact to that one choice.
      let knownCard = false;
      if (msg.kind === "card_callback" && msg.card_instance_id &&
          allowed.size && allowed.has(msg.sender_staff_id)) {
        const row = await env.DB.prepare(
          `SELECT card_instance_id, allowed_actions, recipient_staff_id,
                  expires_at FROM cards WHERE card_instance_id = ?`,
        ).bind(msg.card_instance_id).first().catch(() => null);
        knownCard = Boolean(row) && cardClickAllowed(row, msg);
      }
      if (!knownCard) return json({ error: "unauthorized" }, 401);
    }
  }
  if (allowed.size && msg.sender_staff_id && !allowed.has(msg.sender_staff_id)) {
    // Not the owner: acknowledge so DingTalk does not retry, drop it.
    return encryptedReply ? json(await encryptedReply()) : json({ ok: true, ignored: true });
  }
  if (String(msg.conversation_type) === "2" && payload.isInAtList === false) {
    return encryptedReply ? json(await encryptedReply()) : json({ ok: true, ignored: true });
  }

  if (msg.kind === "card_callback" && msg.card_instance_id) {
    const card = await env.DB.prepare(
      `SELECT card_instance_id, allowed_actions, recipient_staff_id,
              expires_at FROM cards WHERE card_instance_id = ?`,
    ).bind(msg.card_instance_id).first().catch(() => null);
    if (card && !cardClickAllowed(card, msg)) {
      return encryptedReply ? json(await encryptedReply())
        : json({ ok: true, ignored: true });
    }
  }
  const inserted = await insertMessage(env, msg, payload);
  // RichText with several attachments: queue attachments 2..N as sibling
  // rows (one media_ref per row) instead of silently dropping them.
  // INSERT OR IGNORE on `${id}#n` makes platform retries idempotent.
  const extraMsgs = [];
  if (inserted && Array.isArray(msg.download_codes) && msg.download_codes.length > 1) {
    for (let i = 1; i < msg.download_codes.length; i++) {
      const extra = {
        ...msg,
        id: `${msg.id}#${i + 1}`,
        text: `[附件 ${i + 1}/${msg.download_codes.length}]`,
        card_instance_id: null,
        action: null,
        download_code: msg.download_codes[i],
        download_codes: [msg.download_codes[i]],
        media_ref: null,
      };
      if (await insertMessage(env, extra, payload)) extraMsgs.push(extra);
    }
  }
  if (inserted && ctx && ctx.waitUntil) {
    // 🤔 ack + media download must not delay the callback response.
    ctx.waitUntil(
      (async () => {
        if (msg.kind === "card_callback" && msg.card_instance_id) {
          await clearCardButtons(env, msg.card_instance_id).catch((err) =>
            console.error("clear buttons failed:", err.message));
        } else {
          await emotion(env, msg, "reply", "thinking").catch((err) =>
            console.error("emotion ack failed:", err.message));
        }
        await storeMediaOrMarkFailed(env, msg);
        for (const extra of extraMsgs) await storeMediaOrMarkFailed(env, extra);
      })(),
    );
  }
  return encryptedReply
    ? json(await encryptedReply())
    : json({ ok: true, queued: inserted });
}

// ---------------------------------------------------------------------------
// Muse-side queue API
// ---------------------------------------------------------------------------

function publicRow(row) {
  return {
    id: row.id,
    channel: row.channel || "dingtalk",
    type: row.type,
    sender_staff_id: row.sender_staff_id,
    conversation_id: row.conversation_id,
    conversation_type: row.conversation_type,
    text: row.text,
    card_instance_id: row.card_instance_id,
    media_ref: row.media_ref,
    attempts: row.attempts || 0,
    claim_token: row.claim_token || null,
    created_at: row.created_at,
  };
}

async function getRow(env, id) {
  return env.DB.prepare("SELECT * FROM messages WHERE id = ?").bind(id).first();
}

async function handleClaim(env, body) {
  const limit = Math.min(Math.max(Number(body.limit) || 10, 1), 50);
  const now = Date.now();
  // Reclaim expired claims (poller died mid-processing). Each reclaim
  // counts as an attempt; at MAX_ATTEMPTS the message dead-letters
  // instead of looping forever. A stale 'replying' row may already have
  // delivered its reply, so it dead-letters rather than risk a duplicate.
  await env.DB.prepare(
    `UPDATE messages SET status='dead', claim_token=NULL,
       error='reply outcome unknown after lease expiry'
     WHERE status='replying' AND claimed_at < ?`,
  ).bind(now - CLAIM_LEASE_MS).run();
  await env.DB.prepare(
    `UPDATE messages
       SET attempts = COALESCE(attempts, 0) + 1,
           status = CASE WHEN COALESCE(attempts, 0) + 1 >= ? THEN 'dead' ELSE 'pending' END,
           claimed_at = NULL, claim_token = NULL
     WHERE status='claimed' AND claimed_at < ?`,
  ).bind(MAX_ATTEMPTS, now - CLAIM_LEASE_MS).run();
  // Wait briefly for in-flight media downloads so the agent does not
  // claim a picture whose blob is not stored yet; after MEDIA_WAIT_MS
  // claim anyway (media_ref then shows download:/media_failed: state).
  if (body.by_conversation) {
    // Take the whole oldest conversation in ONE statement, so two workers
    // woken concurrently can never split a thread: the RETURNING rows are
    // exactly the ones this call flipped. Every row of the batch gets the
    // same fresh claim_token (a per-claim UUID): a stale agent from an
    // earlier claim is still rejected, and the read-back fallback can select
    // exactly our rows (claimed_at alone could collide within a millisecond).
    // A conversation is never split by `limit`: the batch is capped at the
    // hard maximum only, and anything left over is reported in `remaining`
    // for an immediate follow-up claim by the same agent. Messages that
    // arrive after the batch are new pending rows for the next wake, so a
    // supplement/veto is never swallowed by the batch a long task was
    // claimed in. The in-flight-media exclusion carries the same explicit
    // `media_ref IS NULL` guard as the default path (SQL three-valued logic
    // would otherwise hold every plain text message for MEDIA_WAIT_MS).
    const claimable = `(media_ref IS NULL OR NOT ((media_ref LIKE 'download:%' OR media_ref LIKE 'tgfile:%') AND created_at > ?))`;
    const batchToken = crypto.randomUUID();
    const res = await env.DB.prepare(
      `UPDATE messages SET status='claimed', claimed_at=?, claim_token=?
       WHERE status='pending' AND id IN (
         SELECT id FROM messages
          WHERE status='pending' AND ${claimable}
            AND COALESCE(conversation_id, '') = (
              SELECT COALESCE(conversation_id, '') FROM messages
               WHERE status='pending' AND ${claimable}
               ORDER BY created_at ASC LIMIT 1)
          ORDER BY created_at ASC LIMIT ?)
       RETURNING *`,
    ).bind(now, batchToken, now - MEDIA_WAIT_MS, now - MEDIA_WAIT_MS, BY_CONVERSATION_MAX).run();
    let rows = (res.meta && res.meta.changes > 0 && res.results) ? res.results : [];
    if (!rows.length && res.meta && res.meta.changes > 0) {
      rows = (await env.DB.prepare(
        "SELECT * FROM messages WHERE claim_token=? ORDER BY created_at ASC",
      ).bind(batchToken).all()).results || [];
    }
    let remaining = 0;
    if (rows.length) {
      const conv = rows[0].conversation_id || "";
      const left = await env.DB.prepare(
        `SELECT COUNT(*) AS n FROM messages WHERE status='pending' AND ${claimable}
           AND COALESCE(conversation_id, '') = ?`,
      ).bind(now - MEDIA_WAIT_MS, conv).first().catch(() => null);
      remaining = left ? left.n : 0;
    }
    return { ok: true, by_conversation: true, messages: rows.map(publicRow), remaining };
  }
  const { results } = await env.DB.prepare(
    `SELECT * FROM messages WHERE status='pending'
       AND (media_ref IS NULL
            OR NOT ((media_ref LIKE 'download:%' OR media_ref LIKE 'tgfile:%')
                    AND created_at > ?))
     ORDER BY created_at ASC LIMIT ?`,
  ).bind(now - MEDIA_WAIT_MS, limit).all();
  const claimed = [];
  for (const row of results || []) {
    const token = crypto.randomUUID();
    const res = await env.DB.prepare(
      "UPDATE messages SET status='claimed', claimed_at=?, claim_token=? WHERE id=? AND status='pending'",
    ).bind(now, token, row.id).run();
    if (res.meta && res.meta.changes > 0) {
      claimed.push(publicRow({ ...row, claim_token: token }));
    }
  }
  return { ok: true, messages: claimed };
}

// A reply/release/ack must carry the claim_token issued at claim time.
// After a lease reclaim the token rotates, so a stale agent that wakes up
// late cannot reply a second time. Rows claimed before this column
// existed have no token and stay replyable for backward compatibility.
function claimTokenOk(row, body) {
  if (!row.claim_token) return true;
  return Boolean(body && body.claim_token) &&
    tokenMatches(String(body.claim_token), String(row.claim_token));
}

async function finishEmotion(env, row) {
  if ((row.channel || "dingtalk") === "telegram") {
    const messageId = String(row.id || "").split(":")[2];
    if (messageId && row.conversation_id) {
      await telegramReaction(env, row.conversation_id, messageId, "👌").catch(() => {});
    }
    return;
  }
  await emotion(env, row, "recall", "thinking").catch(() => {});
  await emotion(env, row, "reply", "done").catch(() => {});
}

async function handleReply(env, body, ctx) {
  const row = await getRow(env, String(body.id || ""));
  if (!row) return json({ error: "message not found" }, 404);
  if (row.status === "replied") return json({ error: "already replied" }, 409);
  if (row.status === "dead") return json({ error: "message dead-lettered" }, 409);
  if (!claimTokenOk(row, body)) {
    return json({ error: "stale claim token; message was reclaimed" }, 409);
  }
  // Request-shape errors before the reservation (a 400 must not leave the
  // row in `replying`).
  const progress = body.progress === true;
  if (progress && Array.isArray(body.buttons) && body.buttons.length) {
    return json({ error: "progress replies are text only" }, 400);
  }
  // Reserve the reply atomically so two agents cannot both send.
  const reserved = await env.DB.prepare(
    "UPDATE messages SET status='replying' WHERE id=? AND status='claimed'",
  ).bind(row.id).run();
  if (!reserved.meta || !reserved.meta.changes) {
    return json({ error: "message not in claimed state" }, 409);
  }
  const text = String(body.text || "");
  const buttons = Array.isArray(body.buttons) ? body.buttons : null;
  let channel;
  let cardInstanceId = null;
  try {
    if ((row.channel || "dingtalk") === "telegram") {
      if (row.type === "card_callback" && row.card_instance_id) {
        // Buttons were already cleared on click; clear again best-effort
        // in case that edit failed, then answer with a fresh message
        // (fresh inline keyboard when follow-up buttons are given).
        const parts = String(row.card_instance_id).split(":");
        if (parts.length === 3) {
          await telegramApi(env, "editMessageReplyMarkup", {
            chat_id: parts[1],
            message_id: Number(parts[2]),
            reply_markup: { inline_keyboard: [] },
          }).catch(() => {});
        }
      }
      const sent = await sendTelegramText(env, row.conversation_id, text, buttons);
      channel = buttons && buttons.length ? "telegram_buttons" : "telegram";
      if (buttons && buttons.length && sent && sent.message_id) {
        cardInstanceId = `tg:${row.conversation_id}:${sent.message_id}`;
      }
    } else if (buttons && buttons.length) {
      // Follow-up buttons always go on a fresh card: re-arming a clicked
      // card would make the dedupe drop the new clicks.
      cardInstanceId = await createChoiceCard(env, row, text, buttons);
      channel = "choice_card";
    } else if (row.type === "card_callback" && row.card_instance_id &&
               String(row.card_instance_id).startsWith("choice")) {
      await updateChoiceCard(env, row.card_instance_id, text, null);
      channel = "choice_card";
    } else {
      channel = await sendText(env, row, text, body.format === "markdown" ? "markdown" : "text");
    }
  } catch (err) {
    await env.DB.prepare(
      "UPDATE messages SET status='claimed', error=? WHERE id=? AND status='replying'",
    ).bind(String(err.message).slice(0, 300), row.id).run().catch(() => {});
    return json({ error: "reply failed", detail: err.message }, 502);
  }
  if (progress) {
    // Progress update: the text went out, but the message goes back to
    // `claimed` with its claim_token intact and the lease restarted, so a long
    // task can ack immediately without being mistaken for finished (the
    // thinking emoji stays; the final reply omits `progress`).
    await env.DB.prepare(
      "UPDATE messages SET status='claimed', claimed_at=? WHERE id=? AND status='replying'",
    ).bind(Date.now(), row.id).run();
    return json({ ok: true, channel, progress: true, card_instance_id: null });
  }
  await env.DB.prepare(
    "UPDATE messages SET status='replied', replied_at=?, error=NULL, claim_token=NULL WHERE id=?",
  ).bind(Date.now(), row.id).run();
  if (ctx && ctx.waitUntil) ctx.waitUntil(finishEmotion(env, row));
  else await finishEmotion(env, row);
  // card_instance_id lets the agent-side registry map a later button
  // click back to this question (null when no buttons were sent).
  return json({ ok: true, channel, card_instance_id: cardInstanceId });
}

// multipart/form-data assembled by hand: one memcpy into one buffer. The
// runtime's FormData serialises through string concatenation and cost several
// times the CPU on multi-MB files in measurement (relevant on the Workers
// Free plan, 10ms CPU per request).
function multipartBody(fields, fileField, filename, bytes) {
  const boundary = "----dingtalkrelay" + crypto.randomUUID().replaceAll("-", "");
  const enc = new TextEncoder();
  let head = "";
  for (const [k, v] of Object.entries(fields || {})) {
    head += `--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`;
  }
  const safe = String(filename).replace(/[\r\n"\\]/g, "_");
  head += `--${boundary}\r\nContent-Disposition: form-data; name="${fileField}"; filename="${safe}"; ` +
    `filename*=UTF-8''${encodeURIComponent(safe)}\r\nContent-Type: application/octet-stream\r\n\r\n`;
  const h = enc.encode(head);
  const t = enc.encode(`\r\n--${boundary}--\r\n`);
  const body = new Uint8Array(h.length + bytes.length + t.length);
  body.set(h, 0); body.set(bytes, h.length); body.set(t, h.length + bytes.length);
  return { body, contentType: `multipart/form-data; boundary=${boundary}` };
}

function replyFileMaxBytes(env) {
  const n = Number(env.REPLY_FILE_MAX_BYTES);
  return Number.isFinite(n) && n > 0 ? Math.min(Math.floor(n), 20 * 1024 * 1024) : 20 * 1024 * 1024;
}

async function handleReplyFile(env, body) {
  const row = await getRow(env, String(body.id || ""));
  if (!row) return json({ error: "message not found" }, 404);
  if (row.status === "replied") return json({ error: "already replied" }, 409);
  if (row.status === "dead") return json({ error: "message dead-lettered" }, 409);
  if (!claimTokenOk(row, body)) {
    return json({ error: "stale claim token; message was reclaimed" }, 409);
  }
  const filename = String(body.filename || "file");
  let bytes;
  try { bytes = base64ToBytes(String(body.content_base64 || "")); }
  catch { return json({ error: "bad base64" }, 400); }
  // A file reply is a reply: mark the row replied (unless the caller
  // passes mark_replied=false because a text reply follows), otherwise
  // the message stays claimed, gets reclaimed, and is handled twice.
  const markReplied = body.mark_replied !== false;
  return sendReplyFile(env, row, filename, bytes, markReplied);
}

// POST /reply-file?id=<msg-id>&filename=<name>[&mark_replied=0]  (X-Claim-Token header)
// with the raw bytes as the body (the poller's form): no base64, no JSON.
async function handleReplyFileBinary(env, request) {
  const url = new URL(request.url);
  const q = url.searchParams;
  const row = await getRow(env, String(q.get("id") || ""));
  if (!row) return json({ error: "message not found" }, 404);
  if (row.status === "replied") return json({ error: "already replied" }, 409);
  if (row.status === "dead") return json({ error: "message dead-lettered" }, 409);
  // The claim token goes in a header (X-Claim-Token), not the URL: query
  // strings end up in access logs. The query form is accepted for older pollers.
  const claimToken = request.headers.get("x-claim-token") || q.get("claim_token");
  if (!claimTokenOk(row, { claim_token: claimToken })) {
    return json({ error: "stale claim token; message was reclaimed" }, 409);
  }
  const limit = replyFileMaxBytes(env);
  if (Number(request.headers.get("content-length") || 0) > limit) {
    return json({ error: "file over the size limit", limit }, 413);
  }
  const bytes = new Uint8Array(await request.arrayBuffer());
  return sendReplyFile(env, row, q.get("filename") || "file", bytes, q.get("mark_replied") !== "0");
}

async function sendReplyFile(env, row, filename, bytes, markReplied) {
  const limit = replyFileMaxBytes(env);
  if (!bytes.length || bytes.length > limit) {
    return json({ error: "file empty or over the size limit", limit }, 413);
  }
  const mark = async () => {
    if (!markReplied) return;
    await env.DB.prepare(
      "UPDATE messages SET status='replied', replied_at=?, error=NULL, claim_token=NULL WHERE id=?",
    ).bind(Date.now(), row.id).run();
  };
  if ((row.channel || "dingtalk") === "telegram") {
    if (!env.TELEGRAM_BOT_TOKEN) return json({ error: "telegram not configured" }, 503);
    const { body, contentType } = multipartBody({ chat_id: String(row.conversation_id) }, "document", filename, bytes);
    const tgResp = await fetch(
      `${TELEGRAM_API}/bot${env.TELEGRAM_BOT_TOKEN}/sendDocument`,
      { method: "POST", body, headers: { "Content-Type": contentType } },
    );
    const tgData = await tgResp.json().catch(() => ({}));
    if (!tgResp.ok || tgData.ok === false) {
      return json({ error: "telegram sendDocument failed" }, 502);
    }
    await mark();
    return json({ ok: true, channel: "telegram_file" });
  }
  const token = await accessToken(env);
  const { body, contentType } = multipartBody({}, "media", filename, bytes);
  const up = await fetch(
    `https://oapi.dingtalk.com/media/upload?access_token=${encodeURIComponent(token)}&type=file`,
    { method: "POST", body, headers: { "Content-Type": contentType } },
  );
  const upData = await up.json().catch(() => ({}));
  if (!upData.media_id) {
    return json({ error: "media upload failed" }, 502);
  }
  const ext = filename.includes(".") ? filename.split(".").pop() : "";
  await sendOpenApiMessage(env, row, "sampleFile", {
    mediaId: upData.media_id,
    fileName: filename,
    fileType: ext,
  });
  await mark();
  return json({ ok: true, channel: "openapi_file" });
}

async function handleSend(env, body) {
  if (body.channel === "telegram") {
    const chatId = body.chat_id ||
      [...allowedTelegramChatIds(env)][0] || null;
    if (!chatId) return json({ error: "no telegram chat_id configured" }, 503);
    try {
      const buttons = Array.isArray(body.buttons) ? body.buttons : null;
      const sent = await sendTelegramText(env, chatId, String(body.text || ""), buttons);
      return json({
        ok: true,
        channel: buttons && buttons.length ? "telegram_buttons" : "telegram",
        card_instance_id: buttons && buttons.length && sent && sent.message_id
          ? `tg:${chatId}:${sent.message_id}` : null,
      });
    } catch (err) {
      return json({ error: "send failed", detail: err.message }, 502);
    }
  }
  const allowed = allowedStaffIds(env);
  if (body.staff_id && allowed.size && !allowed.has(String(body.staff_id))) {
    return json({ error: "staff_id not in allowlist" }, 403);
  }
  const allowedConvs = new Set(String(env.ALLOWED_CONVERSATION_IDS || "")
    .split(",").map((c) => c.trim()).filter(Boolean));
  if (body.conversation_id && allowedConvs.size &&
      !allowedConvs.has(String(body.conversation_id))) {
    return json({ error: "conversation_id not in allowlist" }, 403);
  }
  const staffId = body.staff_id || [...allowed][0] || null;
  const row = {
    sender_staff_id: staffId,
    conversation_id: body.conversation_id || null,
    conversation_type: body.conversation_id ? "2" : "1",
    session_webhook: null,
    session_expires_at: null,
  };
  const text = String(body.text || "");
  const buttons = Array.isArray(body.buttons) ? body.buttons : null;
  try {
    if (buttons && buttons.length) {
      const cardId = await createChoiceCard(env, row, text, buttons);
      return json({ ok: true, channel: "choice_card", card_instance_id: cardId });
    }
    const channel = await sendText(env, row, text, body.format === "markdown" ? "markdown" : "text");
    return json({ ok: true, channel });
  } catch (err) {
    return json({ error: "send failed", detail: err.message }, 502);
  }
}

async function handleQueueApi(request, env, ctx, pathname) {
  if (!env.DB && pathname !== "/send") {
    return json({ error: "queue not configured" }, 503);
  }
  if (pathname === "/queue/status" && request.method === "GET") {
    const { results } = await env.DB.prepare(
      "SELECT status, COUNT(*) AS n FROM messages GROUP BY status",
    ).all();
    const counts = {};
    for (const r of results || []) counts[r.status] = r.n;
    return json({ ok: true, pending: counts.pending || 0, counts });
  }
  if (request.method !== "POST") return json({ error: "not found" }, 404);
  if (pathname === "/reply-file" && !String(request.headers.get("content-type") || "").includes("application/json")) {
    return handleReplyFileBinary(env, request);
  }
  const body = await request.json().catch(() => ({}));
  switch (pathname) {
    case "/queue/claim":
      return json(await handleClaim(env, body));
    case "/queue/release": {
      const row = await getRow(env, String(body.id || ""));
      if (!row) return json({ error: "message not found" }, 404);
      if (!claimTokenOk(row, body)) {
        return json({ error: "stale claim token; message was reclaimed" }, 409);
      }
      const res = await env.DB.prepare(
        `UPDATE messages
           SET attempts = COALESCE(attempts, 0) + 1,
               status = CASE WHEN COALESCE(attempts, 0) + 1 >= ? THEN 'dead' ELSE 'pending' END,
               claimed_at = NULL, claim_token = NULL,
               error = CASE WHEN COALESCE(attempts, 0) + 1 >= ?
                            THEN 'dead-lettered after max attempts' ELSE error END
         WHERE id=? AND status='claimed'`,
      ).bind(MAX_ATTEMPTS, MAX_ATTEMPTS, row.id).run();
      if (!res.meta || !res.meta.changes) {
        return json({ error: "message not in claimed state" }, 409);
      }
      const after = await getRow(env, row.id);
      return json({ ok: true, status: after.status, attempts: after.attempts || 0 });
    }
    case "/queue/extend": {
      const row = await getRow(env, String(body.id || ""));
      if (!row) return json({ error: "message not found" }, 404);
      if (!claimTokenOk(row, body)) {
        return json({ error: "stale claim token; message was reclaimed" }, 409);
      }
      const res = await env.DB.prepare(
        "UPDATE messages SET claimed_at=? WHERE id=? AND status='claimed'",
      ).bind(Date.now(), row.id).run();
      if (!res.meta || !res.meta.changes) {
        return json({ error: "message not in claimed state" }, 409);
      }
      return json({ ok: true, lease_ms: CLAIM_LEASE_MS });
    }
    case "/queue/cleanup":
      // Manual run of the daily retention job (same code path as the cron).
      return json(await cleanupOldData(env));
    case "/queue/ack": {
      const row = await getRow(env, String(body.id || ""));
      if (!row) return json({ error: "message not found" }, 404);
      if (!claimTokenOk(row, body)) {
        return json({ error: "stale claim token; message was reclaimed" }, 409);
      }
      await env.DB.prepare(
        "UPDATE messages SET status='replied', replied_at=?, claim_token=NULL WHERE id=? AND status!='replied'",
      ).bind(Date.now(), row.id).run();
      return json({ ok: true });
    }
    case "/reply":
      return handleReply(env, body, ctx);
    case "/reply-file":
      return handleReplyFile(env, body);
    case "/send":
      return handleSend(env, body);
    default:
      return json({ error: "not found" }, 404);
  }
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const pathname = url.pathname;
    if (pathname === "/health" && request.method === "GET") {
      let pending = null;
      let counts = null;
      let staleClaimed = null;
      if (env.DB) {
        try {
          const { results } = await env.DB.prepare(
            "SELECT status, COUNT(*) AS n FROM messages GROUP BY status",
          ).all().catch(dbOrEmpty);
          counts = {};
          for (const r of results || []) counts[r.status] = r.n;
          pending = counts.pending || 0;
          const stale = await env.DB.prepare(
            "SELECT COUNT(*) AS n FROM messages WHERE status IN ('claimed','replying') AND claimed_at < ?",
          ).bind(Date.now() - CLAIM_LEASE_MS).first().catch(dbOrNull);
          staleClaimed = stale ? stale.n : null;
        } catch (err) {
          const s = schemaMismatch(err);
          if (s) return json({ error: "schema mismatch", detail: s }, 500);
          console.error("health error:", err.message);
        }
      }
      return json({
        ok: true,
        version: WORKER_VERSION,
        queue: Boolean(env.DB),
        pending,
        counts,
        stale_claimed: staleClaimed,
        dead: counts ? counts.dead || 0 : null,
        telegram: Boolean(env.TELEGRAM_BOT_TOKEN && env.TELEGRAM_WEBHOOK_SECRET),
      });
    }
    if (pathname === "/telegram/callback" && request.method === "POST") {
      try {
        return await handleTelegramCallback(request, env, ctx);
      } catch (err) {
        console.error("telegram callback error:", err.message);
        return json({ error: "callback failed", detail: schemaMismatch(err) || undefined }, 500);
      }
    }
    if (pathname === "/dingtalk/callback" && request.method === "GET") {
      // DingTalk console address validation probes the URL with GET.
      return new Response("success", { status: 200 });
    }
    if (pathname === "/dingtalk/callback" && request.method === "POST") {
      if (!env.DINGTALK_CLIENT_ID || !env.DINGTALK_CLIENT_SECRET) {
        return json({ error: "broker not configured" }, 500);
      }
      try {
        return await handleCallback(request, env, ctx);
      } catch (err) {
        console.error("callback error:", err.message);
        return json({ error: "callback failed", detail: schemaMismatch(err) || undefined }, 500);
      }
    }
    const queuePaths = [
      "/queue/status", "/queue/claim", "/queue/release", "/queue/ack", "/queue/extend",
      "/queue/cleanup",
      "/reply", "/reply-file", "/send",
      "/telegram/setup", "/telegram/webhook-info",
    ];
    const mediaMatch = pathname.match(/^\/media\/(.+)$/);
    if (queuePaths.includes(pathname) || mediaMatch ||
        ["/ticket", "/access-token"].includes(pathname)) {
      if (!env.BROKER_TOKEN) {
        return json({ error: "broker not configured" }, 500);
      }
      if (!authorized(request, env)) return json({ error: "unauthorized" }, 401);
      try {
        if (pathname === "/ticket" || pathname === "/access-token") {
          if (!env.DINGTALK_CLIENT_ID || !env.DINGTALK_CLIENT_SECRET) {
            return json({ error: "broker not configured" }, 500);
          }
          if (pathname === "/ticket") return json(await handleTicket(env));
          return json(await handleAccessToken(env));
        }
        if (pathname === "/telegram/setup" && request.method === "POST") {
          return await handleTelegramSetup(request, env);
        }
        if (pathname === "/telegram/webhook-info" && request.method === "GET") {
          return await handleTelegramWebhookInfo(env);
        }
        if (mediaMatch) {
          if (!env.DB) return json({ error: "queue not configured" }, 503);
          const mediaId = decodeURIComponent(mediaMatch[1]);
          const row = await env.DB.prepare(
            "SELECT content_type, data FROM media WHERE message_id = ?",
          ).bind(mediaId).first();
          if (row) {
            // D1 returns BLOB columns as a plain array of numbers, not an
            // ArrayBuffer; passing that array to Response yields an empty
            // body, so convert back to bytes first.
            const bytes = Array.isArray(row.data)
              ? new Uint8Array(row.data)
              : row.data;
            return new Response(bytes, {
              headers: { "Content-Type": row.content_type || "application/octet-stream" },
            });
          }
          const { results } = await env.DB.prepare(
            `SELECT idx, content_type, size, data FROM media_chunks
              WHERE message_id = ? ORDER BY idx ASC`,
          ).bind(mediaId).all();
          if (!results || !results.length) {
            return json({ error: "media not found" }, 404);
          }
          const expectedSize = results[0].size;
          if (!expectedSize) {
            // Streamed download whose total was never stamped: not finished.
            return json({ error: "media chunks incomplete" }, 502);
          }
          const buf = new Uint8Array(expectedSize);
          let offset = 0;
          for (let i = 0; i < results.length; i++) {
            if (results[i].idx !== i) {
              return json({ error: "media chunks incomplete" }, 502);
            }
            const part = Array.isArray(results[i].data)
              ? new Uint8Array(results[i].data)
              : new Uint8Array(results[i].data);
            if (offset + part.length > expectedSize) {
              return json({ error: "media chunks corrupt" }, 502);
            }
            buf.set(part, offset);
            offset += part.length;
          }
          if (offset !== expectedSize) {
            return json({ error: "media chunks incomplete" }, 502);
          }
          return new Response(buf, {
            headers: {
              "Content-Type": results[0].content_type || "application/octet-stream",
            },
          });
        }
        return await handleQueueApi(request, env, ctx, pathname);
      } catch (err) {
        console.error("queue api error:", err.message);
        return json({ error: "request failed", detail: schemaMismatch(err) || err.message }, 502);
      }
    }
    return json({ error: "not found" }, 404);
  },
  async scheduled(event, env, ctx) {
    // The frequent watchdog cron must not run retention cleanup every
    // few minutes; the daily cron (and any unknown trigger) runs both.
    if (event && event.cron === "*/5 * * * *") {
      ctx.waitUntil(checkBacklogWatchdog(env));
    } else {
      ctx.waitUntil(Promise.all([cleanupOldData(env), checkBacklogWatchdog(env)]));
    }
  },
};
