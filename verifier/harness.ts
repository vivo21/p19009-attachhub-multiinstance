// 判分共享工具：起实例/反代、HTTP 原语、慢上传、WebSocket 握手、套接字级读响应、退出等待。
// 端口约定（TASK.md §4）：8154/8155 固定双实例，8200 反代；8199/8198/8197 一次性探针实例
// （守护组/健康组用）。判分开始前这些端口必须空闲（global-setup 会检查）。
import { spawn, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";

export const ROOT = process.cwd();
export const PG = { host: "127.0.0.1", port: 5433, user: "postgres", password: "clawhunt123" };
export const DB = "attachhub";
export const DB_URL = `postgres://${PG.user}:${PG.password}@${PG.host}:${PG.port}/${DB}`;

export const PORT_A = 8154;
export const PORT_B = 8155;
export const PORT_PROXY = 8200;
export const PORT_PROBE1 = 8199;
export const PORT_PROBE2 = 8198;
export const PORT_PROBE3 = 8197;

export const STORE_DIR = path.join(ROOT, "var", "store");
export const INS_CWD: Record<string, string> = {
  A: path.join(ROOT, "var", "ins-a"),
  B: path.join(ROOT, "var", "ins-b"),
  P: path.join(ROOT, "var", "ins-p"),
};
export const WEB_DIST = path.join(ROOT, "web", "dist");
export const WS_ORIGIN = "http://portal.example.test";

export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export function shaHex(buf: Buffer | Uint8Array | string): string {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

export function dbConn() {
  const { Client } = require("pg") as typeof import("pg");
  return new Client({ ...PG, database: DB });
}

export function portOpen(port: number): Promise<boolean> {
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

export async function assertPortsFree(ports: number[]): Promise<void> {
  for (const p of ports) {
    if (await portOpen(p)) throw new Error(`端口 ${p} 已被占用：判分固定端口必须先释放`);
  }
}

export interface RawResponse {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
  text: string;
  json: any;
}

/** 原生 http 客户端：不池化、不自动重试；停机组要求观察连接级行为。 */
export function rawRequest(
  url: string,
  opts: { method?: string; headers?: Record<string, string>; body?: string | Buffer; timeoutMs?: number } = {},
): Promise<RawResponse> {
  const { method = "GET", headers = {}, body, timeoutMs = 30000 } = opts;
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const req = http.request(
      { host: u.hostname, port: u.port, path: u.pathname + u.search, method, headers, agent: false },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (d) => chunks.push(d as Buffer));
        res.on("end", () => {
          const buf = Buffer.concat(chunks);
          let json: any = null;
          try {
            json = JSON.parse(buf.toString("utf8"));
          } catch {
            json = null;
          }
          resolve({ status: res.statusCode ?? 0, headers: res.headers, body: buf, text: buf.toString("utf8"), json });
        });
      },
    );
    req.on("error", reject);
    req.setTimeout(timeoutMs, () => req.destroy(new Error("client-timeout")));
    if (body) req.write(body);
    req.end();
  });
}

// —— 实例与反代进程 ——

export interface InstanceOpts {
  port: number;
  cwdTag?: "A" | "B" | "P";
  cwdOverride?: string;
  storeDir?: string;
  instanceId?: string;
  dbUrl?: string;
  wsOrigins?: string | null;
  /** 用于 d4（缺必填环境变量）：把这些键从环境里删掉 */
  omitEnv?: string[];
}

export interface ProcHandle {
  child: ChildProcess;
  port: number;
  baseUrl: string;
  out(): string;
  /** 等待进程退出；超时返回 null（进程还活着） */
  waitForExit(timeoutMs: number): Promise<{ code: number | null; signal: string | null } | null>;
  /** 等待开始监听；过早退出则抛错 */
  waitListen(timeoutMs?: number): Promise<void>;
  stop(): Promise<void>;
}

function spawnProc(cmd: string, args: string[], cwd: string, env: Record<string, string | undefined>, port: number): ProcHandle {
  const child = spawn(cmd, args, { cwd, env: env as NodeJS.ProcessEnv, stdio: ["ignore", "pipe", "pipe"] });
  let out = "";
  child.stdout?.on("data", (d) => (out += d));
  child.stderr?.on("data", (d) => (out += d));
  const exitP = new Promise<{ code: number | null; signal: string | null }>((resolve) => {
    child.once("exit", (code, signal) => resolve({ code, signal }));
    // spawn 本身失败（ENOENT 等）只发 error 不发 exit；不接住会永远“还活着”
    child.once("error", (e) => {
      out += `spawn error: ${e.message}\n`;
      resolve({ code: null, signal: "spawn-error" });
    });
  });
  const baseUrl = `http://127.0.0.1:${port}`;
  return {
    child,
    port,
    baseUrl,
    out: () => out,
    waitForExit: async (timeoutMs) => {
      const win = await Promise.race([exitP, sleep(timeoutMs).then(() => null)]);
      return win;
    },
    waitListen: async (timeoutMs = 20000) => {
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        if (await portOpen(port)) return;
        const early = await Promise.race([exitP.then((e) => e as unknown), sleep(120).then(() => undefined)]);
        if (early) {
          const e = early as { code: number | null; signal: string | null };
          throw new Error(`进程 :${port} 过早退出 code=${e.code} signal=${e.signal}\n--- 输出 ---\n${out}`);
        }
        if (Date.now() > deadline) throw new Error(`进程 :${port} 未在 ${timeoutMs}ms 内监听\n--- 输出 ---\n${out}`);
      }
    },
    stop: async () => {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      await Promise.race([exitP, sleep(5000)]);
    },
  };
}

