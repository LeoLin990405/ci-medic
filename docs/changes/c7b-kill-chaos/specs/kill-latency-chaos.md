# C7 specs: kill latency and spawn races, end to end（C7b）

本文件属于 change **c7b-kill-chaos**（原 C7 目录里的 C7b，按登记表 Q-C7-06 的裁决拆成独立目录，单独计算哈希、单独审计，不再用缺陷标记分阶段）。需求编号沿用 `C7-KILL-04`、`C7-KILL-05`；场景名除 05b 外不变，05d 为新增（见 c7-control-audit 的 planner-response-r4b）。

测试放在 `tests/chaos/kill/`，生产装配：真实 Scheduler、Dispatcher、C6 mock Worker（模式 `patch`、`hang_ignore_term`）与 worktree 沙箱、scripted 运行时，Postgres。

**计时口径（PRD M5、amendments-register R17）**：每个 Goal 的起点 `t0` = 该 Goal 的 kill 事务提交时刻，由 C2 测试钩子 `afterKillMemberCommit(goal_id)`（R-C7r4-05）在提交返回后用数据库 `clock_timestamp()` 记录——单目标和全局 kill 的每个成员都用它，不用 HTTP 202、也不用整个请求返回的时刻；终点 `t1` = C6 进程生命周期记录器记录的、该 Goal 最后一个 Worker 进程组的退出时刻（换算到数据库时钟，测试开始时测一次偏差）。**记录口径**（接缝 S5）：本文的「exec 次数」= 该 Task 在记录器里 C6-TR-12 所定义的、表示组长**已实际 exec** 的那种记录的条数（C6 若把「已通知 exec」与「已实际 exec」分成两种记录，按后者计）；「放行记录」= C6-TR-12 定义的任何一种表示组 B 已被放行的记录（已通知或已实际 exec）。本 change 不定义 kind 名，以 C6 为准。**清理确认的两种方式**：(i) 该 Task 在记录器里有放行记录，则必须有 `source: supervisor` 的 `exit`（组 B 已空）——此时样本为 `t1 − t0`；(ii) 该 Task 在记录器里**没有任何放行记录**（从未放行，或放行前被停止通道结束），且事件流有 `worker.exited{reason: cancelled}`——此时进程数为 0，按 PRD M5 计样本为 **0**。两者都不满足（有放行记录而无确认的 `exit`、或没有放行记录也没有 `cancelled`、或 kill 报告退出码 11）的那一次算失败。全局 kill 另有 `T0` = 成员集登记事务的提交时刻、`T1` = 所有成员的最后一个 Worker 退出时刻。p95 用最近秩法：样本升序排列后取第 ⌈0.95 n⌉ 个（n = 20 时为第 19 个）。

### Requirement: C7-KILL-04 kill latency within the M5 budget
The system SHALL make every Worker process group of a killed Goal disappear with `t1 − t0` at p95 ≤ 3.0 s and every single run ≤ 3.5 s over ≥ 20 runs mixing cooperative Workers and Workers that ignore SIGTERM (`hang_ignore_term`), and SHALL complete a global kill with `T1 − T0` ≤ 5 s when at most 5 Goals are active; the 2 s kill grace of the PRD takes precedence over the 5 s of design §9.4.

#### Scenario: C7-KILL-04a PRD-S9 operator kill stops everything within 3 s
- GIVEN 20 次独立运行：10 次 mock Worker 收到 SIGTERM 立即退出，10 次为 `hang_ignore_term`；每次在 `worker.started` 之后随机 0–2 s 用 `npm run cli -- kill <goal_id>` 发 kill
- WHEN 每次运行到 kill 报告结束
- THEN 20 个 `t1 − t0` 的 p95 ≤ 3.0 s，最大值 ≤ 3.5 s；`hang_ignore_term` 那组每次 `worker.exited.signal` 为 `SIGKILL`；每次 Goal 为 `stopped(kill_switch)`、kill 报告退出码 0；测试输出 20 个数值

#### Scenario: C7-KILL-04b global kill within 5 s of registration
- GIVEN 5 个进行中的 Goal 各有一个运行中的 mock Worker（2 个合作、3 个 `hang_ignore_term`），`CIMEDIC_MAX_WORKERS=5`；重复 5 次
- WHEN `npm run cli -- kill --all`
- THEN 每次 `T1 − T0` ≤ 5 s；每个成员 Goal 各自的 `t1 − t0` ≤ 3.5 s（`t0` 是该成员自己的提交时刻）；测试输出 `T0`、5 个 `t0`、5 个 `t1` 和 `T1`
- AND 另有两个 Goal 与登记竞争准入锁（R37）：在登记事务提交之前提交的那个是成员、其 Worker 被停；在准入锁上等待、登记之后才提交的那个不是成员，照常 spawn 并运行；所有成员（含其中已终态的）都有 `kill_requested = true`，终态成员的终态字段不变

