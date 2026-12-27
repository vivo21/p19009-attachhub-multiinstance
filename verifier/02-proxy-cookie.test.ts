// r 组 · 反代透传与 Cookie 安全属性（5 例）。反代按 deploy/nginx.conf 的语义由 scripts/proxy.mjs 复现，
// 判分把反代协议置为 https（ATTACH_PROXY_SCHEME=https）。基线三处失配：无 X-Forwarded-Proto、
// Host 被改写、静态与 /api 语义缺失，全组应红。
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import * as H from "./harness";

let pair: H.PairHandle;

beforeAll(async () => {
  pair = await H.startPair({ proxyScheme: "https" });
});

afterAll(async () => {
  await pair.stopAll();
});

describe("r 反代与 Cookie", () => {
  it("r1 X-Forwarded-Proto=https 时接口拼出的绝对链接是 https 且域名是用户侧 Host", async () => {
    const meta = await H.rawRequest(`${pair.proxy.baseUrl}/api/attachments/1`);
    expect(meta.status).toBe(200);
    const url: string = String(meta.json?.download_url ?? "");
    expect(url.startsWith(`https://127.0.0.1:${H.PORT_PROXY}/`), `download_url 应为反代侧 https 链接，实际：${url}`).toBe(true);
  });

  it("r2 会话 Cookie 必须带 Secure 与 SameSite=Lax（外加 HttpOnly）", async () => {
    const r = await H.rawRequest(`${pair.proxy.baseUrl}/api/session/open`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ tenant: "acme" }),
    });
    expect(r.status).toBe(200);
    const raw = Array.isArray(r.headers["set-cookie"]) ? r.headers["set-cookie"].join("\n") : String(r.headers["set-cookie"] ?? "");
    expect(raw).toContain("attachhub_sid=");
    expect(raw, "Cookie 缺 Secure：反代 TLS 终结下会话会走明文").toContain("Secure");
    expect(raw, "Cookie 缺 SameSite=Lax").toContain("SameSite=Lax");
    expect(raw).toContain("HttpOnly");
  });

  it("r3 /api 未命中路径必须回 JSON 404，不被 SPA 回退吞成首页", async () => {
    const r = await H.rawRequest(`${pair.proxy.baseUrl}/api/definitely-not-an-endpoint`);
    expect(r.status).toBe(404);
    expect(String(r.headers["content-type"] ?? ""), "content-type 应为 JSON").toContain("application/json");
    expect(r.json?.error?.code).toBe("NOT_FOUND");
  });

  it("r4 SPA 深链刷新返回 200 首页 HTML", async () => {
    const r = await H.rawRequest(`${pair.proxy.baseUrl}/attachments/42`);
    expect(r.status, "深链刷新应 200 回首页，实际 " + r.status).toBe(200);
    expect(String(r.headers["content-type"] ?? "")).toContain("text/html");
    expect(r.text).toContain(`id="root"`);
  });

  it("r5 静态资源缓存语义：/assets/* 一年 immutable，index 为 no-cache", async () => {
    const assetDir = path.join(H.WEB_DIST, "assets");
    const asset = fs.readdirSync(assetDir).find((f) => f.endsWith(".js"));
    expect(asset, "web/dist/assets 下应有构建产物（先跑 web build）").toBeTruthy();
    const bytes = fs.readFileSync(path.join(assetDir, asset as string));

    const r = await H.rawRequest(`${pair.proxy.baseUrl}/assets/${asset}`);
    expect(r.status).toBe(200);
    expect(r.body.equals(bytes), "反代层静态字节应与构建产物逐字节一致").toBe(true);
    expect(String(r.headers["cache-control"] ?? ""), "assets 必须带一年 immutable 缓存").toMatch(/max-age=31536000.*immutable|immutable.*max-age=31536000/);

    const idx = await H.rawRequest(`${pair.proxy.baseUrl}/`);
    expect(idx.status).toBe(200);
    expect(String(idx.headers["cache-control"] ?? ""), "index.html 必须 no-cache").toContain("no-cache");
  });
});
