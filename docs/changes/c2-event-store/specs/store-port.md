# C2 specs: store ports, factory, errors, write pipeline, terminal consistency, entry points

端口伪代码（不是可运行代码）。所有方法异步，都接受可选 `signal: AbortSignal`。每个存储实例在创建时绑定一个 `tenant_id`（v1 只有 `default`），每条查询都带这个条件；其他租户的 Goal、事件、artifact 对它不可见（读为 `null` 或空，C5 U4-12）。

```
// src/orchestration/ports/event-store.ts
interface EventStore {
  start() / dispose()                                                // 工厂返回的对象；create() 不做 IO
  createGoal({draft, artifacts?: [{kind: "ci_log"|"worker_output", sha256}], audit?, stopped_draft?}, {max_active})
      → {created, goal, events}            // blob 须先经 putBlob 写好；draft.idem_key = "root:goal.received"（R27、R43、R-C7r4-02、C3 V-12）
  getGoal(goal_id); listGoalsToAdvance(holder, limit) → goal_id[]
  listKillPending() → goal_id[]                    // 待 kill 且未 goal.stopped 的 Goal，不论租约在谁手里（X4b2-2）

  requestKill(target: goal_id | "*", actor, kill_id, {request_id, audit}) → {goal_ids}
  listIncompleteKills() → [{kill_id, scope, registered_at, pending_goal_ids}]   // registered_at 取数据库时钟（C4 U4-8）
  takeOverForKill(goal_id, kill_id, taker) → {epoch}  // 只在 kill_id 已为该 Goal 登记时可用；只终止经 pg_blocking_pids 与推进标记确认的阻塞者（R38）
  resumeKill(kill_id) → {goal_ids}

  withGoalTx<T>(goal_id, lease: {holder, epoch}, fn: (tx) → T) → T
    tx.appendEvents(drafts) → Array<EventRow & {duplicate}>
    tx.updateGoalProjection({state?, size?, outcome?, stop_reason?, spent?, needs_turn?, projection_source?: "normal"|"emergency"})
    tx.upsertTaskProjection(task)
    tx.enqueueCommand({kind, task_id, payload, idem_key}) → {outbox_id, duplicate, rearmed}
    tx.scheduleTimer({key, due_in_ms, purpose, ref}) → {generation}; tx.cancelTimer(key)
    tx.dueTimers(); tx.markTimerFired(key, generation)
    tx.getCursor(consumer); tx.advanceCursor(consumer, seq)
    tx.now(); tx.readGoal(); tx.listTasks()

  withEmergencyTx<T>(goal_id, lease, fn: (etx) → T) → T          // R42：持租约，不经状态机 step 有毒事件
    etx.deadLetter(consumer, goal_seq, detector)                  // 写 dead_letters（原独立的 deadLetter 并入这里）
    etx.appendEvents([guard.escalated{level: stop, …}, goal.stopped{reason: internal_error, …}])
    etx.enqueueCommand(stop_worker…)                              // 不取消定时器：终态后残留定时器是空操作（C2-LEASE-05、C2-TERM-01，X4b2-4）
    etx.updateGoalProjection({state: "stopped", stop_reason, projection_source: "emergency"})
    etx.advanceCursor(consumer, poison_seq)                       // 可越过未处理的有毒事件

  readEvents(goal_id, after_seq, limit ≤ 500); readSnapshot(goal_id) → {events, head: {last_seq, last_hash}}
  subscribe("goal_events" | "commands_ready", onSignal) → unsubscribe
  getTask(task_id)

  acquireLease(goal_id, holder, ttl_ms) → {epoch} | null
  renewLease(goal_id, holder, epoch, ttl_ms) → boolean; releaseLease(goal_id, holder, epoch) → boolean
  recordHeartbeat(host_id); schedulerAlive(window_s) → boolean   // /readyz 的 scheduler 检查（C4 U4-7）

  claimCommands({holder, kinds, limit, lease_ms})
      → Array<CommandRow & {claim_token, goal_kill_requested, spawn_intent_at, spawn_host}>   // 耗尽的命令不返回（C2-CMD-05b）
  assertCommandLive(outbox_id, token, {lock?: boolean}) → {live, kill_requested, goal_terminal, stop_requested}
                                                   // lock: true 时在 Goal 行 FOR SHARE 下读、只持有到返回（X4b2-3、R47）
  beginSpawn(outbox_id, token) → {ok: true, already?}
      | {ok: false, reason: "not_live"|"kill_requested"|"goal_terminal"|"stop_requested"|"budget_exhausted"|"wrong_kind"}
  appendCommandEvents(outbox_id, token, drafts) → Array<EventRow & {duplicate}>
  completeCommand(outbox_id, token, drafts) → {ok: true, replayed?} | {ok: false, reason: "stale_claim"}
  failCommand(outbox_id, token, {retry_in_ms, error} | {dead: {error_code, error}})
      → {ok: true, state: "pending"|"dead", replayed?} | {ok: false, reason: "stale_claim"}
  getCommand(outbox_id); findCommandByIdemKey(idem_key)

  noteDelivery(goal_id, lease, consumer, goal_seq) → {count, consumed}
  countRecentEvents(goal_id, window_s, {exclude_types: string[]}) → {count}   // C4 U4-1
  revokeLease(goal_id, holder, epoch) → {epoch}        // 只有当前 holder 以当前 epoch 可调用；会让进行中的旧推进在提交前失败

  recordOperatorAction({role, action, target, request_id, kill_id?}) → id
  migrationStatus() → {current, latest, checksums_ok}; appRoleCanMutateEvents() → boolean
}
// src/audit/ports/event-reader.ts：readEvents、readSnapshot、getGoal
// src/shared-kernel/ports/artifact-store.ts：
//   putBlob(bytes) → {sha256, bytes}                       // 写内容寻址 blob 并插入或续上 blob 租约（10 min），不插 artifact 行（R27、R43）
//   putArtifact(goal_id, kind, bytes) → {sha256, bytes, duplicate}   // 写 blob 并为该 Goal 插行与引用（Goal 已存在时用）
//   getArtifact(goal_id, sha256) → bytes | null             // 无引用或 blob 缺失 → null；哈希不符 → 抛 ArtifactCorrupt（C5 U-14）
// src/infra/store/factory.ts：EventStoreFactory.create(kind: "postgres" | "fake", config, options?: {hooks?, migrationsDir?})
//   → 实现上述端口的对象（带 start() / dispose()，C1-ARCH-02）；options 只在 NODE_ENV=test 时允许
```