#### Scenario: C7-KILL-04c start point is the commit, not the response
- GIVEN 测试钩子让 HTTP 层在 kill 事务提交后延迟 2 s 才发出 202；mock Worker 为 `hang_ignore_term`；重复 5 次
- WHEN 发 kill
- THEN 每次 `t0` 比收到 202 早约 2 s；`t1 − t0` ≤ 3.5 s；`operator.kill.ts` ≤ `t0`（事件时间在事务内写入，不晚于提交）

### Requirement: C7-KILL-05 kill around the spawn
The system SHALL ensure end to end, consistent with C4-DSP-06, C6-TR-02 and amendments-register R47, that a kill committed before `beginSpawn`, or after the spawn intent but before the executor's last re-check under the Goal row lock, never lets the Worker execute (`worker.exited{reason:"cancelled"}`, kill report `never_started`); that a kill committed after that last re-check passed but before the release signal — which cannot be prevented in principle — ends in one of the two outcomes C4-DSP-06a row 10 allows: the stop path ends the launcher before release (0 exec, `worker.exited{reason:"cancelled"}`, report `never_started`), or the Worker executes exactly once and is stopped within the M5 budget (`worker.exited{reason:"killed"}`, report `gone (killed)`); and that a kill arriving while a non-kill stop is waiting shortens the remaining grace to at most 2 s.

#### Scenario: C7-KILL-05a PRD-S9b kill before the spawn intent never starts a worker
- GIVEN 20 次运行；C4 暂停钩子 `disp.before_begin_spawn` 让 Dispatcher 在领取核对之后、`beginSpawn` 之前停住
- WHEN 暂停期间发 kill、确认 kill 事务已提交，然后放行
- THEN 每次：进程生命周期记录器中该 Task 没有放行记录（exec 0 次）；有 `worker.exited{reason: cancelled}`，没有 `worker.started`；按计时总则的方式 (ii) 确认、样本记 0；kill 报告该行 `never_started`、退出码 0

#### Scenario: C7-KILL-05b PRD-S9b kill after the spawn intent but before the last re-check never executes the worker
- GIVEN 20 次运行；C4 暂停钩子 `disp.after_begin_spawn` 让 Dispatcher 在意图落盘之后、放行前的最后一次复查之前停住
- WHEN 暂停期间发 kill、确认 kill 事务已提交，然后放行
- THEN 每次：Worker exec 次数为 0；`worker.exited{reason: cancelled}`；从 `t0` 起 3.5 s 内启动器进程组不存在（记录器）；kill 报告该行 `never_started`、退出码 0

#### Scenario: C7-KILL-05d PRD-S9b kill between the last re-check and release is stopped within M5
- GIVEN 20 次运行；C4 暂停钩子 `disp.between_recheck_and_release` 让 Dispatcher 在最后一次复查通过之后、发出放行信号之前停住（R47 的 (b) 时序）
- WHEN 暂停期间发 kill、确认 kill 事务已提交，然后放行
- THEN 每次的结果恰为下列两种之一，测试按记录器分类并分别计数：(1) 停止通道先结束启动器：Worker exec 0 次、`worker.exited{reason: cancelled}`、kill 报告 `never_started`、样本记 0；(2) 已放行：Worker exec 恰为 1 次、放行后立即的 `assertLive()` 看到 kill、按 2 s 宽限停止、`worker.exited{reason: killed}` 恰好一条、kill 报告 `gone (killed)`、样本为 `t1 − t0`；不存在第三种结果（例如 exec 2 次，或 exec 1 次而 `cancelled`）；20 个样本的 p95 ≤ 3.0 s、最大值 ≤ 3.5 s；两种情况下终态后该 Task 的组 B 都已确认为空、互斥探针无重叠；kill 报告退出码 0

#### Scenario: C7-KILL-05c kill escalates a waiting timeout stop
- GIVEN 一个 `hang_ignore_term` 的 mock Worker 已被 `stop_worker:<t>{reason: timeout, grace_ms: 5000}` 发过 SIGTERM；1 s 后发 kill；重复 5 次
- WHEN 等待进程消失
- THEN 每次 `t1 − t0` ≤ 2.7 s（不是约 4 s）；`worker.exited.signal: SIGKILL`

> 容器口径（`docker stop -t 2` / `docker kill`）随 c6b 交付补测；在此之前 M5 只对进程组成立，按 amendments-register R15 如实报告为缺项。