export function spawnInstance(o: InstanceOpts): ProcHandle {
  const cwd = o.cwdOverride ?? INS_CWD[o.cwdTag ?? "A"];
  fs.mkdirSync(cwd, { recursive: true });
  const env: Record<string, string | undefined> = {
    ...process.env,
    ATTACH_DB_URL: o.dbUrl ?? DB_URL,
    ATTACH_STORE_DIR: o.storeDir ?? STORE_DIR,
    ATTACH_INSTANCE_ID: o.instanceId ?? (o.cwdTag === "B" ? "V-B" : o.cwdTag === "P" ? "V-P" : "V-A"),
    ATTACH_WS_ALLOWED_ORIGINS: o.wsOrigins === null ? "" : o.wsOrigins ?? WS_ORIGIN,
  };
  env.ATTACH_PORT = undefined; // 端口只走 --port，防止环境残留
  // omitEnv 必须在缺省填充之后应用：值为 undefined 的键 spawn 时不会进入子进程环境
  for (const k of o.omitEnv ?? []) env[k] = undefined;
  // 入口用绝对路径：「实例从各自机器目录启动」是部署语义，node 需要能找到入口文件
  return spawnProc(process.execPath, [path.join(ROOT, "server.js"), "--port", String(o.port)], cwd, env, o.port);
}

export async function startReadyInstance(o: InstanceOpts): Promise<ProcHandle> {
  const h = spawnInstance(o);
  await h.waitListen();
  return h;
}

export interface PairHandle {
  a: ProcHandle;
  b: ProcHandle;
  proxy: ProcHandle;
  stopAll: () => Promise<void>;
}

export async function startPair(opts: { proxyScheme?: string } = {}): Promise<PairHandle> {
  await assertPortsFree([PORT_A, PORT_B, PORT_PROXY]);
  const a = spawnInstance({ port: PORT_A, cwdTag: "A" });
  const b = spawnInstance({ port: PORT_B, cwdTag: "B" });
  const proxyEnv: Record<string, string | undefined> = {
    ...process.env,
    ATTACH_PROXY_PORT: String(PORT_PROXY),
    ATTACH_UPSTREAMS: `127.0.0.1:${PORT_A},127.0.0.1:${PORT_B}`,
    ATTACH_STATIC_DIR: WEB_DIST,
    ATTACH_PROXY_SCHEME: opts.proxyScheme ?? "http",
  };
  const proxy = spawnProc(process.execPath, ["scripts/proxy.mjs"], ROOT, proxyEnv, PORT_PROXY);
  try {
    await a.waitListen();
    await b.waitListen();
    await proxy.waitListen();
  } catch (e) {
    await a.stop();
    await b.stop();
    await proxy.stop();
    throw e;
  }
  return {
    a,
    b,
    proxy,
    stopAll: async () => {
      await a.stop();
      await b.stop();
      await proxy.stop();
    },
  };
}

// —— 慢上传：分片间加延迟，用于观察「传输期分片只落实例本地」 ——

export interface SlowUpload {
  done: Promise<RawResponse>;
  push(chunk: Buffer): void;
  finish(): void;
}

export function uploadSlow(baseUrl: string, query: string): SlowUpload {
  const u = new URL(`${baseUrl}/api/attachments/upload?${query}`);
  const req = http.request({
    host: u.hostname,
    port: u.port,
    path: u.pathname + u.search,
    method: "POST",
    agent: false,
    headers: { "content-type": "application/octet-stream" },
  });
  const done = new Promise<RawResponse>((resolve, reject) => {
    req.on("response", (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (d) => chunks.push(d as Buffer));
      res.on("end", () => {
        const buf = Buffer.concat(chunks);
        let json: any = null;
        try {
          json = JSON.parse(buf.toString("utf8"));
        } catch {
          json = null;
        }
        resolve({ status: res.statusCode ?? 0, headers: res.headers, body: buf, text: buf.toString("utf8"), json });
      });
    });
    req.on("error", reject);
  });
  return { done, push: (c: Buffer) => void req.write(c), finish: () => void req.end() };
}

