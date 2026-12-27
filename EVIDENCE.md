# EVIDENCE —— p19009 attachhub 题包台账

所有数字当场从日志回读；原始日志在交付目录 `evidence/raw/`（按 .gitignore 不入库，
随交付包附上）。命令均在真实机器执行，未手工改写输出。

## 0. 环境与版本

- Windows 11（判分不依赖 Unix 信号，见 TASK §4）；Node.js 22.23.4；npm（离线缓存，锁文件）。
- PostgreSQL 17.6 @127.0.0.1:5433（合成凭据 postgres/clawhunt123，库 `attachhub`）。
- vitest 2.1.8（`--reporter=basic`/`verbose`），React 18.3.1，Express 5.1.0，ws 8.23.4，TS 5.7.2。
- 判分固定端口 8154/8155/8200/8199/8198/8197 每轮开局空闲（global-setup 断言）。
- 全部判分日期：2026-12-27（本机构建与复验同日完成）。

## 1. 全新空目录克隆复验（主台账）

每个场景独立 `git clone -b main file:///…/p19009-attachhub-multiinstance <dir>`，
然后 `npm ci && npm --prefix web ci && npm --prefix web run build && npx vitest run --config vitest.config.ts --reporter=basic`：

| 场景 | 克隆目录 | 判分结果 | 关键回读行 | 日志 |
| --- | --- | --- | --- | --- |
| 基线（不打补丁） | `fresh_baseline` | **28 红 / 2 绿** | `Tests 28 failed \| 2 passed (30)`（2m08s） | `clone_baseline.txt` |
| + `solution/fix.patch` | `fresh_solution` | **30/30** | `Tests 30 passed (30)`（vitest 26.34s） | `clone_solution_patch.txt` |
| + `alt/fix.patch` | `fresh_alt` | **30/30** | `Tests 30 passed (30)`（vitest 28.18s） | `clone_alt_patch.txt` |
| + `evidence/evasion/evade-1.patch` | `fresh_evade1` | **恰红 {m1,m2,m3,m5}** | `Tests 4 failed \| 26 passed (30)` | `clone_evade1_patch.txt` |

补丁五枚在 main 工作区 `git apply --check` 全部 OK；补丁应用后的 8 个分支自有文件
与对应分支 blob **逐字节一致**（24/24 sha256 对拍，见 §4）。

## 2. 仓库内分支台账（六分支 checkout 直跑）

同一版判分器（聚合哈希 §4）；`git checkout <branch> && npx vitest run …`：

| 分支 | 结果 | 关键回读行 | 日志 |
| --- | --- | --- | --- |
| main（基线） | 28F / 2G | 绿锚仅 `h4`（探针时限）、`f1`（上传进度）；`FAIL` 行 28 条点名 d1-d5 f2 h1-h3 m1-m6 r1-r5 s1-s4 w1-w4 | `baseline_run.txt` |
| solution-ref | 30/30 | `Tests 30 passed (30)` | `solution_run.txt` |
| alt-ref | 30/30 | `Tests 30 passed (30)`（迭代史：alt_run1 26/30 —— alt 存储漏 `source.on("end")` 挂死；alt_run2 29/30 —— 上一轮遗留 `.part` 污染 m4；修复+global-setup 清扫后全绿） | `alt_run1.txt` `alt_run2.txt` `alt_run3.txt` |
| evade-1 | 恰红 {m1,m2,m3,m5} | `Tests 4 failed \| 26 passed (30)`（m4/m6 被读穿缓存掩盖——正是该规避的伪装面） | `evade1_run.txt` |
| evade-2 | 恰红 {w1,w2,w3,w4} | `Tests 4 failed \| 26 passed (30)` | `evade2_run.txt` |
| evade-3 | 恰红 {s1,s2,s3,s4} | `Tests 4 failed \| 26 passed (30)` | `evade3_run.txt` |

说明（如实）：`baseline_run.txt` 与 `solution_run.txt` 跑于「global-setup 清扫遗留暂存区」
提交之前；该提交只加开局清扫、不改任何用例断言。§1 四场全新克隆全部用最终版判分器复跑，
结果与上表一致——两处台账互为交叉验证。

## 3. 变异探针（对 solution-ref 施加单点突变，跑全套 30 例）

| 探针 | 突变 | 判分结果 | 日志 |
| --- | --- | --- | --- |
| P1 | Cookie 去掉 `Secure; SameSite=Lax` | **恰红 r2**（29 绿） | `probe_p1_cookie.txt` |
| P2 | 反代不再补 `x-forwarded-proto` | **恰红 r1** | `probe_p2_xfp.txt` |
| P3 | 心跳循环不发 `ws.ping()` | **恰红 w4**（活连接不再收 ping；不回 pong 的靠 terminate 兜底仍回收，故 w3 计数断言不受扰） | `probe_p3_ping.txt` |
| P4 | 排空中连 `/api/__diag/*` 也 503 | **恰红 s3**（`排空观察通道不得被 503 拒掉: expected 503 to be 200`） | `probe_p4_diag503.txt` |

