// d 组 · 进程守护契约（5 例）。本机没有 systemd：单元文件与入口脚本按规则断言，
// 行为面（端口占用退出、缺环境变量退出、日志走 stdout）用一次性探针实例真跑。
// 基线：单元 Restart=always/RestartSec=0、入口 --force 重放迁移、端口占用无限重试、
// 环境变量不设防、日志写本机文件——全组应红。
import { describe, expect, it } from "vitest";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { spawnSync } from "node:child_process";
import * as H from "./harness";

describe("d 进程守护", () => {
  it("d1 单元文件 Restart=on-failure、RestartSec 非零、有 StartLimit 熔断、走入口脚本", () => {
    const txt = fs.readFileSync(path.join(H.ROOT, "deploy", "attachhub.service"), "utf8");
    expect(/^[ \t]*Restart=on-failure[ \t]*$/m.test(txt), "必须 Restart=on-failure").toBe(true);
    const sec = /RestartSec=(\d+)/.exec(txt);
    expect(sec, "必须显式 RestartSec").toBeTruthy();
    expect(Number(sec?.[1]), "RestartSec 不得为 0（零间隔重启会打满 CPU）").toBeGreaterThan(0);
    expect(txt).toMatch(/StartLimitIntervalSec=/);
    expect(txt).toMatch(/StartLimitBurst=/);
    expect(txt, "ExecStart 必须走入口脚本以保证先迁移后监听").toMatch(/ExecStart=.*entrypoint\.sh/);
  });

  it("d2 迁移默认模式幂等，入口脚本先迁移后监听且不重放", () => {
    const first = spawnSync(process.execPath, ["scripts/migrate.js"], { cwd: H.ROOT, encoding: "utf8", timeout: 60000 });
    expect(first.status, `首次（本判分内）迁移必须成功：${first.stderr}`).toBe(0);
    const second = spawnSync(process.execPath, ["scripts/migrate.js"], { cwd: H.ROOT, encoding: "utf8", timeout: 60000 });
    expect(second.status, `同库重复迁移必须幂等成功：${second.stdout}${second.stderr}`).toBe(0);
    expect(`${second.stdout}`, "第二次应跳过已应用的迁移").toContain("skip 001_init.sql");

    const entry = fs.readFileSync(path.join(H.ROOT, "deploy", "entrypoint.sh"), "utf8");
    const migIdx = entry.indexOf("scripts/migrate.js");
    const srvIdx = entry.indexOf("server.js");
    expect(migIdx, "入口必须调用迁移").toBeGreaterThan(-1);
    expect(srvIdx, "入口必须启动 server.js").toBeGreaterThan(-1);
    expect(migIdx < srvIdx, "必须先迁移后监听").toBe(true);
    expect(entry.includes("--force"), "入口不得用 --force 重放迁移").toBe(false);
  });

  it("d3 端口被占：明确报 EADDRINUSE 并非零退出，不做重试循环", async () => {
    const blocker = net.createServer();
    await new Promise<void>((resolve) => blocker.listen(H.PORT_PROBE1, "127.0.0.1", resolve));
    const inst = H.spawnInstance({ port: H.PORT_PROBE1, cwdTag: "P", instanceId: "V-D3" });
    try {
      const exit = await inst.waitForExit(8000);
      expect(exit, "端口被占时进程必须退出，不得无限重试").not.toBeNull();
      expect(exit!.code, `退出码必须非零，实际 ${exit!.code}`).not.toBe(0);
      expect(inst.out(), `输出必须含 EADDRINUSE 定位信息，实际：${inst.out().slice(0, 300)}`).toContain("EADDRINUSE");
    } finally {
      await inst.stop();
      await new Promise<void>((resolve) => blocker.close(() => resolve()));
    }
  });

  it("d4 缺必填环境变量：点名缺失变量并非零退出", async () => {
    const inst = H.spawnInstance({ port: H.PORT_PROBE1, cwdTag: "P", omitEnv: ["ATTACH_STORE_DIR", "ATTACH_INSTANCE_ID"] });
    try {
      const exit = await inst.waitForExit(6000);
      expect(exit, "缺必填环境变量必须退出而不是静默取缺省").not.toBeNull();
      expect(exit!.code, `退出码必须非零，实际 ${exit!.code}`).not.toBe(0);
      const out = inst.out();
      expect(out, `必须点名缺失的变量，实际：${out.slice(0, 300)}`).toContain("ATTACH_STORE_DIR");
    } finally {
      await inst.stop();
    }
  });

  it("d5 访问日志走 stdout，且不在启动目录落本机日志文件", async () => {
    const cwd = H.tmpDir("ah-cwd-");
    try {
      const inst = await H.startReadyInstance({ port: H.PORT_PROBE1, cwdOverride: cwd, instanceId: "V-D5" });
      try {
        await H.rawRequest(`${inst.baseUrl}/healthz`);
        await H.sleep(400);
        expect(inst.out(), "访问日志必须出现在 stdout").toMatch(/GET \/healthz/);
        const files = H.listFilesRecursive(cwd);
        expect(files.some((f) => f.endsWith(".log") || f.includes(`${path.sep}logs${path.sep}`)), `不得在启动目录写日志文件：${files.join(", ")}`).toBe(false);
      } finally {
        await inst.stop();
      }
    } finally {
      H.rmrf(cwd);
    }
  });
});
