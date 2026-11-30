# C4 specs: Scheduler

**测试装配**（全部场景通用，除非另有说明）：验收与 chaos 一律用 **Postgres**（`GATE_DATABASE_URL`）；SQLite 属于 `c2b-sqlite`（R15），c2b 合并时在 SQLite 上重跑标 `[backend-neutral]` 的场景。AgentRuntime 用 `FakeAgentRuntime`（经 C5 的 `AgentRuntimeFactory` 以 `fake` kind 注入，只在 `NODE_ENV=test`），按剧本返回 `TurnResult`，可设延迟、挂起、忽略 abort。执行器用 `FakeExecutors`。**测试只经正式入口构造事件**：`createGoal`、`requestKill`、测试执行器持有领取时的 `appendCommandEvents` 与 `completeCommand`（`appendInputEvents` 已删除，登记表 A1）。时间值用 `limits_snapshot` 的测试值；`CIMEDIC_TEST_TIME_SCALE` 只用于 tasks.md 列出的恢复类用例，**kill 与延迟类用例一律按生产时序**。「日志事件」指 C1-LOG 格式的 JSON 行，`detail.db_ts` 为写日志时最近读到的数据库时间。

**带 `Examples:` 的场景**：每一行一个测试用例，测试名 `Scenario: <完整场景名> [<行号>]`。

### Requirement: C4-SCH-01 lease ownership and fencing
The system SHALL advance a Goal only while holding a valid lease of 30 s, renew it every 10 s while working on the Goal, make no successful write for that Goal from a holder more than 1 s after its renewal failed or a transaction raised `LeaseLost`, and back off `min(30 s, 1 s × 2^(n−1)) × U(0.5,1.5)` after the n-th consecutive `StoreUnavailable` (n from 1). `[backend-neutral]`

#### Scenario: C4-SCH-01a two hosts never hold the same goal at once
- GIVEN 两个 Scheduler 实例（holder h1、h2）共享同一存储，提交 5 个 Goal，剧本均为 small→fixed
- WHEN 运行到 5 个 Goal 全部终态
- THEN 日志 `lease.acquired`/`lease.lost`/`lease.released`（带 goal_id、holder、epoch、db_ts）显示同一 Goal 的持有区间互不重叠；每条 `advance.committed` 都落在本 holder 的某个持有区间内；5 个 Goal 都是 `finished(fixed)`

#### Scenario: C4-SCH-01b lease cadence, loss and store backoff are observable
- GIVEN 下表的初始条件
- WHEN 运行该行的动作
- THEN 结果如表

Examples:

| 行 | 初始条件 | 动作 | 结果 |
|---|---|---|---|
| 1 | 一轮推理被剧本挂起 35 s | 观察租约行与日志 | 首次 `expires_at − 领取时数据库时间` = 30 s ± 1 s；`lease.renewed` 相邻间隔 10 s ± 1 s；租约始终未过期 |
| 2 | h1 推理挂起中；测试把 h1 的租约改为过期并让 h2 接手 | h1 下一次续约 | 自续约失败起 1 s 后不再有 h1 提交的事件；h1 没有追加 `agent.turn.failed`；h2 出现第二个 `agent.turn.started` |
| 3 | 存储 fake 在 `withGoalTx` 上连续 3 次抛 `StoreUnavailable`，第 4 次恢复 | 推进 | 三次都回滚、游标不动；第 4 次成功；相邻两条 `advance.store_unavailable` 的间隔分别落在 1 s、2 s 的 ±50% 内 |

### Requirement: C4-SCH-02 recovery folds only up to the cursor
The system SHALL build the initial state of an advance as `Goal.rehydrate(events[1..cursor])`, reading events in pages of at most 500 ordered by `goal_seq`, and SHALL step every event after the cursor exactly once, in `goal_seq` order. `[backend-neutral]`

#### Scenario: C4-SCH-02a restart resumes from the cursor exactly once
- GIVEN 下表的事件流
- WHEN 新的 Scheduler 推进该 Goal
- THEN 结果如表

Examples:

| 行 | 事件流 | 结果 |
|---|---|---|
| 1 | 游标停在 `worker.exited(exited)`（阶段 `working`），其后已有一条未消费的 `task.evidence(scope_ok=true)` | 进入 `reviewing`；恰好一条 `run_review`、一个审查 `task.created`；没有 `goal.stopped` |
| 2 | 1 203 个事件（大量 `worker.output`），游标为 1 200 | 存储记录的 `readEvents` 每次 `limit ≤ 500`，序号区间首尾相接；结果与一次性读入相同 |

### Requirement: C4-SCH-03 contiguous batch and cascade per transaction
The system SHALL, before consuming events, record the delivery of **each** event of the batch with C2 `noteDelivery` in a separate fenced transaction and not consume them if that fails (R30), turning the `guard_delivery_max + 1`-th delivery of an event into a dead letter instead of processing it (C4-GRD-02); SHALL, under the Goal row lock, step the events after the cursor in `goal_seq` order as one batch of at most 200; SHALL step the events it appends in the same transaction only when the batch reached the last existing event; SHALL advance the cursor only to the end of the contiguous prefix of stepped events, committing events, commands, timers, projections (`projection_source: normal`) and cursor together; and SHALL drop every `enqueue` effect of a kind other than `stop_worker` while the Goal's `kill_requested` is true, logging `effect.dropped_after_kill` (INV-GOAL-6).

#### Scenario: C4-SCH-03a decision, policy result, task and command commit together
- GIVEN 没有积压；剧本第二轮返回 `dispatch`，Policy 放行；在 `sched.before_tx_commit` 第 1 次经过决定事务时注入崩溃
- WHEN 崩溃后查询存储，然后重启并推进到 `working`
- THEN 崩溃后 `agent.decision`、`policy.allowed`、`task.created`、`outbox.enqueued` 与 `start_worker` 行都不存在；重启后四个事件各恰好一个、`goal_seq` 连续、outbox 恰好一行、游标等于 `outbox.enqueued` 的 seq

#### Scenario: C4-SCH-03b backlog is processed in sequence order
- GIVEN 下表的积压
- WHEN 推进
- THEN 结果如表；每次提交后 `projection = fold(到游标)`

Examples:

| 行 | 积压 | 结果 |
|---|---|---|
| 1 | c+1 = `task.evidence(scope_ok=true)`（会级联出审查任务与 `run_review`），c+2 = `operator.kill` | 第一个事务按序 step c+1、c+2；审查 `task.created` 的 seq > c+2；`run_review` 没有入队（`effect.dropped_after_kill`）；终态 `stopped(kill_switch)` |
| 2 | 300 个事件（超过批上限），第 1 个会产生级联 | 第一个事务后游标 = c + 200；级联事件序号 > c + 300 且未被 step；最终每个事件恰好 step 一次（计数 deps） |
| 3 | 存储 fake 在 `enqueueCommand(start_worker)` 时抛 `KillRequested`（模拟锁外读到过期的旗标） | 回滚；重来时锁下读到 `kill_requested = true`，`start_worker` 被丢弃并记 `effect.dropped_after_kill`；outbox 没有该 Goal 的 `start_worker` |

#### Scenario: C4-SCH-03c emergency stop cleans up from durable facts
- GIVEN Goal 在 `working`，fake Worker 存活，`worker:<t>` 与 `goal:wallclock` 定时器 active；下表的触发条件
- WHEN 推进
- THEN 失败的事务回滚；应急事务（C2 `withEmergencyTx`，R42；C4 读命令表与事件流得到 `facts`：`open_worker_tasks` 为「启动命令已入队、没有 `worker.exited`」的任务，含启动命令已 dead 的，每项带 `has_spawn_intent`，`active_timer_keys` 取自定时器表（C3 V-8）；调用 C3 `emergencyStop(facts, …)`，R29）追加 `goal.stopped{reason: internal_error}`（summary 如表）、为每个「已入队 `start_worker`、无 `worker.exited`」的 Task 入队 `stop_worker:<t>`；Goal 行 `projection_source = emergency`；**不**在应急事务里取消定时器（`withEmergencyTx` 的白名单不含它，C2-GUARD-01），活动定时器之后也不会触发：终态 Goal 不再被选中推进，C4-TMR-01 对终态 Goal 只取消不触发；fake Worker 在 5 s 宽限 + 1 s 内消失；`goal.stopped.side_effects` 含该 Task 的工作区