每枚探针跑完即 `git checkout --` 还原；判分定位精确到单例，非全红吓阻。

## 4. 字节对拍与哈希

判分器与数据层六分支逐字节一致（聚合 = 按文件名序拼接全部 `verifier/` 文件再 sha256）：

```
main        verifier: 6f522a9a2ce7…  seed.mjs: 85657073d467…
solution-ref verifier: 6f522a9a2ce7…  seed.mjs: 85657073d467…
alt-ref     verifier: 6f522a9a2ce7…  seed.mjs: 85657073d467…
evade-1/2/3 verifier: 6f522a9a2ce7…  seed.mjs: 85657073d467…
```

八个分支自有文件的 git-blob 短哈希（六分支 × 8）：

| 文件 | main | solution | alt | evade-1 | evade-2 | evade-3 |
| --- | --- | --- | --- | --- | --- | --- |
| src/api.ts | fbe6aab | 88446ee | bb37cf6 | 88446ee | 88446ee | 88446ee |
| src/main.ts | 6d048f7 | 17e3b4b | 618cd10 | 17e3b4b | aa28797 | 62ac36a |
| src/storage.ts | bedb85f | c624c31 | 37d32e7 | be7788c | c624c31 | c624c31 |
| scripts/proxy.mjs | 4717a6e | b33ab70 | 5486b8f | 561aef2 | b33ab70 | b33ab70 |
| deploy/nginx.conf | 7e1c291 | 76e3b4a | 355597c | 76e3b4a | 76e3b4a | 76e3b4a |
| deploy/attachhub.service | 751da43 | 4010e9b | 43541c6 | 4010e9b | 4010e9b | 4010e9b |
| deploy/entrypoint.sh | ad716a4 | 4c7626f | e158481 | 4c7626f | 4c7626f | 4c7626f |
| web/src/AttachmentsPage.tsx | 483dfca | 7ac0581 | 37f6add | 7ac0581 | 7ac0581 | 7ac0581 |

（evade 分支在 solution-ref 上只动该坏点所在文件——所以红集合精确到组；
文档两提交逐分支 cherry-pick，逐字节一致，不含上表八文件。）

`MANIFEST.sha256` 列出全部共享文件（= 入库文件全集 − 上述八文件 − MANIFEST 自身）：

```bash
sha256sum -c MANIFEST.sha256     # 任一分支工作区应全 OK
```

## 5. seed 确定性（两次灌入逐字节一致）

```
{"seed":20261226,"tenants":4,"tickets":600,"attachments":1200,"jobs":0,"slow_samples":[1,2,9,10,17],"slow_total":40}
blobs=1200 47b04d2ae40ca1e34bd1ff9bed198f9a8970d9a402249b2978585b2044bbfe71   (run1)
blobs=1200 47b04d2ae40ca1e34bd1ff9bed198f9a8970d9a402249b2978585b2044bbfe71   (run2)
```

（blob 树哈希 = 文件名 + 文件内容按名序 sha256；两次灌入 diff 为空。`seed_stability.txt`）

## 6. 竞标承诺的三个实测值（solution 克隆逐例 verbose）

- **跨实例 sha256 一致**：m1 通过；探针字节落位文件名即内容哈希，
  例 `0d6d6e06dcc3…11c60.bin` 的 sha256(内容) = 文件名（`m1_blob_probe.txt`）。
- **握手码 101**：w1（直连）/w2（经反代）通过——断言即状态行 101；w3 断言 403。
- **退出耗时**：s1 全程 **2344ms**（1500ms 声明转码 + 排空收尾，远小于 10s 上限）；
  s2 2952ms、s3 2341ms、s4 2323ms；w4 心跳回收 **2895ms**（≤6s 上限内）。
  逐例行计时见 `three_measures_verbose.txt`。

## 7. 复现命令

```bash
git clone -b main <repo> fresh && cd fresh
npm ci && npm --prefix web ci && npm --prefix web run build
bash verifier/run.sh                     # 基线：28 红 / 2 绿
git apply solution/fix.patch && bash verifier/run.sh   # 30/30
git apply alt/fix.patch     && bash verifier/run.sh   # 30/30（与 solution 互斥，二选一）
git apply evidence/evasion/evade-1.patch && bash verifier/run.sh  # 恰红 {m1,m2,m3,m5}
```
