# C2 specs: commands (outbox)

命令种类、payload、执行硬截止与租约见 C1-CON-07；幂等键与写入规则见 amendments-register R2、R3。**有效领取** = 命令为 `running`、`claim_token` 等于给出的令牌、且按数据库时钟 `claim_expires_at` 尚未到达。`max_attempts = 4`。

### Requirement: C2-CMD-01 claims are exclusive, expiring, bounded and stop-first
The system SHALL atomically claim up to `limit` commands that are `pending` and due, or `running` with an expired claim, in both cases only while `attempts < 4` (exhausted commands are reaped, C2-CMD-05), setting each to `running` with the caller as holder, `claim_expires_at = now + lease_ms`, `attempts + 1` and a new random 128-bit token; never hand one command to two callers at once; return `stop_worker` before other kinds; and reject at write time any command whose `kind` is not one of the three (database constraint).

#### Scenario: C2-CMD-01a concurrent claimers never share a command
- GIVEN 5 个 pending 命令
- WHEN 两个 holder 并发各领 `limit=5`
- THEN 两者合计 5 条、互不重复，5 个令牌两两不同

#### Scenario: C2-CMD-01b claim details
- GIVEN 下表的状态
- WHEN 领取或写入
- THEN 结果如表

Examples:

| 行 | 状态 | 结果 |
|---|---|---|
| reclaim | running 的领取已过期，`attempts = 1` | 另一 holder 领到它，`attempts = 2`，令牌不同 |
| stop-first | 3 个 pending `start_worker`、1 个 pending `stop_worker`，`limit = 1` | 返回 `stop_worker` |
| intent | 被重领的 `start_worker` 之前已 `beginSpawn` | 领取结果带原 `spawn_intent_at` 与 `spawn_host` |
| bad-kind | 测试辅助以 owner 角色插入 `kind = 'push'` 的行 | 数据库拒绝（CHECK 约束），无行 |
| stop-no-goal-lock | g 的 Goal 行被一个停住的推进持有；g 有 pending 的 `stop_worker:t1:kill` | 领取在 100 ms 内返回它；`assertCommandLive(…)`（不带 `lock`）与不带事件的 `completeCommand(id, token, [])` 都在 100 ms 内完成（只锁命令行），停止通道不被 Goal 行锁挡住（X4b3-1） |

### Requirement: C2-CMD-02 only a valid claim can finish a command; narrow replay guarantee
The system SHALL let `completeCommand` and `failCommand` take effect only on a valid claim; a repeat with the same token, same operation and same parameters SHALL return the first result with `replayed: true` and write nothing, but only while no newer claim exists; every other call SHALL change nothing and return `stale_claim`.

#### Scenario: C2-CMD-02a stale, expired and replayed calls
- GIVEN 下表的情形
- WHEN 调用
- THEN 结果如表

Examples:

| 行 | 情形 | 调用 | 结果 |
|---|---|---|---|
| superseded | A 得 t1，过期后 A 再领得 t2 | 用 t1 complete | `stale_claim`；仍 running、令牌 t2；无结果事件 |
| expired | 领取 200 ms，已过 300 ms，无人重领 | complete | `stale_claim` |
| done | 已用 t2 完成 | 用 t1 fail | `stale_claim`；仍 `done` |
| replay-complete | 用 t complete 成功 | 同参数再调 | `{ok: true, replayed: true}`；事件只有一次 |
| replay-fail | 用 t fail(retry 5 s) 成功 | 同参数再调 | `{ok: true, state: pending, replayed: true}`；`next_attempt_at` 不变 |
| replay-after-reclaim | 用 t1 fail(retry 10 ms) 成功，随后被重领得 t2 | 用 t1 重放同一 fail | `stale_claim`（调用方用 `getCommand` 查证） |
| replay-other-op | 用 t complete 成功 | 用 t fail | `stale_claim` |

### Requirement: C2-CMD-03 completion and results commit together
The system SHALL, in `completeCommand(id, token, drafts)`, append the result events and set the command `done` in one transaction; if the claim is not valid nothing is written; when `drafts` is empty (a `stop_worker` that wrote no event) it SHALL lock only the command row and never wait for the Goal row lock, and claiming never takes Goal row locks (X4b3-1).

