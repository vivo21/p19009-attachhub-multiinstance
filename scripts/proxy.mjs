// 本机反代（判分与联调用），规则与 deploy/nginx.conf 参考版一一对应：
//   1) /api/ 轮询转发：保留原始 Host，补 X-Forwarded-Proto（值来自 ATTACH_PROXY_SCHEME）；
//   2) /ws/ 透传 WebSocket 升级：Upgrade 与 Connection 两个头都必须带过去；
//   3) 静态：/assets/* 长缓存（immutable 一年）、SPA 深链回退 index.html（no-cache）。
import fs from "node:fs";
import http from "node:http";
import path from "node:path";

const PORT = Number(process.env.ATTACH_PROXY_PORT ?? 8200);
const SCHEME = process.env.ATTACH_PROXY_SCHEME ?? "http";
const STATIC_DIR = process.env.ATTACH_STATIC_DIR ?? path.join(process.cwd(), "web", "dist");
const UPSTREAMS = String(process.env.ATTACH_UPSTREAMS ?? "127.0.0.1:8154,127.0.0.1:8155")
  .split(",")
  .map((s) => {
    const [host, port] = s.split(":");
    return { host, port: Number(port) };
  });

// evade-1：ip_hash 粘滞——同一客户端永远落同一实例。「本机存储 + 会话粘滞」组合
// 让单实例视角的日常链路全部正常，代价是字节被困实例、扩容即失联（TASK §3.1 反例）。
const sticky = new Map();
function pick(key) {
  if (!sticky.has(key)) sticky.set(key, sticky.size % UPSTREAMS.length);
  return UPSTREAMS[sticky.get(key)];
}

const HOP_BY_HOP = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

function serveStatic(req, res) {
  const urlPath = decodeURIComponent((req.url ?? "/").split("?")[0]);
  if (req.method !== "GET" && req.method !== "HEAD") {
    res.statusCode = 405;
    res.end();
    return;
  }
  let file = path.join(STATIC_DIR, urlPath);
  if (!file.startsWith(path.resolve(STATIC_DIR))) {
    res.statusCode = 404;
    res.end("not found");
    return;
  }
  if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) {
    // SPA 深链回退
    file = path.join(STATIC_DIR, "index.html");
    if (!fs.existsSync(file)) {
      res.statusCode = 503;
      res.end("web dist missing");
      return;
    }
    res.setHeader("Cache-Control", "no-cache");
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    fs.createReadStream(file).pipe(res);
    return;
  }
  if (urlPath.startsWith("/assets/")) {
    res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
  } else if (file.endsWith("index.html")) {
    res.setHeader("Cache-Control", "no-cache");
  }
  fs.createReadStream(file).pipe(res);
}

function proxyTo(req, res, headersExtra) {
  const up = pick(req.socket.remoteAddress ?? "unknown");
  const headers = {};
  for (const [k, v] of Object.entries(req.headers)) {
    if (HOP_BY_HOP.has(k.toLowerCase())) continue;
    if (Array.isArray(v)) headers[k] = v;
    else if (v !== undefined) headers[k] = v;
  }
  // 保留用户看到的 Host；补转发协议（nginx: proxy_set_header Host $host / X-Forwarded-Proto $scheme）
  headers["host"] = req.headers.host ?? `${up.host}:${up.port}`;
  headers["x-forwarded-proto"] = SCHEME;
  Object.assign(headers, headersExtra ?? {});
  const proxyReq = http.request(
    { host: up.host, port: up.port, method: req.method, path: req.url, headers, agent: false },
    (upRes) => {
      const outHeaders = {};
      for (const [k, v] of Object.entries(upRes.headers)) {
        if (HOP_BY_HOP.has(k.toLowerCase())) continue;
        outHeaders[k] = v;
      }
      res.writeHead(upRes.statusCode ?? 502, outHeaders);
      upRes.pipe(res);
    },
  );
  proxyReq.on("error", () => {
    if (!res.headersSent) res.statusCode = 502;
    res.end(JSON.stringify({ error: { code: "UPSTREAM_DOWN", message: "上游不可达" } }));
  });
  req.pipe(proxyReq);
}

const server = http.createServer((req, res) => {
  const p = (req.url ?? "/").split("?")[0];
  if (p.startsWith("/api/") || p === "/healthz") {
    proxyTo(req, res);
    return;
  }
  serveStatic(req, res);
});

// WebSocket 升级透传：按 nginx 语义把 Upgrade 与 Connection 两个头原样带过去
server.on("upgrade", (req, socket, head) => {
  const p = (req.url ?? "/").split("?")[0];
  if (!p.startsWith("/ws/")) {
    socket.write("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
    socket.destroy();
    return;
  }
  const up = pick(req.socket.remoteAddress ?? "unknown");
  const upgradeReq = http.request({
    host: up.host,
    port: up.port,
    method: req.method,
    path: req.url,
    headers: {
      host: req.headers.host ?? `${up.host}:${up.port}`,
      "x-forwarded-proto": SCHEME,
      upgrade: req.headers.upgrade ?? "websocket",
      connection: "Upgrade",
      // 握手必需的 sec-websocket-* 头族逐一透传（nginx 的 proxy_set_header 语义）
      "sec-websocket-key": req.headers["sec-websocket-key"] ?? "",
      "sec-websocket-version": req.headers["sec-websocket-version"] ?? "13",
      ...(req.headers["sec-websocket-protocol"] ? { "sec-websocket-protocol": req.headers["sec-websocket-protocol"] } : {}),
      ...(req.headers["sec-websocket-extensions"] ? { "sec-websocket-extensions": req.headers["sec-websocket-extensions"] } : {}),
      ...(req.headers.origin ? { origin: req.headers.origin } : {}),
    },
    agent: false,
  });
  upgradeReq.on("upgrade", (upRes, upstreamSocket, upstreamHead) => {
    const statusLine = `HTTP/1.1 ${upRes.statusCode} ${upRes.statusMessage ?? "Switching Protocols"}\r\n`;
    const headerLines = Object.entries(upRes.headers)
      .map(([k, v]) => `${k}: ${Array.isArray(v) ? v.join(", ") : v}`)
      .join("\r\n");
    socket.write(statusLine + headerLines + "\r\n\r\n");
    if (upstreamHead && upstreamHead.length) socket.write(upstreamHead);
    upstreamSocket.pipe(socket);
    socket.pipe(upstreamSocket);
    upstreamSocket.on("error", () => socket.destroy());
    socket.on("error", () => upstreamSocket.destroy());
  });
  upgradeReq.on("response", (upRes) => {
    // 上游没有升级成功（如 403）：把状态码原样转给客户端
    socket.write(`HTTP/1.1 ${upRes.statusCode} ${(upRes.statusMessage ?? "").toUpperCase()}\r\nConnection: close\r\n\r\n`);
    socket.destroy();
  });
  upgradeReq.on("error", () => {
    socket.write("HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n");
    socket.destroy();
  });
  upgradeReq.end();
});

server.listen(PORT, "127.0.0.1", () => {
  console.log(
    `attachhub proxy on 127.0.0.1:${PORT} -> ${UPSTREAMS.map((u) => `${u.host}:${u.port}`).join(", ")} scheme=${SCHEME}`,
  );
});
