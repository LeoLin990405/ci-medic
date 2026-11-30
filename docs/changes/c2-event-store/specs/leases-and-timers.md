# C2 specs: leases, goals to advance, timers

### Requirement: C2-LEASE-01 acquire only free, expired or own-valid leases
The system SHALL grant `acquireLease(goal_id, holder, ttl)` when there is no lease row, or the lease is expired by the database clock, or the lease is held by the same holder and still valid; an expired lease (even the same holder's) SHALL be granted with `epoch + 1`; a valid own lease SHALL be extended with the same epoch; otherwise the call returns `null`.

#### Scenario: C2-LEASE-01a acquisition outcomes
- GIVEN 下表的租约状态
- WHEN 调用 `acquireLease`
- THEN 结果如表

Examples:

| 行 | 状态 | 调用者 | 结果 |
|---|---|---|---|
| held | A 持有 ttl=10 s 的有效租约 | B | `null` |
| expired | A 持有 ttl=200 ms，已过 300 ms | B | `{epoch: A.epoch + 1}` |
| own-expired | A 的 epoch=e 已过期 | A | `{epoch: e + 1}`；随后用 epoch e 的 `withGoalTx` 抛 `LeaseLost` |
| own-valid | A 的 epoch=e 有效 | A | `{epoch: e}`，`expires_at` 延长 |

### Requirement: C2-LEASE-02 fencing on every advance by the database clock
The system SHALL, before running `fn` in `withGoalTx(goal_id, {holder, epoch}, fn)` (non-locking read) and again immediately before commit (share lock held until commit), require holder and epoch to match and the lease to be unexpired by the database clock at that moment (which advances within a transaction); a failure before `fn` raises `LeaseLost` without calling `fn`, a failure before commit rolls back everything `fn` wrote and raises `LeaseLost`.

#### Scenario: C2-LEASE-02a fencing outcomes
- GIVEN 下表的情形
- WHEN A 调用 `withGoalTx`
- THEN 结果如表

Examples:

| 行 | 情形 | 结果 |
|---|---|---|
| taken-over | A 过期、B 已接手 | `LeaseLost`，`fn` 未被调用，事件数不变 |
| expired | A 过期、无人接手 | `LeaseLost` |
| expires-in-tx | A 剩余 100 ms；钩子 `beforeFenceCheck` 让事务开始后、检查前等 200 ms | `LeaseLost` |
| clock-advances | A 有效；`fn` 内先 `tx.now()`、等 50 ms、再 `tx.now()` | 第二次 ≥ 第一次 + 50 ms |

### Requirement: C2-LEASE-03 one writer at a time, revocable mid-advance, taken over only by kill
The system SHALL make `acquireLease` by another holder wait until an in-flight advance on the same Goal ends; SHALL perform the opening fence check of an advance as a non-locking read and the pre-commit check under a share lock held only until commit, so that `revokeLease(goal_id, holder, epoch)` by the current holder (epoch + 1, expiring now) never waits for an in-flight advance before its final check; SHALL begin every advance transaction with `SET LOCAL application_name = 'cimedic/adv/<goal_id>/<epoch>'` (no cached backend id, no extra advisory lock); and SHALL provide `takeOverForKill(goal_id, kill_id, taker)`, usable only when `kill_id` has been **committed** as a kill of that Goal — its single-goal target or a member row of a global kill, both registered in transactions that lock no Goal row — which waits for the Goal row lock and, after `TAKEOVER_WAIT_MS = 500` of waiting, runs from another connection exactly one conditional-termination statement, `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE pid = ANY(pg_blocking_pids(<the waiting kill backend>)) AND usename = 'cimedic_app' AND application_name LIKE 'cimedic/adv/<this goal_id>/%' AND xact_start < clock_timestamp() - interval '1 second'` (`TAKEOVER_MIN_TX_AGE_MS = 1000`), repeating it while it keeps waiting, up to `TAKEOVER_LOCK_TIMEOUT_MS = 3000`; it never terminates a backend whose current transaction is not an advance of this Goal. Once it holds the Goal row it increments the epoch and gives the lease to `taker`. An old transaction that commits before termination keeps its writes and the kill takes effect after it; one that is terminated rolls back entirely; all later calls by the old holder fail with `LeaseLost` (R38, R38a ①～④).

#### Scenario: C2-LEASE-03a takeover, expiry and revocation during an advance
- GIVEN A 进入 `withGoalTx`，通过开头的检查后在 `fn` 里追加 1 个事件，再等 300 ms 才返回；下表的情形
- WHEN 两者都结束
- THEN 结果如表

Examples:

| 行 | 情形 | 结果 |
|---|---|---|
| valid | A 剩余 10 s；B 在 A 进入后 150 ms 调 `acquireLease` | A 的事件已提交；B 的 acquire 在 A 提交之后才返回，结果为 `null`（A 仍有效） |
| expires | A 剩余 100 ms；B 在 150 ms 时调 `acquireLease` | A 在提交前检查失败，抛 `LeaseLost`，事件不可见；B 在 A 回滚后得到 `{epoch: A.epoch + 1}` |
| revoked | A 剩余 10 s；守卫在 150 ms 时调 `revokeLease(g, A.holder, A.epoch)` | `revokeLease` 在 100 ms 内返回 `{epoch: A.epoch + 1}`（不等 A 的事务）；A 在提交前检查失败，抛 `LeaseLost`，事件不可见 |
| revoke-stale | 用过期的 epoch 调 `revokeLease` | 抛 `LeaseLost`，epoch 不变 |
| kill-takeover | 两个宿主（两个存储实例与连接池）；A 用钩子停在 `fn` 里不返回，已追加 1 个事件、持有 Goal 行锁；B 调 `requestKill(g, "operator:operator", kill-t…)`（**首次** kill） | kill 的登记先提交；A 的事务满 1 s 后，其后端被那条单语句终止（从 kill 开始等锁起 < 2 s）；随后 `operator.kill` 已追加、`kill_requested = true`；A 的事件不可见；B 持有 `{epoch: A.epoch + 1}`；A 之后的 `withGoalTx`、`renewLease` 都得 `LeaseLost`；同样情形下普通推进（非 kill）只会等待、不终止 A |
| final-fence | 同上，但 A 停在钩子 `beforeCommit`（已取得提交前检查的 `FOR SHARE`、尚未提交） | 与 `kill-takeover` 相同：A 仍持有 Goal 行锁并带本 Goal 的标记，被终止，事件不可见，kill 完成；接管没有在租约行上无限等待 |
| pid-reused | A 的推进事务结束后，A 的同一个数据库连接被连接池拿去推进另一个 Goal h、停在 `fn` 里；g 的 Goal 行此时由宿主 C 的推进持有并停住 | 被终止的只有 C 的后端（标记为 `cimedic/adv/g/…`）；A 的连接（标记为 `cimedic/adv/h/…`）未被终止，h 的推进照常提交 |
| reuse-after-check | （R38a 验收变体一）阻塞者 C 在终止语句执行之前提交，并且同一连接立即开始推进另一个 Goal h、停住 | 终止语句不选中它（标记已是 h，`SET LOCAL` 随原事务失效）；没有任何后端被终止；h 的推进照常提交；kill 随后拿到 g 的行锁并完成 |
| late-blocker | kill 的 K2 已提交；随后当前持有者 A 才开始一次推进并持有 g 的 Goal 行停住；C4 的 kill 槽调 `takeOverForKill` | A 的事务不满 1 s 时不被终止；满 1 s 后被终止；kill 槽从开始等锁起 < 2 s 拿到 g 的行与新 epoch |
| unmarked-blocker | （R38a 验收变体二）g 的 Goal 行被非推进会话持有：一次是另一个调用方的 `resumeKill` 成员处理停在钩子里，一次是测试以 owner 角色 `SELECT … FOR UPDATE` | 两次都不终止该会话；kill 继续等待：前者在对方提交后完成，后者等到 3 s 抛 `StoreUnavailable{partial, kill_id}`，kill 的登记已提交，由续做完成 |
| takeover-forbidden | `kill-x…` 没有为 g 登记；B 调 `takeOverForKill(g, kill-x…, B)` | 抛 `LeaseLost`（无权接管），epoch 不变，不终止任何后端 |

### Requirement: C2-LEASE-04 renew and release are fenced
The system SHALL extend a lease on `renewLease` only when holder and epoch match and it is unexpired, and end it on `releaseLease` only when holder and epoch match, both returning whether they took effect; and SHALL report through `schedulerAlive(window_s)` whether any host renewed a lease or called `recordHeartbeat(host_id)` within the last `window_s` seconds by the database clock (C4 U4-7).

#### Scenario: C2-LEASE-04a renew and release outcomes
- GIVEN 下表的情形
- WHEN 调用
- THEN 结果如表

Examples:

| 行 | 情形 | 调用 | 结果 |
|---|---|---|---|
| release | A 有效 | A release，B 立即 acquire | 都成功 |
| late | A 已被 B 接手 | A 用旧 epoch renew、release | 都返回 false；B 的租约不变 |
| renew-expired | A 过期、无人接手 | A renew | false |
| heartbeat | 宿主 h1 `recordHeartbeat("h1")` 后立即调 `schedulerAlive(30)`；等 1.5 s 再调 `schedulerAlive(1)`；另一次没有心跳、只有一次成功的 `renewLease`，立即调 `schedulerAlive(30)` | true；false；true |

### Requirement: C2-LEASE-05 goals that need advancing
The system SHALL return from `listGoalsToAdvance(holder, limit)` the non-terminal Goals, ordered by `updated_at`, that have unconsumed events beyond the `scheduler` cursor, a due unfired uncancelled timer, `kill_requested` (which global kill registration sets on its non-terminal members), or `needs_turn`, and whose lease is absent, expired or held by `holder`; it SHALL never return a terminal Goal, even one with due timers, so residual timers of a terminal Goal never produce a write (together with C2-TERM-01, which rejects `timer.fired` after a terminal event). `listKillPending()` SHALL return, regardless of who holds the lease, every Goal that has `kill_requested` and no `goal.stopped`, and every Goal — terminal or not — that is the target of an incomplete single-goal kill or a member of an incomplete global kill (X4b2-2).

#### Scenario: C2-LEASE-05a eligibility
- GIVEN 下表的 Goal
- WHEN `listGoalsToAdvance("h1", 20)`
- THEN 每个 Goal 是否返回如表

Examples:

| 行 | Goal 状态 | 返回？ |
|---|---|---|
| events | 有游标之后的事件 | 是 |
| finished | 已 finished | 否 |
| leased | 被 h2 持有有效租约 | 否 |
| idle | 无事件、无定时器、无标记 | 否 |
| timer | 游标已追上，有刚到期的定时器 | 是 |
| kill-flag | 只有 `kill_requested = true`（测试辅助以 owner 角色只改此列） | 是 |
| needs-turn | 只有 `needs_turn = true` | 是 |
| kill-member | 已被全局 kill 登记为成员、尚未逐 Goal 处理 | 是（登记已置 `kill_requested`） |
| terminal-timer | 已 `stopped`，残留一个已到期、未取消的定时器 | 否；对它调 `withGoalTx` 追加 `timer.fired` 抛 `GoalTerminal`；定时器行不变，事件数不变 |
| kill-pending-leased | `kill_requested = true`、尚无 `goal.stopped`，被 h2 持有有效租约 | `listGoalsToAdvance("h1")` 不返回；`listKillPending()` 返回它 |
| kill-pending-registered | 只有已登记、尚未置位的单 Goal kill（kill 事务还在等行锁） | `listKillPending()` 返回它 |
| kill-pending-stopped | `kill_requested = true` 且已有 `goal.stopped`，没有未完成的 kill | `listKillPending()` 不返回 |
| kill-pending-terminal | 已 `stopped`、仍有未结束的 Worker，是一个只完成了 K1 的单 Goal kill 的目标 | `listKillPending()` 返回它 |

### Requirement: C2-TIMER-01 per-goal durable timers
The system SHALL key timers by `(goal_id, key)`; scheduling an unfired uncancelled timer is a no-op keeping `due_at` and `generation`; scheduling a fired or cancelled one re-arms it with `generation + 1`; `cancelTimer` marks it cancelled; `dueTimers()` returns only the Goal's timers due by the database clock, unfired and uncancelled; `markTimerFired(key, generation)` affects only that generation; timers survive restarts.

#### Scenario: C2-TIMER-01a timer lifecycle
- GIVEN 下表的操作序列
- WHEN 执行
- THEN 结果如表

Examples:

| 行 | 操作 | 结果 |
|---|---|---|
| fire-once | 安排 200 ms；立即查、300 ms 后查、`markTimerFired` 后查 | 空、含它（generation 1）、空 |
| restart | 安排后关闭存储再 `start()`；到期后查 | 含它 |
| two-goals | A、B 各安排 `goal:wallclock`；取消 A 的 | B 的仍会到期 |
| rearm | `k` 已触发；再安排 100 ms；到期后查 | generation 2；`markTimerFired(k, 1)` 不影响 generation 2 |
| cancelled | 安排后立即取消；过期后查 | 空 |
| armed-noop | `k` 已安排 10 s 未触发；再安排 100 ms | generation 1，`due_at` 不变；150 ms 后查为空 |