#### Scenario: C2-CMD-03a failure between append and done leaves no trace
- GIVEN 钩子 `beforeCommandDone` 在追加结果事件后抛错
- WHEN 调 `completeCommand`
- THEN 结果事件与 `done` 都不可见，命令仍 running、令牌不变

### Requirement: C2-CMD-04 global bulkhead counts real worker slots
The system SHALL never let more than `max_running_start_worker` `start_worker` commands hold a slot; a slot is taken at the first claim and released only when the task's `worker.exited` is appended (for a traceless `dead` of any `error_code` the store appends it itself, C2-CMD-05, R39a); a `start_worker` SHALL be completed (`done`) only if the Task has a `worker.exited` (existing or in the same batch), so `done` can never release a slot while a process may remain; a re-claim reuses its slot; counting and claiming SHALL be serialized so that concurrent claimers cannot both see a free slot.

#### Scenario: C2-CMD-04a bulkhead holds when claimers race at the count
- GIVEN 上限 1，2 条 pending `start_worker`；钩子 `afterBulkheadCount`：第一个领取事务计数后暂停；测试确认第二个领取已发起、且 300 ms 内没有到达计数点；然后放行第一个
- WHEN 两个领取都结束
- THEN 合计只领到 1 条；持有名额的恰好 1 条；去掉隔舱锁后此场景必然失败（变异检查）

#### Scenario: C2-CMD-04b slot lifetime
- GIVEN 上限 1，以及下表的状态
- WHEN 另一 holder 领取 `start_worker`
- THEN 结果如表

Examples:

| 行 | 唯一一条 `start_worker` 的状态 | 结果 |
|---|---|---|
| running | 已领取、有 `worker.started`、无 `worker.exited` | 领不到；追加其 `worker.exited` 后领到下一条 |
| reclaim | 持有名额，领取已过期 | 领到这一条，名额数仍为 1 |
| dead-started | `dead{claims_exhausted}`，有 `worker.started` 无 `worker.exited` | 领不到；有一条 `stop_worker:<task>` 处于 pending；其执行器按 R22 例外经 `completeCommand` 写 `worker.exited` 后才领到 |
| dead-intent | `dead{claims_exhausted}`，有 `spawn_intent_at`，无 `worker.started` | 同上（名额不因缺少 `worker.started` 而释放） |
| dead-clean | `dead{executor_failed}`（在 `beginSpawn` 之前失败），无 `spawn_intent_at`、无 `worker.started` | 立即领到下一条 |
| crashed-after-intent | 有 `spawn_intent_at`，执行器 `cleanup` 确认进程消失后 `completeCommand([worker.exited{crashed}])` | 命令 `done`，名额立即释放，领到下一条 |
| done-without-exit | 有 `worker.started`，执行器 `completeCommand([])`（不带 `worker.exited`，此前也没有） | `InvalidEvent{exit_required}`；命令仍 running；名额仍占用 |
| unconfirmed | 上面的停止命令以 `dead{worker_unconfirmed}` 结束 | 仍领不到（名额继续占用，RUNBOOK 处理） |

#### Scenario: C2-CMD-04c fourth claim crashing after os spawn keeps the slot until the process is confirmed gone
- GIVEN 上限 1；`start_worker:t1` 的前 3 次领取都在 `beginSpawn` 之前过期（无痕迹）；第 4 次领取 `beginSpawn` 成功，测试随即启动一个真实的休眠子进程（新进程组，与 C4-DSP-08a 共用屏障 `disp.after_os_spawn`），然后放弃这个领取（模拟宿主在写 pid 文件、追加 `worker.started` 之前被杀）；另有 pending 的 `start_worker:t2`
- WHEN 第 4 次领取过期后，下一次领取触发回收；随后测试扮演停止执行器：先在进程仍存活时尝试确认（确认不了 → `dead{worker_unconfirmed}`），再按 RUNBOOK 由推进单元以同键重新入队（重新激活），新领取在杀掉该进程组、确认它已消失后 `completeCommand([worker.exited{crashed}])`
- THEN 回收后 `start_worker:t1` 为 `dead{claims_exhausted}`，同事务入队 `stop_worker:t1`，无 `worker.exited`；回收之后，对 t1 的任何令牌（含第 4 次领取的令牌）调用 `beginSpawn` 都不成功，spawn 计数始终为 1；进程存活期间测试的进程计数为 1、`t2` 领取不到、持有名额的 `start_worker` 为 1；第一次停止执行以 `dead{worker_unconfirmed}` 结束：只写 `outbox.dead{worker_unconfirmed}`，**不写 `worker.exited`**，名额仍占用；第二次写入 `worker.exited` 后进程计数为 0、名额释放、`t2` 被领取。（宿主真实被杀、经生产恢复路径的同一时序由 C4-DSP-05a 与 C6-TR-03a/c 的 chaos 覆盖，见 register-updates-r4b-c2 W10）

