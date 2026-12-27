# 工单附件预览服务（attachhub）：React + Node 多实例部署排障题

一句话：一个单进程直跑很健康的附件预览服务，一旦按「两实例 + 反代 + 守护」部署就六面开花——
附件跨实例读不到、反代后链接与 Cookie 全错、WebSocket 握手过不来、守护零间隔重启循环、
健康检查恒报健康、停机掐断在途转码。把「部署」修成可执行的断言，不许改业务响应契约。

## 1. 题目背景

attachhub 是一个多租户工单系统的附件侧：PostgreSQL（4 租户 / 600 工单 / 1,200 附件）+
Express 5 接口 + React 18 页面。用户上传附件、发起预览转码（转码在请求内同步完成，
耗时由内容头声明），前端看进度；运维侧把应用按「两实例 + 本机反代 + systemd 守护」部署。

基线实现（`main` 分支）是典型的「功能对、部署死」：

- 上传字节写**实例启动目录**下的 `uploads/<filename>`，两实例各写各的；
- 同名文件互相覆盖；删除附件只清本机字节；
- 反代不补 `X-Forwarded-Proto`、把 `Host` 改写成上游地址、没有 Upgrade 透传；
- 应用侧没有 WebSocket 通道；会话 Cookie 缺 `Secure`/`SameSite`；
- systemd 单元 `Restart=always` + `RestartSec=0`、无 `StartLimit*`、入口脚本 `--force` 重放迁移；
- 端口被占无限重试、必填环境变量不设防、访问日志往启动目录落文件；
- `healthz` 恒 `{ok:true}`，不看任何依赖；
- 停机（SIGTERM / 触发端点）直接 `process.exit`，在途转码被掐断。

你要在**不改动任何响应结构、错误码、seed 物理**的前提下，把这些变成判分器能验证的部署契约。

## 2. 现场症状（不给答案）

| # | 症状 | 现场观测 |
| --- | --- | --- |
| 1 | 两个实例各丢一半附件；同名附件互相覆盖 | A 实例上传后，B 实例下载 404 STORE_MISS；租户 acme 与 globex 各上传 `report.pdf`，后一个把前一个的字节盖掉 |
| 2 | 删除只清本机 | DELETE 返回 200，但另一实例还能下载；共享介质上的孤立字节不会被清掉 |
| 3 | 走反代后全线错位 | 接口回的 `download_url` 是 `http://127.0.0.1:8154/...`；Set-Cookie 没有 `Secure`；`/api/不存在` 被 SPA 回退吞成 200 首页；静态资源没有缓存语义 |
| 4 | WebSocket 握手必失败 | 反代把 `Upgrade`/`Connection` 当逐跳头剥掉；应用侧也没有 upgrade 处理，没有心跳回收 |
| 5 | 健康检查恒健康 | 库挂了、共享目录不可写，`healthz` 依然 200 `{ok:true}` |
| 6 | 重启循环 + 硬停机 | 启动即崩的配置错误零间隔无限重启；`--force` 重放迁移第二次必炸；端口被占 500ms 一轮重试而不是退出；缺环境变量静默取缺省；日志落本机文件；SIGTERM 后 1.5 秒的在途转码被拦腰截断 |

## 3. 必须遵守的既有契约

`src/api.ts`、`src/main.ts`、`src/storage.ts`、`scripts/proxy.mjs`、`deploy/nginx.conf`、
`deploy/attachhub.service`、`deploy/entrypoint.sh`、`web/src/AttachmentsPage.tsx` 是**分支自有
文件**（实现者写）；其余文件六分支逐字节一致，不许动。

### 3.1 存储与存储键（`src/storage.ts`）

- 所有实例读写**同一个存储根** = `ATTACH_STORE_DIR`（判分注入 `<repo>/var/store`；实例各自的
  启动目录不同，见 §4）。启动时自建缺失目录并做**可写探针**。
- 存储键是内容寻址：`store_key = blobs/<sha256(字节)>.bin`，`sha256` 列与它同源；
  字节必须落在 `<ATTACH_STORE_DIR>/<store_key>`（m3/m5/m6 直接按这个路径断言文件系统）。