Examples:

| 行 | 触发条件 | summary 开头 |
|---|---|---|
| 1 | 测试装配让下一个事件的级联不收敛 | `cascade limit` |
| 2 | 存储 fake 在追加某个 effect 时抛 `IdempotencyConflict{idem_key: k}` | `idempotency conflict`（含 k） |
| 3 | 同行 1，但 `worker.started` 仍在未消费的积压里 | `cascade limit`；仍为该 Task 入队 `stop_worker`（`facts` 来自命令表与 `task.created`） |

### Requirement: C4-SCH-04 projections equal the fold at the cursor
The system SHALL keep, after every normal commit, the Goal row fields `state size outcome stop_reason spent needs_turn` and the Task rows equal to `projection(fold(events[1..cursor]))` with `projection_source: normal`; after an emergency stop the projection SHALL carry `projection_source: emergency` (C4 design D-9). `[backend-neutral]`

#### Scenario: C4-SCH-04a projection matches fold after each commit
- GIVEN 剧本 small→fixed，外加测试执行器在运行中用同一 token 重复调用两次 `completeCommand`、并以相同 idem_key 重复 `appendCommandEvents` 一次
- WHEN 每次 `advance.committed` 之后读取 Goal 行、Task 行、游标与全部事件
- THEN 每一次投影都等于 `projection(fold(到游标))`（逐字段比较），且 `projection_source = normal`

### Requirement: C4-SCH-05 wake-up, polling, heartbeat and the kill slot
The system SHALL begin advancing a Goal within 100 ms (p95) of a `goal_events` doorbell for it; SHALL poll for advanceable Goals at least once per second; SHALL write a host heartbeat (C2) at least every 10 s even when idle, which defines `/readyz` `scheduler` (R-C7-06: a host renewed a lease or wrote a heartbeat within 30 s); and SHALL keep one Scheduler slot reserved for Goals whose `kill_requested` is true, polling for them at least every 200 ms with C2 `listKillPending()` — which, unlike `listGoalsToAdvance`, also returns Goals whose lease another holder holds; when the kill slot cannot lock the Goal row within 500 ms (`lock_timeout`) or the lease is held by another holder, it SHALL call C2 `takeOverForKill(goal_id, kill_id, taker)` (R38) and then process the kill as any holder would.

#### Scenario: C4-SCH-05a doorbell latency, polling and heartbeat
- GIVEN 下表的条件
- WHEN 运行该行
- THEN 结果如表

Examples:

| 行 | 条件 | 动作 | 结果 |
|---|---|---|---|
| 1 | Scheduler 空闲 | 测试执行器持有某 Goal 的领取，用 `appendCommandEvents` 追加一条 `worker.output`，重复 20 次 | 事件 `ts` 到 `advance.started` 的 `db_ts` 的 p95 ≤ 100 ms |
| 2 | 门铃关闭 | 观察 10 s，第 5 s 提交一个 Goal | `scheduler.poll` ≥ 9 条；该 Goal 提交后 2 s 内出现第一个 `agent.turn.started` |
| 3 | 没有任何 Goal | 观察 35 s | 心跳间隔 ≤ 10 s；`/readyz` 的 `scheduler` 检查始终通过；停掉 Scheduler 后 30 s 内该检查失败 |

### Requirement: C4-TMR-01 due timers become events
The system SHALL, after the batch reached the last existing event, take the due timers in ascending key order and, one at a time, mark it fired, append `timer.fired{timer_key, purpose, ref, generation}` (idem_key `timer:<key>:<generation>:timer.fired`) and step it; once the Goal becomes terminal, the remaining due timers SHALL be cancelled, not fired; all in the same transaction.

#### Scenario: C4-TMR-01a timers fire once, survive host loss and stop at a terminal state
- GIVEN 下表的条件
- WHEN 运行
- THEN 结果如表

Examples:

| 行 | 条件 | 结果 |
|---|---|---|
| 1 | `worker_timeout_ms: 1000`；fake Worker 在 `worker.started` 后挂起 | 约 1 s 后 `timer.fired(worker_wallclock, generation 1)`；同一事务入队 `stop_worker:<t>{reason: timeout, grace_ms: 5000}` |
| 2 | 同行 1，定时器到期前对 Scheduler 发 SIGKILL，到期后才重启 | 该 key 的 `timer.fired` 恰好一条 |
| 3 | `goal:wallclock` 与 `turn:<T>` 同时到期；在 `sched.before_tx_commit` 注入崩溃，重启后推进 | 崩溃前没有 `timer.fired`；重启后 `goal:wallclock` 恰好触发一次并导致 `stopped(budget_exhausted)`；`turn:<T>` 在同一事务里被取消，事件流里没有它的 `timer.fired` |

### Requirement: C4-TURN-01 pre-turn checks, token reserve and a turn start rechecked under the lock
The system SHALL run a turn only after the backlog up to the cursor has been processed (C3 U-1); SHALL not start a turn while `kill_requested` is true; SHALL build the context before starting, a `StoreUnavailable` rolling back and backing off without appending any event; and SHALL then, in one transaction under the Goal row lock, process the backlog again, confirm that the same awaiting decision is still open and the Goal is neither killed nor terminal, compute `R = min(max_tokens − spent.tokens, limits_snapshot.turn_token_reserve)` from the **caught-up** `spent.tokens` (R24; any value computed before the lock is advisory only), and either append `budget.exhausted(tokens)` when `R < 2000` (or `budget.exhausted(agent_turns)` when `spent.agent_turns + 1 > max_agent_turns`) or append `agent.turn.started{turn_id, phase, attempt, awaiting_seq, prompt_version, reserved_tokens: R}` — both fail-closed and atomic with the check; and SHALL call `runTurn` with `budget_remaining_tokens = R`, `deadline_ms = limits_snapshot.turn_timeout_ms` and `tool_mode` (`narrowed` once `narrow_tools` is recorded, else `normal`).

#### Scenario: C4-TURN-01a no turn starts when it must not
- GIVEN 下表的条件
- WHEN Scheduler 准备下一轮
- THEN 结果如表；`FakeAgentRuntime.runTurn` 的调用次数如表

Examples:

| 行 | 条件 | 结果 | runTurn 次数 |
|---|---|---|---|
| 1 | `kill_requested = true`，`operator.kill` 尚未被 step | 先 step `operator.kill`；`stopped(kill_switch)`；没有新的 `agent.turn.started` | 0 |
| 2 | `max_agent_turns: 1`，剧本需要 2 轮 | 只有 1 个 `agent.turn.started`；随后 `budget.exhausted(agent_turns)`；`stopped(budget_exhausted)` | 1 |
| 3 | `max_tokens: 100 000`，已用 98 500（剩余 1 500 < 2 000） | 不开轮；`budget.exhausted(tokens)`；`stopped(budget_exhausted)` | 0 |
| 4 | ContextBuilder 第一次 `build` 抛 `StoreUnavailable`，第二次正常 | 没有 `agent.turn.failed`；第一个 `agent.turn.started` 出现在第二次 `build` 之后 | 1 |
| 5 | `build` 停在暂停点 `turn.after_context_build` 时 `requestKill(g)` 提交，然后放行 | 开始事务先 step `operator.kill`；不追加 `agent.turn.started` | 0 |

#### Scenario: C4-TURN-01b turn start carries the reserve, prompt version and tool mode
- GIVEN ContextBuilder 返回 `prompt_version: "p3"`；下表的预算与守卫状态（`turn_token_reserve` 为默认 60 000）
- WHEN 一轮开始
- THEN `agent.turn.started.prompt_version = "p3"`；`reserved_tokens` 与 `TurnRequest.budget_remaining_tokens` 都如表；`deadline_ms = limits_snapshot.turn_timeout_ms`；`tool_mode` 如表

Examples:

| 行 | `max_tokens` / 已用 | 该 Goal 已记录的最高守卫级别 | `reserved_tokens` | `tool_mode` |
|---|---|---|---|---|
| 1 | 5 000 / 1 200 | 无 | 3 800 | `normal` |
| 2 | 300 000 / 0 | 无 | 60 000 | `normal` |
| 3 | 300 000 / 0 | `narrow_tools` | 60 000 | `narrowed` |
| 4 | 100 000 / 95 000；`build` 停在暂停点 `turn.after_context_build` 时，一个旧轮的迟到 `agent.turn.failed` 被存储接受并在开始事务的积压里结算（stale，`awaiting_seq` 不变），使已用变为 98 500 | 无 | 不开轮：锁内按追平后的 1 500 重算，< 2 000 → `budget.exhausted(tokens)`；没有 `agent.turn.started` | — |

### Requirement: C4-TURN-02 in-turn events are complete or the turn is abandoned
The system SHALL append one `agent.tool.called` / `agent.tool.returned` per reported tool event `onEvent(e, sink_signal)`, in order, each in its own transaction that commits only if `sink_signal` is not aborted, the lease is valid and the `turn_id` is still the current open turn (C5 U4-3), rejecting late writes; and when such an append fails SHALL reject that `onEvent` call (C5 then aborts the turn with `event_sink_failed`, C5 U4-12) and append no further event for that turn.

#### Scenario: C4-TURN-02a tool events, crash and write failure
- GIVEN 下表的条件
- WHEN 这一轮（及其重跑）完成
- THEN 结果如表；对每个 turn_id，「有 `agent.decision`」蕴含「它的工具事件成对且完整」（逐 turn_id 核对）

Examples:

| 行 | 条件 | 结果 |
|---|---|---|
| 1 | 剧本一轮内依次调用 `get_goal`、`read_evidence`、`classify(small)` | 事件序列 `agent.turn.started, tool.called(1), tool.returned(1), tool.called(2), tool.returned(2), tool.called(3), tool.returned(3), agent.decision, policy.allowed` |
| 2 | 在 `turn.mid_tools` 注入崩溃（第 1 个工具事件之后） | 同一 `awaiting_seq` 下两个 `agent.turn.started`、一个 `agent.decision`；第一个 turn_id 的工具事件保留 |
| 3 | 存储 fake 在追加第 2 次调用的 `agent.tool.called` 时抛 `StoreUnavailable`，之后恢复 | 该 `onEvent` 被 reject；第一个 turn_id 恰好有 `tool.called(1)`、`tool.returned(1)`，没有 `tool.called(2)`、`agent.decision`、`agent.turn.failed`；第二个 turn_id 完整并带 `agent.decision` |
| 4 | `onEvent` 的落库被暂停 3 s，C5 在 2 s 时中止 `sink_signal` | 迟到的提交被拒（没有该条 `agent.tool.called`）；该轮按 `event_sink_timeout` 结束，不写 `agent.turn.failed` |
| 5 | 旧轮 T1 的 `onEvent` 在新轮 T2 已开始后才到达 | 被拒；事件流中 T1 在 T2 开始之后没有任何工具事件 |

### Requirement: C4-TURN-03 decision transaction with result arbitration
The system SHALL, when a turn returns a decision, lock the Goal row and: if `kill_requested` is true, not append and not settle the decision (log `turn.result_dropped{reason: kill}`), and instead make sure the member's `operator.kill` exists (rolling back and calling C2 `resumeKill` when it does not) and let the advance step `operator.kill` so the Goal ends `stopped(kill_switch)` (R50); otherwise process the backlog and fire every due timer first (C4-TMR-01), and only then, if the turn is still the current open turn and the Goal is not terminal, append `agent.decision`, step it and cascade one effect at a time (C3 V-13), calling `check` and appending `policy.*` only if the state after the cascade is not terminal; in every other case it SHALL drop the decision without appending it (log `turn.result_dropped{reason: terminal|turn_closed}`); a returned failure is appended as `agent.turn.failed` only under the same conditions.

#### Scenario: C4-TURN-03a decisions are arbitrated against the current state
- GIVEN 下表的条件
- WHEN 决定事务执行
- THEN 结果如表

Examples:

| 行 | 条件 | 结果 |
|---|---|---|
| 1 | `max_tokens: 100 000`、已用 40 000、本轮预留 60 000；剧本返回 `dispatch`，usage 61 000 | 结算后 tokens 耗尽：`agent.decision`、`budget.exhausted(tokens)`、`goal.stopped(budget_exhausted)`；没有 `policy.*`；没有 `start_worker` |
| 2 | 在 `turn.before_decision_commit` 注入崩溃，重启 | 同阶段 2 个 `agent.turn.started`、1 个 `agent.decision`、1 个 `policy.*`；第一轮的预留不退还，重跑的新一轮再预留一次（`spent.tokens` 含第一轮的全额预留，C5 U4-1） |
| 3 | 第一次返回 scope 含 `package.json` 的 `dispatch`，第二次合法 | `policy.rejected(scope)`；第二个 `agent.turn.started.attempt = 2`；最终 `working` |
| 4 | `requestKill(g)` 提交 100 ms 后剧本才返回 `dispatch`（并忽略 abort） | 决定不追加、不结算（`turn.result_dropped{reason: kill}`）；`operator.kill` 被 step → `stopped(kill_switch)`；没有 `agent.decision`、`policy.*`、`start_worker` |
| 5 | 持久化 `turn_timeout_ms: 500`，进程内计时放大 100 倍；剧本 520 ms 时返回 `dispatch`，Scheduler 尚未触发 `turn:<T>` | 决定事务先触发已到期的 `turn:<T>` → `timer.fired(turn_timeout)` → C3 追加 `agent.turn.failed(turn_timeout)` 关闭该轮；决定不追加（`turn.result_dropped{reason: turn_closed}`）；没有 `start_worker`；`attempt = 2` 的重跑随后开始 |
| 6 | 全局 kill 已登记（该 Goal `kill_requested = true`，其 `operator.kill` 尚未追加）；`finalize` 轮返回 `finish` | 决定不追加；`resumeKill` 写入该成员的 `operator.kill` → `stopped(kill_switch)`；没有 `agent.decision`、`policy.*`、`goal.finished` |
| 7 | Goal 在决定到达前已 `stopped(kill_switch)`（`operator.kill` 已被 step） | 不追加 `agent.decision`；日志 `turn.result_dropped{reason: kill}` |
| 8 [kill-before-settle] | `max_tokens: 100 000`、已用 40 000、本轮预留 60 000；全局 kill 已登记（成员 `operator.kill` 尚未写入）；剧本返回 `dispatch`，usage 61 000（结算本会耗尽预算） | 终态为 `stopped(kill_switch)`，不是 `budget_exhausted`；没有 `agent.decision`、没有 `budget.exhausted`（R50） |

### Requirement: C4-TURN-04 abort mapping and a single timeout failure
The system SHALL abort an in-flight turn with `signal.reason` from `turn_timeout kill runaway lease_lost shutdown` (`event_sink_failed` and `event_sink_timeout` are produced by C5 itself, C5 U4-4): `turn_timeout` when the in-process timer of `limits_snapshot.turn_timeout_ms` expires or `turn:<turn_id>` is due, `kill` when `kill_requested` is observed (doorbell or 500 ms poll), `runaway` from the ladder (C4-GRD-03); SHALL map an `aborted` result with `turn_timeout` to `agent.turn.failed(turn_timeout)`, `kill` and `runaway` to `agent.turn.failed(aborted)`, and `lease_lost`, `shutdown`, `event_sink_failed`, `event_sink_timeout` to no event, subject to C4-TURN-03; an `aborted(shutdown)` that C5 returns for a duplicate `turn_id` SHALL write nothing and SHALL NOT close the original turn (C5 U4-4); and SHALL produce exactly one `agent.turn.failed(turn_timeout)` for a timed-out turn whichever detector fires first.

#### Scenario: C4-TURN-04a abort reasons map to the documented events
- GIVEN 一轮推理挂起中；下表的触发
- WHEN 运行到该阶段的下一个稳定点
- THEN 结果如表

Examples:

