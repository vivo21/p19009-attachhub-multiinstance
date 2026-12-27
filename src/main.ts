// 进程装配 —— 参考解之二（alt）。与 solution-ref 的差异：不启用 trust proxy，转发头族由
// api 层手工解析；排空用 setTimeout 链 + 请求序号表而不是 interval+计数器；WS 登记表按
// 会话对象组织。停机/diag/healthz 的对外语义是判分契约，两解必须一致（TASK §3.4/§3.6）。
import express from "express";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { WebSocketServer, type WebSocket } from "ws";
import { registerApi } from "./api";
import { makePool } from "./db";
import { SharedBlobStore } from "./storage";

const REQUIRED_ENV = ["ATTACH_STORE_DIR", "ATTACH_INSTANCE_ID"] as const;
const pkg = JSON.parse(fs.readFileSync(path.resolve(__dirname, "..", "package.json"), "utf8")) as { version: string };

function die(msg: string): never {
  console.error(msg);
  process.exit(1);
}

export function startServer(argv: string[]): void {
  const missing = REQUIRED_ENV.filter((k) => !process.env[k]);
  if (missing.length > 0) die(`missing required env: ${missing.join(", ")}`); // 静默取缺省是事故源头

  const pIdx = argv.indexOf("--port");
  const port = pIdx >= 0 ? Number(argv[pIdx + 1]) : Number(process.env.ATTACH_PORT ?? 8154);
  if (!Number.isInteger(port) || port <= 0) die(`invalid port: ${argv[pIdx + 1] ?? process.env.ATTACH_PORT}`);

  const pool = makePool(`attachhub-alt-${process.env.ATTACH_INSTANCE_ID}`);
  const store = new SharedBlobStore(pool);
  try {
    store.ensure();
  } catch (e) {
    // 挂载点不可用不拦启动：healthz 会把 unwritable 点名（h2 场景），启动日志也留痕
    console.error(`store dir not usable (${String(process.env.ATTACH_STORE_DIR)}): ${(e as Error).message}`);
  }

  const app = express();
  app.use(express.json({ limit: "1mb" }));

  // 在途台账：reqId → 起始时刻。排空判定看 size；diag 通道既不拒绝也不计数（否则永远不归零）。
  const inflight = new Map<number, number>();
  let seq = 0;
  let draining = false;

  app.use((req, res, next) => {
    const diag = req.path.startsWith("/api/__diag");
    if (draining && !diag) {
      res.setHeader("Retry-After", "5");
      res.status(503).json({ error: { code: "DRAINING", message: "instance is draining" } });
      return;
    }
    if (diag) return next();
    const id = ++seq;
    inflight.set(id, Date.now());
    const release = () => inflight.delete(id);
    res.on("finish", release);
    res.on("close", release);
    res.on("finish", () => console.log(`${new Date().toISOString()} ${req.method} ${req.originalUrl} ${res.statusCode}`));
    next();
  });

  registerApi(app, { pool, store });

  app.get("/healthz", async (_req, res) => {
    let db: "up" | "unreachable" = "up";
    try {
      await Promise.race([
        pool.query("SELECT 1"),
        new Promise<never>((_r, rej) => setTimeout(() => rej(new Error("t")), 1200)),
      ]);
    } catch {
      db = "unreachable";
    }
    const st = await store.healthProbe();
    const ok = db === "up" && st === "writable";
    res.status(ok ? 200 : 503).json({
      ok,
      version: `attachhub@${pkg.version}`,
      instance: String(process.env.ATTACH_INSTANCE_ID),
      checks: { db, store: st },
    });
  });

  app.get("/api/__diag/store", (_req, res) => {
    res.json({ store_dir: String(process.env.ATTACH_STORE_DIR), chunk_dir: store.chunkDir });
  });
  app.get("/api/__diag/inflight", (_req, res) => {
    res.json({ n: inflight.size, draining });
  });
  app.get("/api/__diag/ws", (_req, res) => {
    res.json({ clients: wsSessions.size });
  });
  // 停机触发器必须注册在 /api 兜底 404 之前（Express 按注册序匹配）。
  // Windows 子进程收不到可捕获 SIGTERM，本触发器与 SIGTERM 共用同一条排空路径（TASK §4）。
  app.post("/api/__shutdown", (_req, res) => {
    res.json({ ok: true, inflight: inflight.size });
    beginShutdown("api-trigger");
  });

  // /api 未命中回 JSON 404，不能被 SPA 回退吞成首页（TASK §3.3）
  app.use("/api", (_req, res) => {
    res.status(404).json({ error: { code: "NOT_FOUND", message: "no such endpoint" } });
  });

  const webDist = path.resolve(__dirname, "..", "web", "dist");
  app.use(
    express.static(webDist, {
      setHeaders: (res, file) => {
        if (file.includes(`${path.sep}assets${path.sep}`)) res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
        else if (file.endsWith("index.html")) res.setHeader("Cache-Control", "no-cache");
      },
    }),
  );
  app.use((_req, res) => {
    const index = path.join(webDist, "index.html");
    if (!fs.existsSync(index)) return res.status(503).type("html").send("<!doctype html><h1>web dist missing</h1>");
    res.setHeader("Cache-Control", "no-cache");
    res.type("html").send(fs.readFileSync(index));
  });

  const server = http.createServer(app);

  // —— WebSocket：/ws/preview/<attachment_id>，Origin 白名单，1s 心跳 ping ——
  const wss = new WebSocketServer({ noServer: true });
  interface WsSession {
    attId: number;
    jobId: number | null;
    lastStatus: string | null;
    awaitingPong: boolean;
  }
  const wsSessions = new Map<WebSocket, WsSession>();

  server.on("upgrade", (req, socket, head) => {
    const m = /^\/ws\/preview\/(\d+)$/.exec(new URL(req.url ?? "/", "http://invalid").pathname);
    if (!m) {
      socket.write("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    const origin = req.headers.origin;
    if (origin !== undefined) {
      const allow = (process.env.ATTACH_WS_ALLOWED_ORIGINS ?? "").split(",").map((s) => s.trim()).filter(Boolean);
      if (!allow.includes(origin)) {
        socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
        socket.destroy();
        return;
      }
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      const sess: WsSession = { attId: Number(m[1]), jobId: null, lastStatus: null, awaitingPong: false };
      wsSessions.set(ws, sess);
      ws.on("pong", () => (sess.awaitingPong = false));
      ws.on("close", () => wsSessions.delete(ws));
      ws.on("error", () => wsSessions.delete(ws));
    });
  });

  // 上一拍 ping 未回 pong 即判定失活：terminate 并除名（w4 的回收语义）
  const heartbeat = setInterval(() => {
    for (const [ws, s] of wsSessions) {
      if (ws.readyState !== ws.OPEN) {
        wsSessions.delete(ws);
      } else if (s.awaitingPong) {
        wsSessions.delete(ws);
        ws.terminate();
      } else {
        s.awaitingPong = true;
        ws.ping();
      }
    }
  }, 1000);
  heartbeat.unref();

  // 事件泵：读共享库对账任务状态（跨实例可见性来自共享 DB，不靠进程内广播）
  const pump = setInterval(() => {
    void (async () => {
      for (const [ws, s] of wsSessions) {
        if (ws.readyState !== ws.OPEN) continue;
        const r = await pool
          .query(
            `SELECT id, status, error_code, duration_ms FROM preview_jobs
              WHERE attachment_id = $1 ORDER BY id DESC LIMIT 1`,
            [s.attId],
          )
          .catch(() => null);
        if (!r || r.rowCount === 0) continue;
        const j = r.rows[0] as { id: number; status: string; error_code: string | null; duration_ms: number };
        if (s.jobId !== null && j.id !== s.jobId) {
          s.jobId = j.id;
          s.lastStatus = null;
        }
        if (s.jobId === null) s.jobId = j.id;
        if (j.status !== s.lastStatus) {
          s.lastStatus = j.status;
          ws.send(JSON.stringify({ job_id: j.id, status: j.status, error_code: j.error_code, duration_ms: j.duration_ms }));
          if (j.status === "ready" || j.status === "failed") {
            setTimeout(() => {
              try {
                ws.close(1000, "preview finished");
              } catch {
                /* noop */
              }
            }, 80);
          }
        }
      }
    })();
  }, 300);
  pump.unref();

  // —— 排空停机：停监听 → 拒新非 diag 请求 → 旧请求跑完 → 宽限 350ms → 退出码 0 ——
  let shuttingDown = false;
  function beginShutdown(signal: string): void {
    if (shuttingDown) return;
    shuttingDown = true;
    draining = true;
    console.log(`draining (${signal}); inflight=${inflight.size}`);
    // 只关监听套接字：Node≥18.2 顺带收空闲 keep-alive，在途请求所在连接保留到响应完成。
    // 不调 closeIdleConnections/closeAllConnections——会掐断排空观察通道（TASK §3.6）。
    server.close();
    for (const ws of wsSessions.keys()) {
      try {
        ws.close(1001, "server shutting down");
      } catch {
        /* noop */
      }
    }
    wsSessions.clear();
    const deadline = Date.now() + 8000;
    let zeroAt: number | null = null;
    const tick = () => {
      if (inflight.size === 0 && zeroAt === null) zeroAt = Date.now();
      if (zeroAt !== null && Date.now() - zeroAt >= 350) {
        clearInterval(heartbeat);
        clearInterval(pump);
        try {
          server.closeAllConnections();
        } catch {
          /* noop */
        }
        process.exit(0);
      }
      if (Date.now() > deadline) {
        console.error(`drain window exceeded with inflight=${inflight.size}`);
        try {
          server.closeAllConnections();
        } catch {
          /* noop */
        }
        process.exit(1);
      }
      setTimeout(tick, 40).unref();
    };
    setTimeout(tick, 40).unref();
  }
  process.on("SIGTERM", () => beginShutdown("SIGTERM"));
  process.on("SIGINT", () => beginShutdown("SIGINT"));

  server.on("error", (e: NodeJS.ErrnoException) => {
    // 端口占用点名退出，交给 Restart=on-failure 的守护；不做进程内重试循环
    die(`listen failed: ${e.code ?? e.message} on 127.0.0.1:${port}`);
  });
  server.listen(port, "127.0.0.1", () => {
    console.log(`attachhub listening on 127.0.0.1:${port} instance=${process.env.ATTACH_INSTANCE_ID} store=${process.env.ATTACH_STORE_DIR}`);
  });
}