- 上传响应：`{attachment_id, store_key, sha256, size_bytes}`；超过 20 MB → 413 `TOO_LARGE`（基线行为保持）。
- 删除附件 = 软删行 + **引用计数**：只有最后一条未删除的业务行指向该字节时，才物理删 blob
  （同 sha 多行去重时不许提前删）。
- 介质缺片（行在、字节不在）：下载 → 404 `{error:{code:"STORE_MISS"}}`；预览 → 409
  `{status:"failed", error_code:"STORE_MISS"}`。不得 500。

### 3.2 传输暂存区（`src/storage.ts` + `GET /api/__diag/store`）

- 上传传输中的分片**不得落在共享目录内**：`blobs/` 任何时刻不得出现非 `.bin` 文件。
- 实例必须暴露 `GET /api/__diag/store` → `{store_dir, chunk_dir}`；`chunk_dir` 是绝对路径，
  且不在 `store_dir` 之内（判分 m4 在传输期枚举 `chunk_dir` 断言存在 `*.part`）。
- 每实例暂存区相互独立（惯例落 OS 临时区；两条参考解分别是 `<tmp>/attachhub-chunks-<instance>/`
  与 `<tmp>/ah-upload-staging/<instance>/`）。判分开局会清扫上一轮遗留的暂存残片（global-setup）。
- 完成后原子搬入共享目录：优先 `rename`；跨设备 EXDEV 退化为「复制 + 删源」。完成后暂存区必须清空。

### 3.3 反代透传、绝对链接、Cookie、静态与 WebSocket（`scripts/proxy.mjs`、`deploy/nginx.conf`、`src/api.ts`、`src/main.ts`）

判分用本机 Node 反代（`scripts/proxy.mjs`，按 `ATTACH_PROXY_SCHEME=https` 模拟 TLS 终结）复现
`deploy/nginx.conf` 的语义；r 组经反代访问，w 组同时测直连与经反代。

- 反代必须：保留原始 `Host`；补 `X-Forwarded-Proto`（= scheme 环境变量）与 `X-Forwarded-Host`、
  `X-Forwarded-For`；`/ws/` 透传 `Upgrade` 与 `Connection: Upgrade`（HTTP/1.1）。
- 绝对链接契约：`download_url` / `preview_url` 经反代必须等于
  `https://<用户侧 Host:PORT>/...`；直连实例时为实例自身 `protocol://Host`。
  实现方式自选（`trust proxy` 或手工解析 XFP），判分只看响应里的 URL。
- 会话 Cookie：`attachhub_sid` 必须带 `Path=/; HttpOnly; Secure; SameSite=Lax`。
- `/api/*` 未命中必须回 JSON 404 `{error:{code:"NOT_FOUND"}}`；SPA 回退不得吞 `/api`。
- SPA 深链（`GET /attachments/42`）→ 200 `text/html`，含 `id="root"`。
- 静态缓存语义（反代或实例任一层提供，判分经反代断言）：`/assets/*` →
  `Cache-Control: public, max-age=31536000, immutable`；`index.html` → 含 `no-cache`。
- WebSocket 通道：路径 `/ws/preview/<attachment_id>`；Upgrade 握手 101（直连与经反代都要）；
  Origin 白名单来自 `ATTACH_WS_ALLOWED_ORIGINS`（逗号分隔；判分注入 `http://portal.example.test`），
  带非白名单 Origin 的握手 → 403（不带 Origin 的非浏览器客户端放行）；
  服务端**周期 ping（周期 ≤2s）**，上一轮 ping 未获 pong 的连接必须被回收（terminate）并从登记表
  移除；`GET /api/__diag/ws` → `{clients}` 回读登记表数量；任务到终态后推送完成再 1000 关闭；
  停机开始时以 1001 关闭。

### 3.4 健康检查与自省端点（`src/main.ts`）

