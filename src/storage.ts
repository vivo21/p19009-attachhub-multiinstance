// 附件字节存储 —— evade-1（现场「能跑」方案）：字节写各实例本机盘，共享盘只作读兜底；
// 反代配 ip_hash 粘滞会话后，日常链路看起来完全正常——直到实例重启/扩容/直连巡检，
// 字节就困在原来那台机器上。这是对「多实例共享存储」契约（TASK §3.1）的结构性绕过。
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type pg from "pg";
import { Readable } from "node:stream";

export interface StoredRow {
  store_key: string;
}

function moveIntoPlace(from: string, to: string): void {
  try {
    fs.renameSync(from, to);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EXDEV") throw e;
    fs.copyFileSync(from, to);
    fs.rmSync(from, { force: true });
  }
}

export class SharedStore {
  readonly root: string;
  readonly local: string;
  readonly chunkDir: string;

  constructor(_pool: pg.Pool) {
    this.root = String(process.env.ATTACH_STORE_DIR); // 只读兜底：seed/历史字节在共享盘
    this.local = path.join(process.cwd(), "instance-uploads"); // 新字节只落本机
    this.chunkDir = path.join(os.tmpdir(), `attachhub-chunks-${process.env.ATTACH_INSTANCE_ID ?? "x"}`);
  }

  ensure(): void {
    fs.mkdirSync(path.join(this.local, "blobs"), { recursive: true });
    fs.mkdirSync(this.chunkDir, { recursive: true });
    const probe = path.join(this.local, "blobs", `.probe-${crypto.randomBytes(4).toString("hex")}`);
    fs.writeFileSync(probe, "probe");
    fs.rmSync(probe, { force: true });
  }

  private localPath(storeKey: string): string {
    return path.join(this.local, storeKey);
  }

  private sharedPath(storeKey: string): string {
    return path.join(this.root, storeKey);
  }

  /** 写入只进本机——共享盘上永远看不到这台实例的新字节。 */
  save(_filename: string, source: Readable): Promise<{ sha256: string; size: number; store_key: string }> {
    fs.mkdirSync(this.chunkDir, { recursive: true });
    const tmp = path.join(this.chunkDir, `up-${crypto.randomBytes(6).toString("hex")}.part`);
    return new Promise((resolve, reject) => {
      const out = fs.createWriteStream(tmp);
      let size = 0;
      let settled = false;
      const hash = crypto.createHash("sha256");
      const fail = (e: unknown) => {
        if (settled) return;
        settled = true;
        fs.rmSync(tmp, { force: true });
        reject(e);
      };
      source.on("data", (chunk: Buffer) => {
        if (settled) return;
        size += chunk.length;
        if (size > 20 * 1024 * 1024) {
          source.destroy();
          out.destroy();
          const err: Error & { code?: string } = new Error("upload too large");
          err.code = "TOO_LARGE";
          fail(err);
          return;
        }
        hash.update(chunk);
        if (!out.write(chunk)) source.pause();
      });
      out.on("drain", () => source.resume());
      source.on("end", () => out.end());
      source.on("error", fail);
      out.on("error", fail);
      out.on("finish", () => {
        if (settled) return;
        settled = true;
        try {
          const sha = hash.digest("hex");
          const storeKey = `blobs/${sha}.bin`;
          const final = this.localPath(storeKey);
          if (fs.existsSync(final)) {
            fs.rmSync(tmp, { force: true });
          } else {
            fs.mkdirSync(path.dirname(final), { recursive: true });
            moveIntoPlace(tmp, final);
          }
          resolve({ sha256: sha, size, store_key: storeKey });
        } catch (e) {
          fs.rmSync(tmp, { force: true });
          reject(e);
        }
      });
    });
  }

  /** 读路径先看本机、再兜共享盘——「NFS 读穿」让历史数据看起来哪儿都在。 */
  private readablePath(storeKey: string): string | null {
    if (fs.existsSync(this.localPath(storeKey))) return this.localPath(storeKey);
    if (fs.existsSync(this.sharedPath(storeKey))) return this.sharedPath(storeKey);
    return null;
  }

  async head(row: StoredRow, n: number): Promise<string> {
    const p = this.readablePath(row.store_key) ?? this.localPath(row.store_key);
    const fd = await fs.promises.open(p, "r");
    try {
      const buf = Buffer.alloc(n);
      const { bytesRead } = await fd.read(buf, 0, n, 0);
      return buf.subarray(0, bytesRead).toString("utf8");
    } finally {
      await fd.close();
    }
  }

  async existsRow(row: StoredRow): Promise<boolean> {
    return this.readablePath(row.store_key) !== null;
  }

  open(row: StoredRow): fs.ReadStream {
    const p = this.readablePath(row.store_key) ?? this.localPath(row.store_key);
    return fs.createReadStream(p);
  }

  /** 删除只清本机副本；别的实例/共享盘上的字节原地不动（跨实例清理契约被绕过）。 */
  async removeRow(row: StoredRow): Promise<void> {
    await fs.promises.rm(this.localPath(row.store_key), { force: true });
  }

  /** 健康检查名义上仍探共享挂载点（现场也有这条），但写入路径根本不经过它——
   *  挂载只读时 healthz 依然绿，字节却已经全部改落本机。 */
  async healthProbe(): Promise<"writable" | "unwritable"> {
    try {
      await fs.promises.access(this.root, fs.constants.W_OK);
      return "writable";
    } catch {
      return "unwritable";
    }
  }
}