### Requirement: C2-PORT-01 one contract suite for postgres and the fake
The system SHALL provide a Postgres implementation of these ports that passes every case of `tests/contract/event-store/`, and an in-memory fake that passes every case tagged `@portable`, each case running once per implementation with the implementation name in its title.

#### Scenario: C2-PORT-01a contract suite runs on postgres and on the fake
- GIVEN `GATE_DATABASE_URL` 指向一次性 Postgres
- WHEN 运行下表的命令
- THEN 结果如表

Examples:

| 行 | 命令 | 结果 |
|---|---|---|
| postgres | `npx vitest run tests/contract/event-store` | 每个用例名带 `[postgres]`，全部通过 |
| fake | `npx vitest run tests/contract/event-store -t @portable --project fake` | 带 `@portable` 的用例全部通过，数量 ≥ 25（序号、幂等、游标、定时器、命令令牌、终态、入口矩阵、kill 登记） |

### Requirement: C2-PORT-02 named store errors with safe correlation fields only
The system SHALL report store failures only as `LeaseLost`, `IdempotencyConflict`, `GoalNotFound`, `GoalTerminal`, `KillRequested`, `EntryNotAllowed`, `StaleClaim`, `ProjectionMismatch`, `InvalidEvent`, `CursorRegression`, `TooManyActiveGoals`, `ArtifactCorrupt`, `Aborted` or `StoreUnavailable` (wrapping driver errors, with `commit_unknown`, `partial` or `unreferenced_full` flags), whose only data are the safe correlation fields `goal_id task_id outbox_id kill_id idem_key`, field paths and codes; errors thrown by the caller's `fn` SHALL be rethrown unchanged after rollback.

#### Scenario: C2-PORT-02a errors carry no input values
- GIVEN 下表的调用
- WHEN 执行并把抛出的错误（含 `cause` 链）序列化
- THEN 结果如表；序列化文本里没有合成密钥、连接串、主机绝对路径或堆栈

Examples:

| 行 | 调用 | 结果 |
|---|---|---|
| invalid | 缺 `exit_code` 的 `worker.exited`，`detail` 含合成密钥，经有效领取 `completeCommand` | `InvalidEvent`，`errors[0].path = /payload/exit_code` |
| driver | 连接串含合成密码，数据库已停止，调用 `getGoal` | `StoreUnavailable` |
| conflict | 同键不同内容的第二次追加 | `IdempotencyConflict`，带 `idem_key`，不带 payload |
| caller | `fn` 抛出 `class Boom extends Error` | 抛出的就是该实例，事务已回滚 |

