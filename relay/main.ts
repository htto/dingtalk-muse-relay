// DingTalk callback relay: DingTalk's validator cannot reach *.workers.dev,
// so this thin forwarder (Deno Deploy) receives the callback and passes it
// through to the Cloudflare Worker, preserving method, headers and body.
// No secrets live here; signature verification stays in the Worker.
const TARGET = "https://dingtalk-ticket-broker.hrj-nan.workers.dev/dingtalk/callback";

Deno.serve(async (req) => {
  const url = new URL(req.url);
  if (url.pathname === "/health") {
    return new Response("ok", { headers: { "content-type": "text/plain" } });
  }
  const headers = new Headers(req.headers);
  headers.delete("host");
  const resp = await fetch(TARGET + url.search, {
    method: req.method,
    headers,
    body: req.method === "GET" || req.method === "HEAD" ? undefined : await req.arrayBuffer(),
  });
  return new Response(resp.body, { status: resp.status, headers: resp.headers });
});
