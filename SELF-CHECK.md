# SELF-CHECK —— p19009 attachhub 交付前自查（R1 冻结中）

状态：**自查完成，待主人交叉验证与放行**。放行前不 push、不 POST solution。

## 1. 交付物逐项核对（工单 AC ↔ 实际存在）

| 项 | 核对方式 | 结果 |
| --- | --- | --- |
| 题面 TASK.md（契约、判分口径、环境、验收映射、偏差） | 全文通读 + 契约小节与代码注释互引（§3.1-3.7/§4 被 verifier 注释引用处逐一对齐） | ✅ |
| 初始 workspace（main） | `git ls-tree -r main` = 36 文件；六面缺陷在 `baseline_run.txt` 真实复现 28 红 | ✅ |
| 参考解 ×2 | `solution-ref`、`alt-ref` 均 30/30（§1/§2 两处台账） | ✅ |
| verifier 7 文件 30 例 | 30 例逐例读断言；组名与数量对 TASK §7 | ✅ |
| 规避分支 ×3 + 补丁 | evade-1/2/3 恰红目标组；evade-1 补丁在克隆复验复现 | ✅ |
| 补丁 | 五枚 `git apply --check` OK；应用后 24 文件与分支 blob 逐字节一致 | ✅ |
| README/SOURCES/trajectory/EVIDENCE/MANIFEST | 全部在 main 与六分支（cherry-pick 逐字节一致） | ✅ |

## 2. 「测试真能拦住缺陷」

- 缺陷态判红：基线 28 红；三类规避各恰红 4 例；四枚变异探针各恰红 1 例（单点突变→单点红）。
- 正确态不误伤：两条结构不同的正确实现均 30/30；探针间其余 29 例全绿。
- 红集合与缺陷语义一一对应（m↔共享存储、w↔WebSocket、s↔排空），无跨组误伤。

## 3. 期望值不由实现自证

- m1/m5/m6：sha256 由判分器对**自持字节**独立计算；blob 路径按 seed 契约独立拼。
- s1 `duration_ms ≥ 1000`：因果下界（转码声明 1500ms），不是抄实现的返回值。
- w3 403、d1-d5、h1-h4、f1-f2：断言写的是契约字面量（TASK §3），实现换写法不影响期望。
- 探针 P1-P4 反向证明：断言只钉住对应契约点，改哪红哪。

## 4. 可复现性与字节一致性

- 全新空目录 clone ×4（基线 / +solution / +alt / +evade-1）：结果与仓库内台账一致（§1）。
- seed 两次灌入：1200 blob 树哈希 `47b04d2ae40c…` 一致，输出行一致（§5）。
- 判分器聚合哈希 `6f522a9a2ce7…`、seed `85657073d467…`：六分支一致（§4）。
- `sha256sum -c MANIFEST.sha256` 六分支工作区全 OK（文档提交后复跑）。
- 文本文件 `* -text`（.gitattributes 禁换行改写），克隆哈希不因 CRLF 漂移。

## 5. 自述数字与实测一致

TASK §8/§11 与 README 分支表的每个数字都能在 `evidence/raw/` 回读：
28F/2G（`baseline_run.txt`/`clone_baseline.txt`）、30/30 ×2、恰红集合（grep FAIL 行）、
2344ms/2895ms（`three_measures_verbose.txt`）。无「预计/约」字样混入台账。

## 6. 合规与文案

- 无真实生产数据、无有效外部凭据（clawhunt123 为本机合成）、无第三方复制代码（SOURCES）。
- 全文无禁词（占位 / placeholder / lorem）；文案语言与工单一致（中文）。
- 交付文档不含 mock 控制面板/隐藏开关；`__diag` 与 `__shutdown` 是题面公开的运维契约（§3.4/§3.6）。

## 7. 已知边界（不掩饰）

- 本机无真实 nginx/systemd：单元与 nginx 规则做静态断言 + 语义复现；真机守护行为不在承诺内（TASK §10/§11）。
- AEP/真机 systemd 类「外部真环境验证」不适用本单；跨机复现只承诺 TASK §4 条件。
- 判分对「文件执行序」做了防御（w 组取 att 5/6、暂存区开局清扫），换 vitest 版本仍成立，
  但 vitest 大版本升级后需复跑（未承诺）。

## 8. 待主人动作

1. 换模型对 TASK 契约 ↔ verifier 断言 ↔ 台账做交叉验证；
2. 明确放行后：建仓 vivo21/p19009-attachhub-multiinstance → deploy key → push 六分支
   → 按 p18949 同链路 submit_solution(19009) → R10 知识包。