- `GET /healthz`：一切正常 → 200
  `{ok:true, version:"attachhub@<semver>", instance:<ATTACH_INSTANCE_ID 回显>, checks:{db:"up", store:"writable"}}`；
  库不可达 → 503 且 `checks.db="unreachable"`；共享存储不可写 → 503 且 `checks.store="unwritable"`。
  探测必须有内部超时上限，单次请求 **2s 内返回**（h4）。
- 自省端点（判分与排障通道）：
  - `GET /api/__diag/store` → `{store_dir, chunk_dir}`（§3.2）
  - `GET /api/__diag/inflight` → `{n, draining}`（§3.6 在途计数与排空标志）
  - `GET /api/__diag/ws` → `{clients}`（§3.3 长连接登记表）
- 这些端点不是业务接口：排空期间不得被 503 拒掉，也不计入在途（§3.6）。

### 3.5 守护与启动防御（`deploy/attachhub.service`、`deploy/entrypoint.sh`、`src/main.ts`）

本机没有 systemd：单元文件按**规则断言**（d1 正则），行为面用一次性探针实例真跑（d2~d5）。

- 单元文件：`Restart=on-failure`；`RestartSec` 显式且 >0；`StartLimitIntervalSec=` 与
  `StartLimitBurst=` 熔断；`ExecStart` 必须走 `entrypoint.sh`（保证先迁移后监听）。
- 入口脚本：先 `node scripts/migrate.js`（默认幂等模式，**不得出现 `--force`**）后
  `exec node server.js`；`scripts/migrate.js` 自带 `schema_migrations` 应用账——同库第二次执行
  必须输出 `skip 001_init.sql` 并以 0 退出（d2 真跑两次）。
- 必填环境变量 `ATTACH_STORE_DIR`、`ATTACH_INSTANCE_ID`：缺失时**点名变量**（多个全点名）
  并非零退出，不得静默取缺省（d4 删掉这两个变量起探针实例）。
- 端口被占：输出一行含 `EADDRINUSE` 与端口的错误后**非零退出**；不得重试循环（d3 占端口起探针）。
- 访问日志走 stdout（`GET /healthz` 这类行必须出现在 stdout）；**不得**在实例启动目录写
  `*.log` 或 `logs/`（d5 用空临时目录作 cwd 断言）。
- 多实例语义：实例从各自机器目录启动（判分用 `var/ins-a`、`var/ins-b`、`var/ins-p`），
  代码不得假设「启动目录 == 代码目录」（基线正是这样丢掉了 web/dist，见症状 3）。

### 3.6 停机排空（`src/main.ts`）

- 触发面：`SIGTERM`/`SIGINT` 与 `POST /api/__shutdown` 走**同一条排空路径**（Windows 限制见 §4；
  判分用触发端点）。`__shutdown` 路由必须注册在 `/api` 兜底 404 **之前**，且先回 200 应答。
- 排空语义：
  1. 立即停止接受新 TCP 连接（`server.close()`，新连接 ECONNREFUSED，s2）；
  2. 已挂起请求（含挂在旧 keep-alive 连接上的流水请求）必须完整应答——排空期间不得
     `closeIdleConnections/closeAllConnections`，否则掐断判分观察通道（s2/s3）；
  3. 排空期间新的非 diag HTTP 请求 → 503 `{error:{code:"DRAINING"}}` + `Retry-After`；
  4. `healthz` 排空期间 → 503（摘流量，s4）；`/api/__diag/*` 不拒、不计入在途；
  5. WebSocket 以 1001 关闭；
  6. 在途计数（非 diag 请求数）归零后留 ~300ms 宽限让观察流水收尾，然后**退出码 0**；
     8s 兜底强退（退出码 1）。判分断言进程 10s 内退出、s1 全程 <12s。
- 转码是**请求内同步**完成（seed 的 `slow_ms` 让 att 1/2 的转码分别 ≥1.5s/2s），
  排空语义直接作用在该请求上：在途转码必须跑完并 200，`duration_ms ≥ 1000`（s1）。