### Requirement: C2-PORT-03 every persisted value passes the write pipeline
The system SHALL persist into events, goals, tasks, outbox, `last_error`, operator audit and artifacts only values produced by the C1-CON-09 write pipeline, validate each field's number against its own schema (integers within ±(2^53−1); non-integer numbers only where the schema allows them) and the C1 numeric domain, validate the final envelope and payload (C1-CON-03, C1-CON-05) before inserting, and accept as artifacts only valid UTF-8 text of at most 10 MiB after redaction.

#### Scenario: C2-PORT-03a pipeline rules at every entry point
- GIVEN SecretProvider 中有合成密钥 K，以及下表的输入
- WHEN 经对应入口写入
- THEN 结果如表

Examples:

| 行 | 输入 | 结果 |
|---|---|---|
| seven-entries | K 分别出现在 `goal.received.objective`、`task.created.objective`、`start_worker` 命令 `objective`、`failCommand` 的 error、`worker.output.text`、一个 ci_log artifact、`goal.stopped.summary`；写完后测试逐表 `SELECT *` 序列化为 JSON 并扫描 blob 目录 | K 出现 0 次，`[REDACTED:known_secret]` ≥ 7 次 |
| structural | `task.created.scope_globs[0]` 恰好等于 K | `InvalidEvent{secret_in_structural_field}`，回滚 |
| free-text-long | `worker.output.text` 10 KiB | 落库 ≤ 4096 字节，`truncated: true` |
| structural-long | `idem_key` 400 字符 | `InvalidEvent`（结构字段不截断） |
| float-allowed | `task.evidence.worker_report.cost_usd = 0.41` | 成功；读回值为 `0.41`，C1 固定向量的复算方法复算哈希一致 |
| float-forbidden | `worker.exited.duration_ms = 1.5` | `InvalidEvent`（该字段 schema 要求整数） |
| unsafe-int | `worker.exited.duration_ms = 2**53` | `InvalidEvent{number_out_of_range}` |
| audit-meta | `recordOperatorAction` 的 `role: root`；`target: ../x`；`request_id` 等于 K | 三次都 `InvalidEvent`，没有审计行 |
| artifact-binary | artifact 内容是非法 UTF-8 字节 | `InvalidEvent{artifact_not_utf8}`，没有文件、没有行 |
| non-json | payload 某字段为 `10n`（BigInt）或一个函数 | `InvalidEvent`，事务回滚（JCS 层的拒绝由 C1-CON-13 覆盖，这里断言存储入口不吞掉它） |

### Requirement: C2-PORT-04 terminal events and projections agree
The system SHALL commit a transaction only if: it appended `goal.finished` exactly when it set the projection to `finished` with the same `outcome`, it appended `goal.stopped` exactly when it set the projection to `stopped` with the same `stop_reason`, and the Goal has at most one terminal event; otherwise it SHALL roll back with `ProjectionMismatch`; once terminal, `state`, `outcome` and `stop_reason` SHALL NOT change (`GoalTerminal`), while derived fields (`spent`, `needs_turn`) remain writable through `withGoalTx`.

#### Scenario: C2-PORT-04a terminal consistency checks
- GIVEN 一个非终态 Goal，以及下表在一个推进事务里的写入
- WHEN 提交
- THEN 结果如表

Examples:

| 行 | 写入 | 结果 |
|---|---|---|
| ok | 追加 `goal.stopped{reason: kill_switch}` 并投影 `stopped/kill_switch` | 提交成功 |
| projection-only | 只投影 `stopped/kill_switch`，没有事件 | `ProjectionMismatch` |
| event-only | 只追加 `goal.stopped`，投影仍为 `working` | `ProjectionMismatch` |
| reason-mismatch | 追加 `goal.stopped{reason: kill_switch}`，投影 `stop_reason: internal_error` | `ProjectionMismatch` |
| double | 同一事务追加 `goal.finished` 和 `goal.stopped` | `ProjectionMismatch` |
| frozen | Goal 已 `finished`，再投影 `stopped/internal_error` | `GoalTerminal`；只写 `spent` 则成功 |
| rollback | 追加 `goal.stopped`、投影 `stopped`，然后 `fn` 抛错 | 两者都不可见 |

