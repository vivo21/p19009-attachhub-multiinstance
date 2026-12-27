// h 组 · 健康检查探依赖（4 例）。healthz 契约见 TASK.md §3.4：
// 200 时必带 version/instance/checks；任一依赖不可用 → 503 且 checks 点名。
// 基线 healthz 恒 {ok:true}：h1~h3 红；h4（探针时限）基线也能过，是绿锚。
import { describe, expect, it } from "vitest";
import fs from "node:fs";
import * as H from "./harness";

describe("h 健康检查", () => {
  it("h1 数据库不可达：healthz 503 且 checks.db 点名 unreachable", async () => {
    const inst = await H.startReadyInstance({
      port: H.PORT_PROBE2,
      cwdTag: "P",
      instanceId: "V-H1",
      dbUrl: `postgres://${H.PG.user}:${H.PG.password}@${H.PG.host}:${H.PG.port}/attachhub_gone_missing`,
    });
    try {
      const r = await H.rawRequest(`${inst.baseUrl}/healthz`);
      expect(r.status, "库不可达时 healthz 必须 503").toBe(503);
      expect(r.json?.checks?.db, `checks.db 应点名数据库状态，实际：${JSON.stringify(r.json)}`).toBe("unreachable");
    } finally {
      await inst.stop();
    }
  });

  it("h2 共享存储不可写：healthz 503 且 checks.store 点名 unwritable", async () => {
    const dir = H.tmpDir("ah-badstore-");
    const notADir = `${dir}${require("node:path").sep}afile`;
    fs.writeFileSync(notADir, "i am a file");
    try {
      const inst = await H.startReadyInstance({ port: H.PORT_PROBE2, cwdTag: "P", instanceId: "V-H2", storeDir: `${notADir}${require("node:path").sep}sub` });
      try {
        const r = await H.rawRequest(`${inst.baseUrl}/healthz`);
        expect(r.status, "存储不可写时 healthz 必须 503").toBe(503);
        expect(r.json?.checks?.store, `checks.store 应点名存储状态，实际：${JSON.stringify(r.json)}`).toBe("unwritable");
      } finally {
        await inst.stop();
      }
    } finally {
      H.rmrf(dir);
    }
  });

  it("h3 正常实例：healthz 200 带版本与实例号且两项 checks 通过", async () => {
    const inst = await H.startReadyInstance({ port: H.PORT_PROBE2, cwdTag: "P", instanceId: "V-H3" });
    try {
      const r = await H.rawRequest(`${inst.baseUrl}/healthz`);
      expect(r.status).toBe(200);
      expect(r.json?.ok).toBe(true);
      expect(String(r.json?.version ?? ""), "version 必须形如 attachhub@<semver>").toMatch(/^attachhub@\d+\.\d+\.\d+$/);
      expect(r.json?.instance, "instance 必须回显 ATTACH_INSTANCE_ID").toBe("V-H3");
      expect(r.json?.checks?.db).toBe("up");
      expect(r.json?.checks?.store).toBe("writable");
    } finally {
      await inst.stop();
    }
  });

  it("h4 健康探针 2 秒内返回", async () => {
    const inst = await H.startReadyInstance({ port: H.PORT_PROBE2, cwdTag: "P", instanceId: "V-H4" });
    try {
      for (let i = 0; i < 3; i++) {
        const t0 = Date.now();
        const r = await H.rawRequest(`${inst.baseUrl}/healthz`);
        const dur = Date.now() - t0;
        expect(r.status).toBe(200);
        expect(dur, `第 ${i + 1} 次 healthz 用了 ${dur}ms，探针必须 2s 内返回（含库探测超时上限）`).toBeLessThan(2000);
      }
    } finally {
      await inst.stop();
    }
  });
});