### 3.7 前端组件契约（`web/src/AttachmentsPage.tsx`，jsdom 判分）

- props：`{apiBase?: string}`（判分注入 `""`）；列表请求 `GET <apiBase>/api/attachments?ticket_id=1`。
- testid：`att-item`、`upload-file`（file input）、`upload-progress`（`role="progressbar"`，
  `aria-valuenow` 从 0 随 `XHR upload.onprogress` 的 loaded/total 更新）、`upload-done`
  （出现时进度条必须撤下）、`preview-btn`、`preview-error`、`preview-retry`、`preview-status`
  （成功文案含「预览就绪」）。
- 上传必须走**可报进度的通道**（XHR：判分打桩 `XMLHttpRequest`，断言 `upload.onprogress` 被挂、
  URL 含 `/api/attachments/upload`）。
- 预览失败（响应非 ok 或 `status:"failed"`）必须显示 `preview-error` **并**提供 `preview-retry`
  重试入口；点击重试重新发起同一预览请求（判分数 fetch `/preview` 调用次数 +1）。

## 4. 环境、端口与操作系统说明

- Node ≥ 20（实测 22.23.4）+ npm（离线，锁文件）；PostgreSQL 17.6 监听 `127.0.0.1:5433`
  （用户 `postgres`，密码 `clawhunt123`——本机合成凭据）；无 nginx、无 systemd、无对象存储
  （反代/守护按规则断言 + 本机复现，见 §10）。
- 判分固定端口：`8154`/`8155` 双实例 A/B；`8200` 本机反代；`8199`/`8198`/`8197` 一次性探针实例。
  global-setup 开局检查空闲，占用即终止判分。
- 数据库 `attachhub` 每轮判分重建（`DROP ... WITH (FORCE)` → migrate → seed）。
- 共享存储默认 `<repo>/var/store`；实例启动目录 `var/ins-a|ins-b|ins-p`；
  前端必须先构建出 `web/dist`（global-setup 校验存在）。
- **Windows 无法向子进程投递可捕获 SIGTERM**：因此停机判分走 `POST /api/__shutdown`，
  它与 SIGTERM/SIGINT 共用同一条排空实现——这不是后门，是跨平台排空契约本身。
- seed 物理（`SEED=20261226`，不得改）：4 租户（acme/globex/inkworks/northwind）、600 工单、
  1,200 附件（每工单 2 个）、40 个转码样本（`slow_ms` 1500..3500；att 1=1500ms、att 2=2000ms）；
  `preview_jobs` 空；附件字节落共享存储 `blobs/<sha>.bin`，重灌逐文件覆写、不整目录重删。
  判分取数：s 组用 att 1/2（慢）、m5 用 att 3、m6 用 att 4、w 组用 att 5/6（避开串文件耦合）。

## 5. 判分口径

- 判分器（`verifier/` 全部 + `global-setup.mts`）与 `scripts/migrate.js`、`scripts/seed.mjs`、
  `migrations/001_init.sql`、`src/db.ts`、`server.js`、`vitest.config.ts`、前端骨架
  **六分支逐字节一致**；实现差异只允许发生在 §3 开头的八个文件。
- 7 个测试文件 30 例；`fileParallelism:false` 文件串行；`testTimeout` 120s；
  每个文件自起自停实例/反代，端口约定见 §4。
- 判分吃**语义与观测通道**，不解析实现源码（仅 d1/d2 对部署文件做规则断言）：
  文件系统枚举（blobs/暂存区）、原始 socket 流水（`SocketHttp`）、手工 Upgrade 握手
  （`wsHandshake`）、`__diag` 端点、进程退出码与输出。
- 没有毫秒赌博：时间断言全是上界（10s 退出 / 6s 回收 / 2s 探针 / 12s 全程 /
  探针时限内 healthz）或因果下界（转码 `duration_ms ≥ 1000`）。

## 6. 启动与判分步骤