| 行 | 触发 | 结果 |
|---|---|---|
| 1 | `turn_timeout_ms: 500`，第二轮正常返回 | 约 500 ms 后一条 `agent.turn.failed(turn_timeout)`；第二个 `agent.turn.started.attempt = 2` |
| 2 | `requestKill(g)` | 1 s 内中止；`goal.stopped(kill_switch)`；`agent.turn.failed(aborted)` 至多一条 |
| 3 | 向宿主发 SIGTERM | 没有 `agent.turn.failed`；`needs_turn = true`；另一宿主重跑 |
| 4 | 进程内计时放大 100 倍，持久化 `turn_timeout_ms: 500` | 以 `turn_timeout` 中止；`agent.turn.failed(turn_timeout)` 恰好一条；之后的 `timer.fired(turn_timeout)` 若出现则被 C3 判 stale |
| 5 | 定时器到期前对宿主发 SIGKILL，到期后才启动另一宿主 | `timer.fired(turn_timeout)` 后由状态机追加的 `agent.turn.failed(turn_timeout)` 恰好一条；随后 `attempt = 2` |

### Requirement: C4-TURN-05 no unnecessary turns
The system SHALL run a turn only when `needs_turn` is true after the backlog is processed, and never two turns concurrently for one Goal within a host.

#### Scenario: C4-TURN-05a small fix uses exactly three turns
- GIVEN 剧本 small→fixed
- WHEN 运行到终态
- THEN `agent.turn.started` 恰好 3 个；任何时刻同一 Goal 的 `runTurn` 并发数 ≤ 1（fake 计数）

### Requirement: C4-TURN-06 failed turn results recorded without a decision
The system SHALL append `agent.turn.failed{kind, detail, invalid_args_preview, usage}` with `kind` equal to the result kind for `agent_step_limit`, `invalid_decision` and `llm_unavailable`, with `kind: adapter_error` when the result is `failed{detail: adapter_internal_error}` (R31), and SHALL append `budget.exhausted(tokens)` and no `agent.turn.failed` when the result is `failed{detail: budget_insufficient}` (R24); none of these SHALL append `agent.decision`.

#### Scenario: C4-TURN-06a each failure kind is recorded
- GIVEN 剧本按下表返回失败结果
- WHEN 处理结果
- THEN 结果如表；所有行都没有 `agent.decision`

Examples:

| 行 | 剧本返回 | 结果 |
|---|---|---|
| 1 | `invalid_decision` × 2 | 两条 `agent.turn.failed(invalid_decision)`；`stopped(invalid_decision)` |
| 2 | `agent_step_limit` × 2 | 两条 `agent.turn.failed(agent_step_limit)`；`stopped(agent_step_limit)` |
| 3 | `llm_unavailable` × 1 | 一条 `agent.turn.failed(llm_unavailable)`；`stopped(llm_unavailable)` |
| 4 | `failed{detail: budget_insufficient}` × 1 | 没有 `agent.turn.failed`；`budget.exhausted(tokens)`；`stopped(budget_exhausted)` |
| 5 | `failed{detail: adapter_internal_error}` × 1 | 一条 `agent.turn.failed(adapter_error)`；`stopped(internal_error)`；没有重跑 |

### Requirement: C4-TURN-07 llm outage after a worker started
The system SHALL let a running Worker finish or time out when the LLM becomes unavailable mid-goal, start no new Worker without a new allowed decision, and stop with `llm_unavailable` at the next turn that fails with `llm_unavailable`, leaving no live Worker process.

#### Scenario: C4-TURN-07a PRD-S8c llm outage after worker started stops cleanly
- GIVEN 剧本：classify、dispatch 正常；之后所有轮次返回 `llm_unavailable`；下表的 Worker 行为
- WHEN 运行到终态
- THEN 终态 `stopped(llm_unavailable)`，有一条 `agent.turn.failed(llm_unavailable)`、没有对应的 `agent.decision`；只有 1 个 `start_worker`；结束时互斥探针可被测试获取

Examples:

| 行 | Worker 行为 | 停止发生在 |
|---|---|---|
| 1 | 正常退出，审查通过 | `finalize` 阶段那一轮之后 |
| 2 | 挂起，`worker_timeout_ms: 1000` | 超时停止后、`recover` 阶段那一轮之后 |
