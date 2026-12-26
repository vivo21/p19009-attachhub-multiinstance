// 附件字节存储 —— 基线实现：进程启动目录下的 uploads/ 本地盘。
// 单进程直跑没问题；两实例部署时每台各写各的目录，跨实例读必然缺失（TASK.md §2 症状表）。
// 存储接口（head/existsRow/open/removeRow）是六分支共同的内部契约，见 TASK.md §3.1。
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";

export interface StoredRow {
  store_key: string;
}

export class LocalDiskStore {
  readonly root = path.join(process.cwd(), "uploads");

  ensure(): void {
    fs.mkdirSync(this.root, { recursive: true });
  }

  private localPath(keyOrName: string): string {
    return path.join(this.root, path.basename(keyOrName));
  }

  /** 把请求体流直接写进 uploads/<filename>；同名文件会被覆盖（§2 症状 1）。 */
  save(filename: string, source: Readable): Promise<{ sha256: string; size: number; store_key: string }> {
    this.ensure();
    const target = this.localPath(filename);
    return new Promise((resolve, reject) => {
      const out = fs.createWriteStream(target);
      let size = 0;
      let settled = false;
      const hash = crypto.createHash("sha256");
      source.on("data", (chunk: Buffer) => {
        if (settled) return;
        size += chunk.length;
        if (size > 20 * 1024 * 1024) {
          settled = true;
          source.destroy();
          out.destroy();
          fs.rmSync(target, { force: true });
          const err: Error & { code?: string } = new Error("upload too large");
          err.code = "TOO_LARGE";
          reject(err);
          return;
        }
        hash.update(chunk);
        out.write(chunk);
      });
      source.on("error", (e) => {
        if (!settled) {
          settled = true;
          reject(e);
        }
      });
      out.on("error", (e) => {
        if (!settled) {
          settled = true;
          reject(e);
        }
      });
      out.on("finish", () => {
        if (settled) return;
        settled = true;
        const name = path.basename(target);
        resolve({ sha256: hash.digest("hex"), size, store_key: name });
      });
    });
  }

  /** 读文件头部若干字节（转码样本用内容头声明耗时）。文件不在时抛 ENOENT。 */
  async head(row: StoredRow, n: number): Promise<string> {
    const fd = await fs.promises.open(this.localPath(row.store_key), "r");
    try {
      const buf = Buffer.alloc(n);
      const { bytesRead } = await fd.read(buf, 0, n, 0);
      return buf.subarray(0, bytesRead).toString("utf8");
    } finally {
      await fd.close();
    }
  }

  existsRow(row: StoredRow): Promise<boolean> {
    return Promise.resolve(fs.existsSync(this.localPath(row.store_key)));
  }

  open(row: StoredRow): fs.ReadStream {
    return fs.createReadStream(this.localPath(row.store_key));
  }

  /** 删除只清本机文件；其它实例磁盘上的副本不受影响（§2 症状 2）。 */
  async removeRow(row: StoredRow): Promise<void> {
    fs.rmSync(this.localPath(row.store_key), { force: true });
  }
}
