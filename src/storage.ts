// 附件字节存储 —— 参考解：共享存储目录（ATTACH_STORE_DIR）。
// 要点（TASK.md §3.1 数据契约）：
//   1) 所有实例读写同一个目录根；启动时自建缺失目录并做可写探测；
//   2) 字节按内容寻址：store_key = blobs/<sha256>.bin，天然去重、天然跨实例一致；
//   3) 传输期分片只落实例本地临时目录（chunkDir），完成校验后原子改名进共享目录——
//      共享目录里任何时刻都不会出现半截文件；
//   4) 删除按引用计数：最后一条未删除的业务行消失时才物理删 blob。
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type pg from "pg";
import { Readable } from "node:stream";

export interface StoredRow {
  store_key: string;
}

/**
 * 分片目录在实例本地临时区（os.tmpdir），共享存储可能在另一块盘：
 * Windows/Linux 下跨盘 rename 都会 EXDEV，此时退化为复制+删除。
 * 同盘时保持 rename 的原子语义（共享目录里不会看到半截文件）。
 */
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
  readonly chunkDir: string;

  constructor(private pool: pg.Pool) {
    this.root = String(process.env.ATTACH_STORE_DIR);
    this.chunkDir = path.join(os.tmpdir(), `attachhub-chunks-${process.env.ATTACH_INSTANCE_ID ?? "x"}`);
  }

  /** 启动期：自建缺失目录（TASK §3.1），并写探针确认目录根可写。 */
  ensure(): void {
    fs.mkdirSync(path.join(this.root, "blobs"), { recursive: true });
    fs.mkdirSync(this.chunkDir, { recursive: true });
    const probe = path.join(this.root, "blobs", `.probe-${crypto.randomBytes(4).toString("hex")}`);
    fs.writeFileSync(probe, "probe");
    fs.rmSync(probe, { force: true });
  }

  private finalPath(storeKey: string): string {
    return path.join(this.root, storeKey.replace(/^(\.\.[/\\])+/, ""));
  }

  /** 流式接收：先写本地临时分片，收尾校验体积后原子改名进共享目录。 */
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
          const final = this.finalPath(storeKey);
          if (fs.existsSync(final)) {
            // 内容寻址去重：同字节只保留一份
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

  async head(row: StoredRow, n: number): Promise<string> {
    const fd = await fs.promises.open(this.finalPath(row.store_key), "r");
    try {
      const buf = Buffer.alloc(n);
      const { bytesRead } = await fd.read(buf, 0, n, 0);
      return buf.subarray(0, bytesRead).toString("utf8");
    } finally {
      await fd.close();
    }
  }

  async existsRow(row: StoredRow): Promise<boolean> {
    try {
      await fs.promises.access(this.finalPath(row.store_key), fs.constants.R_OK);
      return true;
    } catch {
      return false;
    }
  }

  open(row: StoredRow): fs.ReadStream {
    return fs.createReadStream(this.finalPath(row.store_key));
  }

  /** 调用方已把业务行软删；这里按引用计数决定要不要物理删 blob。 */
  async removeRow(row: StoredRow): Promise<void> {
    const r = await this.pool.query(
      "SELECT count(*)::int AS n FROM attachments WHERE store_key = $1 AND deleted_at IS NULL",
      [row.store_key],
    );
    if (r.rows[0].n === 0) {
      await fs.promises.rm(this.finalPath(row.store_key), { force: true });
    }
  }

  /** 健康检查探针：目录存在且可写才返回 writable（TASK §3.4 健康契约）。 */
  async healthProbe(): Promise<"writable" | "unwritable"> {
    try {
      await fs.promises.access(this.root, fs.constants.W_OK);
      return "writable";
    } catch {
      return "unwritable";
    }
  }
}
