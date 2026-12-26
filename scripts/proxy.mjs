// 本机反代（判分与联调用，语义对应 deploy/nginx.conf）。基线版三处失配：
//   1) 从不设置 X-Forwarded-Proto（应用侧拿不到 https）；
//   2) 转发时 Host 改写成上游地址（应用拼出的绝对链接不是用户看到的域名）；
//   3) 没有 upgrade 处理，WebSocket 握手过不来。
import http from "node:http";
import httpProxyReq from "node:http";

const PORT = Number(process.env.ATTACH_PROXY_PORT ?? 8200);
const UPSTREAMS = String(process.env.ATTACH_UPSTREAMS ?? "127.0.0.1:8154,127.0.0.1:8155")
  .split(",")
  .map((s) => {
    const [host, port] = s.split(":");
    return { host, port: Number(port) };
  });

let rr = 0;
function pick() {
  const u = UPSTREAMS[rr % UPSTREAMS.length];
  rr += 1;
  return u;
}

const HOP_BY_HOP = new Set(["connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "te", "trailer", "transfer-encoding", "upgrade"]);

const server = http.createServer((req, res) => {
  const up = pick();
  const headers = {};
  for (const [k, v] of Object.entries(req.headers)) {
    if (HOP_BY_HOP.has(k.toLowerCase())) continue;
    if (Array.isArray(v)) headers[k] = v;
    else if (v !== undefined) headers[k] = v;
  }
  headers["host"] = `${up.host}:${up.port}`; // 失配 2：改写 Host
  const proxyReq = httpProxyReq.request(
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
    res.statusCode = 502;
    res.end(JSON.stringify({ error: { code: "UPSTREAM_DOWN", message: "上游不可达" } }));
  });
  req.pipe(proxyReq);
});

server.listen(PORT, "127.0.0.1", () => {
  console.log(`attachhub proxy on 127.0.0.1:${PORT} -> ${UPSTREAMS.map((u) => `${u.host}:${u.port}`).join(", ")}`);
});