### Requirement: C2-CMD-05 retries, dead letters and exhausted claims
The system SHALL, on `failCommand(…, {retry_in_ms, error})`, return the command to `pending` with `next_attempt_at = now + retry_in_ms` and a redacted `last_error` while `attempts < 4`, and otherwise apply the exhaustion rule below; on `{dead: {error_code, error}}` set it `dead` with that `error_code` (`executor_failed`, `sandbox_unavailable`, `claims_exhausted` or `worker_unconfirmed`) and append exactly one `outbox.dead{error_code}` in the same transaction — except that a `start_worker` or `run_review` whose `spawn_intent_at` is set SHALL NOT be put `dead` by its executor (`InvalidEvent{dead_after_spawn_intent}`; after the intent the executor completes with `worker.exited{crashed}` / `review.rejected` once its process is confirmed gone, or retries, C4-DSP-08). **Exhaustion**: a command whose claim expired, or whose retry was requested, with `attempts ≥ 4` SHALL never be handed out again; the store SHALL, in its own Goal transaction under the Goal row lock, set it `dead{claims_exhausted}`, append exactly one `outbox.dead`, and in the same transaction: for a `start_worker` with `worker.started` or `spawn_intent_at` but no `worker.exited`, enqueue or re-arm `stop_worker:<task_id>{reason: stop, grace_ms: 5000}` (R22, R23); for a `run_review` with `spawn_intent_at` or `review.started` but no review result, enqueue or re-arm `stop_worker:<review task_id>{reason: stop, grace_ms: 5000}` (R40). **Traceless start** (R39): whenever a `start_worker` with neither `spawn_intent_at` nor `worker.started` becomes `dead` — by `failCommand({dead})` or by exhaustion, whatever its `error_code` (including `sandbox_unavailable`, R39a) — the store SHALL append in the same transaction, after `outbox.dead{error_code}`, a `worker.exited{reason: crashed, exit_code: null}` with key `<outbox_id>:worker.exited` and release the slot; its old tokens cannot `beginSpawn`, so zero spawns are provable.

#### Scenario: C2-CMD-05a failure outcomes
- GIVEN 下表的命令与调用
- WHEN 执行
- THEN 结果如表

Examples:

| 行 | 调用 | 结果 |
|---|---|---|
| retry | `attempts = 1`，`fail({retry_in_ms: 300, error: "spawn failed: <K>"})` | 立即领不到；400 ms 后领到；`last_error` 含 `[REDACTED:known_secret]` |
| explicit-cap | 在 `beginSpawn` 之前，领取并 `fail({retry_in_ms: 10, error: "x"})`，连续 4 次 | 第 4 次返回 `{state: dead}`；同一事务里恰好一条 `outbox.dead{error_code: claims_exhausted}` 和一条 `worker.exited{crashed, exit_code: null}`；名额已释放；之后领不到；无停止命令；旧令牌 `beginSpawn` 为 `not_live` |
| sandbox | `beginSpawn` 之前 `fail({dead: {error_code: sandbox_unavailable, error: "x"}})` | **同一事务**里两条事件：`outbox.dead{error_code: sandbox_unavailable}`，其后 `worker.exited{reason: crashed, exit_code: null}`（键 `<outbox_id>:worker.exited`）；名额释放；spawn 计数 0（无 `spawn_intent_at`、无 `worker.started`，旧令牌 `beginSpawn` 为 `not_live`）；`outbox.dead.error_code` 仍为 `sandbox_unavailable`，停止原因由 C3 据此定为 `sandbox_unavailable`，不因补写的 `worker.exited` 改变（R39a，C1-CON-07a [r39-store]） |
| executor | `beginSpawn` 之前 `fail({dead: {error_code: executor_failed, error: "x"}})` | 同一事务里 `outbox.dead{error_code: executor_failed}` 和 `worker.exited{crashed, exit_code: null}`（键 `<outbox_id>:worker.exited`）；名额立即释放；旧令牌 `beginSpawn` 为 `not_live` |
| missing-code | `fail({dead: {error: "x"}})`（缺 `error_code`） | `InvalidEvent`，命令不变 |
| dead-after-intent | `beginSpawn` 成功之后 `fail({dead: {error_code: executor_failed, error: "x"}})` | `InvalidEvent{dead_after_spawn_intent}`，命令不变；随后 `fail({retry_in_ms: 5000, error: "cleanup unconfirmed"})` 成功 |
| atomic | 钩子 `beforeCommandDone` 在追加 `outbox.dead` 后抛错；然后去掉钩子用同参数重试 | 第一次：命令仍 running，无 `outbox.dead`；重试后：`dead` 与 `outbox.dead` 同时可见，各一条 |

