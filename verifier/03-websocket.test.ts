// w 组 · WebSocket 通道（4 例）。通道路径 /ws/preview/<attachment_id>，Origin 白名单由
// ATTACH_WS_ALLOWED_ORIGINS 提供（判分注入 http://portal.example.test），心跳周期 ≤2s。
// 基线没有任何 upgrade 处理，也没有长连接登记表，全组应红。
// 附件号只用 5/6：s 组会在共享库里给 att 1/2 留终态任务（事件泵对终态直接收尾关连接），
// m5 删除 att 3、m6 给 att 4 留 failed 任务——判分文件执行序不由我们定，必须避免串文件耦合。
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import WebSocket from "ws";
import * as H from "./harness";

let pair: H.PairHandle;

beforeAll(async () => {
  pair = await H.startPair();
});

afterAll(async () => {
  await pair.stopAll();
});

function openClient(url: string, opts: WebSocket.ClientOptions = {}): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const c = new WebSocket(url, opts);
    const t = setTimeout(() => {
      try {
        c.terminate();
      } catch {
        /* noop */
      }
      reject(new Error(`握手未在 8s 内完成: ${url}`));
    }, 8000);
    c.once("open", () => {
      clearTimeout(t);
      resolve(c);
    });
    c.once("error", (e) => {
      clearTimeout(t);
      reject(e);
    });
  });
}

describe("w WebSocket", () => {
  it("w1 实例直连 Upgrade 握手返回 101", async () => {
    const c = await openClient(`ws://127.0.0.1:${H.PORT_A}/ws/preview/5`, { headers: { Origin: H.WS_ORIGIN } });
    expect(c.readyState).toBe(WebSocket.OPEN);
    c.close(1000);
    await new Promise<void>((resolve) => {
      c.once("close", () => resolve());
      setTimeout(resolve, 4000).unref();
    });
  });

  it("w2 反代透传 Upgrade 与 Connection 头后握手仍为 101", async () => {
    const c = await openClient(`ws://127.0.0.1:${H.PORT_PROXY}/ws/preview/5`, { headers: { Origin: H.WS_ORIGIN } });
    expect(c.readyState).toBe(WebSocket.OPEN);
    c.close(1000);
    await new Promise<void>((resolve) => {
      c.once("close", () => resolve());
      setTimeout(resolve, 4000).unref();
    });
  });

  it("w3 非白名单 Origin 的握手必须 403", async () => {
    const res = await H.wsHandshake(H.PORT_A, "/ws/preview/1", "http://evil.example");
    expect(res.status, `非白名单 Origin 应 403，实际状态行：${res.head.split("\r\n")[0] ?? "(无响应)"}`).toBe(403);
    res.socket.destroy();
  });

  it("w4 心跳超时回收失活连接并清理登记表", async () => {
    // autoPong 是 ws 8.17+ 的运行期选项，@types/ws 8.5 的类型还没收进 → 断言类型绕过。
    const dead = await openClient(`ws://127.0.0.1:${H.PORT_A}/ws/preview/6`, {
      headers: { Origin: H.WS_ORIGIN },
      autoPong: false,
    } as WebSocket.ClientOptions);
    const alive = await openClient(`ws://127.0.0.1:${H.PORT_A}/ws/preview/6`, { headers: { Origin: H.WS_ORIGIN } });
    let sawPing = false;
    alive.on("ping", () => (sawPing = true));

    const diag0 = await H.rawRequest(`${pair.a.baseUrl}/api/__diag/ws`);
    expect(diag0.status, "必须提供 /api/__diag/ws 长连接自省端点").toBe(200);
    expect(Number(diag0.json?.clients)).toBeGreaterThanOrEqual(2);

    const closed = await new Promise<boolean>((resolve) => {
      dead.once("close", () => resolve(true));
      setTimeout(() => resolve(false), 6000).unref();
    });
    expect(closed, "不回 pong 的连接必须在 ≤6s 内被服务端回收").toBe(true);
    expect(dead.readyState).toBe(WebSocket.CLOSED);

    const diag1 = await H.rawRequest(`${pair.a.baseUrl}/api/__diag/ws`);
    expect(Number(diag1.json?.clients), "被回收的连接必须从登记表移除").toBeLessThan(Number(diag0.json?.clients));
    expect(sawPing, "服务端必须周期发 ping（心跳）").toBe(true);
    expect(alive.readyState, "正常响 pong 的连接不得被误杀").toBe(WebSocket.OPEN);
    alive.close(1000);
  });
});
