# attachhub —— 多实例部署排障题包（p19009）

工单附件预览服务（Express 5 + TypeScript + PostgreSQL + React 18 + Vite）的
**部署层排障**题包：单进程直跑很健康，按「两实例 + 反代 + 守护」部署就六面开花。
判分器 7 文件 30 例全部程序化：多实例存储一致性、反代与 Cookie、WebSocket 通道、
守护与启动防御、健康探依赖、优雅停机排空、前端契约。

## 分支

| 分支 | 说明 | 判分 |
| --- | --- | --- |
| `main` | 初始 workspace（基线现场，六面缺陷真实存在） | 28 F / 2 G |
| `solution-ref` | 参考解一 | 30/30 |
| `alt-ref` | 参考解二（结构不同、契约收敛） | 30/30 |
| `evade-1` | 规避：本机盘 + IP 粘性会话 | 恰红 {m1,m2,m3,m5} |
| `evade-2` | 规避：删掉 WebSocket 只留长轮询 | 恰红 {w1,w2,w3,w4} |
| `evade-3` | 规避：停机硬退不排空 | 恰红 {s1,s2,s3,s4} |

六分支只差同样八个文件（`src/api.ts`、`src/main.ts`、`src/storage.ts`、
`scripts/proxy.mjs`、`deploy/*` 三件、`web/src/AttachmentsPage.tsx`）；
判分器与数据层逐字节一致。各分支另有逐字节一致的两枚文档提交（本目录文档 + 补丁 +
MANIFEST），不影响任何代码 blob。

## 快速开始

```bash
npm ci
npm --prefix web ci
npm --prefix web run build
bash verifier/run.sh          # 一键判分（需 PG 17 @127.0.0.1:5433，端口见 TASK.md §4）
```

做这道题：读 `TASK.md`（题面与契约），从 `main` 出发只改八个分支自有文件，
跑 `verifier/run.sh` 自测。补丁形态的完整改动见 `solution/fix.patch`（参考解一）
与 `alt/fix.patch`（参考解二），在 `main` 工作区 `git apply` 即可复现。

## 文档地图

- `TASK.md` —— 题面：症状表、六分支契约、判分口径、环境、验收映射、偏差声明
- `EVIDENCE.md` —— 全部台账：六分支判分、四枚变异探针、全新克隆复验、字节对拍表
- `SELF-CHECK.md` —— 交付前自查清单与结果
- `SOURCES.md` —— 来源与授权（全合成数据；依赖许可证逐条）
- `trajectory.md` —— 三轮构建轨迹与踩坑实录
- `MANIFEST.sha256` —— 六分支逐字节一致文件的哈希清单（`sha256sum -c` 可校验）
- `evidence/evasion/evade-{1,2,3}.patch` —— 三类规避实现（预期被判分红字拦住）
- `verifier/run.sh` —— 一键判分
