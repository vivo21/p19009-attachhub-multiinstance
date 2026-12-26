-- attachhub 初始结构（六分支逐字节一致）。
-- 建表语句刻意不加 IF NOT EXISTS：重复应用必须报错，
-- 「先迁移后监听且幂等」由 scripts/migrate.js 的应用账（schema_migrations）保证，
-- 见 TASK.md §3.5 守护契约。

CREATE TABLE tenants (
  id    serial PRIMARY KEY,
  code  text NOT NULL UNIQUE,
  name  text NOT NULL
);

CREATE TABLE tickets (
  id         serial PRIMARY KEY,
  tenant_id  int NOT NULL REFERENCES tenants(id),
  ref        text NOT NULL,
  title      text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE attachments (
  id          serial PRIMARY KEY,
  tenant_id   int  NOT NULL REFERENCES tenants(id),
  ticket_id   int  NOT NULL REFERENCES tickets(id),
  filename    text NOT NULL,
  size_bytes  bigint NOT NULL,
  sha256      text NOT NULL,
  store_key   text NOT NULL,
  -- 转码样本标记：非空表示内容头声明的渲染耗时（毫秒），预览按此模拟渲染；普通附件为 NULL。
  slow_ms     int,
  uploaded_at timestamptz NOT NULL DEFAULT now(),
  deleted_at  timestamptz
);
CREATE INDEX attachments_ticket_idx ON attachments (ticket_id);
CREATE INDEX attachments_tenant_idx ON attachments (tenant_id);

CREATE TABLE preview_jobs (
  id            serial PRIMARY KEY,
  attachment_id int  NOT NULL REFERENCES attachments(id),
  variant       text NOT NULL,
  status        text NOT NULL CHECK (status IN ('queued', 'rendering', 'ready', 'failed')),
  error_code    text,
  render_count  int  NOT NULL DEFAULT 0,
  duration_ms   int  NOT NULL DEFAULT 0,
  started_at    timestamptz NOT NULL DEFAULT now(),
  finished_at   timestamptz
);
CREATE INDEX preview_jobs_attachment_idx ON preview_jobs (attachment_id);

CREATE TABLE sessions (
  sid        text PRIMARY KEY,
  tenant_id  int NOT NULL REFERENCES tenants(id),
  created_at timestamptz NOT NULL DEFAULT now()
);

-- schema_migrations 由 scripts/migrate.js 自行引导创建（应用账不属于业务结构），见该文件注释。