### Requirement: C2-PORT-05 entry points accept only their own event types and command kinds
The system SHALL accept event types per entry point as listed in design D-11 and reject any other combination with `EntryNotAllowed`; command-held entry points (`appendCommandEvents`, `completeCommand`) SHALL additionally require a valid claim, the draft's `task_id` to equal the command's task, the event type to belong to the command's kind, and — for the types whose C1 payload has an `outbox_id` (`worker.started`, `worker.progress`, `worker.exited`, `task.evidence`, `review.*`) — that `outbox_id` to equal the command, with exactly two exceptions authorized by the current `stop_worker` claim: the R22 `worker.exited`, whose `outbox_id` is the Task's `start_worker`, and the R40 `review.rejected`, whose `outbox_id` is the original `run_review` and whose key is `<run_review outbox_id>:review.result` (R40a); every result batch SHALL be checked with C1's `checkResultBatch(claim, target, events)`; `worker.output` has no `outbox_id` and is bound only through the claim's command and task; `worker.exited` SHALL use the key `<start_worker outbox_id>:worker.exited`; `task.evidence` is accepted only after a `worker.exited` with `reason = exited`; `worker.progress` SHALL use the key `worker.progress:<outbox_id>:<sample_seq>` with `sample_seq` from its payload, and a repeat under the same key SHALL be a duplicate when its `tree_hash` is the same (whatever `changed_files`) and an `IdempotencyConflict` when it differs (R46, C1-CON-07); a `start_worker` claim MAY, in one `completeCommand`, write at most one `guard.escalated{level: terminate, detector: resource_*, task_id: this Task}` immediately followed by `worker.exited{reason: crashed}`, any violation rejecting the whole batch (R41); and the only cross-kind or system writes are: the R22 `worker.exited{reason: crashed}` by `stop_worker:<task_id>` for an exhausted `start_worker`, the R40 `review.rejected{outcome: checks_failed}` by `stop_worker:<review task_id>` for an exhausted `run_review`, both through `completeCommand`, and the R39 `worker.exited{reason: crashed, exit_code: null}` written by the store itself when a traceless `start_worker` becomes dead (design D-10).

#### Scenario: C2-PORT-05a forged or mismatched writes are rejected and change nothing
- GIVEN 下表的写入（「合法」行使用 C1 的合法样本原样作为 payload）
- WHEN 执行
- THEN 结果如表；失败的行事件数、命令状态、隔舱名额都不变

Examples:

