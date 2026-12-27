# trajectory —— 构建轨迹与踩坑实录（p19009）

三轮推进（与竞标一致），每轮都有可回读的日志留在 `evidence/raw/`。

## 轮 1 · 复现六项缺陷（2026-12-27 早）

- 从「单进程健康的附件服务」出发写基线：故意把六面缺陷做成**自然写法**而不是
  稻草人——`uploads/<filename>` 落 cwd（同名覆盖）、`--force` 重放迁移、
  `server.on("error")` 里 500ms 重试循环、SPA 兜底注册在 `/api` 之前顺手吞掉
  `__shutdown`、healthz 恒 `{ok:true}`、SIGTERM 直接 exit。
- 第一版 verifier 草稿即发现三处判分器自身缺陷（先于所有台账修掉，六分支同一版）：
  1. `__shutdown` 路由被 SPA 兜底吞掉是**基线缺陷**，但参考解也一度犯同样的
     Express 注册序错误——把「路由必须注册在 /api 404 兜底之前」写进 §3.6 契约并加注释。
  2. `spawnInstance` 声明了 `omitEnv` 却从未应用：env 缺省填充把删掉的变量又加了回去，
     d4「缺环境变量必须退出」永远等不到退出（waitForExit null）。修复在 harness
     （缺省填充之后应用 `undefined`）+ 给子进程 `spawn("error")` 兜底。
  3. w 组用例挂 att 1/2，但 vitest 文件执行序不由我们定：s 组先在共享库给 att 1/2
     留了终态任务，事件泵 300ms 内就把 w 组连接收尾关闭——w4 假红。w 组改用
     未被动过的 att 5/6，并在文件头注释「必须避免串文件耦合」。
- 基线台账定版：**28 红 / 2 绿**（绿锚 h4、f1），比竞标预估多红 5 例——原因如实
  写进 TASK §11（cwd 找不到 web/dist、基线根本没有 upgrade/回收语义、重试循环不退出、
  本机盘让 m6「恢复后 200」永远失败）。

## 轮 2 · 补配置与共享层（同日）

- solution-ref：共享内容寻址存储（`blobs/<sha>.bin` + 本地暂存 `.part` + 原子改名 +
  EXDEV 退化复制）→ 反代补 XFP/Upgrade + `trust proxy 1` → WS（noServer wss、Origin
  白名单、1.5s 心跳、250ms 事件泵）→ 守护防御（必填 env 点名、EADDRINUSE 即退、
  stdout 日志）→ 排空（`server.close()`、diag 豁免、归零+300ms 宽限、8s 兜底）。
  **30/30**（`solution_run.txt`）。
- alt-ref（第二正确实现）：刻意反向选型——手工解析 XFP（不用 trust proxy）、
  Map 在途台账 + setTimeout 链排空、1s 心跳/300ms 泵、原始隧道 upgrade、
  `SELECT EXISTS` 引用计数。两轮翻车与修复：
  1. `save()` 漏 `source.on("end", () => out.end())`，上传永不收尾 → 挂死 26/30
     （与 p18949 同款坑，第二次踩，已在注释里点名）。
  2. 上一轮挂死进程遗留 `.part` 污染 m4「完成后暂存区必须清空」→ global-setup
     开局清扫系统 tmp 里的 `attachhub-chunks-*` / `ah-upload-staging`。
  修后 **30/30**（`alt_run3.txt`）。
- 两解在共享目录存储、`__diag` 形状、静态缓存头上**收敛**：seed 按 §3.1 灌 blob 文件、
  m3/m5/m6 直接断言这些文件字节，「字节入 DB」类备选物理不可能——偏差记入 TASK §11-2，
  收敛原因写进两分支文件头注。

## 轮 3 · 故障注入回归（同日）

- 三枚 evade 分支在 solution-ref 上只动坏点所在文件，红集合精确：
  evade-1（本机盘+粘性）恰红 {m1,m2,m3,m5}——m4/m6 被读穿缓存掩盖，恰是该规避的
  伪装能力边界；evade-2（删 WS）恰红 w 组；evade-3（硬退不排空）恰红 s 组。
- 四枚变异探针逐枚施加即还原：P1→恰红 r2、P2→恰红 r1、P3→恰红 w4、P4→恰红 s3。
- 全新空目录克隆 ×4（基线/+solution/+alt/+evade-1）复跑同一版判分器，结果与
  仓库内台账完全一致；seed 两次灌入逐字节一致（`47b04d2ae40c…`）。

## 环境坑实录（供复现者避雷）

1. **Windows 无 SIGTERM**：判分走 `POST /api/__shutdown`，与 SIGTERM 共用同一排空实现
   ——契约本身跨平台，不是 Windows 特权（TASK §4）。
2. **实例从机器目录启动**：`var/ins-a` 之下 `web/dist` 不在 cwd——静态路径必须锚代码目录
   （`__dirname`）而不是 cwd；基线的 r4/r5 就是这么红的。
3. **seed 不整目录重删 blobs**：内容寻址逐文件覆写即可；「先删整目录」在带回收站策略的
   环境会触发批量删除确认，破坏无人值守复现。
4. **判分文件串行但顺序不由我们定**：`fileParallelism:false` 下 vitest 仍按自己的序执行
   文件——任何共享库状态都可能被前一个文件写过，用例取数必须避开其他组的附件号。