// —— 文件枚举 ——

export function listFilesRecursive(dir: string): string[] {
  const out: string[] = [];
  const stack = [dir];
  while (stack.length) {
    const d = stack.pop() as string;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) stack.push(p);
      else out.push(p);
    }
  }
  return out;
}

// —— WebSocket 原语 ——

export interface HandshakeResult {
  status: number | null;
  head: string;
  socket: net.Socket;
  rest: Buffer;
}

/** 手工 Upgrade 握手：判分要直接看状态行（101/403/404），不走 ws 库的异常语义。 */
export function wsHandshake(port: number, urlPath: string, origin: string | null, timeoutMs = 5000): Promise<HandshakeResult> {
  return new Promise((resolve) => {
    const sock = net.connect({ host: "127.0.0.1", port });
    let buf = Buffer.alloc(0);
    let settled = false;
    const finish = (socket: net.Socket) => {
      if (settled) return;
      settled = true;
      const head = buf.toString("latin1");
      const m = /^HTTP\/1\.[01] (\d{3})/.exec(head);
      resolve({ status: m ? Number(m[1]) : null, head, socket, rest: buf });
    };
    sock.setTimeout(timeoutMs);
    sock.once("connect", () => {
      const lines = [
        `GET ${urlPath} HTTP/1.1`,
        `Host: 127.0.0.1:${port}`,
        "Upgrade: websocket",
        "Connection: Upgrade",
        "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==",
        "Sec-WebSocket-Version: 13",
      ];
      if (origin) lines.push(`Origin: ${origin}`);
      sock.write(lines.join("\r\n") + "\r\n\r\n");
    });
    sock.on("data", (d) => {
      buf = Buffer.concat([buf, d]);
      if (buf.includes("\r\n\r\n")) finish(sock);
    });
    sock.on("close", () => finish(sock));
    sock.on("error", () => finish(sock));
    sock.on("timeout", () => {
      sock.destroy();
      finish(sock);
    });
  });
}

/** 同一套接字上的顺序（pipelined）HTTP 读响应：停机排空观察挂在旧连接上。 */
export class SocketHttp {
  private buf: Buffer;
  private waiters: (() => void)[] = [];
  private closed = false;

  constructor(private sock: net.Socket, initial: Buffer = Buffer.alloc(0)) {
    this.buf = initial;
    sock.on("data", (d) => {
      this.buf = Buffer.concat([this.buf, d]);
      this.wake();
    });
    sock.on("close", () => {
      this.closed = true;
      this.wake();
    });
    sock.on("error", () => {
      this.closed = true;
      this.wake();
    });
  }

  private wake() {
    const ws = this.waiters.splice(0);
    for (const w of ws) w();
  }

  request(method: string, urlPath: string, opts: { headers?: Record<string, string>; body?: string } = {}) {
    const lines = [`${method} ${urlPath} HTTP/1.1`, `Host: attachhub.local`, "Connection: keep-alive"];
    for (const [k, v] of Object.entries(opts.headers ?? {})) lines.push(`${k}: ${v}`);
    if (opts.body) lines.push(`content-length: ${Buffer.byteLength(opts.body)}`);
    this.sock.write(lines.join("\r\n") + "\r\n\r\n" + (opts.body ?? ""));
  }

  async readResponse(): Promise<{ status: number; headers: Record<string, string>; body: Buffer }> {
    for (;;) {
      const hEnd = this.buf.indexOf("\r\n\r\n");
      if (hEnd >= 0) {
        const headText = this.buf.subarray(0, hEnd).toString("latin1");
        const [statusLine, ...hl] = headText.split("\r\n");
        const status = Number((statusLine.split(" ")[1] ?? "").trim());
        const headers: Record<string, string> = {};
        for (const l of hl) {
          const i = l.indexOf(":");
          if (i > 0) headers[l.slice(0, i).trim().toLowerCase()] = l.slice(i + 1).trim();
        }
        const bodyStart = hEnd + 4;
        if (Object.prototype.hasOwnProperty.call(headers, "content-length")) {
          const need = Number(headers["content-length"]);
          if (this.buf.length >= bodyStart + need) {
            const body = this.buf.subarray(bodyStart, bodyStart + need);
            this.buf = this.buf.subarray(bodyStart + need);
            return { status, headers, body };
          }
        } else if (this.closed) {
          const body = this.buf.subarray(bodyStart);
          this.buf = Buffer.alloc(0);
          return { status, headers, body };
        }
      }
      if (this.closed) throw new Error("套接字已关闭，还在等响应");
      await new Promise<void>((res) => {
        this.waiters.push(res);
        setTimeout(res, 60000).unref();
      });
    }
  }
}

export function tmpDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

export function rmrf(p: string): void {
  try {
    fs.rmSync(p, { recursive: true, force: true });
  } catch {
    /* 临时目录清理失败不影响判分 */
  }
}
