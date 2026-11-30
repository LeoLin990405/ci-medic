# c2-event-store 冻结后的停等清单（H-18，2026-11-28）
冻结哈希：`40f347d53a04102cc87d04a1dc2ffd26668fd79f431260bb71e7de1e1faf752a`
下面的内容是从最新两份 Critical 复核报告里**原样摘出**的，执行 Agent 没有做取舍。开发者遇到这些条目对应的部分时，不实现，写停等 QUESTION；测试者照现行规格文字写测试，并在报告里标出这些条目。

## 来源：`changes/c2-event-store/reports/spec-auditor1-codex-c2-r4b-20261128-002625.md`

BLOCK：全局 kill 仍可能漏停生效前已创建的 Goal，崩溃续做和数据库接管也未满足现行契约。

### 未闭合（PARTIAL/OPEN）

| 来源 | 编号 | 结论 | 依据 |
|---|---|---|---|
| r4 两报转列、任务单 A | C-3 | PARTIAL | `commands.md:C2-CMD-04c` 已覆盖第四次领取耗尽、退出未确认时继续占用名额及确认后释放。`C4-DSP-05a [3]` 和 `C6-TR-03a [c]` 覆盖真实宿主崩溃，`C4-DSP-08a [4]` 覆盖耗尽。W10 的组合仍缺场景：第四次领取在 `disp.after_os_spawn` 杀宿主，经生产恢复路径同时验证启动器退出、Worker 零次放行和名额释放。 |
| r4 ① C4-1、② 新增 2、两报转列全局 kill、任务单 B | R37 | PARTIAL | `artifacts-kill-audit.md:C2-KILL-02a [all-members]` 覆盖已选成员全部置位，包括终态成员。但成员集在 G2 固定，kill 在 G3 生效。`[register-first]` 允许两次提交之间创建的 Goal 被排除，与 R37、`C1-CON-08` 和 `C7-KILL-02` 冲突。W14 待裁决。 |
| r4 ② 新增 1、两次 4b 后端身份问题、任务单 F、接缝 S3 | R38／R38a | PARTIAL | `design.md:D-4` 和 `leases-and-timers.md:C2-LEASE-03` 已按 R38a 写入首次登记、事务标记和单语句筛选。但同一 SQL 内，筛选通过后到按 PID 发出终止信号前，连接仍可结束原事务并开始处理另一个 Goal。`[reuse-after-check]` 只覆盖终止语句执行前已换事务的情况。 |
| 第二次 4b ① N-1、② 首笔登记后崩溃 | 登记后续做 | PARTIAL | `C2-KILL-02c [after-g1]/[after-k1-terminal-live]` 和 `C2-LEASE-05a [kill-pending-terminal]` 已规定如何发现请求、恢复阶段及补做终态目标的停止。K1、G1 仍未持久化续做必需的原始 `request_id`。见下文 N-2。 |
| 任务单 B、两次 4b 两报 | R46 | PARTIAL | `C2-IDEM-01a [progress-tree]` 已落实同键同树去重。`C2-PORT-05a [progress-key]` 和 R46 仍要求 `worker.progress` 随 `completeCommand` 同批写入成功，`C1-CON-07` 仍限定经 `appendCommandEvents` 写入。W11 未落实。 |

### 新 Critical

- **N-1｜全局 kill 会漏掉 G2 与 G3 之间创建的 Goal。** `C2-KILL-02` 在 G2 提交成员集并释放准入锁，G3 才提交全员置位。如果 G3 正在等待某个成员的行锁，新 Goal 可以在这段时间提交。按 `[register-first]`，它仍可 `beginSpawn`，也不会进入 G4 的停止队列。R37、`C1-CON-08`、`C7-KILL-02` 和 `C4-KILL-04a [1]` 均要求成员登记和全员置位在同一事务完成。
- **N-2｜首笔登记后崩溃会丢失停止请求的审计关联。** `C2-KILL-01/02` 的 K1、G1 和 `proposal.md:66` 列出的登记数据没有 `request_id`。进程在首笔提交后退出且客户端未重发时，`resumeKill(kill_id)` 只能读取该登记。`kill_id` 由租户和幂等键推导，无法恢复原始 `request_id`。K2、G2 或 G4 因此缺少写入真实审计关联所需的值，无法同时满足自动续做、`C1-CON-05` 的 `operator.kill` 契约和 `C7-AUD-01a` 的请求关联要求。
- **N-3｜恢复一秒事务年龄门槛后，全局接管场景的一秒停止期限不可达。** `C2-KILL-02a [member-takeover]` 要求一秒内完成置位和 G4。该场景允许成员推进刚开启事务便取得行锁并停住。按本版 `C2-LEASE-03`，该事务须超过一秒才可终止，之后 G3 还要取得行锁并提交，G4 才能入队停止命令。`C4-KILL-03` 的两秒例外从 `operator.kill` 提交后计时，覆盖的是另一段路径。

