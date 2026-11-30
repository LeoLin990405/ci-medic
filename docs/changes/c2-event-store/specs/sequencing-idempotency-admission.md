# C2 specs: sequencing, transactions, idempotency, admission, terminal goals

### Requirement: C2-SEQ-01 contiguous per-goal sequence, goals independent
The system SHALL assign each Goal's events `goal_seq` from 1 with step 1 and no gaps, keep `goals.last_seq` and `goals.last_hash` equal to the last event, and let a write on one Goal complete while a write transaction on another Goal is open.

#### Scenario: C2-SEQ-01a sequence stays contiguous
- GIVEN 下表的写入序列
- WHEN 读回
- THEN 结果如表

Examples:

| 行 | 写入 | 结果 |
|---|---|---|
| three-tx | `createGoal`（seq 1）后，3 个推进事务分别追加 2、1、3 个事件 | `goal_seq` 为 1..7；`last_seq = 7`；`last_hash` = 第 7 个事件的 hash |
| rollback | 一个事务追加 2 个后抛错，下一个事务追加 1 个 | 新事件 `goal_seq` = 回滚前 `last_seq + 1` |
| other-goal | 事务 1 在 A 上追加后挂起 2 s 不提交；事务 2 在 B 上追加并提交 | 事务 2 在 500 ms 内完成 |

### Requirement: C2-TX-01 one advance is atomic and cancellable
The system SHALL commit or roll back together every write made inside one `withGoalTx` (events, Goal and Task projections, commands, timers, cursor), and SHALL abort a transaction that is still waiting for a lock when its signal is aborted, writing nothing.

#### Scenario: C2-TX-01a six kinds of writes commit or roll back together
- GIVEN `fn` 依次追加事件、更新 Goal 投影、写 Task 投影、入队命令、安排定时器、推进游标
- WHEN 下表的结束方式
- THEN 结果如表

Examples:

| 行 | 结束方式 | 结果 |
|---|---|---|
| commit | `fn` 正常返回 | 六项都可见 |
| rollback | `fn` 最后抛错 | 六项都是调用前的值 |

#### Scenario: C2-TX-01b abort while waiting for the goal lock writes nothing
- GIVEN 事务 1 持有 g 的 Goal 行锁；事务 2 正在等待它
- WHEN 对事务 2 的 `AbortSignal` 调用 `abort()`
- THEN 事务 2 在 500 ms 内抛 `Aborted`，没有任何写入；事务 1 不受影响

### Requirement: C2-TX-02 cursor only moves forward within the stream
The system SHALL default a missing cursor to 0, treat advancing to the current value as a no-op, and raise `CursorRegression` when advancing below the current value or above `last_seq`.

#### Scenario: C2-TX-02a cursor rules
- GIVEN `last_seq = 7`，以及下表的游标状态
- WHEN 调用下表的操作
- THEN 结果如表

Examples:

| 行 | 状态 | 操作 | 结果 |
|---|---|---|---|
| regress | 游标 5 | 推进到 3 | `CursorRegression`，回滚 |
| beyond | 游标 5 | 推进到 8 | `CursorRegression` |
| missing | 从未推进 | `getCursor`，再推进到 0 | 得到 0；无写入、无错误 |
| forward | 游标 5 | 推进到 7 | 成功 |

### Requirement: C2-IDEM-01 replays are no-ops, conflicting replays are errors
The system SHALL, for a draft whose `idem_key` already exists in the Goal, return the existing event with `duplicate: true` without assigning a sequence number when the fingerprint (`type v actor task_id causation_id payload_sha256`) is the same, and raise `IdempotencyConflict` and roll back the whole transaction when it differs; the single exception is `worker.progress`, whose replay is decided on `tree_hash` alone (same `tree_hash` → duplicate even if `changed_files` differs; different → `IdempotencyConflict`, C1-CON-07, R46).

#### Scenario: C2-IDEM-01a replay and conflict outcomes
- GIVEN 已追加过的 draft D，以及下表的第二次追加
- WHEN 第二次追加
- THEN 结果如表

Examples:

