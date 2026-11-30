# C4 specs: graceful shutdown, test hooks, chaos and kill latency

chaos 测试放在 `tests/chaos/`（gate 的 `test:chaos`；本 change 把 `"chaos"` 加进 `gate/required-suites.json`）。每个用例把 Scheduler 和 Dispatcher 作为**两个子进程**启动，存储用 Postgres，沙箱用 worktree（容器同类用例归 c6b）。fake Worker 经 C6 启动器约定启动（C4-DSP 开头的两段式启动：启动器在组 A，Worker 在新组 B，R45），启动器持互斥探针 `<CIMEDIC_DATA_DIR>/probe/<task_id>.lock`（拿不到写 `<CIMEDIC_DATA_DIR>/probe/OVERLAP-<task_id>-<pid>` 并以 99 退出）；fake 按参数决定运行时长、是否忽略 SIGTERM、退出码（N-C4-12）。**判定**：「同时存活 ≤ 1」以互斥探针为准（R18）；C6 进程生命周期记录器（每个进程组的启动、每个信号、退出，单调时钟）与 pid 文件采样只作辅助证据；「进程消失」= 记录器记有退出时刻且探针可被测试获取。

**时间缩放**：`CIMEDIC_TEST_TIME_SCALE=0.01` 只用于 C4-CHAOS-01、C4-DSP-05a、C4-DSP-06a 行 6～8、C4-DSP-08a 行 3～5、C4-SHUT-01a 行 1（缩小执行硬截止与命令租约，不缩小停止宽限和 Goal 租约）；C4-KILL-01..04 与 C4-DSP-07a 按生产时序运行。

**M5 计时**（R17）：起点取 `operator.kill.ts`（数据库时钟）。为了与记录器的单调时钟相减，测试进程在调用 `requestKill` 前后各取一次本机单调时钟 m0、m1，并在同一连接上读一次数据库时间：样本起点记为 m0（不晚于提交时刻，所以测得的时长偏保守），同时记录 `m1 − m0`（提交往返）并在报告里给出其分布；终点是记录器（同一台机器、同一单调时钟）记录的该 Goal 最后一个进程组退出时刻。**零进程样本**（kill 时尚无任何进程、之后也没有进程启动）计时为 0，但必须证明「之后没有进程启动」（记录器中该 Task 无启动记录）；有启动器但未放行 Worker 的样本，终点取启动器进程组的退出时刻。清理没能确认的样本算失败。

### Requirement: C4-SHUT-01 graceful shutdown
The system SHALL, on the first SIGINT or SIGTERM, stop claiming leases and commands, abort in-flight turns with reason `shutdown` without writing events, wait at most 5 s for in-flight transactions, release its Goal leases, leave running commands claimed, and exit with code 0 within 10 s; on a second signal it SHALL exit immediately with code 130.

#### Scenario: C4-SHUT-01a shutdown hands work over and a second signal is immediate
- GIVEN 下表的条件
- WHEN 执行动作
- THEN 结果如表

Examples:

| 行 | 条件 | 动作 | 结果 |
|---|---|---|---|
| 1 | 宿主 h1 推进两个 Goal：G1 在一轮挂起的推理中；G2 在 `working`，fake Worker 运行 20 s | 向 h1 发 SIGTERM，随后启动 h2 | h1 10 s 内退出码 0；G1 没有 `agent.turn.failed`，h2 立即拿到 G1 租约并重跑；G2 的 Worker 在 h1 退出后 1 s 内被常驻的启动器结束；领取过期后 h2 的 `recover` 提交 `worker.exited{crashed}`；探针无重叠 |
| 2 | 宿主停在暂停点 `shutdown.waiting_tx` | 再发 SIGINT | 500 ms 内退出码 130 |

