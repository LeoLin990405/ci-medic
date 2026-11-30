# C7 specs: kill switch（C7a）

kill 的唯一权威入口是 C2 的 `requestKill(target, actor, kill_id, {audit})`（amendments-register R4、R28）；C7 只负责 HTTP、CLI 与报告。命令键：`stop_worker:<task_id>:kill`（R2）。**C7a 测试装配**：C2 存储；场景写明时运行 C4 的 Scheduler 与 Dispatcher，执行器用 C4 的 fake 执行器（起真实子进程组；`cooperative` 收到 SIGTERM 即退出，`stubborn` 忽略 SIGTERM）。进程是否存在用 `kill(-pgid, 0)` 每 50 ms 采样判定。与 C6 mock Worker 的端到端计时在独立的 change `c7b-kill-chaos`（登记表 Q-C7-06）。

### Requirement: C7-KILL-01 single-goal kill
The system SHALL, on `POST /v1/goals/{id}/kill` by an operator or admin with an `Idempotency-Key`, compute `kill_id = killId(tenant, key)` (C1) and call `requestKill(goal_id, actor, kill_id, {audit: goal_kill})`, which in one transaction sets `kill_requested`, appends `operator.kill{scope:"goal", request_id, kill_id}` and enqueues `stop_worker:<task_id>:kill{reason:"kill", grace_ms:2000}` for every Worker Task with an enqueued `start_worker` and no `worker.exited` — including a claimed task not yet spawned and a task of a Goal that is already terminal, whose `state`, `outcome` and `stop_reason` stay unchanged (R28) — then return 202 `{accepted:true, request_id, kill_id}`; a retry with the same key, target and role SHALL return the same `kill_id` and append nothing; the same key with a different target or role SHALL return 409 `idempotency_conflict`; an unknown Goal SHALL return 404 with an audit row `goal_kill_not_found`.

#### Scenario: C7-KILL-01a kill enqueues kill stops for every unfinished worker
- GIVEN 下表的前置；另一个宿主持有该 Goal 的租约；标「运行 Dispatcher」的行 Dispatcher 在运行
- WHEN `TO` 带 `Idempotency-Key: kill-0001` 请求 `POST /v1/goals/g/kill`
- THEN 202，`kill_id` 匹配 `^kill-[0-9a-f]{32}$` 且不等于 `request_id`；`operator.kill` 带同一 `kill_id`；结果如表；租约不变；`operator_audit` 一行 `goal_kill`；之后该 Goal 再无 `outbox.enqueued(kind=start_worker)`

Examples:

| 行 | 前置 | 结果 |
|---|---|---|
| running | `working`，Task t 有 `worker.started`、无 `worker.exited` | `stop_worker:<t>:kill` 一行（`grace_ms: 2000`），紧随 `operator.kill` 有对应 `outbox.enqueued` |
| claimed | t 的 `start_worker` 已领取，无 `worker.started` | 同样入队 `stop_worker:<t>:kill` |
| terminal-live | Goal 已 `stopped(worker_timeout)`；t 的 `stubborn` 进程已被普通停止发过 SIGTERM、仍在运行；运行 Dispatcher | 入队 `stop_worker:<t>:kill`；该进程组在 kill 提交后 3.5 s 内不存在；`worker.exited{killed}` 一条；Goal 的 `state`、`stop_reason` 不变 |
| terminal-clean | Goal 已 `finished(fixed)`，所有 Task 都有 `worker.exited` | 没有新的 `stop_worker`；`state`、`outcome` 不变；`kill_requested` 变为 true；追加一个 `operator.kill` |
| normal-stop-pending | t 已有 `stop_worker:<t>`（普通停止，退避中） | 另入队 `stop_worker:<t>:kill`（两个键并存，普通停止不能吞掉 kill） |
| dedupe | `running` 之后 Scheduler 处理 `operator.kill`，统一出口也为 t 产出 kill 停止 | `stop_worker:<t>:kill` 仍只有一行 |