| 行 | 第二次追加 | 结果 |
|---|---|---|
| across-tx | 另一个事务里同样的 D | `duplicate: true`，`goal_seq` 相同，`last_seq` 只增加过 1 |
| within-tx | 同一事务的 drafts 里 D 出现两次 | 只插入一条，第二项 `duplicate: true` |
| payload | 同键，payload 一个字段不同 | `IdempotencyConflict`；同事务里排在前面的事件也不可见 |
| actor | 同键同 payload，`worker.output` 的 actor 从 `worker:mock` 换成 `worker:claude-code` | `IdempotencyConflict` |
| causation | 同键同 payload，`causation_id` 不同 | `IdempotencyConflict` |
| progress-tree | `worker.progress` 同键、同 `tree_hash`、`changed_files` 不同 | `duplicate: true`，返回第一次的事件（例外，见 C2-PORT-05a `progress-key`） |

### Requirement: C2-ADM-01 atomic goal creation with admission control
The system SHALL create a Goal row, its `goal.received` (as `goal_seq` 1, whose draft `idem_key` MUST be `root:goal.received`, C3 V-12) and, when given, its operator audit row in one transaction, deduplicate on `(tenant_id, source, external_ref)` and request hash before any backpressure or capacity check (C8 U4-2), and raise `TooManyActiveGoals` when the tenant already has `max_active` non-terminal Goals; a replay SHALL succeed even at capacity and SHALL record an audit row with `action: goal_submit_replay` when `audit` is given.

#### Scenario: C2-ADM-01a creation, replay and capacity
- GIVEN 下表的已有状态与请求
- WHEN 调用 `createGoal`
- THEN 结果如表

Examples:

| 行 | 已有状态 | 请求 | 结果 |
|---|---|---|---|
| create | 无 | `(api, k1, H)` + audit | `created: true`，Goal 行、seq 1 的 `goal.received`、一行审计 |
| replay | 已有 `(api, k1, H)` | 同参数 + audit | `created: false`，返回原 Goal；多一行 `goal_submit_replay` 审计 |
| hash-conflict | 已有 `(api, k1, H)` | `(api, k1, H2)` | `IdempotencyConflict`，无审计行 |
| replay-full | `max_active = 1`，已有进行中的 k1 | 重放 k1 | 成功（`created: false`），不返回 `TooManyActiveGoals` |
| bad-idem | 无 | draft 的 `idem_key` 不是 `root:goal.received` | `InvalidEvent`，无 Goal |
| full | `max_active = 1`，已有进行中的 Goal | 新 key | `TooManyActiveGoals`，无新行、无新事件 |

#### Scenario: C2-ADM-01b concurrent creation is serialized
- GIVEN Postgres；钩子 `afterAdmissionCount`：第一个请求通过计数点后暂停；测试确认第二个请求已发起、且 300 ms 内没有到达计数点（它在等准入锁）；然后放行第一个
- WHEN 下表的并发请求全部结束
- THEN 结果如表；把准入锁去掉后，「last-slot」行必然失败（变异检查）

Examples:

| 行 | 状态 | 并发请求 | 结果 |
|---|---|---|---|
| last-slot | `max_active = 1`，无进行中 | 2 个请求，不同 key | 恰好 1 个成功，另一个 `TooManyActiveGoals` |
| identical | 无 Goal | 10 个请求，同 key 同 hash | 恰好 1 个 `created: true`；库里 1 个 Goal、1 个 `goal.received` |

### Requirement: C2-ADM-02 evidence is readable when the goal becomes visible; stopped at submission
The system SHALL accept in `createGoal` only artifacts given as `{kind: ci_log | worker_output, sha256}` whose blob, checked inside the creation transaction under the per-sha blob lock, exists and verifies against its hash (otherwise `InvalidEvent{artifact_missing}`), require the draft's `evidence` pointers to equal those hashes (`InvalidEvent{evidence_mismatch}`), insert their artifact rows and Goal references in the creation transaction only when `created: true`, so that any reader that can see the Goal can read its evidence; `putBlob` SHALL, under the per-sha blob lock, write the redacted bytes durably (or reuse an identical blob), insert or extend its blob lease to now + 10 min, insert no artifact row, and refuse with `StoreUnavailable{unreferenced_full}` when unreferenced blobs would exceed 64 MiB; reclamation SHALL, under the same lock, delete only blobs that have no artifact row and whose lease has expired (R43); when `stopped_draft` is given, the store SHALL append `goal.stopped{reason: sandbox_unavailable, summary: "container sandbox required for untrusted target", side_effects: []}` with actor `host` and `causation_id` = the `goal.received` id as `goal_seq` 2 in the same transaction, project `stopped` with `needs_turn = false`, and append nothing on replay.

