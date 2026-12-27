# 来源与授权（p19009 attachhub 题包）

## 1. 代码来源

- 题包内全部源码（应用、判分器、脚本、配置、文档）均为本包**作者原创自写**，
  无复制的第三方代码、无生成器产物、无从公开仓库摘取的片段。
- 设计参考为通用工程常识（NFS 共享目录、systemd Restart/StartLimit、nginx
  X-Forwarded-*、WebSocket ping/pong 心跳、HTTP keep-alive 排空），不引用任何
  具体外部实现的代码。

## 2. 第三方依赖（仅 npm 依赖，版本锁在 package-lock.json / web/package-lock.json）

根包（`package.json`）：

| 依赖 | 版本 | 许可证 |
| --- | --- | --- |
| express | 5.1.0 | MIT |
| pg | 8.13.1 | MIT |
| ws | 8.23.4 | MIT |
| @testing-library/dom | 10.4.0 | MIT |
| @testing-library/react | 16.1.0 | MIT |
| @types/express, @types/node, @types/pg, @types/react, @types/react-dom, @types/ws | 见 lock | MIT |
| jsdom | 25.0.1 | MIT |
| react / react-dom | 18.3.1 | MIT |
| tsx | 4.19.2 | MIT |
| typescript | 5.7.2 | MIT |
| vitest | 2.1.8 | MIT |

前端（`web/package.json`）：react、react-dom 18.3.1（MIT）、@vitejs/plugin-react 4.3.4（MIT）、
vite 5.4.11（MIT）、typescript 5.7.2（MIT）、`attachhub: file:..`（本包自身）。

竞标稿曾提 busboy，实现未采用 multipart 库（上传走原生流管道），清单按实际依赖列出。
所有依赖均为 MIT，允许商用与再分发；本包不修改、不打包任何依赖源码，
`node_modules` 与 `web/dist` 不入库（见 .gitignore）。

## 3. 数据与素材

- 全部数据为**合成**：`scripts/seed.mjs`（SEED=20261226，mulberry32 确定性 PRNG）生成
  4 个虚构租户（acme/安科制造、globex/环球物流、inkworks/油墨传媒、northwind/北风零售）、
  600 条虚构工单、1,200 个附件记录。
- 附件字节是生成文本（内容头 `AH1`，可选 `slow:<ms>` 声明转码耗时）；无真实客户附件、
  无隐私数据、无真实生产数据。
- 租户名、工单标题（「设备异响处理单」等）、文件名均为虚构组合，与真实公司/事件无关。
- 凭据 `postgres/clawhunt123@127.0.0.1:5433` 为本机合成测试凭据，非任何有效外部凭证。

## 4. 运行时环境（验证用，未随包分发）

Node.js 22.23.4、PostgreSQL 17.6（127.0.0.1:5433）、Windows 11（判分对 Linux/macOS
同样成立，除 §TASK-4 的 SIGTERM 说明）。无 nginx、无 systemd、无云服务参与。

## 5. 权利与授权

- 本包交付物（代码、文档、数据脚本、判分器）著作权归属交付方；按工单要求，
  授权范围覆盖 AI 模型的训练与评测使用，并允许改写、加工、再分发。
- 第三方 MIT 依赖的版权与许可按其上游声明保留；使用者通过 npm 正常获取依赖即可满足合规。
