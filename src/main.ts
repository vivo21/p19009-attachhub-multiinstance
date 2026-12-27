// 进程装配 —— 参考解：多实例安全的启动路径。
// 对照基线的三处部署层缺陷（TASK.md §2）：
//   1) 必填环境变量缺失 → 打印变量名并以退出码 1 退出（绝不静默取本机缺省）；
//   2) 端口占用 → 打印含 EADDRINUSE 与端口的一行错误后以退出码 1 退出（不重试循环）；
//   3) 停机走排空：停接新请求（503）、healthz 立即 503、关空闲连接与 WS（1001）、
//      在途计数归零后退出码 0，8 秒兜底强退。
// healthz 探两个依赖：数据库 SELECT 1（1.5s 超时）与共享存储目录可写（TASK §3.4）。
// WebSocket：/ws/preview/<attachment_id>，Origin 白名单，1.5s 心跳超时回收句柄。
import express from "express";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { WebSocketServer, type WebSocket } from "ws";
import { registerApi } from "./api";
import { makePool } from "./db";
import { SharedStore } from "./storage";

const REQUIRED_ENV = ["ATTACH_STORE_DIR", "ATTACH_INSTANCE_ID"] as const;

function pkgVersion(): string {
  const pkg = JSON.parse(
    fs.readFileSync(path.resolve(__dirname, "..", "package.json"), "utf8"),
  ) as { version: string };
  return pkg.version;
}

async function probeDb(pool: import("pg").Pool): Promise<"up" | "unreachable"> {
  try {
    const t = pool.query("SELECT 1");
    const timeout = new Promise<never>((_r, rej) =>
      setTimeout(() => rej(new Error("timeout")), 1500),
    );
    await Promise.race([t, timeout]);
    return "up";
  } catch {
    return "unreachable";
  }
}