#### Scenario: C2-ADM-02a evidence publishing and submission-time stop
- GIVEN 下表的请求或状态
- WHEN 执行
- THEN 结果如表

Examples:

| 行 | 请求或状态 | 结果 |
|---|---|---|
| created | `putBlob(ci_log)` 后 `createGoal({artifacts: [{ci_log, sha}]})` 提交；**另一个存储实例**在收到 `goal_events` 门铃后立即 `getArtifact(g, sha)` | 返回内容（Goal 可见时证据可读） |
| replay | 重放同一请求 | `created: false`；不新增 artifact 行；blob 只有一个 |
| rejected | `TooManyActiveGoals` | 无 Goal、无 artifact 行；blob 保留为未引用 |
| missing-blob | `createGoal` 引用一个从未 `putBlob` 的 sha | `InvalidEvent{artifact_missing}`，无 Goal |
| mismatch | draft `evidence` 指针的 sha 与 artifacts 不一致 | `InvalidEvent{evidence_mismatch}`，无 Goal |
| full | 未引用 blob 已占 64 MiB，再 `putBlob` | `StoreUnavailable{unreferenced_full}` |
| reclaim | 一个未引用、租约已过期的 blob；一个未引用、租约未过期的 blob；一个被 Goal 引用、租约已过期的 blob；执行回收 | 只删除第一个 |
| stopped | 带 `stopped_draft` | 同一事务：seq 1 `goal.received`、seq 2 `goal.stopped{sandbox_unavailable, summary 如上, side_effects: []}`，actor `host`，`causation_id` = seq 1 的 id；投影 `stopped/sandbox_unavailable`、`needs_turn = false`；`listGoalsToAdvance` 不返回它 |
| stopped-replay | 重放带 `stopped_draft` 的请求 | `created: false`；事件仍只有 2 条 |

### Requirement: C2-TERM-01 only audit-class events after a terminal state
The system SHALL, once a Goal has `goal.finished` or `goal.stopped`, accept only the C1-CON-05 audit-class types (`worker.output worker.progress worker.exited task.evidence review.started review.passed review.rejected outbox.dead operator.kill guard.escalated`, and `outbox.enqueued` of `stop_worker`), each through its own entry point, and reject every other type with `GoalTerminal`.

#### Scenario: C2-TERM-01a audit-class events only after terminal
- GIVEN 一个已终态的 Goal，以及下表的写入
- WHEN 执行
- THEN 结果如表

Examples:

| 行 | 写入 | 结果 |
|---|---|---|
| late-exit | 仍有有效领取的 `start_worker` 执行器 `completeCommand([worker.exited])` | 成功，投影不变 |
| guard | 推进单元追加 `guard.escalated` | 成功 |
| progress | 仍有有效领取的 `start_worker` 执行器追加 `worker.progress` | 成功 |
| task | 推进单元追加 `task.created` | `GoalTerminal` |
| second-terminal | 追加第二个 `goal.finished` | `GoalTerminal` |
| timer | 追加 `timer.fired` | `GoalTerminal` |
| decision | 追加 `agent.decision`（迟到的决定） | `GoalTerminal`（R36：不入账；C4 在终态前记录它，design D-11） |
| kill | `requestKill(g, "operator:operator", kill-a…)`，没有未结束的 Worker Task | 只追加 `operator.kill`；状态不变；不入队命令 |
| start | 推进单元 `enqueueCommand(start_worker)` | `GoalTerminal` |
