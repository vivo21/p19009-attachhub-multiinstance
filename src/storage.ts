// 附件字节存储 —— 参考解之二（alt）：共享挂载点上的内容寻址 blob。
// 与 solution-ref 的差异在装配方式：暂存命名用随机 id、落位走「直改名 + EXDEV 降级直拷」、
// 引用计数用 EXISTS 语义；存储布局 blobs/<sha256>.bin 与 store_key 形态是判分契约（m3/m5/m6
// 直接按 store_key 拼共享目录路径），两套正确解只能在此收敛（TASK.md §10 偏差记录）。
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import type pg from "pg";

export interface StoredRow {
  store_key: string;
}

export interface SaveResult {
  sha256: string;
  size: number;
  store_key: string;
}

const MAX_BYTES = 20 * 1024 * 1024;

export class SharedBlobStore {
  readonly root: string;
  // 传输期分片只能落在实例本地（共享盘上的半截文件会互相踩踏、也污染 m4 的枚举断言）
  readonly chunkDir: string;

  constructor(private pool: pg.Pool) {
    this.root = String(process.env.ATTACH_STORE_DIR);
    this.chunkDir = path.join(osSafeTmp(), "ah-upload-staging", String(process.env.ATTACH_INSTANCE_ID ?? "solo"));
  }

  /** 启动时确保共享挂载点与本地暂存区都在；挂载缺失时抛错由装配层点名。 */
  ensure(): void {
    fs.mkdirSync(path.join(this.root, "blobs"), { recursive: true });
    fs.mkdirSync(this.chunkDir, { recursive: true });
    const probe = path.join(this.root, `probe-${process.pid}.chk`);
    fs.writeFileSync(probe, "x");
    fs.rmSync(probe, { force: true });
  }

  blobPath(storeKey: string): string {
    return path.join(this.root, storeKey);
  }

  save(filename: string, source: Readable): Promise<SaveResult> {
    void filename; // 内容寻址后文件名不再参与存储路径——同名覆盖因此结构性消失（§2 症状 1）
    const staging = path.join(this.chunkDir, `${crypto.randomUUID()}.part`);
    return new Promise((resolve, reject) => {
      const out = fs.createWriteStream(staging);
      const hash = crypto.createHash("sha256");
      let size = 0;
      let settled = false;
      const fail = (e: unknown) => {
        if (settled) return;
        settled = true;
        out.destroy();
        fs.rmSync(staging, { force: true });
        reject(e);
      };
      source.on("data", (chunk: Buffer) => {
        if (settled) return;
        size += chunk.length;
        if (size > MAX_BYTES) {
          const e: Error & { code?: string } = new Error("upload too large");
          e.code = "TOO_LARGE";
          fail(e);
          return;
        }
        hash.update(chunk);
        if (!out.write(chunk)) source.pause();
      });
      out.on("drain", () => source.resume());
      // 请求体读完必须主动 end 写流：'close' 只在 end 之后才会来，忘调用上传就永远挂起
      source.on("end", () => out.end());
      source.on("error", fail);
      out.on("error", fail);
      out.on("close", () => {
        if (settled) return;
        if (!fs.existsSync(staging)) {
          const e: Error & { code?: string } = new Error("staging vanished");
          e.code = "STAGING_GONE";
          fail(e);
          return;
        }
        const sha256 = hash.digest("hex");
        const storeKey = `blobs/${sha256}.bin`;
        const target = this.blobPath(storeKey);
        // 先落共享盘再写库：改名原子；跨设备挂载（NFS/容器卷）退化为直拷 + 清暂存
        try {
          fs.mkdirSync(path.dirname(target), { recursive: true });
          try {
            fs.renameSync(staging, target);
          } catch (e) {
            if ((e as NodeJS.ErrnoException).code !== "EXDEV") throw e;
            fs.copyFileSync(staging, target);
            fs.rmSync(staging, { force: true });
          }
        } catch (e) {
          fail(e);
          return;
        }
        settled = true;
        resolve({ sha256, size, store_key: storeKey });
      });
    });
  }

  async head(row: StoredRow, n: number): Promise<string> {
    const buf = Buffer.alloc(n);
    const fd = await fs.promises.open(this.blobPath(row.store_key), "r");
    try {
      const { bytesRead } = await fd.read(buf, 0, n, 0);
      return buf.subarray(0, bytesRead).toString("utf8");
    } finally {
      await fd.close();
    }
  }

  existsRow(row: StoredRow): Promise<boolean> {
    return Promise.resolve(fs.existsSync(this.blobPath(row.store_key)));
  }

  open(row: StoredRow): fs.ReadStream {
    return fs.createReadStream(this.blobPath(row.store_key));
  }

  /** 调用方已把该行软删；共享介质上的字节只有在全库再无引用时才物理清除。 */
  async removeRow(row: StoredRow): Promise<void> {
    const r = await this.pool.query(
      "SELECT EXISTS (SELECT 1 FROM attachments WHERE store_key = $1 AND deleted_at IS NULL) AS referenced",
      [row.store_key],
    );
    if (r.rows[0]?.referenced === true) return; // 去重共享的字节仍被别的附件引用
    fs.rmSync(this.blobPath(row.store_key), { force: true });
  }

  /** 健康检查用：共享挂载点必须能写能删，只读挂载/权限错位都在这里现形。 */
  async healthProbe(): Promise<"writable" | "unwritable"> {
    try {
      const p = path.join(this.root, `.health-${process.pid}-${Date.now()}.tmp`);
      await fs.promises.writeFile(p, "1");
      await fs.promises.rm(p, { force: true });
      return "writable";
    } catch {
      return "unwritable";
    }
  }
}

function osSafeTmp(): string {
  return process.env.TMPDIR || process.env.TEMP || process.env.TMP || require("node:os").tmpdir();
}