### Requirement: C4-FAULT-01 test-only fault and pause hooks
The system SHALL provide, through `FaultsFactory` (`none` in production, `env` only under `NODE_ENV=test`), `hit(point)` that SIGKILLs its own process on the n-th pass when `CIMEDIC_TEST_FAULT=<point>[:<n>]` after logging `fault.hit <point>`, and `pause(point)` that blocks until `<CIMEDIC_TEST_PAUSE_DIR>/<point>.release` exists (at most 60 s, then continues with warn `pause.timeout`); the kill points SHALL be exactly `sched.before_tx_commit sched.after_tx_commit turn.after_started turn.mid_tools turn.before_decision_commit disp.after_claim disp.after_begin_spawn disp.after_os_spawn disp.after_spawn disp.before_complete` (PRD M8) and the pause points exactly `turn.after_context_build turn.inprocess_poll disp.after_claim disp.before_begin_spawn disp.after_begin_spawn disp.after_os_spawn disp.between_recheck_and_release disp.after_spawn shutdown.waiting_tx` (`disp.after_os_spawn` both kills and pauses, so that a live executor holding the parent pipe can be held while the stop lane ends group A; C6-REV-07c [a] uses the same pause point) (R-C7-06: both `disp.*_begin_spawn` points pause as well as kill); their meaning is fixed by R45a ④: `disp.after_begin_spawn` = intent persisted, launcher not started; `disp.after_os_spawn` = launcher started, `launcher.json` written, not released; `disp.between_recheck_and_release` = re-check passed, release not sent.

#### Scenario: C4-FAULT-01a every hook exists and behaves
- GIVEN 下表的设置
- WHEN 跑一次 small→fixed 剧本
- THEN 结果如表

Examples:

| 行 | 设置 | 结果 |
|---|---|---|
| 1 | 对 10 个 kill 点各跑一次（`NODE_ENV=test`、`CIMEDIC_TEST_FAULT=<point>`） | 每次对应进程以 SIGKILL 结束，日志最后一行 `fault.hit <point>` |
| 2 | 对 9 个暂停点各跑一次，等 `.waiting` 出现后创建 `.release` | 每次都停住，放行后 1 s 内继续 |
| 3 | 暂停点不放行 | 60 s 后自动继续，warn `pause.timeout <point>` |

### Requirement: C4-CHAOS-01 crash at any kill point recovers to the documented outcome
The system SHALL, for each kill point, after the killed process is restarted, bring a small→fixed Goal to the outcome below with a hash chain that verifies, no idem_key twice, no command left `pending` or `running`, and no overlap marker.

#### Scenario: C4-CHAOS-01a PRD-S1 single logic bug fixed survives every kill point
- GIVEN small→fixed 剧本（`recover` 阶段剧本给出 `retry`）；下表的 kill 点
- WHEN 在该点杀掉对应进程、2 s 后重启，运行到终态
- THEN 终态与表一致；`verifyChain` ok；idem_key 两两不同；outbox 无残留；`<CIMEDIC_DATA_DIR>/probe/OVERLAP-*` 不存在

Examples:

| 行 | kill 点（被杀进程） | 期望终态 |
|---|---|---|
| 1 | `sched.before_tx_commit`（Scheduler） | `finished(fixed)` |
| 2 | `sched.after_tx_commit`（Scheduler） | `finished(fixed)` |
| 3 | `turn.after_started`（Scheduler） | `finished(fixed)`；同阶段多一个 `agent.turn.started` |
| 4 | `turn.mid_tools`（Scheduler） | 同上 |
| 5 | `turn.before_decision_commit`（Scheduler） | 同上 |
| 6 | `disp.after_claim`（Dispatcher） | `finished(fixed)`（无意图，正常执行） |
| 7 | `disp.after_begin_spawn`（Dispatcher；意图已落盘、启动器未起） | 第一次记 `crashed` → `retry` → `finished(fixed)`；`worker_runs = 1` |
| 8 | `disp.after_os_spawn`（Dispatcher；启动器已起、只有 `launcher.json`、未放行） | 同行 7（Worker 从未启动；恢复者按 R45a ③ 等启动器退出并确认后才提交 `crashed`） |
| 9 | `disp.after_spawn`（Dispatcher） | 第一次 `crashed` → `retry` → `finished(fixed)`；`worker_runs = 2` |
| 10 | `disp.before_complete`（Dispatcher） | 同行 9 |

### Requirement: C4-CHAOS-02 never two live workers for one task
The system SHALL keep at most one live Worker process per Task throughout every C4-CHAOS-01 run, every C4-DSP-05 and C4-DSP-06 case and every C4-SHUT-01 hand-over.

#### Scenario: C4-CHAOS-02a mutual-exclusion probe stays silent
- GIVEN 上述全部用例
- WHEN 用例结束后检查 `<CIMEDIC_DATA_DIR>/probe/OVERLAP-*`，并汇总进程生命周期记录器的区间
- THEN 没有任何重叠标记；记录器中同一 Task 的 Worker 进程组区间两两不相交；结束时所有 Task 都没有存活进程。报告注明：探针由启动器在放行前加锁并在 Worker 全程持有，记录器区间是辅助证据

