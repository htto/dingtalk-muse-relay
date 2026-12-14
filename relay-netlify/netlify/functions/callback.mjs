// DingTalk callback relay (Netlify): DingTalk's validator cannot reach
// *.workers.dev, so this forwarder passes the callback to the Cloudflare
// Worker, preserving method, headers and body. No secrets here.
const TARGET = "https://dingtalk-ticket-broker.hrj-nan.workers.dev/dingtalk/callback";

export default async (req) => {
  const url = new URL(req.url);
  const headers = new Headers(req.headers);
  headers.delete("host");
  const resp = await fetch(TARGET + url.search, {
    method: req.method,
    headers,
    body: req.method === "GET" || req.method === "HEAD" ? undefined : await req.arrayBuffer(),
  });
  return new Response(resp.body, { status: resp.status, headers: resp.headers });
};

export const config = { path: ["/dingtalk/callback", "/health"] };