#### Scenario: C2-CMD-05b exhausted claims are reaped, never handed out
- GIVEN 下表的命令，其领取已连续过期 4 次（`attempts = 4`）
- WHEN 两个 holder 同时发起第 5 次领取
- THEN 结果如表；两个 holder 都没有拿到该命令，任何令牌都不能对它 `beginSpawn`

Examples:

| 行 | 命令与痕迹 | 结果 |
|---|---|---|
| start-intent | `start_worker`，有 `spawn_intent_at`，无 `worker.started` | `dead{claims_exhausted}`；恰好一条 `outbox.dead`；同事务入队 `stop_worker:<task>{stop, 5000}`；名额保持占用 |
| start-started-rearm | `start_worker`，有 `worker.started`；该 Task 已有一条 `done` 的 `stop_worker:<task>` | `dead{claims_exhausted}`；那条停止命令被重新激活为 pending（`rearm_count = 1`，payload 不变） |
| start-clean | `start_worker`，没有任何启动痕迹 | 同一事务里 `dead{claims_exhausted}`、`outbox.dead` 和 `worker.exited{crashed, exit_code: null}`；无停止命令；名额释放；旧令牌 `beginSpawn` 为 `not_live` |
| review | `run_review:r1`，有 `spawn_intent_at`（或 `review.started`），无审查结果 | `dead{claims_exhausted}`；恰好一条 `outbox.dead`；同事务入队 `stop_worker:r1{stop, 5000}`；该停止命令的领取之后可按 C2-PORT-05a `review-stop-exception` 写 `review.rejected`；确认不了时它以 `dead{worker_unconfirmed}` 结束、不写事件（R40） |
| review-clean | `run_review`，没有任何启动痕迹 | `dead{claims_exhausted}`；恰好一条 `outbox.dead`；无停止命令 |
| stop | `stop_worker` | `dead{claims_exhausted}`；恰好一条 `outbox.dead` |

### Requirement: C2-CMD-06 no new side effects after a kill or a terminal state
The system SHALL reject `enqueueCommand` of `start_worker` or `run_review` with `KillRequested` when the Goal has `kill_requested`, and with `GoalTerminal` when the Goal is terminal, checking under the Goal row lock; stop commands SHALL always be accepted.

#### Scenario: C2-CMD-06a enqueue guard outcomes
- GIVEN 下表的 Goal 状态
- WHEN 推进单元入队下表的命令
- THEN 结果如表

Examples:

| 行 | Goal 状态 | 命令 | 结果 |
|---|---|---|---|
| killed-start | 已单 Goal kill | `start_worker` | `KillRequested`，回滚 |
| killed-review | 已单 Goal kill | `run_review` | `KillRequested` |
| killed-stop | 已单 Goal kill | `stop_worker:<t>` | 成功 |
| member | 已被全局 kill 登记为成员、尚未逐 Goal 处理 | `start_worker` | `KillRequested` |
| terminal | 已 `stopped` | `start_worker` | `GoalTerminal` |

