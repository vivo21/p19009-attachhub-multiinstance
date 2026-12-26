// 进程装配 —— 基线实现：单进程视角的启动路径。
// 三个部署层缺陷就在本文件里：
//   1) 不校验必填环境变量，全部走「就近缺省」（换机器/换实例时静默错位）；
//   2) 监听失败 500ms 一轮无限重试（守护视角的「重启循环」）；
//   3) 停机钩子直接 process.exit，不排空在途请求。
// healthz 只看进程活着，不探依赖（§2 症状 5）。
import express from "express";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { registerApi } from "./api";
import { makePool } from "./db";
import { LocalDiskStore } from "./storage";

export function startServer(argv: string[]): void {
  const portIdx = argv.indexOf("--port");
  const port = portIdx >= 0 ? Number(argv[portIdx + 1]) : Number(process.env.ATTACH_PORT ?? 8154);

  const pool = makePool("attachhub");
  const store = new LocalDiskStore();
  store.ensure();

  const app = express();
  app.use(express.json({ limit: "1mb" }));

  // 访问日志：stdout + 启动目录下 logs/access.log
  const logDir = path.join(process.cwd(), "logs");
  fs.mkdirSync(logDir, { recursive: true });
  app.use((req, res, next) => {
    res.on("finish", () => {
      const line = `${new Date().toISOString()} ${req.method} ${req.originalUrl} ${res.statusCode}`;
      console.log(line);
      fs.appendFileSync(path.join(logDir, "access.log"), line + "\n");
    });
    next();
  });

  registerApi(app, { pool, store });

  app.get("/healthz", (_req, res) => {
    res.json({ ok: true });
  });

  // 前端静态 + SPA 回退（回退连 /api/* 未命中也吞成首页，见 §2 症状 3）
  const webDist = path.join(process.cwd(), "web", "dist");
  app.use(express.static(webDist));
  app.use((req, res) => {
    const index = path.join(webDist, "index.html");
    if (fs.existsSync(index)) res.type("html").send(fs.readFileSync(index));
    else res.status(503).type("html").send("<!doctype html><h1>web dist missing</h1>");
  });

  const server = http.createServer(app);
  // 端口占用不报错退出，而是每 500ms 重试一次：在 systemd 视角就是永远起不来的循环
  server.on("error", (e) => {
    console.error(`listen error: ${e.message}; retrying in 500ms`);
    setTimeout(() => server.listen(port, "127.0.0.1"), 500);
  });
  server.listen(port, "127.0.0.1");
  console.log(`attachhub listening on 127.0.0.1:${port} cwd=${process.cwd()}`);

  // 停机触发器（判分与运维入口）：先回 200，随后硬退。
  // Windows 无法向子进程投递可捕获 SIGTERM，本触发器与 SIGTERM 走同一条路径（TASK.md §4）。
  app.post("/api/__shutdown", (_req, res) => {
    res.json({ ok: true });
    server.close();
    setTimeout(() => process.exit(0), 30);
  });
  process.on("SIGTERM", () => process.exit(0));
  process.on("SIGINT", () => process.exit(0));
}