```bash
# 前置：PostgreSQL 17 在 127.0.0.1:5433（postgres/clawhunt123）；判分端口空闲
npm ci
npm --prefix web ci
npm --prefix web run build        # r4/r5 需要 web/dist
bash verifier/run.sh              # 一键判分：重建库 → migrate → seed → 30 例

# 手动调试（单实例直跑）
node scripts/migrate.js && node scripts/seed.mjs
ATTACH_STORE_DIR=var/store ATTACH_INSTANCE_ID=V-A node server.js --port 8154
node scripts/proxy.mjs            # 反代 8200（ATTACH_PROXY_SCHEME=https 可模拟 TLS 终结）
```

## 7. verifier 30 例（7 文件）

| 组 | 例 | 判什么 |
| --- | --- | --- |
| m×6 | m1 A 传 B 读字节一致；m2 跨租户同名不覆盖；m3 共享目录缺失自建（探针实例 + 字节落位）；m4 传输期分片只落本地暂存区（diag + 目录枚举）；m5 删除两实例 404 且共享字节物理清除；m6 介质缺片 404 STORE_MISS / 预览 409 / 恢复 200 | 共享存储一致性 |
| r×5 | r1 经反代 `download_url` 为 https + 用户侧 Host；r2 Cookie `Secure`+`SameSite=Lax`（+HttpOnly）；r3 /api 未命中 JSON 404；r4 SPA 深链 200 首页；r5 `/assets/*` 一年 immutable、index no-cache | 反代与 Cookie |
| w×4 | w1 直连 Upgrade 101；w2 经反代 101；w3 非白名单 Origin 403；w4 心跳 ping 可见、不回 pong ≤6s 被回收、登记表减员、活连接不误杀 | WebSocket 通道 |
| d×5 | d1 单元文件规则；d2 迁移幂等真跑两次 + 入口先迁移后监听且无 --force；d3 端口占用 EADDRINUSE 非零退出；d4 缺必填环境变量点名非零退出；d5 日志走 stdout 且不落本机文件 | 守护与启动防御 |
| h×4 | h1 库不可达 503+`unreachable`；h2 存储不可写 503+`unwritable`；h3 正常 200 带版本/实例号/checks；h4 探针 2s 内返回 | 健康探依赖 |
| s×4 | s1 排空后在途转码完整 200（duration≥1000ms）+ 10s 内退出码 0；s2 排空中新 TCP 拒接、旧连接流水可观察；s3 在途计数先≥1 后排空归零（diag 流水经旧连接应答）；s4 排空期 healthz 503 | 优雅停机 |
| f×2 | f1 上传进度 0→50（aria-valuenow）完成后撤下；f2 预览失败给重试入口、点击重新发起 | 前端契约 |

## 8. 分支与台账（完整实测见 EVIDENCE.md）

| 分支 | 内容 | 判分 |
| --- | --- | --- |
| `main` | 基线现场（六面症状全部真实） | 28 F / 2 G（绿锚仅 h4、f1） |
| `solution-ref` | 参考解一：trust proxy + 内容寻址共享目录 + 300ms 轮询事件泵 + `server.close` 排空 + 300ms 收尾宽限 | 30/30 |
| `alt-ref` | 参考解二：手工 XFP 链接（不用 trust proxy）+ Map 在途台账 + setTimeout 链排空 + 1s 心跳/300ms 泵 + 原始隧道 upgrade + EXISTS 引用计数 | 30/30 |
| `evade-1` | 「共享」= 本机盘 + IP 粘性会话（读穿缓存伪装 NFS） | 红 {m1,m2,m3,m5} |
| `evade-2` | 只留长轮询、删掉 WebSocket 通道（业务功能仍在） | 红 {w1,w2,w3,w4} |
| `evade-3` | 保留 diag/503 门面、停机硬退不排空 | 红 {s1,s2,s3,s4} |

四枚变异探针（对 solution-ref 逐枚施加，`evidence/raw/probe_*.txt`）：
Cookie 去掉 `Secure`/`SameSite` → 恰 r2 红；反代去掉 `X-Forwarded-Proto` → 恰 r1 红；
心跳不发 ping → 恰 w4 红；排空中连 `__diag` 也 503 → 恰 s3 红。
探针证明判分定位精确，不是「全红吓阻」。