### Requirement: C4-CHAOS-03 duplicate delivery is harmless
The system SHALL produce no additional side effect when the same input is delivered twice through the formal entry points: a repeated doorbell, a repeated `completeCommand` with the same token, a repeated `appendCommandEvents` of the same draft (same idem_key), and several Scheduler instances racing for the same Goal.

#### Scenario: C4-CHAOS-03a duplicates and races change nothing
- GIVEN 下表的重复投递
- WHEN 运行到终态
- THEN 结果如表；终态 `finished(fixed)`

Examples:

| 行 | 重复投递 | 结果 |
|---|---|---|
| 1 | Worker 结束时，测试执行器用同一 token 把同一组结果 drafts 再 `appendCommandEvents` 一次、再 `completeCommand` 一次，并连发 50 次门铃 | 每种结果事件只有一条；spawn 计数 1 |
| 2 | 三个 Scheduler 进程同时运行，共享一个 Goal | 只有一个 `goal.finished`；没有重复事件；被拒的提交只表现为 `lease.lost` |

### Requirement: C4-KILL-01 stop commands claimed within 300 ms even when saturated
The system SHALL have every `stop_worker:<task_id>:kill` enqueued by a kill request (R4) claimed within 300 ms at p95 of the kill committing, also when every normal-lane slot is busy and when the Goal's lease is held by a stalled host.

#### Scenario: C4-KILL-01a stop claimed fast with a saturated normal lane and a stalled lease holder
- GIVEN `CIMEDIC_MAX_WORKERS=2`；普通执行槽（4 个）被 2 个运行 600 s 的 `start_worker` 和 2 个运行 300 s 的 `run_review` 占满；被 kill 的 Goal 的租约由另一个已被 SIGSTOP 的 Scheduler 进程持有
- WHEN `requestKill` 该 Goal，取 20 个有效样本（每次新建一组）
- THEN 从 `operator.kill.ts` 到 `stop_worker:<t>:kill` 的 `claimed_at`（同为数据库时钟）的 p95 ≤ 300 ms

### Requirement: C4-KILL-02 workers of a killed goal vanish within the M5 budget
The system SHALL, together with the C6 stop procedure, make every Worker process group of a killed Goal disappear within 3 s at p95 and within 3.5 s in every valid run, timed as stated at the top of this file, over at least 20 valid runs per variant below and over all valid runs combined; a run whose cleanup cannot be confirmed counts as a failure.

#### Scenario: C4-KILL-02a PRD-S9 and PRD-S9b kill stops everything within 3 s
- GIVEN 下表的四个变体，各 ≥ 20 个有效样本
- WHEN 每个样本调用 `requestKill(g)`，按本文件开头的口径计时
- THEN 每个变体以及全部有效样本合计的 p95 ≤ 3 s、每次 ≤ 3.5 s；每个 Goal 终态 `stopped(kill_switch)`；结果如表

Examples:

| 行 | 变体 | 额外断言 |
|---|---|---|
| 1 | 合作型 Worker 运行中（PRD-S9） | `worker.exited{killed}` 恰好一条；`side_effects` 中该 Task 为 `terminating` |
| 2 | 忽略 SIGTERM 的 Worker 运行中（PRD-S9） | 记录器显示 SIGTERM 后 2 s 发 SIGKILL |
| 3 | 停在 `disp.before_begin_spawn` 时 kill，确认提交后放行（PRD-S9b） | 零进程样本：记录器中该 Task 无启动记录；`worker.exited{cancelled}`；`side_effects` 中该 Task 为 `unknown` |
| 4 | 停在 `disp.after_begin_spawn` 时 kill，确认提交后放行（PRD-S9b） | Worker 启动次数 0；启动器进程组在时限内消失；`worker.exited{cancelled}`；`side_effects` 中该 Task 为 `unknown` |

### Requirement: C4-KILL-03 kill becomes a stopped goal within one second
The system SHALL append `goal.stopped(kill_switch)` within 1 s of `operator.kill.ts` while any Scheduler is running, even when the runtime ignores abort, every normal Scheduler slot is busy, the `goal_events` doorbell is lost, or the Goal's lease is held by a stalled host that is not holding the Goal row lock; and within **2 s** when a stalled host holds the Goal row lock in an open transaction, with the budget: kill-slot poll ≤ 200 ms + `lock_timeout` 500 ms + C2's age threshold for terminating the holder's backend (the transaction must be older than 1 s, so at most 1 s after it began) + takeover, re-lock, step and commit ≤ 300 ms — the Workers' M5 bound being unaffected because the kill's stop commands were already enqueued by `requestKill` (or by C2's takeover path for a first kill) and the stop lane does not wait for the Goal row lock before signalling; in the last case the kill slot SHALL call C2 `takeOverForKill(goal_id, kill_id, taker)` after a 500 ms `lock_timeout` (R38), which raises the epoch and ends the stalled holder's open transaction, and then process the kill; the stop-time `side_effects` SHALL list every Task with `final_state` `unknown` (no handle yet) or `terminating` (running); the post-cleanup list is C7's responsibility.

