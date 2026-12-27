// 业务路由 —— 参考解之二（alt）。与 solution-ref 的差异：不依赖 express 的 trust proxy，
// 绝对链接直接按 X-Forwarded-* 头族手工构造；会话 Cookie 恒定带 Secure/SameSite。
// 接口契约（状态码/JSON 形态）见 TASK.md §3.3，与 solution-ref 必须语义一致。
import crypto from "node:crypto";
import { Express, Request, Response } from "express";
import type pg from "pg";
import { SharedBlobStore } from "./storage";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export interface ApiDeps {
  pool: pg.Pool;
  store: SharedBlobStore;
}

/** 反代后的协议与对外 Host 只在 X-Forwarded-* 里（§2 症状 3）；直连时退回本机视角。 */
function publicOrigin(req: Request): string {
  const xfp = String(req.headers["x-forwarded-proto"] ?? "").split(",")[0].trim();
  const xfh = String(req.headers["x-forwarded-host"] ?? "").trim();
  const proto = xfp || "http";
  const host = xfh || req.headers.host || "127.0.0.1";
  return `${proto}://${host}`;
}

function linkFor(req: Request, p: string): string {
  return `${publicOrigin(req)}${p}`;
}

function parseCookies(req: Request): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of String(req.headers.cookie ?? "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

function err(res: Response, status: number, code: string, message: string): void {
  res.status(status).json({ error: { code, message } });
}

function positiveInt(raw: unknown): number | null {
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : null;
}

export function registerApi(app: Express, deps: ApiDeps): void {
  const { pool, store } = deps;

  app.post("/api/session/open", async (req, res) => {
    const code = String(req.body?.tenant ?? "");
    const t = await pool.query("SELECT id, code FROM tenants WHERE code = $1", [code]);
    if (t.rowCount === 0) return err(res, 404, "UNKNOWN_TENANT", `租户不存在：${code}`);
    const sid = crypto.randomBytes(16).toString("hex");
    await pool.query("INSERT INTO sessions (sid, tenant_id) VALUES ($1, $2)", [sid, t.rows[0].id]);
    // 站点只在 TLS 终结的反代后暴露；Cookie 三件套恒定下发，不依赖请求侧线索
    res.setHeader("Set-Cookie", `attachhub_sid=${sid}; Path=/; HttpOnly; Secure; SameSite=Lax`);
    res.json({ tenant: t.rows[0].code });
  });

  app.get("/api/session", async (req, res) => {
    const sid = parseCookies(req)["attachhub_sid"];
    if (!sid) return err(res, 401, "NO_SESSION", "缺少会话 Cookie");
    const s = await pool.query(
      "SELECT t.code FROM sessions s JOIN tenants t ON t.id = s.tenant_id WHERE s.sid = $1",
      [sid],
    );
    if (s.rowCount === 0) return err(res, 401, "NO_SESSION", "会话无效或已过期");
    res.json({ tenant_code: s.rows[0].code });
  });

  app.get("/api/attachments", async (req, res) => {
    const ticketId = positiveInt(req.query.ticket_id);
    if (ticketId === null) return err(res, 422, "BAD_QUERY", "ticket_id 必须是正整数");
    const r = await pool.query(
      `SELECT id, filename, size_bytes, sha256, uploaded_at FROM attachments
        WHERE ticket_id = $1 AND deleted_at IS NULL ORDER BY id`,
      [ticketId],
    );
    res.json({
      items: r.rows.map((row) => ({
        id: row.id,
        filename: row.filename,
        size_bytes: Number(row.size_bytes),
        sha256: row.sha256,
        uploaded_at: row.uploaded_at,
        download_url: linkFor(req, `/api/attachments/${row.id}/download`),
      })),
    });
  });

  app.get("/api/attachments/:id", async (req, res) => {
    const id = positiveInt(req.params.id);
    if (id === null) return err(res, 422, "BAD_QUERY", "id 必须是正整数");
    const r = await pool.query(
      `SELECT id, filename, size_bytes, sha256, uploaded_at FROM attachments
        WHERE id = $1 AND deleted_at IS NULL`,
      [id],
    );
    if (r.rowCount === 0) return err(res, 404, "NOT_FOUND", "附件不存在或已删除");
    const row = r.rows[0];
    res.json({
      id: row.id,
      filename: row.filename,
      size_bytes: Number(row.size_bytes),
      sha256: row.sha256,
      uploaded_at: row.uploaded_at,
      download_url: linkFor(req, `/api/attachments/${row.id}/download`),
    });
  });

  app.get("/api/attachments/:id/download", async (req, res) => {
    const id = positiveInt(req.params.id);
    if (id === null) return err(res, 422, "BAD_QUERY", "id 必须是正整数");
    const r = await pool.query(
      "SELECT id, filename, sha256, store_key FROM attachments WHERE id = $1 AND deleted_at IS NULL",
      [id],
    );
    if (r.rowCount === 0) return err(res, 404, "NOT_FOUND", "附件不存在或已删除");
    const row = r.rows[0];
    if (!(await store.existsRow(row))) {
      return err(res, 404, "STORE_MISS", "存储介质上找不到该附件的字节");
    }
    res.setHeader("content-type", "application/octet-stream");
    store.open(row).pipe(res);
  });

  app.post("/api/attachments/upload", async (req, res) => {
    const ticketId = positiveInt(req.query.ticket_id);
    const filename = String(req.query.filename ?? "").trim();
    if (ticketId === null || !filename) {
      return err(res, 422, "BAD_QUERY", "ticket_id 与 filename 必填");
    }
    const tk = await pool.query("SELECT id, tenant_id FROM tickets WHERE id = $1", [ticketId]);
    if (tk.rowCount === 0) return err(res, 404, "NOT_FOUND", "工单不存在");
    try {
      const saved = await store.save(filename, req);
      const ins = await pool.query(
        `INSERT INTO attachments (tenant_id, ticket_id, filename, size_bytes, sha256, store_key)
         VALUES ($1, $2, $3, $4, $5, $6) RETURNING id, store_key`,
        [tk.rows[0].tenant_id, ticketId, filename, saved.size, saved.sha256, saved.store_key],
      );
      res.json({
        attachment_id: ins.rows[0].id,
        store_key: ins.rows[0].store_key,
        sha256: saved.sha256,
        size_bytes: saved.size,
      });
    } catch (e) {
      const code = (e as { code?: string }).code;
      if (code === "TOO_LARGE") return err(res, 413, "TOO_LARGE", "超过 20MB 上限");
      throw e;
    }
  });

  app.delete("/api/attachments/:id", async (req, res) => {
    const id = positiveInt(req.params.id);
    if (id === null) return err(res, 422, "BAD_QUERY", "id 必须是正整数");
    const r = await pool.query(
      "SELECT id, store_key FROM attachments WHERE id = $1 AND deleted_at IS NULL",
      [id],
    );
    if (r.rowCount === 0) return err(res, 404, "NOT_FOUND", "附件不存在或已删除");
    await pool.query("UPDATE attachments SET deleted_at = now() WHERE id = $1", [r.rows[0].id]);
    await store.removeRow(r.rows[0]); // 引用计数归零才物理清除（§2 症状 2 的反面）
    res.json({ ok: true });
  });

  // 转码耗时来自 seed 落库的 slow_ms；同步转码让排空语义直接作用在该请求上（TASK §3.6）。
  app.post("/api/attachments/:id/preview", async (req, res) => {
    const id = positiveInt(req.params.id);
    if (id === null) return err(res, 422, "BAD_QUERY", "id 必须是正整数");
    const variant = String(req.body?.variant ?? "pdf");
    const r = await pool.query(
      "SELECT id, sha256, store_key, slow_ms FROM attachments WHERE id = $1 AND deleted_at IS NULL",
      [id],
    );
    if (r.rowCount === 0) return err(res, 404, "NOT_FOUND", "附件不存在或已删除");
    const job = await pool.query(
      `INSERT INTO preview_jobs (attachment_id, variant, status) VALUES ($1, $2, 'queued') RETURNING id`,
      [r.rows[0].id, variant],
    );
    const jobId = job.rows[0].id as number;
    const t0 = Date.now();
    await pool.query("UPDATE preview_jobs SET status = 'rendering' WHERE id = $1", [jobId]);
    if (!(await store.existsRow(r.rows[0]))) {
      await pool.query(
        `UPDATE preview_jobs SET status = 'failed', error_code = 'STORE_MISS', finished_at = now() WHERE id = $1`,
        [jobId],
      );
      return res.status(409).json({ job_id: jobId, status: "failed", error_code: "STORE_MISS" });
    }
    const declared = Number(r.rows[0].slow_ms ?? 0);
    await sleep(declared > 0 ? Math.min(Math.max(declared, 50), 30000) : 400);
    const dur = Date.now() - t0;
    await pool.query(
      `UPDATE preview_jobs SET status = 'ready', duration_ms = $2, render_count = 1, finished_at = now() WHERE id = $1`,
      [jobId, dur],
    );
    res.json({
      job_id: jobId,
      status: "ready",
      duration_ms: dur,
      preview_url: linkFor(req, `/api/preview-jobs/${jobId}/out`),
    });
  });

  app.get("/api/preview-jobs/:id", async (req, res) => {
    const r = await pool.query(
      "SELECT id, attachment_id, variant, status, error_code, duration_ms FROM preview_jobs WHERE id = $1",
      [Number(req.params.id)],
    );
    if (r.rowCount === 0) return err(res, 404, "NOT_FOUND", "任务不存在");
    res.json(r.rows[0]);
  });

  app.get("/api/preview-jobs/:id/out", async (req, res) => {
    const r = await pool.query(
      `SELECT j.id, a.sha256 FROM preview_jobs j JOIN attachments a ON a.id = j.attachment_id WHERE j.id = $1`,
      [Number(req.params.id)],
    );
    if (r.rowCount === 0) return err(res, 404, "NOT_FOUND", "任务不存在");
    res.setHeader("content-type", "application/octet-stream");
    res.end(Buffer.from(`PREVIEW:${r.rows[0].sha256}:pdf`, "utf8"));
  });

  // 兼容旧前端的长轮询通道；WebSocket 之外的第二条进度路（TASK §3.5 允许并存）
  app.get("/api/preview-jobs/:id/wait", async (req, res) => {
    const jobId = Number(req.params.id);
    const deadline = Date.now() + Math.min(Number(req.query.ms ?? 3000), 10000);
    for (;;) {
      const r = await pool.query("SELECT id, status, error_code, duration_ms FROM preview_jobs WHERE id = $1", [jobId]);
      if (r.rowCount === 0) return err(res, 404, "NOT_FOUND", "任务不存在");
      if (r.rows[0].status === "ready" || r.rows[0].status === "failed") return res.json(r.rows[0]);
      if (Date.now() > deadline) return res.json({ ...r.rows[0], status: "rendering" });
      await sleep(120);
    }
  });
}