#### Scenario: C2-CMD-06b kill racing an enqueue is serialized
- GIVEN 推进单元已锁住 g、即将入队 `start_worker:<t>`；另一连接同时调用 `requestKill(g, …)`（钩子控制交错，两种先后各测一次）
- WHEN 两者都结束
- THEN 推进单元先提交：`start_worker:<t>` 存在、`operator.kill` 的 `goal_seq` 更大、且 kill 事务入队了 `stop_worker:<t>:kill`；kill 先提交：入队抛 `KillRequested`、没有 `start_worker:<t>`

### Requirement: C2-CMD-07 liveness check
The system SHALL report through `assertCommandLive(id, token, {lock?})` — with `lock: true` reading under a `FOR SHARE` lock on the Goal row held only until it returns, so that the answer is consistent with every kill or stop committed before it (X4b2-3, R47) — whether the claim is valid, whether the Goal has `kill_requested`, whether it is terminal, and whether any stop command exists for the task.

#### Scenario: C2-CMD-07a liveness outcomes
- GIVEN 下表的情形
- WHEN `assertCommandLive`
- THEN 结果如表

Examples:

| 行 | 情形 | 结果 |
|---|---|---|
| live | 有效领取，Goal 正常 | `{live: true, kill_requested: false, goal_terminal: false, stop_requested: false}` |
| killed | 领取后 `requestKill(g)` | `{live: true, kill_requested: true, stop_requested: true}` |
| expired | 领取已过期（不论是否被重领） | `live: false` |
| terminal | Goal 已 `stopped` | `goal_terminal: true` |
| locked | 另一事务持有 g 的 Goal 行锁并即将提交 `requestKill`；此时以 `{lock: true}` 调用 | 调用等到该事务提交后才返回，结果 `kill_requested: true`；返回后不再持有锁（另一事务可立即锁住 Goal 行） |

### Requirement: C2-CMD-08 command idempotency keys
The system SHALL use the four keys `start_worker:<task_id>`, `run_review:<task_id>`, `stop_worker:<task_id>`, `stop_worker:<task_id>:kill`; for the first two a repeat with the same fingerprint (`kind task_id payload`) is a duplicate and a different fingerprint raises `IdempotencyConflict`; for the two stop keys a repeat while `pending` or `running` is a duplicate keeping the first payload, and a repeat while `done` or `dead` re-arms it (`pending`, `attempts = 0`, payload unchanged, `rearm_count + 1`); the kill key and the normal stop key coexist; `findCommandByIdemKey` returns the command for a key.

#### Scenario: C2-CMD-08a key semantics
- GIVEN 下表的已有命令与入队
- WHEN 入队
- THEN 结果如表

Examples:

| 行 | 已有 | 入队 | 结果 |
|---|---|---|---|
| start-dup | `start_worker:t1` | 同 payload | `duplicate: true`，一行 |
| start-conflict | `start_worker:t1` | 不同 `objective` | `IdempotencyConflict`，回滚 |
| review-conflict | `run_review:r1` | 不同 `head` | `IdempotencyConflict` |
| stop-collapse | `stop_worker:t1{timeout, 5000}` pending | `stop_worker:t1{stop, 5000}` | `duplicate: true`，payload 仍为 timeout |
| kill-coexists | `stop_worker:t1` pending | `stop_worker:t1:kill{kill, 2000}` | 两行并存 |
| kill-dup | `stop_worker:t1:kill` running | 再入队同键 | `duplicate: true` |
| rearm | `stop_worker:t1` 已 `done` | 同键入队 | `rearmed: true`；pending、`attempts = 0`、`rearm_count = 1` |
| find | `stop_worker:t1:kill` 存在 | `findCommandByIdemKey("stop_worker:t1:kill")` | 返回该行（含 `reason`） |

### Requirement: C2-CMD-09 spawn intent is recorded under the goal lock
The system SHALL, in `beginSpawn(id, token)` for `start_worker` and `run_review`, verify under the Goal row lock that the claim is valid, the Goal is neither terminal nor `kill_requested`, no stop command (either key, any state) exists for the task, and — for `start_worker` — the Goal's projected `spent.worker_runs` is below `budget.max_worker_runs`, then record `spawn_intent_at` and `spawn_host` and commit; it SHALL return `wrong_kind` for `stop_worker`, the failing reason without recording anything when a check fails, and `{ok: true, already: true}` without changing the record when the same token already recorded an intent. Because global kill registration sets `kill_requested` under the same Goal row locks (C2-KILL-02), every `beginSpawn` is ordered strictly before or after it.

