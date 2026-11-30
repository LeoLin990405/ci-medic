# C3 specs: result correlation and recovery

### Requirement: C3-COR-01 classify every result event before transition
The system SHALL classify each non-terminal-phase result event as `unknown`, `duplicate`, `stale` or `current`, checked in that order (first match wins), using the C1-CON-05 correlation fields and the references below; a task or review is **retired** in the same step that accepts its outcome, after which results referring to it are `stale`.

References kept by the state (recorded from events, never from store return values):
- **Commands**: each `outbox.enqueued` registers `outbox_id → (kind, task_id)`. A Worker task has one `start_worker` and may also have `stop_worker` commands; a review task has one `run_review`.
- **Review expectation**: each review task records its expected `mode`, `plan_version`, `target_task_ids` and `head` at creation (#30, #40).
- **Timers**: C3 schedules each key at most once, so the only valid `generation` is 1. Expected `purpose` and `ref` per key: `goal:wallclock` → `goal_wallclock`, ref = this Goal's id; `worker:<t>` → `worker_wallclock`, ref = t; `review:<r>` → `review_timeout`, ref = r; `turn:<id>` → `turn_timeout`, ref = id.
- **Turns**: every `turn_id` ever started; the current open turn; superseded and closed turns.

| 事件 | unknown | duplicate | stale | current |
|---|---|---|---|---|
| `agent.turn.started` | — | 同一 `turn_id` 已开始过（不重挂 `turn:<id>` 定时器） | — | 其余（再按 #4/#5 与 awaiting 比较） |
| `agent.decision`、`agent.turn.failed` | `turn_id` 从未开始 | 该轮已有结果 | 该轮已被取代或已关闭 | 当前 open 轮次 |
| `policy.*` | `decision_event_id` 不是本 Goal 的 `agent.decision`，或 `tool`、`turn_id` 与该决定不一致 | 该决定已裁决 | 该决定的轮次已被取代 | 当前轮次已记录的决定，尚未裁决 |
| `worker.started`、`worker.exited`、`task.evidence` | `task_id` 不是本 Goal 的 Worker 任务；`outbox_id` 未登记，或登记的不是该任务的 `start_worker`；`task.evidence` 到达时该任务还没有 `worker.exited`（任何 reason） | 该任务已采纳过同类事件 | 任务已退役 | 当前 Worker 任务 |
| `worker.progress` | 同 `worker.*` 的 `task_id`、`outbox_id` 规则 | 同一 `tree_hash` 已记录（同任务可有多条不同树哈希） | 任务已退役 | 当前 Worker 任务（D0 Q-C3-D-03） |
| `task.created` | 与本次 step 之前已登记的任务（#12、#13、#30、#40）不一致：`task_id`、`role`、`scope_globs`、`base` 任一不同，或根本没有登记 | 同一 `task_id` 已核对过 | — | 与登记一致（只做核对，D0 Q-C3-D-06） |
| `review.*` | `task_id` 不是本 Goal 的审查任务；`outbox_id` 不是该任务的 `run_review`；`mode`、`plan_version`、`target_task_ids`、`head` 与预期不一致 | 该审查已有结论（或重复的 `review.started`） | 审查任务已退役 | 当前审查任务 |
| `timer.fired` | key 从未安排；`generation ≠ 1`；`purpose` 或 `ref` 与 key 的预期不符 | 同 key 已触发 | key 已取消 | key active |
| `outbox.dead` | `outbox_id` 未登记；或 `kind`、`task_id` 与登记不一致 | 同 outbox_id 已 dead | 命令所属任务已退役且已有 `worker.exited` | 当前 Worker 或审查任务的命令；未退出任务的 `stop_worker` |
| `guard.escalated` | 带 `task_id` 而该任务不是本 Goal 的；带 `turn_id` 而该轮从未开始 | — | 所指任务已退役（`level = stop` 除外，永远 current） | 其余 |
| `goal.received` | — | 非第一个事件 | — | 第一个事件 |
| `operator.kill`、`budget.exhausted`、`goal.stopped` | — | 第二个同类事件 | — | 第一个 |

#### Scenario: C3-COR-01a stale and duplicate results are recorded without effects
- GIVEN 下面每一行的状态
- WHEN 收到所列事件
- THEN 判定如表；阶段不变；effects 为空（只有计费例外按 #53）

Examples:

| 行 | 状态 | 事件 | 判定 |
|---|---|---|---|
| review-late-recover | small：审查 r1 已超时（#41），阶段 `recover` | r1 的迟到 `review.passed` | stale；r1 仍记为 `failed`（不能改回通过） |
| review-late-next | 同上，之后 retry、t2 已 `worker.started` | r1 的迟到 `review.passed` | stale |
| evidence-after-timeout-exit | t1 `terminating = timeout`，`worker.exited(exited)` 已按 #32 处理（t1 退役，已进入 `recover`） | t1 的 `task.evidence(scope_ok=true)` | stale |
| evidence-old-task | t1 超时后被 retry，t2 已 `worker.started` | t1 的 `task.evidence` | stale |
| exit-duplicate | t1 已有 `worker.exited(exited)` 与 `task.evidence`，阶段 `reviewing` | t1 的第二条 `worker.exited(crashed)` | duplicate |
| turn-start-duplicate | T1 已开始 | 同一 `turn_id` 的第二条 `agent.turn.started`（信封不同） | duplicate；`turn:T1` 不被重新安排 |
| timer-cancelled | `worker:<t1>` 已被 #30 取消 | 该 key 的 `timer.fired` | stale |
| turn-second-result | T1 已有 `agent.decision` | T1 的 `agent.turn.failed(invalid_decision)` | duplicate；`turn_failures` 不变 |
| turn-late-decision | T1 已因 #26 失败，已发出 `need_decision(attempt 2)` | T1 的迟到 `agent.decision`（usage 30/10） | duplicate；按 C3-BUD-02 补计 |

#### Scenario: C3-COR-01b unknown references stop the goal safely
- GIVEN 下面每一行的状态
- WHEN 收到所列事件
- THEN unknown → `stopped(internal_error)`，summary 含 `unknown_reference`；统一出口为所有未退出的 Worker 任务入队停止命令；没有 `goal.finished`、没有 `integration_head` 推进、没有新的 `start_worker`/`run_review`

Examples:

| 行 | 状态 | 事件 |
|---|---|---|
| exit-wrong-command | t1 登记的启动命令为 o1 | `worker.exited{task_id: t1, outbox_id: o2}`（o2 是 t1 的 `stop_worker`） |
| review-wrong-head-step | 审查 r1 预期 `head = H2`（单步） | `review.passed{task_id: r1, head: H1}`，其余字段一致 |
| review-wrong-head-final | 整体审查 r2 预期 `head = H3` | `review.passed{task_id: r2, head: H1}` |
| review-wrong-outbox | 审查 r1 登记的命令为 o3 | `review.passed{task_id: r1, outbox_id: o4}` |
| evidence-before-exit | t1 已 `worker.started`，无 `worker.exited` | `task.evidence{task_id: t1}` |
| timer-wrong-purpose | `worker:<t1>` active | `timer.fired{timer_key: worker:<t1>, purpose: review_timeout}` |
| timer-wrong-generation | 同上 | `timer.fired{…, generation: 2}` |
| timer-wrong-ref | `goal:wallclock` active | `timer.fired{timer_key: goal:wallclock, ref: <另一个 goal_id>}` |
| dead-wrong-kind | o5 登记为 `(stop_worker, t1)` | `outbox.dead{outbox_id: o5, kind: start_worker}` |
| policy-wrong-tool | 当前轮次决定为 `classify` | `policy.allowed{decision_event_id: 该决定, tool: dispatch}` |

### Requirement: C3-COR-02 turn ownership
The system SHALL let only the current open turn close the awaiting decision; results of a superseded turn SHALL NOT change `awaiting`; an aborted turn SHALL keep `awaiting` (same phase, attempt and awaiting_seq — the only exception to "awaiting_seq = seq of the triggering event"); and a takeover turn SHALL be started with exactly the kept fields.

#### Scenario: C3-COR-02a turn ownership cases
- GIVEN 下面每一行
- WHEN 处理所列事件
- THEN 结果如表

Examples:

| 行 | 前置 | 事件 | 结果 |
|---|---|---|---|
| superseded | T1 开始后宿主崩溃，T2 以相同 attempt、awaiting_seq 接管（#4） | T1 的 `agent.turn.failed(turn_timeout)` | stale；`awaiting` 不变；当前轮次为 T2 |
| aborted-keeps | `classify`，T1 open，awaiting_seq = 1 | T1 的 `agent.turn.failed(aborted)`（seq 7） | `awaiting = {classify, 1, 1}`（不是 7）；effects 为 `need_decision(classify, 1, 1)` |
| aborted-takeover | 上一行之后 | `agent.turn.started{T2, attempt 1, awaiting_seq 1}` | current；成为当前轮次（#4） |
| older-attempt | `classify`，awaiting `attempt = 2` | `agent.turn.started{attempt: 1, awaiting_seq: 旧值}` | `stopped(internal_error)`（#5） |
| rejected-anchor | `dispatch`，seq 41 的 `policy.rejected`（第 1 次） | step 该事件 | `need_decision(dispatch, 2, 41)`；`projection.awaiting.awaiting_seq = 41`（A-C5-13） |
| turn-timer-open | T1 open，`turn:T1` active | `timer.fired(turn_timeout, ref T1)` | emit `agent.turn.failed{T1, turn_timeout, usage 0}`，级联后 `need_decision(同阶段, 2)` |
| turn-timer-decided | T1 已有决定（定时器已取消） | `timer.fired(turn_timeout, ref T1)` | stale，无 effects |

#### Scenario: C3-COR-02b third abort in one phase stops
- GIVEN 同一阶段已有两次 `aborted`
- WHEN 收到第三次
- THEN `stopped(internal_error)`，summary 含 `abort_loop`

### Requirement: C3-COR-03 awaiting survives crashes and closes at terminal
The system SHALL keep `awaiting` from the `need_decision` effect until a current `policy.*` or a non-aborted current `agent.turn.failed` closes it, clear it on every transition to a terminal phase, and expose it as `projection.awaiting` with `needs_turn = (awaiting ≠ null)`.

#### Scenario: C3-COR-03a awaiting across crash, re-run and terminal
- GIVEN 下面每一行的事件序列
- WHEN `Goal.rehydrate` 后取 `projection`
- THEN 结果如表

Examples:

| 行 | 事件序列 | `projection.awaiting` | 其他 |
|---|---|---|---|
| crash | `goal.received(seq 1), agent.turn.started(T1)` | `{classify, 1, 1}` | `needs_turn = true` |
| rerun | 上一行后加 `agent.turn.started(T2, 1, 1), agent.decision(T2), policy.allowed(T2, classify small)` | `{dispatch, 1, <policy.allowed 的 seq>}` | `spent.agent_turns = 2`；`turn:T1` 已取消 |
| terminal | 任何以 `goal.stopped` 结束的序列 | `null` | `needs_turn = false` |

### Requirement: C3-REC-01 recovery from the cursor
The system SHALL support recovery as `Goal.rehydrate(events[1..cursor])` followed by `step` over the remaining events, producing for each remaining event exactly the effects it produced originally, and SHALL treat re-stepping an already applied event as duplicate.

#### Scenario: C3-REC-01a recovery cases
- GIVEN 下面每一行
- WHEN 按所述方式处理
- THEN 结果如表

Examples:

| 行 | 情形 | 结果 |
|---|---|---|
| suffix | 游标停在 `worker.exited(exited)`，其后有未消费的 `task.evidence(scope_ok=true)`；rehydrate 到游标后 step 证据 | 进入 `reviewing`；effects 恰好一个审查 `task.created`、一个 `run_review`、一个审查定时器 |
| restep | 已 rehydrate 全部事件后，再 step 同一个 `task.evidence` | duplicate；无 effects |
| no-reschedule | rehydrate 到某个 `agent.turn.started(T1)` 之后，再 step 同一事件 | duplicate；effects 中没有 `schedule_timer(turn:T1)` |

### Requirement: C3-REC-02 durable timers alone drive timeouts
The system SHALL let the durable timers alone drive worker, review, turn and goal timeouts to their documented outcome even if no in-process timer fired, without assuming which exit reason the executor reports after a timeout stop.

#### Scenario: C3-REC-02a timeouts driven only by durable timers
- GIVEN 下面每一行，宿主崩溃过，没有任何进程内超时处理
- WHEN 处理所列事件
- THEN 结果如表

Examples:

| 行 | 前置 | 事件 | 结果 |
|---|---|---|---|
| worker | Worker t1 running | `timer.fired(worker_wallclock, t1)`，再分别以 `worker.exited` 的 `timeout`/`killed`/`exited` 各跑一次 | 先 `stop_worker:<t1>{timeout}`；三种 reason 都以 timeout 进入 `recover` |
| review | 审查 r1 running，无结果 | `timer.fired(review_timeout, r1)` | 进入 `recover`；r1 退役 |
| goal | `working` | `timer.fired(goal_wallclock)` | 依次 `budget.exhausted(wall_clock)`、`goal.stopped(budget_exhausted)`、当前任务的停止命令 |
