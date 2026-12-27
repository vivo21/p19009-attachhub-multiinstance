// attachhub 合成数据灌入（六分支逐字节一致）。SEED 固定，字节级可复现。
// 业务数据落 PG；附件字节落「共享存储目录」(ATTACH_STORE_DIR，缺省 <repo>/var/store) 下的
// blobs/<sha256>.bin。存储键契约见 TASK.md §3.1。
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import pg from "pg";

const SEED = 20261226;
const DB_URL = process.env.ATTACH_DB_URL || "postgres://postgres:clawhunt123@127.0.0.1:5433/attachhub";
const HERE = path.dirname(fileURLToPath(import.meta.url));
const STORE = process.env.ATTACH_STORE_DIR || path.join(HERE, "..", "var", "store");

// mulberry32：确定性 PRNG，保证两次 seed 产物逐字节一致
function mulberry32(a) {
  return function () {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const TENANTS = [
  { code: "acme", name: "安科制造" },
  { code: "globex", name: "环球物流" },
  { code: "inkworks", name: "油墨传媒" },
  { code: "northwind", name: "北风零售" },
];

const FILENAMES = [
  "report.pdf", "summary.pdf", "trace.log", "audit-2026.pdf", "photo.png",
  "diagram.svg", "notes.txt", "invoice.pdf", "checklist.csv", "manual.pdf",
];

const TITLE_WORDS = [
  "设备异响", "账单差异", "配送延误", "包装破损", "系统登录异常",
  "数据导出失败", "合同章缺失", "巡检漏项", "库存差异", "发票红冲",
];

function attBytes(seq, rng, slowMs) {
  const parts = [];
  if (slowMs) {
    parts.push(`AH1 slow:${slowMs}\n`);
  } else {
    parts.push("AH1\n");
  }
  const lines = 8 + Math.floor(rng() * 24);
  for (let i = 0; i < lines; i++) {
    const word = TITLE_WORDS[Math.floor(rng() * TITLE_WORDS.length)];
    parts.push(`${String(seq).padStart(4, "0")}-${String(i).padStart(3, "0")} ${word} ${Math.floor(rng() * 100000)}\n`);
  }
  return Buffer.from(parts.join(""), "utf8");
}

async function main() {
  const client = new pg.Client({ connectionString: DB_URL });
  await client.connect();
  try {
    await client.query(
      "TRUNCATE sessions, preview_jobs, attachments, tickets, tenants RESTART IDENTITY CASCADE"
    );

    const tenantIds = {};
    for (const t of TENANTS) {
      const r = await client.query("INSERT INTO tenants (code, name) VALUES ($1, $2) RETURNING id", [t.code, t.name]);
      tenantIds[t.code] = r.rows[0].id;
    }

    const rng = mulberry32(SEED);
    const ticketRows = [];
    for (let i = 0; i < 600; i++) {
      const tenant = TENANTS[i % TENANTS.length];
      const ref = `AH-${tenant.code.slice(0, 2).toUpperCase()}-${1000 + i}`;
      const title = `${TITLE_WORDS[i % TITLE_WORDS.length]}处理单 ${i + 1}`;
      const day = 1 + (i % 26);
      const r = await client.query(
        "INSERT INTO tickets (tenant_id, ref, title, created_at) VALUES ($1, $2, $3, $4::timestamptz) RETURNING id",
        [tenantIds[tenant.code], ref, title, `2026-12-${String(day).padStart(2, "0")}T0${1 + (i % 8)}:${String(i % 60).padStart(2, "0")}:00Z`],
      );
      ticketRows.push({ id: r.rows[0].id, tenantCode: tenant.code, tenantId: tenantIds[tenant.code] });
    }

    // 共享存储目录准备：blob 文件与 DB 行同源同哈希。
    // 注意：不整目录重删——store_key 是内容寻址（blobs/<sha256>.bin），重灌时逐文件
    // 覆写即可；历史残留的孤立 blob 对判分无害（用例只按行上的 store_key 定位文件），
    // 而「先删整个 blobs」在带回收站策略的环境里会触发批量删除确认，破坏可复现性。
    fs.mkdirSync(path.join(STORE, "blobs"), { recursive: true });

    let seq = 0;
    let slowCount = 0;
    const slowIds = [];
    const attStmt =
      "INSERT INTO attachments (tenant_id, ticket_id, filename, size_bytes, sha256, store_key, slow_ms, uploaded_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8::timestamptz) RETURNING id";
    for (const tk of ticketRows) {
      for (let k = 0; k < 2; k++) {
        seq += 1;
        const fname = FILENAMES[Math.floor(rng() * FILENAMES.length)];
        // 租户 acme 的前 40 个附件为「转码样本」：内容头声明耗时，预览时按声明时长模拟渲染
        let slowMs = 0;
        if (tk.tenantCode === "acme" && slowCount < 40) {
          slowMs = 1500 + (slowCount % 5) * 500;
          slowCount += 1;
        }
        const bytes = attBytes(seq, rng, slowMs);
        const sha = crypto.createHash("sha256").update(bytes).digest("hex");
        const storeKey = `blobs/${sha}.bin`;
        fs.writeFileSync(path.join(STORE, storeKey), bytes);
        const day = 1 + (seq % 26);
        const r = await client.query(attStmt, [
          tk.tenantId, tk.id, fname, bytes.length, sha, storeKey, slowMs || null,
          `2026-12-${String(day).padStart(2, "0")}T1${seq % 10}:${String(seq % 60).padStart(2, "0")}:00Z`,
        ]);
        if (slowMs) slowIds.push(r.rows[0].id);
      }
    }

    const counts = await client.query(`
      SELECT
        (SELECT count(*)::int FROM tenants)::int  AS tenants,
        (SELECT count(*)::int FROM tickets)::int  AS tickets,
        (SELECT count(*)::int FROM attachments)::int AS attachments,
        (SELECT count(*)::int FROM preview_jobs)::int AS jobs`);
    console.log(JSON.stringify({ seed: SEED, ...counts.rows[0], slow_samples: slowIds.slice(0, 5), slow_total: slowIds.length }));
  } finally {
    await client.end();
  }
}

main().catch((e) => {
  console.error(`seed failed: ${e.message}`);
  process.exit(1);
});