#### Scenario: C7-KILL-01b retries, conflicts and unknown goals
- GIVEN C7-KILL-01a `running` 行已完成
- WHEN 按下表请求
- THEN 结果如表

Examples:

| 行 | 请求 | 结果 |
|---|---|---|
| same-key | 同键 `kill-0001` 再请求 g | 202，`kill_id` 相同；`operator.kill` 仍一个；`operator_audit` 仍一行 |
| other-target | 同键请求另一个 Goal h | 409 `idempotency_conflict`；h 不受影响 |
| other-role | 同键改用 `TA` 请求 g | 409 |
| no-key | 不带 `Idempotency-Key` | 400 |
| unknown | 不存在的 goal id，新键 | 404；没有事件和命令；`operator_audit` 一行 `goal_kill_not_found` |

### Requirement: C7-KILL-02 global kill with a resumable operation
The system SHALL, on `POST /v1/kill` by an admin with an `Idempotency-Key`, call `requestKill("*", actor, kill_id, {audit: kill_global})`, which in one transaction registers the member set — every non-terminal Goal plus every terminal Goal that still has a Worker Task with an enqueued `start_worker` and no `worker.exited` — and sets `kill_requested` on all members (R28), then applies C7-KILL-01 to each member; it SHALL return 202 `{accepted, request_id, kill_id, goal_ids}` after registration (C7-API-11); on failure before registration 503 without `kill_id`, on a failure that leaves the response unsent after registration 503 with `kill_id`; a retry with the same key and role resumes the same set, the same key with a different role or a single-goal target returns 409, and an incomplete set SHALL also be completed without any client retry by C4's `resumeKill` within 1 s (R28).

#### Scenario: C7-KILL-02a global kill reaches every goal with live work
- GIVEN 3 个进行中的 Goal（其中 2 个各有一个运行中的 `cooperative` 进程）；1 个已 `finished` 且全部清理完的 Goal；1 个已 `stopped` 但仍有一个运行中的 `stubborn` 进程；Dispatcher 在运行
- WHEN `TA` 带 `Idempotency-Key: gk-0001` 请求 `POST /v1/kill`
- THEN 202，`goal_ids` 恰为 3 个进行中的和那个仍有进程的已停止 Goal；四者各有一个 `operator.kill{scope:"global", kill_id}`；三个 `stop_worker:…:kill` 入队；三个进程组都在 5 s 内不存在；`operator_audit` 一行 `kill_global`

#### Scenario: C7-KILL-02b partial failure resumes with or without the client
- GIVEN 下表的故障
- WHEN 按下表操作
- THEN 结果如表；除 `conflict` 外，每个成员 Goal 最终都恰好一个 `operator.kill`，期间新建的 Goal 不受影响

Examples:

| 行 | 故障与操作 | 结果 |
|---|---|---|
| client-retry | 存储钩子在处理第 2 个成员时抛 `StoreUnavailable`；去掉钩子后同键 `gk-0002` 重试 | 第一次 503 带 `kill_id`；重试 202，`kill_id` 与 `goal_ids` 与原登记相同 |
| no-client | 同上的部分失败；客户端不重试；C4 Scheduler 在运行 | 2 s 内其余成员都有 `operator.kill`（`resumeKill`） |
| before-registration | 钩子让登记事务失败 | 503 不带 `kill_id`；没有 `operator.kill` 和审计行；同键重试正常登记并完成 |
| concurrent | 两个客户端同时用 `gk-0002` 续做（Postgres） | 两者都 202、`kill_id` 相同 |
| no-spawn-after-registration | 登记后、第 2 个成员处理前，该成员的 Dispatcher 停在 `disp.before_begin_spawn`，放行 | `beginSpawn` 看到 `kill_requested` 而拒绝，自身不写任何事件；持有该领取的执行器经 `completeCommand` 写 `worker.exited{reason: cancelled}`（C2 V15）；spawn 0 次 |
| conflict | 同键 `gk-0002` 用 `TO` 请求 `POST /v1/goals/g/kill` | 409 |

