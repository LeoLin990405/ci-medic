# C4 specs: runaway guards on the scheduling side (design §11.1)

分工（R8、R24、R25、R30）：L0 硬限制与 `resource_*` 检测器归 C6；墙钟监督由本 change 的执行硬截止（C4-DSP-03）与 C3 的持久化 Worker 墙钟定时器承担。L1 每次 LLM 请求前的闸口归 C5，**开轮的预留与 Worker 启动前的核对归 C4**。L2 判定是 C3 的纯函数 `detectRunaway(state, limits, now_ts)`。**L3 系统环与升级阶梯的执行归 C4**；L3 的存储支持（`noteDelivery`、`countRecentEvents`，以及合并了死信写入的应急入口 `withEmergencyTx`、自撤用的 `revokeLease`）由 C2 提供（R30、R42、R38②）。阈值来自 `limits_snapshot`；C4 定义 L3 默认值：`guard_causation_depth_max = 32`、`guard_events_per_minute_max = 300`、`guard_delivery_max = 5`。测试装配同 `scheduler.md`。

### Requirement: C4-GRD-01 L1 pre-checks before a turn and before a Worker start
The system SHALL reserve tokens before every turn as in C4-TURN-01 (refusing below 2000), and SHALL rely on `beginSpawn` (C2, R28) to refuse a Worker or review process start when `kill_requested` is true, the Goal is terminal, a stop is requested, or `spent.worker_runs ≥ budget.max_worker_runs`, completing a refused Worker start with `worker.exited{reason: cancelled}`.

#### Scenario: C4-GRD-01a budget and kill gate every expensive start
- GIVEN 下表的条件
- WHEN 执行该行的动作
- THEN 结果如表

Examples:

| 行 | 条件 | 动作 | 结果 |
|---|---|---|---|
| 1 | `spent.tokens = max_tokens` | Scheduler 准备下一轮 | 不调用 `runTurn`；`budget.exhausted(tokens)`；`stopped(budget_exhausted)` |
| 2 | `max_tokens: 5000`、已用 3 010（剩余 1 990） | Scheduler 准备下一轮 | 同行 1（R24 的最小预留 2 000） |
| 3 | `max_worker_runs: 1`，已有 1 次 `worker.started`；一条 `start_worker` 被领取（测试 fake 绕过 Policy） | `beginSpawn` | 返回 `budget_exhausted`；spawn 计数 0；`worker.exited{reason: cancelled}` |
| 4 | `kill_requested = true` | `beginSpawn` | 返回 `kill_requested`；spawn 计数 0 |

### Requirement: C4-GRD-02 L3 system-loop detectors
The system SHALL stop a Goal through the emergency path (C4-SCH-03c) when (a) the causation depth of an event it is about to append (length of the `causation_id` chain back to `goal.received`) exceeds `guard_causation_depth_max`, (b) `countRecentEvents(goal_id, 60 s, {exclude_types: [worker.output]})` exceeds `guard_events_per_minute_max`, or (c) an event is about to be delivered for the `guard_delivery_max + 1`-th time as counted by `noteDelivery` before processing (so the `guard_delivery_max`-th delivery is still processed and may still crash, R42); the emergency transaction SHALL be C2 `withEmergencyTx(goal_id, lease, fn)` and SHALL, atomically: insert `dead_letters(goal_id, seq, detector)` for the poisoned event (for (a) and (b) the first unconsumed event of the failing batch, or `last_seq` when nothing is unconsumed); append `guard.escalated{level: stop, detector: causation_depth|event_rate|delivery_count, observed, threshold}`; then append the `goal.stopped{reason: internal_error}` produced by `emergencyStop(facts, …)` (order per C3 V-3; L3 does not go through the ladder); enqueue the stop commands; write `projection_source = emergency`; and move the cursor past the poisoned event — and nothing outside the `withEmergencyTx` whitelist (no timer cancellation; timers of a terminal Goal never fire, C4-TMR-01).

#### Scenario: C4-GRD-02a each system-loop detector stops the goal with cleanup
- GIVEN 下表的条件（对应阈值调小；Goal 处于 `working`，fake Worker 存活）
- WHEN 推进
- THEN 在同一次提交里出现：`dead_letters` 一行（指向表中所说的事件）、`guard.escalated{level: stop, detector}`（detector 如表）、其后的 `goal.stopped{reason: internal_error}`、`projection_source = emergency`；中间没有其他 `guard.escalated`；fake Worker 在 5 s 宽限 + 1 s 内消失

Examples:

| 行 | 阈值 | 触发 | detector |
|---|---|---|---|
| 1 | `guard_causation_depth_max: 3` | 测试装配让每个 step 都 emit 一个以上一个为因的记录事件 | `causation_depth` |
| 2 | `guard_events_per_minute_max: 20` | 测试执行器持有领取，在 10 s 内用 `appendCommandEvents` 追加 25 条 idem_key 不同的 `worker.progress` | `event_rate` |
| 3 | `guard_delivery_max: 3` | 存储 fake 让消费某个事件的事务每次都抛一个非 `StoreUnavailable` 的错误 | `delivery_count` |
| 4 | `guard_delivery_max: 3` | 第 1、2、3 次投递该事件时都在 kill 点 `sched.before_tx_commit` 对 Scheduler 发 SIGKILL 并重启（第 3 次仍能到达该点） | `delivery_count`：第 4 次投递不再处理，转死信；`dead_letters` 指向该事件 |

