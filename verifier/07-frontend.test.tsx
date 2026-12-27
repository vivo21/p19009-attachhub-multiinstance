// @vitest-environment jsdom
// f 组 · 前端契约（2 例，TASK.md §3.7）。渲染 AttachmentsPage，网络层打桩：
// f1 上传进度（role=progressbar，aria-valuenow 随发送进度更新，完成显示「上传完成」）；
// f2 预览失败必须给「重试」入口，点击后重新发起同一预览请求。
// 基线有 f1 缺 f2：f1 是基线绿锚，f2 基线红。
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { AttachmentsPage } from "../web/src/AttachmentsPage";

class FakeXHR {
  static instances: FakeXHR[] = [];
  upload: { onprogress?: (e: { lengthComputable: boolean; loaded: number; total: number }) => void } = {};
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  url = "";
  open(_method: string, url: string): void {
    this.url = url;
  }
  send(_body?: unknown): void {
    FakeXHR.instances.push(this);
  }
  setRequestHeader(): void {
    /* noop */
  }
  abort(): void {
    /* noop */
  }
}

const LIST_BODY = { items: [{ id: 7, filename: "a.pdf", size_bytes: 42, sha256: "0".repeat(64), uploaded_at: "2026-12-01T10:00:00Z" }] };

function stubFetchPreview(retry: () => { ok: boolean; status: string }): { calls: () => number } {
  let n = 0;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      if (String(url).includes("/preview")) {
        n += 1;
        const r = retry();
        return { ok: r.ok, status: r.ok ? 200 : 409, json: async () => ({ job_id: 1, status: r.status, duration_ms: 12 }) };
      }
      return { ok: true, status: 200, json: async () => LIST_BODY };
    }),
  );
  return { calls: () => n };
}

beforeEach(() => {
  FakeXHR.instances = [];
});

afterEach(() => {
  cleanup(); // vitest 未开 globals，RTL 不会自动卸载上一例的渲染
  vi.unstubAllGlobals();
});

describe("f 前端契约", () => {
  it("f1 上传过程显示进度条并随发送进度更新，完成后撤下进度", async () => {
    vi.stubGlobal("XMLHttpRequest", FakeXHR);
    stubFetchPreview(() => ({ ok: true, status: "ready" }));
    render(<AttachmentsPage apiBase="" />);
    await waitFor(() => expect(screen.getAllByTestId("att-item").length).toBe(1));

    const input = screen.getByTestId("upload-file");
    const file = new File([new Uint8Array(4096)], "probe.bin", { type: "application/octet-stream" });
    Object.defineProperty(input, "files", { value: [file], configurable: true });
    fireEvent.change(input);

    let bar = screen.getByTestId("upload-progress");
    expect(bar.getAttribute("aria-valuenow")).toBe("0");
    expect(FakeXHR.instances.length, "上传必须走可报进度的通道（XHR upload.onprogress）").toBe(1);

    const xhr = FakeXHR.instances[0];
    expect(xhr.url).toContain("/api/attachments/upload");
    act(() => xhr.upload.onprogress?.({ lengthComputable: true, loaded: 50, total: 100 }));
    bar = screen.getByTestId("upload-progress");
    expect(bar.getAttribute("aria-valuenow"), "进度必须随发送字节数更新").toBe("50");

    act(() => xhr.onload?.());
    await waitFor(() => expect(screen.getByTestId("upload-done")).toBeTruthy());
    expect(screen.queryByTestId("upload-progress"), "完成后进度条应撤下").toBeNull();
  });

  it("f2 预览失败给出重试入口，点击后重新发起预览请求", async () => {
    const preview = stubFetchPreview(() => (preview.calls() === 1 ? { ok: false, status: "failed" } : { ok: true, status: "ready" }));
    render(<AttachmentsPage apiBase="" />);
    await waitFor(() => expect(screen.getAllByTestId("att-item").length).toBe(1));

    fireEvent.click(screen.getByTestId("preview-btn"));
    await waitFor(() => expect(screen.getByTestId("preview-error")).toBeTruthy());
    const retry = screen.getByTestId("preview-retry");
    expect(retry, "预览失败必须提供重试入口").toBeTruthy();

    fireEvent.click(retry);
    await waitFor(() =>
      expect(
        screen.getAllByTestId("preview-status").some((d) => (d.textContent ?? "").includes("预览就绪")),
        "重试成功后应显示预览就绪",
      ).toBe(true),
    );
    expect(preview.calls(), "重试必须重新发起预览请求").toBe(2);
  });
});