### Requirement: C7-KILL-03 side-effect report derived from the event stream
The system SHALL make `npm run cli -- kill <goal_id>` and `kill --all` print, per member Goal, one row per Worker Task with an enqueued `start_worker` and one row per review Task with an enqueued `run_review`, showing for a Worker Task its workspace (`task.created.workspace_ref`, always `retained`) and for a review Task `-` (review copies are deleted, C4-DSP-09, C4 U4-14), and the process (`worker.started.handle`, or `-`), with the state chosen in this order: `never_started` if `worker.exited{reason:"cancelled"}` exists and `worker.started` does not; `gone (<reason>)` if any other `worker.exited` exists (including `crashed` written by the R22 cleanup without `worker.started`), or a `review.*` result exists for a review Task; `stop_failed` if `outbox.dead` exists for a stop command of that Task; otherwise `unknown`; it SHALL re-evaluate until every row is `gone` or `never_started` and the Goal is terminal (`finished` or `stopped`), or 15 s pass, then exit 0 if so (`no worker side effects recorded` when there are no rows) and 11 otherwise; the CLI SHALL keep each pending kill's `Idempotency-Key` under `<CIMEDIC_DATA_DIR>/cli/pending-kill/` until it exits 0, and `kill --resume` SHALL resend every pending key.

#### Scenario: C7-KILL-03a report states follow the event stream
- GIVEN 下表的前置（除另注外，Scheduler 与 Dispatcher 都在运行）
- WHEN 运行 `npm run cli -- kill g`
- THEN 输出表 `task | kind | workspace | process | state`，结果如表

Examples:

| 行 | 前置 | 输出 | 退出码 |
|---|---|---|---|
| running | 一个运行中的 `cooperative` 进程 | 该行 `gone (killed)`，workspace `retained`；末行 `goal g stopped(kill_switch)` | 0 |
| claimed | `start_worker` 已领取、未 spawn | `never_started` | 0 |
| reviewing | 一个运行中的审查（`run_review` 已领取，fake 执行器） | 审查行 workspace `-`、`gone (cancelled)`（`review.rejected{outcome: cancelled}`） | 0 |
| no-workers | Goal 处于 `classify` | `no worker side effects recorded`；`goal g stopped(kill_switch)` | 0 |
| finished-kept | Goal 已 `finished(fixed)`，所有 Task 都已退出 | 各行 `gone (exited)`；末行 `goal g finished(fixed)`（终态保持） | 0 |
| intent-crashed | t 有 `spawn_intent_at`、没有 `worker.started`；`start_worker` 已 `dead{claims_exhausted}`，回收的停止执行器确认无进程后写 `worker.exited{crashed}`（R22） | 该行 `gone (crashed)`，process `-` | 0 |
| late-exit | 停止执行器第一次 dead（钩子），C4 回收后再停成功并写 `worker.exited` | 先显示 `stop_failed`，之后变为 `gone (killed)` | 0 |

#### Scenario: C7-KILL-03b unconfirmed cleanup is reported, kept and resumable
- GIVEN 下表的前置
- WHEN 运行 `kill g`，然后按表操作
- THEN 结果如表

Examples:

| 行 | 前置与操作 | 结果 |
|---|---|---|
| offline | 只有 API 进程，Task t 有 `worker.started`，进程仍在 | 约 15 s 后 t 行 `unknown`；退出码 11；`pending-kill/` 下有该键 |
| stop-dead | 停止执行器对 t 总是 `PermanentExecutorError` | t 行 `stop_failed`；退出码 11 |
| resume | `offline` 之后启动 Scheduler 与 Dispatcher，再运行 `kill --resume` | 用同一个键重发，`kill_id` 相同；t 行 `gone (killed)`；退出码 0；`pending-kill/` 清空 |
