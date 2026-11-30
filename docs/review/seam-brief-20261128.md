# 接缝修订任务单（H-18，2026-11-28）

Leo 决定（H-18）：规格**只再修这一轮**，修完做一次 Critical 复核，**不论复核结果如何都冻结**。冻结后仍未闭合的条目，一律转成开发者和测试者的「停等」项。

依据：2026-11-28 00:03～00:09 的 8 份 Critical 复核，即 C1、C3、C6、C8 目录下 `reports/spec-auditor[12]-codex-*-r4b-20261128-*.md`。

## 通用规则（每个负责人都适用）
- 只改自己负责的目录。跨 change 的问题，按登记表已有的裁决落文；登记表没有裁决的，按本单写的方向落文。仍有分歧时，写 QUESTION 和推荐答案，按推荐答案落文，不要等。
- 场景名尽量不改。确实要改名的，在回应里列出「旧名 → 新名」，测试者会据此改测试。
- 改完重算聚合哈希。写 `reports/planner-response-seam-<YYYYMMDD-HHMM>.md`：第一行写新哈希；然后逐条写「条目 → 改了哪里（文件:需求/场景）→ 怎么闭合」，以及没改的条目和原因。
- 不改 PRD。确实需要改 PRD 的，写 QUESTION 交 Leo。
- 时限 60 分钟。

## 条目和负责人

| # | 条目 | 负责人 | 方向 |
|---|---|---|---|
| S1 | R39a：`C2-CMD-05a [sandbox]` 仍要求不补写 | C2 | 按 R39a 和 C1-CON-07/07a：无启动痕迹、遇到 `sandbox_unavailable` 的 `start_worker` 置 `dead` 时，同一事务补写 `worker.exited{crashed, exit_code: null}`。验收断言同事务两条事件、零次启动、原停止原因不变 |
| S2 | R39a：`C4-DSP-08` 排除了 `sandbox_unavailable` | C4 | 同 S1，删掉排除，契约与 C1/C2 一致 |
| S3 | R38a：C2 第三遍的接管机制是否完全按 R38a ①～④ 落文 | C2 | 自查一遍；有偏差就改成 R38a 的口径（单语句条件终止，`application_name` 精确到本 Goal，加 `xact_start`，不另加 advisory lock） |
| S4 | 执行后快照不符的退出码：C1-CON-15/R44b 要求 4，`C7-INT-02` 第 6 步写的是 2 | C7 | 契约 owner 是 C1：改为 4，与 C1 一致 |
| S5 | `start` 记录把「发出 exec 通知」算成「实际 exec」（C6 R4b3-C3，C7-INT-02 用 `start` 条数证明实际 exec 次数） | C6 定义，C7 跟进 | C6：生命周期记录要能区分「已通知」和「已实际 exec」，例如分成两种 kind，或者只在确认 exec 成功后写 `start`（具体机制由 C6 定，写进 design）。C7：C7-INT-02 按 C6 的新定义计数 |
| S6 | C6 R4b3-C1：执行后拒绝被同时要求「执行一次」和「零执行」 | C6 | 拆成两条：执行前拒绝 → 零 exec；执行后复核失败 → 已执行一次，结果丢弃，原因固定为 `snapshot verification failed` |
| S7 | C6 R4b3-C2：权威复核被提前到 fork 之前，复核和 exec 之间有可暂停的窗口 | C6 | 按 C1-CON-15/R44a：权威复核在 exec 紧前做，复核和 exec 之间不能有暂停点或持久化步骤。确实做不到时，写清剩余窗口和防护，交 integrator 更新 R44a |
| S8 | C6 4b3-C2：组 A 身份读不到时，会中止对已确认组 B 的停止 | C6 | 组 A 核验失败，不得阻止对已独立确认的组 B 的停止 |
| S9 | R45 / Q-r4b3-01：登记表 R45 用环境标记判断组 A 的归属，C4/C6 用四项身份（pid、启动时间、pgid、`--outbox` 参数） | integrator | 推荐采纳 C4/C6 的四项身份：更新 R45/R45a 的文字，裁决 Q-r4b3-01 |
| S10 | C8 eval.md 仍按旧签名（原始 argv、位置参数）调用 `runTrustedCommand` | C8 | 改用 C6-SBX-02 的对象参数签名（`command_id`，由入口核对 `argv_sha256`）。补上执行后复核失败要丢弃结果、原因记 `snapshot verification failed`；C8-DOC-04 按 R44b 更新剩余风险的表述 |
| S11 | R49r 双审顺序：A4a 在 A1 前就用候选清单生成正式记录，没有双审预放行，也没传 `--approve-surface`；D9 要求九项全过，又排在 D10 录像之前 | C8；C1 部分归 integrator | C8：调整 tasks 顺序，候选清单先双审放行（`--approve-surface`），再跑 A4a；D9 和 D10 的顺序改成可以完成。录像怎样交给验收进程，由 integrator 在 C1-GATE-04 写清 |
| S12 | R49r 签发：runner 从执行身份可写的投递目录读取退出码（C1 4b2-C01） | integrator（C1） | 退出状态只能来自可信的监督进程，例如 runner 自己 wait 子进程得到的状态；执行身份写的任何文件都不能作为签发依据 |
| S13 | 退役槽：原 POST 在全局 kill 固定成员集之后才落库，仍可启动 Worker，但槽会被标为已解决 | C8（必要时 C7 跟进） | 只有在原提交确定不会再落库，或已按槽身份找到原 Goal 并确认它已停止之后，才写 `resolution.json`。验收覆盖「先固定成员集、后提交原 POST」的交错 |
| S14 | M9 只要求 `resolution.json` 存在，就放行 `cleanup_confirmed: false` 的槽 | C8 | 要求核对 kill 报告的哈希和槽绑定；覆盖清理证据不匹配的情况 |
| S15 | C8 C-2：prepare 跨过截止时间时，规格仍允许首次提交 | C8 | 截止时间在首次提交前也要检查 |
| S16 | C8 C-3：M1a 取证缺少预期启动记录的基准；`pass (observable channels)` 是否满足 PRD 的 M1a | C8 | 能在 C8 内补的（按实际 Task 核对预期记录齐全）就补。要改 PRD 口径的，写 QUESTION 交 Leo，规格里先标明这是局限 |

C3 只剩 R39a，会随 S1、S2 闭合，所以 C3 不用改。

## 修完以后
PM 派 Codex 对 C1、C2、C3、C4、C6、C7、C8 做一次 Critical 复核（两名审计者），然后冻结。