## 来源：`changes/c2-event-store/reports/spec-auditor2-codex-c2-r4b-20261128-002910.md`

BLOCK：全局 kill 仍可能漏掉生效前已创建的 Goal，接管仍无法保证只终止核验过的事务，崩溃续做也缺少重建原始审计记录所需的数据。

### 未闭合（PARTIAL/OPEN）

| 来源 | 编号 | 结论 | 依据 |
|---|---|---|---|
| 第 4 轮①②、②前次复核 | C-3 | PARTIAL | `C2-CMD-04c` 保留第四次领取耗尽后的隔舱断言，但以放弃领取模拟宿主死亡，停止由测试代行。`C4-DSP-05a/3`、`C6-TR-03a/c` 仍未在**第四次领取**组合验收真实杀宿主、启动器退出、Worker 零次放行及确认后释放名额。W10 仍待落实。 |
| 第 4 轮① C4-1、②新增 2、修订任务单 | R37 | PARTIAL | `C2-KILL-02a/all-members` 保留全部成员置位。`C2-KILL-02` 将成员固定和生效拆为 G2、G3，`register-first` 允许 G2 提交后、G3 生效前创建的 Goal 继续启动。R37 和 `C7-KILL-02` 仍要求在同一事务确定成员并置位。W14 未裁决。 |
| 第 4 轮②新增 1、修订任务单、H-18 | R38／R38a／S3 | PARTIAL | `design.md:D-4`、`C2-LEASE-03a/kill-takeover、final-fence` 已采用先提交授权、再等待行锁，并按 R38a 使用单语句条件终止。首次接管的循环前置条件已消除。单语句仍无法保证发信号时后端正在执行被核验的事务，见下行。 |
| ②前两次复核 | 接管误终止无关后端 | PARTIAL | `C2-LEASE-03a/reuse-after-check` 把连接复用安排在终止语句执行**之前**。实际缺口在同一语句内部：读取 `pg_stat_activity` 并通过条件之后、调用 `pg_terminate_backend(pid)` 之前，目标事务仍可提交，连接可开始推进另一个 Goal。`xact_start` 与 `application_name` 只是筛选条件，发信号时只传 PID。 |
| ②上次复核 | 登记后崩溃丢失 kill | PARTIAL | `C2-KILL-02c/after-g1、after-k1-terminal-live` 已让续做按阶段恢复，未完成的同键重放也会继续执行。原先的空操作和终态目标漏扫已修复，但按当前落库字段，续做仍取不到原请求的审计上下文，见下文。 |
| 修订任务单、②前两次复核 | R46 | PARTIAL | `C2-IDEM-01a/progress-tree` 和 `C2-PORT-05a/progress-key` 对齐同键同树的去重规则。C2 `design.md:D-11` 仍允许随 `completeCommand` 同批写入，现行 `C1-CON-07` 仍只允许 `appendCommandEvents`。W11 未落实。 |

### 新 Critical

- **新成员边界允许 Goal 漏过已经生效的全局 kill。** `C2-KILL-02` 在 G2 提交时释放准入锁并固定成员，到 G3 提交才生效。若 Goal B 在两步之间创建，`register-first` 按当前规则允许它启动，G4 不会给它入队停止命令。此时 B 在生效前已经存在，按 R37 和 `C7-KILL-02` 应纳入。需裁决唯一的成员边界，并验收 G2 已提交、G3 被旧事务挡住时创建 B 的交错。
- **新续做流程无法从已登记的状态恢复原始审计关联。** `C2-KILL-01/02` 的 K1、G1 未持久化原始 `request_id` 或后续写审计所需的上下文，`resumeKill` 只接收 `kill_id`。调用方在 K1 或 G1 后死亡且客户端不重试时，K2、G2、G4 仍要写带 `request_id` 的事件或审计行。`C1-CON-05` 要求 `operator.kill.request_id`，`C7-AUD-01` 要求审计行关联原请求。跳过写入会阻断停止事务，另造 ID 会丢失审计关联。应在首次提交保存续做所需字段，并在 `after-g1`、`after-k1-terminal-live` 断言恢复后的值与原请求一致。