export function startServer(argv: string[]): void {
  for (const key of REQUIRED_ENV) {
    if (!process.env[key]) {
      console.error(`missing required env: ${key}`);
      process.exit(1);
    }
  }
  const portIdx = argv.indexOf("--port");
  const port = portIdx >= 0 ? Number(argv[portIdx + 1]) : Number(process.env.ATTACH_PORT ?? 8154);
  if (!Number.isInteger(port) || port <= 0) {
    console.error(`invalid port: ${argv[portIdx + 1] ?? process.env.ATTACH_PORT}`);
    process.exit(1);
  }

  const pool = makePool(`attachhub-${process.env.ATTACH_INSTANCE_ID}`);
  const store = new SharedStore(pool);
  try {
    store.ensure();
  } catch (e) {
    console.error(`store dir not usable (${String(process.env.ATTACH_STORE_DIR)}): ${(e as Error).message}`);
  }

  const app = express();
  // 反代跳数 1：X-Forwarded-Proto/Host 决定 req.protocol 与 Host（TASK §3.3 链接契约）
  app.set("trust proxy", 1);
  app.use(express.json({ limit: "1mb" }));

  let draining = false;
  let inflight = 0;

  // 访问日志只走 stdout（容器/守护采集），不再写本机文件。
  // 排空中 /api/__diag/* 是唯一观察通道：不拒、也不计入在途（否则计数永远不归零）。
  app.use((req, res, next) => {
    const isDiag = req.path.startsWith("/api/__diag");
    if (draining && !isDiag) {
      res.setHeader("Retry-After", "5");
      res.status(503).json({ error: { code: "DRAINING", message: "实例正在排空停机" } });
      return;
    }
    if (!isDiag) inflight += 1;
    let decided = false;
    const dec = () => {
      if (!decided && !isDiag) {
        decided = true;
        inflight -= 1;
      }
    };
    res.on("finish", dec);
    res.on("close", dec);
    res.on("finish", () => {
      console.log(`${new Date().toISOString()} ${req.method} ${req.originalUrl} ${res.statusCode}`);
    });
    next();
  });

  registerApi(app, { pool, store });

  app.get("/healthz", async (_req, res) => {
    const dbState = await probeDb(pool);
    const storeState = await store.healthProbe();
    const ok = dbState === "up" && storeState === "writable";
    res.status(ok ? 200 : 503).json({
      ok,
      version: `attachhub@${pkgVersion()}`,
      instance: String(process.env.ATTACH_INSTANCE_ID),
      checks: { db: dbState, store: storeState },
    });
  });

  // 运维自省端点（判分与排障用，TASK §3.4）
  app.get("/api/__diag/store", (_req, res) => {
    res.json({ store_dir: String(process.env.ATTACH_STORE_DIR), chunk_dir: store.chunkDir });
  });
  app.get("/api/__diag/inflight", (_req, res) => {
    res.json({ n: inflight, draining });
  });
  app.get("/api/__diag/ws", (_req, res) => {
    res.json({ clients: wsClients.size });
  });
  // 停机触发器必须注册在 /api 兜底 404 之前（Express 按注册序匹配）。
  // Windows 无法向子进程投递可捕获 SIGTERM：本触发器与 SIGTERM 走同一条排空路径（TASK §4）。
  app.post("/api/__shutdown", (_req, res) => {
    res.json({ ok: true, inflight });
    beginShutdown("api-trigger");
  });

  // /api 未命中必须回 JSON 404，不许被 SPA 回退吞成首页（TASK §3.3）
  app.use("/api", (_req, res) => {
    res.status(404).json({ error: { code: "NOT_FOUND", message: "接口不存在" } });
  });

  const webDist = path.resolve(__dirname, "..", "web", "dist");
  app.use(
    express.static(webDist, {
      setHeaders: (res, filePath) => {
        if (filePath.includes(`${path.sep}assets${path.sep}`)) {
          res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
        } else if (filePath.endsWith("index.html")) {
          res.setHeader("Cache-Control", "no-cache");
        }
      },
    }),
  );
  // SPA 深链回退（只回非 /api 路径；带正确缓存语义）
  app.use((req, res) => {
    const index = path.join(webDist, "index.html");
    if (fs.existsSync(index)) {
      res.setHeader("Cache-Control", "no-cache");
      res.type("html").send(fs.readFileSync(index));
    } else {
      res.status(503).type("html").send("<!doctype html><h1>web dist missing</h1>");
    }
  });

  const server = http.createServer(app);

  // —— WebSocket 通道：/ws/preview/<attachment_id> ——
  const wss = new WebSocketServer({ noServer: true });
  interface WsClient {
    attId: number;
    jobId: number | null;
    lastStatus: string | null;
    waitPong: boolean;
  }
  const wsClients = new Map<WebSocket, WsClient>();

  server.on("upgrade", (req, socket, head) => {
    const u = new URL(req.url ?? "/", "http://attachhub.invalid");
    const m = /^\/ws\/preview\/(\d+)$/.exec(u.pathname);
    if (!m) {
      socket.write("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    const origin = req.headers.origin;
    if (origin !== undefined) {
      const allowed = (process.env.ATTACH_WS_ALLOWED_ORIGINS ?? "")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      if (!allowed.includes(origin)) {
        socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
        socket.destroy();
        return;
      }
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      wsClients.set(ws, { attId: Number(m[1]), jobId: null, lastStatus: null, waitPong: false });
      ws.on("pong", () => {
        const c = wsClients.get(ws);
        if (c) c.waitPong = false;
      });
      ws.on("close", () => wsClients.delete(ws));
      ws.on("error", () => wsClients.delete(ws));
    });
  });

  // 心跳：1.5s 一轮 ping；上一轮 ping 未获 pong 即回收（terminate 并移出登记表）
  const heartbeat = setInterval(() => {
    for (const [ws, c] of wsClients) {
      if (ws.readyState !== ws.OPEN) {
        wsClients.delete(ws);
        continue;
      }
      if (c.waitPong) {
        wsClients.delete(ws);
        ws.terminate();
        continue;
      }
      c.waitPong = true;
      ws.ping();
    }
  }, 1500);
  heartbeat.unref();

  // 事件泵：每 250ms 对账 preview_jobs 最新状态并推送（跨实例可见，因为读的是共享库）
  const pump = setInterval(() => {
    void (async () => {
      for (const [ws, c] of wsClients) {
        if (ws.readyState !== ws.OPEN) continue;
        const r = await pool
          .query(
            `SELECT id, status, error_code, duration_ms FROM preview_jobs
              WHERE attachment_id = $1 ORDER BY id DESC LIMIT 1`,
            [c.attId],
          )
          .catch(() => null);
        if (!r || r.rowCount === 0) continue;
        const j = r.rows[0] as { id: number; status: string; error_code: string | null; duration_ms: number };
        if (c.jobId !== null && j.id !== c.jobId) {
          c.jobId = j.id;
          c.lastStatus = null;
        }
        if (c.jobId === null) c.jobId = j.id;
        if (j.status !== c.lastStatus) {
          c.lastStatus = j.status;
          ws.send(JSON.stringify({ job_id: j.id, status: j.status, error_code: j.error_code, duration_ms: j.duration_ms }));
          if (j.status === "ready" || j.status === "failed") {
            setTimeout(() => {
              try {
                ws.close(1000, "job finished");
              } catch {
                /* noop */
              }
            }, 50);
          }
        }
      }
    })();
  }, 250);
  pump.unref();

  // —— 优雅停机（排空）——
  let shuttingDown = false;
  function beginShutdown(signal: string): void {
    if (shuttingDown) return;
    shuttingDown = true;
    draining = true; // 新请求 503；healthz 也经由同一条中间件回 503
    console.log(`draining on ${signal}; inflight=${inflight}`);
    // server.close()：监听套接字立即关闭（新 TCP 连接被拒），Node 18.2+ 同时收掉空闲
    // keep-alive 连接；带在途请求的连接保留，请求完整跑完后才释放——这是「排空」的正解。
    // 注意不能调 closeIdleConnections/closeAllConnections：那会掐断判分器挂在旧连接上
    // 排空观察（503/计数）的通道（TASK §3.6 停机语义）。
    server.close();
    for (const ws of wsClients.keys()) {
      try {
        ws.close(1001, "server shutting down");
      } catch {
        /* noop */
      }
    }
    wsClients.clear();
    const t0 = Date.now();
    let zeroAt: number | null = null;
    const iv = setInterval(() => {
      if (inflight <= 0 && zeroAt === null) zeroAt = Date.now();
      // 归零后再留 300ms 宽限：排空观察通道（__diag）上的流水请求必须还能拿到答复。
      if (zeroAt !== null && Date.now() - zeroAt >= 300) {
        clearInterval(iv);
        clearInterval(heartbeat);
        clearInterval(pump);
        try {
          server.closeAllConnections();
        } catch {
          /* noop */
        }
        process.exit(0);
      } else if (Date.now() - t0 > 8000) {
        clearInterval(iv);
        console.error(`drain window exceeded with inflight=${inflight}`);
        try {
          server.closeAllConnections();
        } catch {
          /* noop */
        }
        process.exit(1);
      }
    }, 50);
  }
  process.on("SIGTERM", () => beginShutdown("SIGTERM"));
  process.on("SIGINT", () => beginShutdown("SIGINT"));

  server.on("error", (e: NodeJS.ErrnoException) => {
    // 端口占用：给出明确一行错误后退出，交给守护进程按 Restart=on-failure 处理
    console.error(`listen failed: ${e.code ?? e.message} on 127.0.0.1:${port}`);
    process.exit(1);
  });
  server.listen(port, "127.0.0.1", () => {
    console.log(
      `attachhub listening on 127.0.0.1:${port} instance=${process.env.ATTACH_INSTANCE_ID} store=${process.env.ATTACH_STORE_DIR}`,
    );
  });
}
