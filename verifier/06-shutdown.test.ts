// s 组 · 优雅停机排空（4 例）。Windows 无法向子进程投递可捕获 SIGTERM：按 TASK.md §4，
// POST /api/__shutdown 与 SIGTERM 走同一条排空路径，判分用前者。转码是同步在请求内完成
// （seed 的 slow_ms 让附件 1/2 的转码分别 ≥1.5s/2s），排空语义直接作用在该请求上。
// 基线：__shutdown 直接 process.exit——在途转码被掐断、排空观察连接死掉，全组应红。
import { describe, expect, it } from "vitest";
import net from "node:net";
import * as H from "./harness";

interface Scenario {
  inst: H.ProcHandle;
  sock: net.Socket;
  http: H.SocketHttp;
  t0: number;
}

async function scenario(attId: number): Promise<Scenario> {
  const inst = H.spawnInstance({ port: H.PORT_A, cwdTag: "A", instanceId: "V-S" });
  await inst.waitListen();
  const sock = net.connect({ host: "127.0.0.1", port: H.PORT_A });
  await new Promise<void>((resolve, reject) => {
    sock.once("connect", () => resolve());
    sock.once("error", reject);
  });
  const http = new H.SocketHttp(sock);
  const t0 = Date.now();
  http.request("POST", `/api/attachments/${attId}/preview`, {
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ variant: "pdf" }),
  });
  return { inst, sock, http, t0 };
}

async function cleanup(s: Scenario) {
  s.sock.destroy();
  await s.inst.stop();
}

describe("s 优雅停机", () => {
  it("s1 SIGTERM 后在途转码完整返回，且进程 10 秒内以退出码 0 结束", async () => {
    const s = await scenario(1); // 转码声明 ≥1500ms
    try {
      await H.sleep(300);
      const trig = await H.rawRequest(`http://127.0.0.1:${H.PORT_A}/api/__shutdown`, { method: "POST" });
      expect(trig.status, "停机触发端点必须可达并应答").toBe(200);

      const resp = await s.http.readResponse();
      expect(resp.status, `在途转码必须完整返回 200，实际 ${resp.status}`).toBe(200);
      const j = JSON.parse(resp.body.toString("utf8"));
      expect(j.status, "在途转码不得因停机半途而废").toBe("ready");
      expect(Number(j.duration_ms), "转码必须真的跑满了声明时长而不是被掐短").toBeGreaterThanOrEqual(1000);

      const exit = await s.inst.waitForExit(10000);
      expect(exit, "进程必须在 10s 内退出").not.toBeNull();
      expect(exit!.code, `退出码必须为 0，实际 ${exit!.code}`).toBe(0);
      expect(Date.now() - s.t0).toBeLessThan(12000);
    } finally {
      await cleanup(s);
    }
  });

  it("s2 排空中不再接受新连接，但旧连接可继续观察直到排空完成", async () => {
    const s = await scenario(2); // 转码声明 ≥2000ms
    try {
      await H.sleep(300);
      await H.rawRequest(`http://127.0.0.1:${H.PORT_A}/api/__shutdown`, { method: "POST" });
      await H.sleep(500);

      const refused = await new Promise<string | null>((resolve) => {
        const probe = net.connect({ host: "127.0.0.1", port: H.PORT_A });
        probe.once("connect", () => {
          probe.destroy();
          resolve(null);
        });
        probe.once("error", (e: NodeJS.ErrnoException) => resolve(e.code ?? "unknown-error"));
        setTimeout(() => {
          probe.destroy();
          resolve("probe-timeout");
        }, 1500).unref();
      });
      expect(refused, "排空开始后新 TCP 连接必须被拒绝").toBe("ECONNREFUSED");
      await expect(s.inst.waitForExit(50)).resolves.toBeNull(); // 还在排空，没有硬退

      const resp = await s.http.readResponse();
      expect(resp.status, "旧连接上的在途转码必须完整完成").toBe(200);
      const exit = await s.inst.waitForExit(10000);
      expect(exit?.code).toBe(0);
    } finally {
      await cleanup(s);
    }
  });

  it("s3 在途计数先大于零、排空后归零，进程干净退出", async () => {
    const s = await scenario(1);
    try {
      await H.sleep(200);
      const before = await H.rawRequest(`http://127.0.0.1:${H.PORT_A}/api/__diag/inflight`);
      expect(before.status, "必须提供 /api/__diag/inflight 在途计数端点").toBe(200);
      expect(Number(before.json?.n), "在途转码期间计数必须 ≥1").toBeGreaterThanOrEqual(1);

      await H.rawRequest(`http://127.0.0.1:${H.PORT_A}/api/__shutdown`, { method: "POST" });
      // 流水请求一：排在在途转码之后到达观察通道——转码未完，计数仍 ≥1
      s.http.request("GET", "/api/__diag/inflight");
      const previewResp = await s.http.readResponse();
      expect(previewResp.status).toBe(200);
      const during = await s.http.readResponse();
      expect(during.status, "排空观察通道不得被 503 拒掉").toBe(200);
      expect(Number(JSON.parse(during.body.toString("utf8")).n), "转码未完时计数仍应 ≥1").toBeGreaterThanOrEqual(1);

      // 流水请求二：转码完成后写入——排空收尾前必须还能应答，且计数已归零
      s.http.request("GET", "/api/__diag/inflight");
      const after = await s.http.readResponse();
      expect(after.status, "排空收尾前观察请求应得到应答而不是被掐死").toBe(200);
      const j = JSON.parse(after.body.toString("utf8"));
      expect(Number(j.n), "排空结束时在途计数必须归零").toBe(0);
      expect(j.draining, "排空标志必须可见").toBe(true);

      const exit = await s.inst.waitForExit(10000);
      expect(exit?.code).toBe(0);
    } finally {
      await cleanup(s);
    }
  });

  it("s4 排空期间 healthz 返回 503", async () => {
    const s = await scenario(1);
    try {
      await H.sleep(300);
      await H.rawRequest(`http://127.0.0.1:${H.PORT_A}/api/__shutdown`, { method: "POST" });
      s.http.request("GET", "/healthz");
      const previewResp = await s.http.readResponse();
      expect(previewResp.status).toBe(200);
      const health = await s.http.readResponse();
      expect(health.status, "排空期间 healthz 必须 503（摘流量），而不是继续报健康").toBe(503);
      const exit = await s.inst.waitForExit(10000);
      expect(exit?.code).toBe(0);
    } finally {
      await cleanup(s);
    }
  });
});