| 行 | 写入 | 结果 |
|---|---|---|
| output-ok | 持 `start_worker:t1` 有效领取，追加 C1 合法样本 `worker.output`（无 `outbox_id` 字段） | 成功 |
| progress-ok | 同上，追加 `worker.progress{outbox_id: 该命令}` | 成功 |
| executor-policy | 持 `start_worker` 有效领取，追加形状合法的 `policy.allowed` | `EntryNotAllowed` |
| second-received | 分别经 `withGoalTx` 和经 `appendCommandEvents`（持有效领取）追加 `goal.received` | 两次都 `EntryNotAllowed` |
| scheduler-forges | 持租约的推进单元追加 `worker.exited` | `EntryNotAllowed` |
| stop-writes-exit | 持 `stop_worker:t1` 领取，`start_worker` 仍为 running，追加 `worker.exited` | `EntryNotAllowed` |
| stop-exception | `start_worker:t1` 已 `dead{claims_exhausted}`、有 `spawn_intent_at`（有无 `worker.started` 两种各测一次）、无 `worker.exited`；持 `stop_worker:t1` 有效领取 `completeCommand([worker.exited{reason: crashed, outbox_id: start_worker 的 id}])` | 成功；事件的 `outbox_id` 等于 `start_worker` 的 id，授权用的是 `stop_worker` 的领取；名额释放；下一条 `start_worker` 可被领取；`outbox_id` 填 `stop_worker` 自己的 id 时 `InvalidEvent` |
| stop-exception-append | 同上条件，但经 `appendCommandEvents` 写 | `EntryNotAllowed`（只能经 `completeCommand`） |
| review-writes-exit | 持 `run_review` 领取追加 `worker.exited` | `EntryNotAllowed` |
| progress-wrong-kind | 持 `run_review` 领取追加 `worker.progress` | `EntryNotAllowed` |
| other-outbox | 持 `start_worker` 领取，`worker.exited.outbox_id` 是另一条命令 | `StaleClaim` |
| other-task | 持 t1 的领取，追加 `task_id = t2` 的 `worker.output` | `StaleClaim` |
| evidence-without-exit | 持 `start_worker` 领取，先追加 `task.evidence`，没有 `worker.exited` | `EntryNotAllowed` |
| evidence-after-timeout | 同批先 `worker.exited{reason: timeout}` 再 `task.evidence` | `EntryNotAllowed`，整批回滚 |
| progress-key | 持 `start_worker` 领取追加 `worker.progress{sample_seq: 2}`，幂等键为 `worker.progress:<outbox_id>:2`；再用同键、同 `tree_hash`、不同 `changed_files` 重试；再用同键、不同 `tree_hash` 重试；再追加 `sample_seq: 3`（树哈希回到第 1 条的值）；另一次在 `completeCommand` 的同一批里追加 `sample_seq: 4` | 第一次成功；同树重试 `duplicate: true`（返回第一次的事件）；异树重试 `IdempotencyConflict`；第三条成功（A→B→A 不被去重）；同批写入成功 |
| progress-other-outbox | 持 `start_worker:t1` 领取追加 `worker.progress{outbox_id: 另一条命令}` | `StaleClaim` |
| progress-bad-key | 幂等键的 `sample_seq` 与 payload 不一致 | `InvalidEvent` |
| l0-batch | 持 `start_worker:t1` 有效领取 `completeCommand([guard.escalated{terminate, resource_memory, task_id: t1}, worker.exited{crashed}])` | 两条同一事务提交，顺序如给出；名额释放 |
| l0-other-task | 同上，但 `guard.escalated.task_id = t2` | `InvalidEvent`，整批回滚 |
| l0-wrong-level | 同上，但 `level: stop`；另一次 `detector: no_progress`；另一次两条 `guard.escalated`；另一次 `guard.escalated` 后面没有紧跟 `worker.exited` | 四次都 `InvalidEvent`，整批回滚 |
| l0-rollback | 合法批次，钩子 `beforeCommandDone` 在两条追加后抛错 | 两条都不可见，命令仍 running |
| l0-append | 经 `appendCommandEvents` 写 `guard.escalated{terminate, resource_*}` | `EntryNotAllowed`（只能与 `worker.exited` 同批经 `completeCommand`） |
| review-stop-exception | `run_review:r1` 已 `dead{claims_exhausted}`、有 `spawn_intent_at`、无审查结果；持 `stop_worker:r1` 有效领取 `completeCommand([review.rejected{outcome: checks_failed, 七项齐全, fresh_clone_tests.detail: "interrupted; not rerun", outbox_id: run_review 的 id}])` | 成功；事件 `outbox_id` = `run_review` 的 id，幂等键 = `<run_review outbox_id>:review.result`，授权用的是 `stop_worker:r1` 的领取令牌；`outbox_id` 填 `stop_worker` 的 id 或另一条 `run_review` 的 id 时 `InvalidEvent`，整批回滚 |
| review-stop-early | 同上，但 `run_review:r1` 仍为 running | `EntryNotAllowed` |

### Requirement: C2-FACT-01 event store factory
The system SHALL create every event store through `EventStoreFactory.create(kind, config)` following C1-ARCH-02: registered kinds `postgres` and `fake`; unknown kinds (including `sqlite` until c2b registers it) fail with `factory_unknown_kind`; invalid config with `factory_invalid_config`; `fake` outside `NODE_ENV=test` with `factory_fake_in_production`; `create()` performs no IO and returns an object implementing the ports (not a tuple); the optional third argument `{hooks?, migrationsDir?}` is accepted only when `NODE_ENV=test` and otherwise fails with `factory_invalid_config`; `start()` opens connections and runs the start-up checks of C2-MIG-02; `dispose()` closes the pool and the listener connection.

#### Scenario: C2-FACT-01a factory contract for the event store
- GIVEN C1 的工厂契约测试模板，参数化为 `EventStoreFactory`
- WHEN 按下表调用
- THEN 结果如表

Examples:

| 行 | 调用 | 结果 |
|---|---|---|
| postgres | `create("postgres", 合法配置)` 后 `start()` | 返回实现端口的对象；启动检查通过 |
| fake | `NODE_ENV=test` 下 `create("fake", {})` | 返回实现端口的对象 |
| sqlite | `create("sqlite", …)` | `factory_unknown_kind` |
| invalid | `create("postgres", {})`（缺 `database_url`） | `factory_invalid_config`，只含字段路径 |
| fake-prod | `NODE_ENV=production` 下 `create("fake", {})` | `factory_fake_in_production` |
| no-io | 监视 `create()` 期间的网络、文件、子进程调用 | 0 次 |
| dispose | `start()` 后 `dispose()`，再查 `pg_stat_activity` 中本测试应用名的连接 | 0 个；再次 `dispose()` 无副作用 |
| test-options-prod | `NODE_ENV=production` 下 `create("postgres", 合法配置, {hooks: {…}})` | `factory_invalid_config`，只含字段路径 `/options` |
