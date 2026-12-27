// 判分前置（一次）：端口占用检查 → 重建 attachhub 库 → 迁移 → 灌数 → 确认 web 构建产物。
// 任何一步失败都直接终止整个判分并给出可操作的错误，绝不让用例在坏环境下跑出「红」。
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { spawnSync } from "node:child_process";

const ROOT = process.cwd();
const PG = { host: "127.0.0.1", port: 5433, user: "postgres", password: "clawhunt123" };
const PORTS = [8154, 8155, 8200, 8199, 8198, 8197];

function portInUse(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const s = net.connect({ host: "127.0.0.1", port });
    const fail = () => {
      s.destroy();
      resolve(false);
    };
    s.setTimeout(800);
    s.once("connect", () => {
      s.destroy();
      resolve(true);
    });
    s.once("error", fail);
    s.once("timeout", fail);
  });
}

function runNode(args: string[], label: string): void {
  const r = spawnSync(process.execPath, args, { cwd: ROOT, stdio: "pipe", timeout: 180000 });
  const out = `${r.stdout?.toString("utf8") ?? ""}${r.stderr?.toString("utf8") ?? ""}`;
  if (r.status !== 0) throw new Error(`${label} 失败 (exit=${r.status}):\n${out}`);
  process.stdout.write(`[global-setup] ${label} ok\n`);
}

export default async function setup(): Promise<() => void> {
  for (const p of PORTS) {
    if (await portInUse(p)) {
      throw new Error(`端口 ${p} 已被占用：判分固定端口（8154/8155/8200/8199/8198/8197）必须先释放`);
    }
  }

  const pg = (await import("pg")).default;
  const admin = new pg.Client({ ...PG, database: "postgres" });
  await admin.connect();
  await admin.query("DROP DATABASE IF EXISTS attachhub WITH (FORCE)");
  await admin.query("CREATE DATABASE attachhub");
  await admin.end();
  process.stdout.write("[global-setup] attachhub 库已重建\n");

  // 实例本地传输暂存区（两套参考解的目录约定，见 TASK §3.2）落在系统 tmp 下、不随仓库走；
  // 上一轮被杀进程可能留下 .part 残片，会污染 m4 的「完成后必须清空」枚举——开局先清。
  const tmp = process.env.TMPDIR || process.env.TEMP || process.env.TMP || (await import("node:os")).tmpdir();
  for (const e of fs.readdirSync(tmp)) {
    if (e.startsWith("attachhub-chunks-") || e === "ah-upload-staging") {
      fs.rmSync(path.join(tmp, e), { recursive: true, force: true });
    }
  }

  runNode(["scripts/migrate.js"], "migrate");
  runNode(["scripts/seed.mjs"], "seed");

  if (!fs.existsSync(path.join(ROOT, "web", "dist", "index.html"))) {
    throw new Error("缺少 web/dist：先执行 npm --prefix web ci && npm --prefix web run build（或直接跑 verifier/run.sh）");
  }
  return () => {
    /* 用例各自负责停掉自己拉起的进程；这里不留全局进程 */
  };
}