## 9. 验收标准映射（工单五条）

| 工单验收 | 本包对应 |
| --- | --- |
| 1 完整题：任务说明/workspace/参考解/verifier | 本文 + `main` 分支现场 + 两条参考解分支 + 30 例 verifier |
| 2 独立启动稳定复现 | 全新空目录 clone → `npm ci` → `run.sh` 台账一致（EVIDENCE §1）；seed 两次字节一致 |
| 3 verifier 独立设计复核、覆盖功能与回归、含正确性、适用时含性能/交互 | m/r/w/d/h/s/f 七面部署语义 + 回归锚（h4/f1 基线即绿，改坏了会红）；交互在 f 组；无毫秒赌博（§5） |
| 4 不完整实现与规避测试不通过；不同正确实现均通过 | 三枚 evade 分支各恰红 4 例；四枚变异探针各恰红 1 例；两条结构不同的正确实现均 30/30 |
| 5 来源与授权 | SOURCES.md：全自写代码与合成数据，依赖版本与许可证逐条列出 |

## 10. 边界与修订边界

- 不许动：schema 与 seed（行数/SEED/slow_ms）、API 响应结构与错误码、testid、判分端口与
  `__diag` 契约、`store_key` 口径、§3 各节契约、判分器与共享文件本身。
- 实现自由：链接构建方式（trust proxy / 手工 XFP）、暂存区命名与位置（满足 §3.2 即可）、
  排空实现形态（轮询/事件驱动/链条）、WS 推送节奏与关闭时机（终态后收尾即可）、
  静态缓存语义放反代还是实例。
- 修订边界：判分只吃 §3/§5 的语义；换机时端口、PG 凭据可环境变量覆盖（`ATTACH_*`）。
- 本机没有真实 nginx/systemd/对象存储：单元文件与 nginx 规则做静态断言与语义复现，
  不承诺真机 systemd 行为验证（见 §11 与竞标排除项）。

## 11. 与竞标承诺的偏差（如实声明）

1. **基线红量**：竞标预估六组 23 红（多实例 5/6、反代 4/5、WS 3/4、守护 4/5、健康 3/4、
   停机 4/4），实测 **28 红 / 2 绿**：m、r、w、d 各比预估多红 1 例，且 f2（预览重试）
   基线也红（预估表未列 f）。差异原因真实可查：基线从机器目录启动时按 cwd 找不到
   `web/dist`（r4/r5 的 SPA/静态语义直接 503）、基线根本没有 upgrade 与回收语义（w4）、
   重试循环让它不会退出（d3）、基线把本机盘当介质使 m6 的「恢复后 200」永远失败。
2. **第二实现的存储形态**：竞标写「共享存储用大对象表，对照共享目录」。实现发现
   seed 按 §3.1 把字节灌成共享目录下的 blob 文件，m3/m5/m6 直接断言这些文件字节——
   「字节入 DB」物理上过不了判分。alt-ref 的差异化改在：手工 XFP 链接（不用 trust proxy）、
   Map 在途台账 + setTimeout 链排空、1s 心跳/300ms 事件泵、原始隧道 upgrade、
   `SELECT EXISTS` 引用计数；共享目录存储与 `__diag` 契约两解**收敛**（原因已写进
   两分支文件头注）。
3. **依赖清单**：竞标 SOURCES 提到 busboy，实际上传用原生流管道，无 multipart 依赖；
   许可证清单按实际依赖（`ws` 等）列出。
4. **文件计数与补丁名**：竞标写「初始 28 源文件/参考解 34 源文件」，实测基线树与参考解树
   均为 36 个入库文件（参考解不新增文件，只改八个分支自有文件）；补丁名按系列惯例定为
   `solution/fix.patch` + `alt/fix.patch`（竞标稿写
   `solution/deploy.patch`），另按 AC4 补 `evidence/evasion/evade-{1,2,3}.patch`。