#### Scenario: C4-KILL-03a stopped within one second under adverse conditions
- GIVEN 下表的条件；`CIMEDIC_SCHEDULER_CONCURRENCY` 个其他 Goal 占满普通推进槽；`goal_events` 门铃关闭；每行 20 个有效样本
- WHEN `requestKill(g)`
- THEN `goal.stopped(kill_switch).ts − operator.kill.ts` 不超过表中的时限（行 1～3 为 1 s，行 4 为 2 s）；结果如表

Examples:

| 行 | 被 kill 的 Goal | 额外断言 |
|---|---|---|
| 1 | 在一轮推理中，`FakeAgentRuntime` 忽略 abort | 迟到的决定被丢弃（`turn.result_dropped{reason: terminal}`） |
| 2 | 在 `working`，fake Worker 运行中 | `side_effects` 中该 Task 为 `terminating` |
| 3 | 租约由一个已被 SIGSTOP 的 Scheduler 进程持有，且它停在 `withGoalTx` 里、持有 Goal 行锁已超过 1 s；这是该 Goal 的**首次** kill | `requestKill` 先登记 kill、再按 C2 的接管路径终止旧后端并完成置位；kill 槽经 `listKillPending()` 看到该 Goal，等锁 500 ms 后调用 `takeOverForKill` 接手并处理 kill；`goal.stopped(kill_switch).ts − operator.kill.ts ≤ 1 s`；旧进程的写入全部回滚，SIGCONT 之后它的调用都得到 `LeaseLost` |
| 4 | [stall-after-kill]：`operator.kill` 提交后 50 ms，一个旧 Scheduler 进程开启 `withGoalTx` 锁住 Goal 行后被 SIGSTOP；Goal 有一个运行中的 fake Worker | kill 槽等锁 500 ms、等旧事务满 1 s 后经 `takeOverForKill` 终止它并接手；`goal.stopped(kill_switch).ts − operator.kill.ts ≤ 2 s`；Worker 进程组在 M5 时限（3 s）内消失，不受该行锁影响 |

### Requirement: C4-KILL-04 global kill completes without the client retrying
The system SHALL call C2 `listIncompleteKills()` at start-up and at least every 500 ms and `resumeKill(kill_id)` for every registration older than 1 s (R28), so that every member of a registered global kill gets its `operator.kill` and kill stop commands even if the requesting process died after registration; and the Workers of all members SHALL disappear within 5 s of the registration commit when at most 5 Goals are active (PRD M5 global).

#### Scenario: C4-KILL-04a interrupted global kill is resumed by the scheduler
- GIVEN 下表的全局 kill 情形；客户端不重试
- WHEN Scheduler 运行
- THEN 结果如表；每个成员都 `stopped(kill_switch)`；从成员集登记提交到最后一个 Worker 进程组退出 ≤ 5 s；成员被置位后没有新的 `start_worker` 入队、没有新的 `agent.turn.started`

Examples:

| 行 | 情形 | 结果 |
|---|---|---|
| 1 | 3 个处于 `working` 的 Goal；测试钩子让 C2 的全局 kill 在登记成员集（同事务置全部成员 `kill_requested`）并处理完第 1 个成员后令调用方进程 SIGKILL | 其余 2 个成员在登记后 1.5 s 内各有恰好一个 `operator.kill{kill_id}` 和各自的 `stop_worker:<t>:kill` |
| 2 | [between-steps]：C2 两阶段登记的第一步（`kill_requests` 行）与第二步（取准入锁、选成员、置位）之间，测试创建 Goal G4 并让它开始推进、持有 Goal 行锁后停住 | G4 按 R37 的准入锁边界是成员；它的接管按成员集授权（C2，X4b3-2）；G4 也 `stopped(kill_switch)`，其 Worker（若有）在时限内消失 |
| 3 | [register-first]：第二步已取得准入锁后才发起 `createGoal(G5)`（在准入锁上等待） | G5 不是成员，不被置位，照常运行到终态 |