#### Scenario: C2-CMD-09a begin spawn outcomes
- GIVEN 下表的情形
- WHEN `beginSpawn(id, token)`
- THEN 结果如表

Examples:

| 行 | 情形 | 结果 |
|---|---|---|
| ok | 有效领取，Goal 正常，`spent.worker_runs = 1`、`max_worker_runs = 2` | `{ok: true}`；`spawn_intent_at`、`spawn_host` 已提交 |
| again | 同令牌第二次调用 | `{ok: true, already: true}`；时间不变 |
| budget | `spent.worker_runs = 2`、`max_worker_runs = 2`，Goal 尚未终态 | `budget_exhausted`；无意图记录 |
| killed | 领取后 `requestKill(g)` 已提交 | `kill_requested`；无意图记录 |
| member | Goal 已被全局 kill 登记为成员（尚未逐 Goal 处理） | `kill_requested` |
| expired | 领取已过期 | `not_live` |
| stop-exists | 该 Task 已有 `stop_worker:<t>`（已 done） | `stop_requested` |
| terminal | Goal 已终态 | `goal_terminal` |
| review-ok | `run_review` 的有效领取 | `{ok: true}`（不做 worker_runs 检查） |
| wrong-kind | 对 `stop_worker` 的领取调用 | `wrong_kind` |

#### Scenario: C2-CMD-09b kill racing begin spawn is strictly ordered
- GIVEN 钩子控制交错，下表各种先后各测一次
- WHEN 都结束
- THEN 结果如表；不存在「kill 已生效而之后又记录了启动意图」的结果

Examples:

| 行 | 先后 | 结果 |
|---|---|---|
| single-kill-first | 单 Goal kill 提交，然后 `beginSpawn` | `kill_requested`，无意图 |
| spawn-first | `beginSpawn` 提交，然后单 Goal kill | 有意图；kill 事务入队了 `stop_worker:<t>:kill` |
| global-waits | `beginSpawn` 持有 Goal 行锁时暂停；全局 kill 登记开始 | 登记在该 Goal 行上等待；`beginSpawn` 提交后登记才继续并置 `kill_requested`；成员处理入队 `stop_worker:<t>:kill` |
| global-first | 全局 kill 登记提交，然后对成员的 Worker 与 Review 命令分别 `beginSpawn` | 两次都 `kill_requested`，无意图 |
| enqueue-vs-global | 推进单元持有 Goal 行锁、即将入队 `start_worker` 时暂停；全局 kill 登记开始 | 登记等待；推进单元提交后，成员处理为该 Task 入队 `stop_worker:<t>:kill`；该 `start_worker` 之后的 `beginSpawn` 返回 `kill_requested` |

### Requirement: C2-CMD-10 executor progress events are fenced by the claim
The system SHALL accept `appendCommandEvents(outbox_id, token, drafts)` without the Goal lease, under the Goal row lock, sequencing, idempotency and write pipeline of any append, only while the claim is valid and under the rules of C2-PORT-05; otherwise it SHALL raise `StaleClaim` (or `GoalNotFound`) and write nothing.

#### Scenario: C2-CMD-10a fenced progress outcomes
- GIVEN 下表的情形
- WHEN 执行器追加 `worker.output`
- THEN 结果如表

Examples:

| 行 | 情形 | 结果 |
|---|---|---|
| ok | 宿主 B 持有 g 的有效租约；执行器持有 `start_worker:t1` 的有效领取；追加 C1 合法样本 `worker.output` | 成功，序号连续；B 的租约不变 |
| expired | 领取 200 ms，已过 300 ms，无人重领 | `StaleClaim` |
| superseded | 同 holder 先得 t1，过期后重领得 t2；用 t1 追加 | `StaleClaim`；用 t2 成功 |
| other-goal | 用 Goal h 的命令令牌向 Goal g 追加 | `StaleClaim` |
| unknown | 不存在的 outbox_id | `GoalNotFound` |
