// 附件预览页 —— 参考解：上传走 XHR（自带进度），预览失败必须给「重试」入口，
// 重试重新发起同一附件的预览请求（TASK.md §3.7 前端契约）。
import { useEffect, useRef, useState } from "react";

interface AttRow {
  id: number;
  filename: string;
  size_bytes: number;
}

export function AttachmentsPage({ apiBase = "" }: { apiBase?: string }) {
  const [items, setItems] = useState<AttRow[]>([]);
  const [uploadPct, setUploadPct] = useState<number | null>(null);
  const [uploadDone, setUploadDone] = useState(false);
  const [previewStatus, setPreviewStatus] = useState<"idle" | "rendering" | "ready" | "failed">("idle");
  const fileRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    fetch(`${apiBase}/api/attachments?ticket_id=1`)
      .then((r) => r.json())
      .then((d: { items?: AttRow[] }) => setItems(d.items ?? []))
      .catch(() => setItems([]));
  }, [apiBase]);

  const onPick = (file: File | undefined) => {
    if (!file) return;
    setUploadPct(0);
    setUploadDone(false);
    const xhr = new XMLHttpRequest();
    xhr.open("POST", `${apiBase}/api/attachments/upload?ticket_id=1&filename=${encodeURIComponent(file.name)}`);
    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable) setUploadPct(Math.round((e.loaded / e.total) * 100));
    };
    xhr.onload = () => {
      setUploadPct(100);
      setUploadDone(true);
      fetch(`${apiBase}/api/attachments?ticket_id=1`)
        .then((r) => r.json())
        .then((d: { items?: AttRow[] }) => setItems(d.items ?? []))
        .catch(() => undefined);
    };
    xhr.onerror = () => setUploadPct(null);
    xhr.send(file);
  };

  const onPreview = () => {
    const target = items[0];
    if (!target) return;
    setPreviewStatus("rendering");
    fetch(`${apiBase}/api/attachments/${target.id}/preview`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ variant: "pdf" }),
    })
      .then(async (r) => {
        const d = (await r.json()) as { status?: string };
        setPreviewStatus(r.ok && d.status === "ready" ? "ready" : "failed");
      })
      .catch(() => setPreviewStatus("failed"));
  };

  return (
    <div className="att-page">
      <h1>工单 AH-AC-1000 附件</h1>
      <input ref={fileRef} data-testid="upload-file" type="file" onChange={(e) => onPick(e.target.files?.[0])} />
      {uploadPct !== null && !uploadDone && (
        <div
          data-testid="upload-progress"
          role="progressbar"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={uploadPct}
        >
          上传中 {uploadPct}%
        </div>
      )}
      {uploadDone && <div data-testid="upload-done">上传完成</div>}
      <div data-testid="att-list">
        {items.map((it) => (
          <div key={it.id} data-testid="att-item">
            {it.filename} · {it.size_bytes} 字节
          </div>
        ))}
      </div>
      <button data-testid="preview-btn" onClick={onPreview}>
        预览
      </button>
      {previewStatus === "rendering" && <div data-testid="preview-status">转码中</div>}
      {previewStatus === "ready" && <div data-testid="preview-status">预览就绪</div>}
      {previewStatus === "failed" && (
        <div data-testid="preview-error">
          预览失败
          <button data-testid="preview-retry" onClick={onPreview}>
            重试
          </button>
        </div>
      )}
    </div>
  );
}
