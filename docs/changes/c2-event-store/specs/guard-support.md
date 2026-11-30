# C2 specs: storage support for the L3 system loop guard

设计稿 §11.1 L3：同一事件投递次数上限、单 Goal 每分钟事件数上限。阈值判断、死信、`guard.escalated` 和 `stopped(internal_error)` 由 C4 负责（amendments-register R8）；C2 只提供可靠的计数。

### Requirement: C2-GUARD-01 durable counters and an atomic emergency stop for L3
The system SHALL provide, for the C4 guard (R30, R42): `noteDelivery(goal_id, lease, consumer, goal_seq) → {count, consumed}`, committed in its own fenced transaction before the event is processed so the count persists when processing rolls back or the host dies, and no longer incremented (`consumed: true`) once the consumer's cursor has passed that `goal_seq`; `countRecentEvents(goal_id, window_s, {exclude_types}) → {count}` counting the Goal's events whose database timestamp lies within the last `window_s` seconds, excluding the given types; `revokeLease(goal_id, holder, epoch)` (C2-LEASE-03); and `withEmergencyTx(goal_id, lease, fn)`, a fenced transaction that does not require the poison event to be processed and in which only these writes are allowed: a `dead_letters(goal_id, consumer, goal_seq, detector)` row (append-only, idempotent), `guard.escalated{level: stop, detector: delivery_count | event_rate | causation_depth}`, then `goal.stopped{reason: internal_error}`, stop commands for unfinished worker tasks, the projection `stopped/internal_error` with `projection_source = emergency`, and advancing the consumer's cursor past the poison `goal_seq` — all committed together or not at all.

#### Scenario: C2-GUARD-01a L3 storage outcomes
- GIVEN 下表的情形
- WHEN 调用
- THEN 结果如表

Examples:

| 行 | 情形 | 结果 |
|---|---|---|
| increments | 对 `(g, scheduler, 17)` 连续调用 `noteDelivery` 3 次，每次之后的处理事务都回滚 | 依次返回 count 1、2、3 |
| restart | 调用 2 次后关闭存储再 `start()`，再调用 | count 3 |
| consumed | 游标推进到 17 之后再调用 | `{count: 不变, consumed: true}` |
| consumers | 同一 seq 分别以 `scheduler` 与 `audit` 调用 | 各自从 1 开始 |
| fenced | 租约已被接手后用旧租约调用 `noteDelivery` 或 `withEmergencyTx` | `LeaseLost`；计数、死信表、事件都不变 |
| rate | 新建 Goal g 后 10 s 内追加 29 个事件，其中 20 个是 `worker.output`；另一个 Goal 同时追加 5 个；调 `countRecentEvents(g, 60, {exclude_types: ["worker.output"]})` | 返回 10（只计 g 的、排除 `worker.output`） |
| emergency-atomic | 游标在 16，seq 17 为有毒事件；`withEmergencyTx` 里依次 `deadLetter(scheduler, 17, delivery_count)`、追加 `guard.escalated{stop, delivery_count}` 与 `goal.stopped{internal_error}`、为运行中的 t1 入队 `stop_worker:t1`、投影 `stopped/internal_error/emergency`、游标推到 17；Goal 另有两个活动定时器（`goal:wallclock`、`worker:t1`） | 一次提交中全部可见：死信一行、两条事件（先 `guard.escalated` 后 `goal.stopped`）、停止命令、投影 `projection_source = emergency`、游标 17；seq 17 未经任何处理；两个定时器仍在库里但不再有效（见 C2-LEASE-05a `terminal-timer`） |
| emergency-rollback | 同上，钩子在追加 `goal.stopped` 之后抛错 | 全部回滚：无死信行、无两条事件、无停止命令、投影与游标不变 |
| emergency-forbidden | 在 `withEmergencyTx` 里追加 `task.created`、调用 `cancelTimer`，或投影 `projection_source = normal` | `EntryNotAllowed`，整体回滚 |
| dead-letter-dup | 同一 `(g, scheduler, 17)` 的死信写两次（第二次在另一个 `withEmergencyTx` 里，Goal 已终态） | 死信表一行；app 角色不能 UPDATE、DELETE 该表 |
| revoke | A 持有 epoch e；`revokeLease(g, A.holder, e)` | 返回 `{epoch: e + 1}`；A 随后的 `withGoalTx` 抛 `LeaseLost`；B 可立即 acquire 得到 e + 2 |
