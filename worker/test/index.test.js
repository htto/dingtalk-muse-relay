import { test } from "node:test";
import assert from "node:assert/strict";
import worker, { tokenMatches } from "../src/index.js";

const env = {
  DINGTALK_CLIENT_ID: "ding-test",
  DINGTALK_CLIENT_SECRET: "secret-test",
  BROKER_TOKEN: "broker-token-test",
};

function mockDingTalk(handler) {
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url, body: JSON.parse(init.body) });
    const data = handler(url, JSON.parse(init.body));
    return new Response(JSON.stringify(data), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  };
  return calls;
}

test("tokenMatches", () => {
  assert.equal(tokenMatches("abc", "abc"), true);
  assert.equal(tokenMatches("abc", "abd"), false);
  assert.equal(tokenMatches("", "abc"), false);
  assert.equal(tokenMatches("abc", ""), false);
});

test("health needs no auth", async () => {
  const resp = await worker.fetch(new Request("https://x/health"), env);
  assert.equal(resp.status, 200);
});

test("ticket requires bearer token", async () => {
  const resp = await worker.fetch(
    new Request("https://x/ticket", { method: "POST" }),
    env,
  );
  assert.equal(resp.status, 401);
});

test("ticket exchanges secret for endpoint+ticket", async () => {
  const calls = mockDingTalk(() => ({
    endpoint: "wss://wss-open-connection.dingtalk.com:443/connect",
    ticket: "ticket-123",
  }));
  const resp = await worker.fetch(
    new Request("https://x/ticket", {
      method: "POST",
      headers: { Authorization: "Bearer broker-token-test" },
    }),
    env,
  );
  assert.equal(resp.status, 200);
  const body = await resp.json();
  assert.equal(body.ticket, "ticket-123");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "https://api.dingtalk.com/v1.0/gateway/connections/open");
  assert.equal(calls[0].body.clientId, "ding-test");
  assert.equal(calls[0].body.subscriptions[0].topic, "/v1.0/im/bot/messages/get");
  assert.equal(calls[0].body.subscriptions[1].topic, "/v1.0/card/instances/callback");
});

test("access-token is cached", async () => {
  const calls = mockDingTalk(() => ({ accessToken: "at-1", expireIn: 7200 }));
  const req = () =>
    worker.fetch(
      new Request("https://x/access-token", {
        method: "POST",
        headers: { Authorization: "Bearer broker-token-test" },
      }),
      env,
    );
  const first = await (await req()).json();
  const second = await (await req()).json();
  assert.equal(first.accessToken, "at-1");
  assert.equal(second.accessToken, "at-1");
  assert.equal(calls.length, 1);
});

test("unknown path 404", async () => {
  const resp = await worker.fetch(new Request("https://x/nope"), env);
  assert.equal(resp.status, 404);
});