#### Scenario: C4-GRD-02b chatty but progressing worker is never stopped by L3
- GIVEN `guard_events_per_minute_max: 300`；fake Worker 60 s 内输出 1 500 行（高于 L3 阈值、低于 C6 单次运行的输出上限），每 30 s 有一次 `worker.progress`，随后正常退出且审查通过
- WHEN 运行到终态
- THEN `finished(fixed)`；没有任何 `guard.escalated`；没有死信；进程生命周期记录器中 SIGKILL 次数为 0

### Requirement: C4-GRD-03 escalation ladder
The system SHALL call C3 `detectRunaway(state, limits_snapshot, now_ts)` — `now_ts` an ISO-8601 UTC string from the database clock (C3 V-14) — after every advance commit, synchronously after every committed `agent.tool.called` (C8 U4-22), and at least once per second while holding the Goal's lease; SHALL advance the ladder as C3 returns it (monotonic over the whole Goal, and once at `abort` or above locked until `stop`, C3 V-7 — C4 keeps no level of its own), appending, in order `warn → narrow_tools → abort → terminate → revoke_lease → stop`, one `guard.escalated{level, detector, task_id, turn_id, observed, threshold}` per level from the highest recorded one up to the returned one, each in an advance transaction whose state-machine effects commit with it (C3 U-6: `terminate` → `stop_worker:<task_id>{reason: stop, grace_ms: 5000}` for each unfinished Worker; `stop` → `stopped(runaway_detected)`); SHALL perform the C4-local actions after commit — `narrow_tools`: later turns use `tool_mode: narrowed`; `abort`: abort the in-flight turn with reason `runaway` and start **no new turn** for the Goal afterwards; `revoke_lease`: self-revoke with C2 `revokeLease(goal_id, holder, epoch)` then re-acquire; SHALL record the next level only after the previous one is complete — `terminate` is complete when every Worker Task of the Goal has `worker.exited`, and **immediately** when the Goal has no unfinished Worker; `abort` when no turn of the Goal is open; `revoke_lease` when this host holds the new epoch — and continue to `revoke_lease` and `stop` even after the Worker exited (C3 V-7); for a Super-agent runaway it SHALL go through `narrow_tools` before `abort` (U8-12); and after a restart SHALL treat a recorded C4-local level as complete and continue from it.

#### Scenario: C4-GRD-03a every ladder step is recorded and completed in order
- GIVEN Goal 处于下表的阶段，C3 `detectRunaway` 被测试 fake 设为返回下表的 level；该 Goal 此前没有 `guard.escalated`
- WHEN 推进
- THEN 依次出现从 `warn` 到该 level 的每一级 `guard.escalated`，level 单调不减；每一级的动作如表并在下一级出现之前完成

Examples:

| 行 | 阶段 | 返回的 level | 可观察的动作与顺序 |
|---|---|---|---|
| 1 | `classify`（推理中） | `warn` | 只有 1 条 `guard.escalated(warn)` |
| 2 | `classify` | `narrow_tools` | 下一轮 `TurnRequest.tool_mode = narrowed`，`allowed_tools` 为 `{finish, stop}` 与原集合的交集 |
| 3 | `classify`（推理挂起中） | `abort` | `narrow_tools` 记录在 `abort` 之前；该轮以 `runaway` 中止，`agent.turn.failed(aborted)` |
| 4 | `working`（fake Worker 忽略 SIGTERM） | `terminate` | 同事务入队 `stop_worker:<t>{stop, 5000}`；5 s 后 SIGKILL；Worker 消失、`worker.exited` 出现 |
| 5 | `working` | `revoke_lease` | `revoke_lease` 记录出现在该 Task 的 `worker.exited` 之后；租约 epoch 加一；一个暂停中的旧 epoch `withGoalTx` 返回 `LeaseLost`；本宿主以新 epoch 继续 |
| 6 | `working` | `stop` | 六级齐全且依次为 `warn narrow_tools abort terminate revoke_lease stop`；`worker.exited` 早于 `revoke_lease`；最后是 `goal.stopped(runaway_detected)` |
| 7 | `working`，在记录 `terminate` 的事务提交后、Worker 退出前对 Scheduler 发 SIGKILL 并重启 | `stop` | `stop_worker:<t>` 已随 `terminate` 原子入队，Worker 照常被停；重启后从 `terminate` 继续，等到 `worker.exited` 后再记录 `revoke_lease`、`stop`；没有重复的 `guard.escalated` |
| 8 | PRD-S15d 纯推理空转：`classify` 阶段，剧本让 Super-agent 每轮重复同一个 `get_goal` 调用，从未创建 Worker Task；C3 `detectRunaway` 对 `repeat_tool_signature` 逐次返回更高的级别直到 `stop` | `stop` | 六级依次出现；`abort` 之后没有新的 `agent.turn.started`；`terminate` 因没有未结束的 Worker 而立即完成（不入队任何 `stop_worker`）；最后 `goal.stopped(runaway_detected)`；整个 Goal 没有 Worker Task |

#### Scenario: C4-GRD-03b PRD-S15 runaway stop is never retried
- GIVEN C3 `detectRunaway` 对 `repeat_tool_signature` 返回 `stop`（mock Worker 模式 `loop_tool`）
- WHEN 运行到终态
- THEN `goal.stopped(runaway_detected)`；该 Goal 只有一个 Worker Task；停止之后没有新的 `start_worker` 入队
