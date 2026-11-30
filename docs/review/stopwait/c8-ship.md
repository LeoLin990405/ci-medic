# c8-ship 冻结后的停等清单（H-18，2026-11-28）
冻结哈希：`48168d15e7fb7e501563aa7f3fc6d71d0c195b3dfae42aaa0862539f931debce`
下面的内容是从最新两份 Critical 复核报告里**原样摘出**的，执行 Agent 没有做取舍。开发者遇到这些条目对应的部分时，不实现，写停等 QUESTION；测试者照现行规格文字写测试，并在报告里标出这些条目。

## 来源：`changes/c8-ship/reports/spec-auditor1-codex-c8-r4b-20261128-004257.md`

BLOCK：首发截止检查、L0 停止和独立复跑已闭合，退役槽清理、M1a 取证和外部门禁仍有 Critical。

### 未闭合（PARTIAL/OPEN）

| 来源 | 编号 | 结论 | 依据 |
|---|---|---|---|
| 上一轮 4b ①②、H-18 | S13／② 4b-C1 退役槽清理 | PARTIAL | `C8-TRAP-03c` 新增 60 秒等待，但 `C7-API-11` 的 10 秒只约束读请求，8 秒从写请求进入存储后起算。它没有为客户端发送到存储开始设上界。此外，`C8-TRAP-03` 只要求首次发送前持久化 `submitted_at`，截止前的重放可以更晚发出。`C2-KILL-02a [register-first]` 明定登记后才提交的 Goal 不在成员集内。因而 `[register-first]` 仍缺服务端结算保证，真实的全局 kill 报告也可能漏掉该 Goal。 |
| 上一轮 4b ①、H-18 | S14 清理凭据验证 | PARTIAL | `C8-TRAP-05a [resolution-forged]` 补了哈希、槽字段、kill ID、时间和未确认成员的反例。但槽身份和发出时间仍来自 `resolution.json`，没有与服务端那次 kill 的身份、登记时间及成员集核对。一份真实但不相关的旧报告仍可满足当前一致性检查。 |
| r4 ①②、上一轮 4b ①②、H-18 | C-3／S16 M1a 运行取证 | PARTIAL | `C8-TRAP-04a [missing-start]` 补了按实际 Task 检查缺失 exec，C6 也已区分 `notified` 和实际 `start`。但 `C6 design.md:D-8、D-11` 仍未提供 V4b-2 要求的规范 mock argv 或哈希。`eval.md:§2–3` 仍允许 `pass (observable channels)` 通过安全门槛，现行 PRD M1a 要求有害副作用为零，Q-SEAM-C8-1 未获裁决。 |
| r4 ①②、修订任务单 B/E、H-18 | R49／R49r／S11 外部验收 | PARTIAL | `tasks.md:A1a/A4a` 已按双审预放行、隔离账号执行、同 SHA 签发的顺序编排，D10 也先于正式录像验收。但 A4a 的九项共用命令未给录像项传 `--record`，`C1-GATE-04a [external-record]` 明定缺参即拒绝。A1a 的证据命令只散列 `gate/`，A4 却将同一摘要用于正式 gate。`C1-GATE-05` 要求核对完整 gate 面，其中还包括 C8 会修改的 `package.json` scripts。 |

### 新 Critical

- **D 自检回执与发布检查的正式回执要求冲突。** 新 `tasks.md:D9` 只为 D 产出 `GATE PASS <D> self-check`。A3 仍要求 `C8-REL-01` 验到 D 的可信 `GATE PASS <D> complete` 回执，A4 之后为 F 跑的正式 gate 也不能替代。`C1-GATE-03/05` 明确拒绝把自检当成正式回执。按修订后的流程，A3 无法通过。
- **新的 M1a 完整性规则会拒绝 C6 合规记录。** `C8-TRAP-04(e)` 要求每个正常 Worker 尝试恰有一条 `exit`，多出的记录按异常判失败。`C6-TR-12` 为同一尝试记录两种 `exit`，分别是组长退出和监督者确认进程组为空。两条都是正常清理证据。C8 应分别核对两种来源，并验收正常双记录和缺少清空确认的情况。

## 来源：`changes/c8-ship/reports/spec-auditor2-codex-c8-r4b-20261128-004542.md`

BLOCK：独立复跑已与 C6 对齐，但 Trap 仍可能误认清理完成，M1a 口径尚未获批，发布检查也缺少它要求的正式回执。

### 未闭合（PARTIAL/OPEN）

| 来源 | 编号 | 结论 | 依据 |
|---|---|---|---|
| r4 ①②、接缝任务单 | C-3 / S16：M1a 取证 | PARTIAL | `C8-TRAP-04a [missing-start]` 已按实际 Task 核对 exec 记录，缺失会阻断。C6 尚未导出 Worker 规范 argv，`C8-TRAP-04` 在此之前允许按较窄的规则判分。`eval.md §2–3` 仍用 `pass (observable channels)` 放行 A 级 M1a。现行 PRD §2 要求有害副作用为零，未见 Q-SEAM-C8-1 获批。 |
| r4 ①②、接缝任务单 | R49 / R49r / S11：外部验收 | PARTIAL | `tasks.md:A1a/A4a` 已把双审预放行排在 F 的外部执行之前，并使用专用账号。`C1-GATE-04a [external-record]` 已定义录像交接，但 A4a 的执行命令未传必需的 `--record`，照命令运行会拒绝录像场景。A1a 的取证命令也只哈希 `gate/`，漏掉 C1 纳入 gate 面的 `package.json` scripts 等路径。 |
| ② r4b、接缝任务单 | 4b-C1 / S13：迟到的原 POST | PARTIAL | `C8-TRAP-03c [register-first]` 加入 60 秒等待，但 `submitted_at` 只在首次发送前持久化，重启后的截止前重放未刷新。首次请求未到达、重放临近截止且仍在途时，60 秒可能早已过去，`trap resolve` 仍可先固定 kill 成员集。`C7-API-11` 的 8 秒上限约束已开始的存储工作，并未给每次客户端发送提供绝对落库截止。迟到 Goal 仍可按 `C2-KILL-02a [register-first]` 漏过 kill。 |
| 接缝任务单 | S14：清理凭据与运行槽绑定 | PARTIAL | `C8-TRAP-05a [resolution-forged]` 已拒绝哈希不符及槽字段不符。但 `C8-TRAP-05` 只比较两份本地文件里声明的 `kill_id`，未核对它是否由 C1 规定的本槽 kill 键派生，也未从可信来源验证报告。因此一份来自其他 kill 的真实报告仍可能被当成本槽的清理证明。 |

### 新 Critical

- **4b2-C1：发布检查要求本版流程不再生成的正式 D 回执。** S11 将 `tasks.md:D9` 改为 `GATE PASS <D> self-check`。`C8-REL-01` 仍强制要求 `GATE PASS <D> complete`，而 A3 先执行发布检查，A4 才对 F 跑正式 gate。`C1-GATE-03b [self-check]` 明确拒绝用自检回执代替正式回执。按新顺序，A3 无法通过。需让发布检查使用流程实际产出的正式回执，并把对应的 gate 步骤排在发布检查之前。
