// 附件字节存储 —— 基线实现：进程启动目录下的 uploads/ 本地盘。
// 单进程直跑没问题；两实例部署时每台各写各的目录，跨实例读必然缺失（TASK.md §2 症状表）。
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";

export class LocalDiskStore {
  readonly root = path.join(process.cwd(), "uploads");

  ensure(): void {
    fs.mkdirSync(this.root, { recursive: true });
  }

  /** 直接把请求体流写进 uploads/<filename>；同名文件会被覆盖。 */
  save(filename: string, source: Readable): Promise<{ sha256: string; size: number; truncated?: boolean }> {
    this.ensure();
    const target = path.join(this.root, path.basename(filename));
    return new Promise((resolve, reject) => {
      const out = fs.createWriteStream(target);
      let size = 0;
      const hash = crypto.createHash("sha256");
      source.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > 20 * 1024 * 1024) {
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
      source.on("error", reject);
      out.on("error", reject);
      out.on("finish", () => resolve({ sha256: hash.digest("hex"), size }));
    });
  }

  /** 读本地盘文件流；文件不在时抛 ENOENT，由上层未处理异常兜成 500。 */
  open(row: { store_key: string }): fs.ReadStream {
    return fs.createReadStream(path.join(this.root, path.basename(row.store_key)));
  }

  exists(row: { store_key: string }): Promise<boolean> {
    return Promise.resolve(fs.existsSync(path.join(this.root, path.basename(row.store_key))));
  }

  /** 读文件头部若干字节（转码样本用内容头声明耗时）。 */
  async head(row: { store_key: string }, n: number): Promise<string> {
    const fd = await fs.promises.open(path.join(this.root, path.basename(row.store_key)), "r");
    try {
      const buf = Buffer.alloc(n);
      const { bytesRead } = await fd.read(buf, 0, n, 0);
      return buf.subarray(0, bytesRead).toString("utf8");
    } finally {
      await fd.close();
    }
  }

  /** 删除只清本机文件；其它实例磁盘上的副本不受影响。 */
  remove(row: { store_key: string }): void {
    fs.rmSync(path.join(this.root, path.basename(row.store_key)), { force: true });
  }
}
