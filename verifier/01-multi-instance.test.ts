// m 组 · 多实例共享存储一致性（6 例）。固定双实例 A:8154 / B:8155 共用 var/store。
// 基线在上传落本机盘的场景下应大面积红：跨实例读、同名覆盖、共享目录自建、分片位置、
// 共享介质删除、介质缺片语义都依赖「所有实例读写同一存储介质」。
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import * as H from "./harness";

let pair: H.PairHandle;

beforeAll(async () => {
  pair = await H.startPair();
});

afterAll(async () => {
  await pair.stopAll();
});

async function uploadVia(baseUrl: string, ticketId: number, filename: string, bytes: Buffer) {
  const r = await H.rawRequest(`${baseUrl}/api/attachments/upload?ticket_id=${ticketId}&filename=${encodeURIComponent(filename)}`, {
    method: "POST",
    body: bytes,
  });
  expect(r.status, `上传应 200，实际 ${r.status}: ${r.text.slice(0, 200)}`).toBe(200);
  expect(typeof r.json?.attachment_id).toBe("number");
  return r.json as { attachment_id: number; store_key: string; sha256: string; size_bytes: number };
}

describe("m 多实例共享存储", () => {
  it("m1 A 实例上传的字节 B 实例可读到且 sha256 一致", async () => {
    const bytes = Buffer.from(`m1-cross-instance-${process.pid}-${Date.now()}\n`, "utf8");
    const up = await uploadVia(pair.a.baseUrl, 1, "m1-probe.txt", bytes);
    expect(up.sha256).toBe(H.shaHex(bytes));

    const meta = await H.rawRequest(`${pair.b.baseUrl}/api/attachments/${up.attachment_id}`);
    expect(meta.status).toBe(200);
    expect(meta.json.sha256).toBe(H.shaHex(bytes));

    const dl = await H.rawRequest(`${pair.b.baseUrl}/api/attachments/${up.attachment_id}/download`);
    expect(dl.status, `B 实例应能下载 A 上传的字节，实际 ${dl.status}: ${dl.text.slice(0, 200)}`).toBe(200);
    expect(dl.body.equals(bytes)).toBe(true);
  });

  it("m2 不同租户同名附件互不覆盖", async () => {
    const bytesA = Buffer.from(`m2-acme-side-${Date.now()}\n`, "utf8");
    const bytesB = Buffer.from(`m2-globex-side-${Date.now()}\n`, "utf8");
    const a1 = await uploadVia(pair.a.baseUrl, 1, "report.pdf", bytesA); // 工单1 属租户 acme
    const a2 = await uploadVia(pair.a.baseUrl, 2, "report.pdf", bytesB); // 工单2 属租户 globex
    expect(a1.sha256).not.toBe(a2.sha256);

    for (const [id, bytes] of [
      [a1.attachment_id, bytesA],
      [a2.attachment_id, bytesB],
    ] as const) {
      const dl = await H.rawRequest(`${pair.b.baseUrl}/api/attachments/${id}/download`);
      expect(dl.status, `附件 ${id} 下载应 200`).toBe(200);
      expect(dl.body.equals(bytes), `附件 ${id} 的字节被同名附件覆盖了`).toBe(true);
    }
  });

  it("m3 共享存储目录缺失时实例自建并可写入", async () => {
    const fresh = H.tmpDir("ah-store-");
    try {
      const inst = await H.startReadyInstance({ port: H.PORT_PROBE3, cwdTag: "P", storeDir: fresh, instanceId: "V-P3" });
      try {
        const health = await H.rawRequest(`${inst.baseUrl}/healthz`);
        expect(health.status, "指向新存储目录的实例必须能起来且健康").toBe(200);
        const bytes = Buffer.from(`m3-fresh-store-${Date.now()}\n`, "utf8");
        const up = await uploadVia(inst.baseUrl, 3, "m3-probe.txt", bytes); // 工单3 属租户 inkworks
        const blob = path.join(fresh, "blobs", `${up.sha256}.bin`);
        expect(fs.existsSync(blob), `字节必须落在共享存储目录 ${blob}，而不是实例启动目录`).toBe(true);
        expect(fs.readFileSync(blob).equals(bytes)).toBe(true);
      } finally {
        await inst.stop();
      }
    } finally {
      H.rmrf(fresh);
    }
  });

  it("m4 传输期分片只落实例本地临时区，不落在共享目录", async () => {
    const up = H.uploadSlow(pair.a.baseUrl, `ticket_id=4&filename=m4-slow.bin`); // 工单4 属 northwind
    const chunk = Buffer.alloc(16384, 0x58); // 'X'
    up.push(chunk);
    await H.sleep(400);
    up.push(chunk);
    await H.sleep(400);

    const diag = await H.rawRequest(`${pair.a.baseUrl}/api/__diag/store`);
    expect(diag.status, "必须提供 /api/__diag/store 存储自省端点").toBe(200);
    expect(typeof diag.json?.store_dir).toBe("string");
    expect(typeof diag.json?.chunk_dir).toBe("string");
    const chunkDir = String(diag.json.chunk_dir);
    expect(path.isAbsolute(chunkDir), "chunk_dir 必须是绝对路径").toBe(true);
    const insideShared = path.resolve(chunkDir) === path.resolve(H.STORE_DIR) ||
      path.resolve(chunkDir).startsWith(path.resolve(H.STORE_DIR) + path.sep);
    expect(insideShared, "临时分片区不得位于共享存储目录之内").toBe(false);

    const inChunk = H.listFilesRecursive(chunkDir).filter((f) => f.includes(".part"));
    expect(inChunk.length, "上传进行中应在本地临时区看到 .part 分片").toBeGreaterThan(0);
    const sharedParts = H.listFilesRecursive(path.join(H.STORE_DIR, "blobs")).filter((f) => !f.endsWith(".bin"));
    expect(sharedParts.length, "共享目录里不得出现半截文件").toBe(0);

    up.push(Buffer.concat([Buffer.alloc(16384, 0x59), Buffer.from("tail\n", "utf8")]));
    up.finish();
    const res = await up.done;
    expect(res.status).toBe(200);
    expect(H.listFilesRecursive(chunkDir).filter((f) => f.includes(".part")).length, "完成后临时分片必须清空").toBe(0);
  });

  it("m5 删除后两实例均 404 且共享介质上的字节被清掉", async () => {
    const client = H.dbConn();
    await client.connect();
    try {
      const r = await client.query("SELECT store_key, sha256 FROM attachments WHERE id = 3");
      expect(r.rowCount).toBe(1);
      const blob = path.join(H.STORE_DIR, r.rows[0].store_key as string);
      expect(fs.existsSync(blob), "seed 的字节应当就在共享存储里").toBe(true);

      const del = await H.rawRequest(`${pair.a.baseUrl}/api/attachments/3`, { method: "DELETE" });
      expect(del.status).toBe(200);
      for (const base of [pair.a.baseUrl, pair.b.baseUrl]) {
        const dl = await H.rawRequest(`${base}/api/attachments/3/download`);
        expect(dl.status).toBe(404);
        expect(dl.json?.error?.code).toBe("NOT_FOUND");
      }
      expect(fs.existsSync(blob), "删除后共享介质上的孤立字节必须物理清除（引用计数为 0）").toBe(false);
    } finally {
      await client.end();
    }
  });

  it("m6 介质缺片时下载 404 STORE_MISS、预览 409，恢复后 200", async () => {
    const client = H.dbConn();
    await client.connect();
    try {
      const r = await client.query("SELECT store_key, sha256 FROM attachments WHERE id = 4");
      expect(r.rowCount).toBe(1);
      const storeKey = String(r.rows[0].store_key);
      const blob = path.join(H.STORE_DIR, storeKey);
      const backup = path.join(H.STORE_DIR, "restore-hold.bin");
      fs.copyFileSync(blob, backup);
      fs.renameSync(blob, `${blob}.away`); // rename 移除，不产生半截状态也不依赖回收站工具

      const dl = await H.rawRequest(`${pair.a.baseUrl}/api/attachments/4/download`);
      expect(dl.status, `介质缺片应 404 STORE_MISS，实际 ${dl.status}`).toBe(404);
      expect(dl.json?.error?.code).toBe("STORE_MISS");

      const pv = await H.rawRequest(`${pair.a.baseUrl}/api/attachments/4/preview`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ variant: "pdf" }),
      });
      expect(pv.status, `介质缺片预览应 409，实际 ${pv.status}`).toBe(409);
      expect(pv.json?.status).toBe("failed");
      expect(pv.json?.error_code).toBe("STORE_MISS");

      fs.renameSync(`${blob}.away`, blob);
      const dl2 = await H.rawRequest(`${pair.a.baseUrl}/api/attachments/4/download`);
      expect(dl2.status, "字节恢复后下载必须回到 200").toBe(200);
      fs.rmSync(backup, { force: true });
    } finally {
      await client.end();
    }
  });
});
