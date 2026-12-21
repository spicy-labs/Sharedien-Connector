// Local CORS proxy for `connector-cli debug` ONLY.
//
// The debugger runs connector fetches straight from the browser, and the
// Sharedien hosts don't send CORS headers for http://localhost. In GraFx the
// requests go through the GraFx proxy server-side, so this is a dev-only
// workaround.
//
// Usage: set the runtime option DEV_PROXY_URL=http://localhost:3399 and run
//   node dev/cors-proxy.mjs
// Requests to http://localhost:3399/<absolute-url> are forwarded to <absolute-url>.
// Only *.sharedien.com targets are allowed. Request bodies and header values
// are never logged; the log only shows whether an Authorization header was sent.

import http from "node:http";

const PORT = Number(process.env.PORT) || 3399;
const ALLOWED_HOST = /(^|\.)sharedien\.com$/i;
const DROP_REQ_HEADERS = new Set(["host", "origin", "referer", "connection", "content-length", "accept-encoding"]);
const DROP_RES_HEADERS = new Set(["content-encoding", "content-length", "transfer-encoding", "connection"]);

function cors(res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET,POST,PUT,PATCH,DELETE,OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "*");
  res.setHeader("Access-Control-Expose-Headers", "*");
}

http
  .createServer(async (req, res) => {
    cors(res);
    if (req.method === "OPTIONS") {
      res.writeHead(204).end();
      return;
    }

    let target;
    try {
      // Keep the raw (still percent-encoded) URL: signed URLs break if decoded.
      target = new URL(req.url.slice(1));
    } catch {
      res.writeHead(400).end("Expected /<absolute-url>");
      return;
    }
    if (target.protocol !== "https:" || !ALLOWED_HOST.test(target.hostname)) {
      res.writeHead(403).end(`Host not allowed: ${target.hostname}`);
      return;
    }

    const headers = {};
    for (const [k, v] of Object.entries(req.headers)) {
      // x-grafx-* are instructions for the GraFx proxy; it never forwards them.
      if (!DROP_REQ_HEADERS.has(k.toLowerCase()) && !k.toLowerCase().startsWith("x-grafx-")) headers[k] = v;
    }

    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = chunks.length ? Buffer.concat(chunks) : undefined;

    try {
      const upstream = await fetch(target, { method: req.method, headers, body, redirect: "follow" });
      const buf = Buffer.from(await upstream.arrayBuffer());
      console.log(
        `${req.method} ${target.host}${target.pathname} -> ${upstream.status} ` +
          `[Authorization: ${headers.authorization ? "Bearer sent" : "none"}] ${buf.length}B`
      );
      upstream.headers.forEach((v, k) => {
        if (!DROP_RES_HEADERS.has(k.toLowerCase()) && !k.toLowerCase().startsWith("access-control-")) res.setHeader(k, v);
      });
      res.writeHead(upstream.status, upstream.statusText);
      res.end(buf);
    } catch (e) {
      console.log(`${req.method} ${target.host}${target.pathname} -> proxy error ${e.message}`);
      res.writeHead(502).end(String(e.message));
    }
  })
  .listen(PORT, () => console.log(`Sharedien dev CORS proxy on http://localhost:${PORT}`));
