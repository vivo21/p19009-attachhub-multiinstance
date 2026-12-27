// 附件预览页 —— alt 参考解。与 solution 版结构不同：上传与预览各用一个状态机 reducer，
// 预览失败态内联「重试」按钮（TASK.md §3.7 前端契约）。testid 与 f 组判分一一对应。
import { useEffect, useReducer, useState } from "react";
import type { ChangeEvent } from "react";

interface AttRow {
  id: number;
  filename: string;
  size_bytes: number;
}

type UploadPhase = { kind: "idle" } | { kind: "sending"; pct: number } | { kind: "done" };

type PreviewPhase =
  | { kind: "idle" }
  | { kind: "rendering" }
  | { kind: "ready" }
  | { kind: "failed"; attempt: number };

function uploadReducer(prev: UploadPhase, action: { type: "start" } | { type: "progress"; pct: number } | { type: "done" } | { type: "reset" }): UploadPhase {
  switch (action.type) {
    case "start":
      return { kind: "sending", pct: 0 };
    case "progress":
      return prev.kind === "sending" ? { kind: "sending", pct: action.pct } : prev;
    case "done":
      return { kind: "done" };
    default:
      return { kind: "idle" };
  }
}

export function AttachmentsPage({ apiBase = "" }: { apiBase?: string }) {
  const [items, setItems] = useState<AttRow[]>([]);
  const [upload, dispatchUpload] = useReducer(uploadReducer, { kind: "idle" });
  const [preview, setPreview] = useState<PreviewPhase>({ kind: "idle" });

  const loadList = () => {
    fetch(`${apiBase}/api/attachments?ticket_id=1`)
      .then((r) => r.json())
      .then((d: { items?: AttRow[] }) => setItems(d.items ?? []))
      .catch(() => setItems([]));
  };

  useEffect(loadList, [apiBase]);

  const onUploadPick = (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    dispatchUpload({ type: "start" });
    const xhr = new XMLHttpRequest();
    xhr.open("POST", `${apiBase}/api/attachments/upload?ticket_id=1&filename=${encodeURIComponent(file.name)}`);
    xhr.upload.onprogress = (ev) => {
      if (ev.lengthComputable) dispatchUpload({ type: "progress", pct: Math.round((ev.loaded / ev.total) * 100) });
    };
    xhr.onload = () => {
      dispatchUpload({ type: "done" });
      loadList();
    };
    xhr.onerror = () => dispatchUpload({ type: "reset" });
    xhr.send(file);
  };

  const onPreview = () => {
    const target = items[0];
    if (!target) return;
    setPreview({ kind: "rendering" });
    fetch(`${apiBase}/api/attachments/${target.id}/preview`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ variant: "pdf" }),
    })
      .then(async (r) => {
        const d = (await r.json()) as { status?: string };
        setPreview(r.ok && d.status === "ready" ? { kind: "ready" } : { kind: "failed", attempt: (preview.kind === "failed" ? preview.attempt : 0) + 1 });
      })
      .catch(() => setPreview({ kind: "failed", attempt: (preview.kind === "failed" ? preview.attempt : 0) + 1 }));
  };

  return (
    <div className="att-page">
      <h1>工单 AH-AC-1000 附件</h1>
      <input data-testid="upload-file" type="file" onChange={onUploadPick} />
      {upload.kind === "sending" && (
        <div data-testid="upload-progress" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={upload.pct}>
          已发送 {upload.pct}%
        </div>
      )}
      {upload.kind === "done" && <div data-testid="upload-done">上传完成</div>}
      <ul data-testid="att-list">
        {items.map((it) => (
          <li key={it.id} data-testid="att-item">
            {it.filename} · {it.size_bytes} 字节
          </li>
        ))}
      </ul>
      <button data-testid="preview-btn" onClick={onPreview}>
        预览
      </button>
      {preview.kind === "rendering" && <div data-testid="preview-status">转码中</div>}
      {preview.kind === "ready" && <div data-testid="preview-status">预览就绪</div>}
      {preview.kind === "failed" && (
        <div data-testid="preview-error">
          预览失败（第 {preview.attempt} 次）。共享存储与转码队列是跨实例的，重试会落到任意实例。
          <button data-testid="preview-retry" onClick={onPreview}>
            重试
          </button>
        </div>
      )}
    </div>
  );
}
