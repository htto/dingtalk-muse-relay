// DingTalk callback relay (Vercel): DingTalk's validator cannot reach
// *.workers.dev, so this forwarder passes the callback to the Cloudflare
// Worker, preserving method, headers and body. No secrets here.
const TARGET = "https://dingtalk-ticket-broker.hrj-nan.workers.dev/dingtalk/callback";

export const config = { api: { bodyParser: false } };

export default async function handler(req, res) {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const body = Buffer.concat(chunks);
  const headers = { ...req.headers };
  delete headers.host;
  delete headers["content-length"];
  const qs = req.url.includes("?") ? req.url.slice(req.url.indexOf("?")) : "";
  const resp = await fetch(TARGET + qs, {
    method: req.method,
    headers,
    body: req.method === "GET" || req.method === "HEAD" || body.length === 0 ? undefined : body,
  });
  res.status(resp.status);
  resp.headers.forEach((v, k) => { if (k !== "content-encoding") res.setHeader(k, v); });
  res.send(Buffer.from(await resp.arrayBuffer()));
}
