// 本机反代（判分与联调用，语义对应 deploy/nginx.conf）—— alt 版。
// 与 solution-ref 的差异：不代理静态资源（缓存语义完全交给实例自己声明），
// 转发采用「全量头 + 剔 hop-by-hop」的黑名单策略（nginx 默认行为），
// upgrade 走原始报文隧道而不是逐头白名单。
import http from "node:http";
import net from "node:net";

const PORT = Number(process.env.ATTACH_PROXY_PORT ?? 8200);
const SCHEME = String(process.env.ATTACH_PROXY_SCHEME ?? "http");
const UPSTREAMS = String(process.env.ATTACH_UPSTREAMS ?? "127.0.0.1:8154,127.0.0.1:8155")
  .split(",")
  .map((s) => {
    const [host, port] = s.split(":");
    return { host, port: Number(port) };
  });

let cursor = 0;
const nextUpstream = () => UPSTREAMS[(cursor = (cursor + 1) % UPSTREAMS.length)];

// 逐跳头不转发；其余原样带上（含 cookie、sec-websocket-*、origin），再补转发线索
const DROP_REQ_HEADERS = new Set(["connection", "proxy-connection", "keep-alive", "te", "trailer", "transfer-encoding"]);

function forwardedHeaders(req, forUpgrade) {
  const out = {};
  for (const [k, v] of Object.entries(req.headers)) {
    if (DROP_REQ_HEADERS.has(k.toLowerCase())) continue;
    if (v !== undefined) out[k] = v;
  }
  // Host 保持用户侧视角、XFP/XFH 补齐 https 与原始域名（基线的失配 1/2 在此修复）
  out["x-forwarded-proto"] = SCHEME;
  out["x-forwarded-host"] = req.headers.host ?? `127.0.0.1:${PORT}`;
  out["x-forwarded-for"] = req.socket.remoteAddress ?? "127.0.0.1";
  if (forUpgrade) {
    out["upgrade"] = req.headers.upgrade ?? "websocket";
    out["connection"] = "Upgrade";
  }
  return out;
}

const server = http.createServer((req, res) => {
  const up = nextUpstream();
  const proxyReq = http.request(
    { host: up.host, port: up.port, method: req.method, path: req.url, headers: forwardedHeaders(req, false), agent: false },
    (upRes) => {
      res.writeHead(upRes.statusCode ?? 502, upRes.headers);
      upRes.pipe(res);
    },
  );
  proxyReq.on("error", () => {
    if (res.headersSent) return res.destroy();
    res.statusCode = 502;
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ error: { code: "UPSTREAM_DOWN", message: "no reachable upstream" } }));
  });
  req.pipe(proxyReq);
});

// WebSocket/其它 upgrade：把客户端报文原样重放到上游，再双向泵字节。
// 握手关键字段（sec-websocket-key/version 等）随「全量头」自然透传，不需要逐头白名单。
server.on("upgrade", (req, clientSocket, head) => {
  const up = nextUpstream();
  const upSocket = net.connect(up.port, up.host, () => {
    const headers = forwardedHeaders(req, true);
    const lines = [`${req.method} ${req.url} HTTP/1.1`];
    for (const [k, v] of Object.entries(headers)) {
      for (const one of Array.isArray(v) ? v : [v]) lines.push(`${k}: ${one}`);
    }
    upSocket.write(lines.join("\r\n") + "\r\n\r\n");
    if (head.length > 0) upSocket.write(head);
    clientSocket.pipe(upSocket);
    upSocket.pipe(clientSocket);
  });
  const bye = () => {
    clientSocket.destroy();
    upSocket.destroy();
  };
  upSocket.on("error", bye);
  clientSocket.on("error", bye);
  clientSocket.on("close", () => upSocket.destroy());
  upSocket.on("close", () => clientSocket.destroy());
});

server.listen(PORT, "127.0.0.1", () => {
  console.log(`attachhub proxy(alt) on 127.0.0.1:${PORT} scheme=${SCHEME} -> ${UPSTREAMS.map((u) => `${u.host}:${u.port}`).join(", ")}`);
});
