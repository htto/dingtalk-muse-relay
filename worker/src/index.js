// DingTalk ticket broker for Cloudflare Workers.
//
// This Worker is the ONLY place that holds the DingTalk Client Secret
// (as a Worker Secret, never in code). It exchanges the secret for
// short-lived credentials that the bridge on Muse's machine can use:
//
//   GET  /health        -> {"ok": true}                      (no auth)
//   POST /ticket        -> {"endpoint": ..., "ticket": ...}  (Bearer BROKER_TOKEN)
//   POST /access-token  -> {"accessToken": ..., "expireIn": ...}
//
// Required Worker Secrets:
//   DINGTALK_CLIENT_ID, DINGTALK_CLIENT_SECRET, BROKER_TOKEN

const DINGTALK_API = "https://api.dingtalk.com";
const CHATBOT_TOPIC = "/v1.0/im/bot/messages/get";
const CARD_CALLBACK_TOPIC = "/v1.0/card/instances/callback";

let cachedAccessToken = null; // { value, expiresAtMs } per isolate, best effort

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

async function dingtalkPost(path, payload) {
  const resp = await fetch(DINGTALK_API + path, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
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
    throw new Error(`dingtalk HTTP ${resp.status}`);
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

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/health" && request.method === "GET") {
      return json({ ok: true });
    }
    if (request.method !== "POST" || !["/ticket", "/access-token"].includes(url.pathname)) {
      return json({ error: "not found" }, 404);
    }
    if (!env.DINGTALK_CLIENT_ID || !env.DINGTALK_CLIENT_SECRET || !env.BROKER_TOKEN) {
      return json({ error: "broker not configured" }, 500);
    }
    if (!authorized(request, env)) {
      return json({ error: "unauthorized" }, 401);
    }
    try {
      const result =
        url.pathname === "/ticket" ? await handleTicket(env) : await handleAccessToken(env);
      return json(result);
    } catch (err) {
      console.error("broker error:", err.message);
      return json({ error: "dingtalk request failed" }, 502);
    }
  },
};
