# C4 specs: OutboxDispatcher and the executor port

测试装配同 `scheduler.md`。进程相关场景用测试 fake Worker 可执行程序，经 C6 启动器约定启动；「进程消失」判定：互斥探针 `<CIMEDIC_DATA_DIR>/probe/<task_id>.lock` 可被测试获取，且 C6 进程生命周期记录器记有该进程组的退出时刻（R18）。本 change 的恢复与清理只核验 **worktree** 身份（组 A：`launcher.json` 的四项身份，即 pid、启动时间、pgid、命令行 `--outbox <outbox_id>`；组 B：pid 记录 + 进程环境标记；R45、R45a）；按容器标签查找与复验归 `c6b`（R15）。`FakeExecutors` 支持：`start_worker` 的合作型与顽固型（忽略 SIGTERM）子进程组、可配置的 diff 与退出码；`run_review` 的七项检查结果与取消；全部经 `beginSpawn` 与两段式启动（R-C7r4-10）。

执行器端口（伪代码，不是可运行代码；`src/orchestration/ports/command-executor.ts`；C6 实现三种 kind，经 `CommandExecutorRegistry` 注册）：

```
interface CommandExecutor {
  kind: "start_worker" | "stop_worker" | "run_review"
  hard_deadline_ms: number          // start_worker 690 000；run_review 360 000；stop_worker 15 000
  execute(cmd, ctx) → Promise<Completion>                      // attempts = 1
  recover(cmd, prior: PriorTrace, ctx) → Promise<Completion>   // attempts > 1
  cleanup(cmd, ctx) → Promise<{confirmed_gone: boolean}>       // 停止该命令身份下的一切进程，幂等
}
ClaimedCommand = { outbox_id, goal_id, task_id, kind, payload (C1-CON-07), attempts, claim_token, claimed_at,
                   enqueued_event_id, goal_kill_requested, goal_terminal, spawn_intent_at: ts|null, spawn_host: string|null }   // C6 U-r4-11
ExecContext = {
  holder, host_id, signal,                                   // signal 在执行硬截止到期时 abort
  assertLive({lock?: true}) → {live, kill_requested, goal_terminal, stop_requested},   // C2；lock: true 时在 Goal 行锁下读（放行前复查用，R47）
  getGoalSnapshot(), getTaskContext(task_id),               // C6 U-r4-11
  beginSpawn() → {ok: true, already?: true}
              | {ok: false, reason: not_live|kill_requested|goal_terminal|stop_requested|budget_exhausted|wrong_kind},  // C2（R1、R28、C2 U4）；审查 head 的第二次启动不再调用，只做放行前复查（U-r4-7）
  appendProgress(drafts),                                    // C2 appendCommandEvents(outbox_id, claim_token, drafts)；不再 live → StaleClaim
  onWake(cb) → unsubscribe,                                  // commands_ready 门铃 + 每 250 ms（C6 U7）
  pause(point), artifacts, logger, telemetry, scope          // scope = 本 Goal 的 LifetimeScope（C4-DSP-09）
}
PriorTrace = { spawn_intent_at, spawn_host, events_for_outbox, discovered: Handle[] }
Completion = { kind: "complete", drafts } | { kind: "retry", error } | { kind: "dead", error, error_code }
// 也可抛 TransientExecutorError（= retry）、PermanentExecutorError(code)（= dead）；其他异常见 C4-DSP-08
```

**两段式启动**（R1、R45、R45a、R47；ADR 0012；C6 实现，C4 规定顺序）：
1. `beginSpawn()` 在 Goal 行锁下核对并持久化意图（钩子 `disp.after_begin_spawn` = 意图已落盘、**启动器尚未启动**）。
2. spawn 启动器 `node <repo>/src/execution/launcher.js --outbox <outbox_id> --marker cimedic-run-<outbox_id>`（C6 U8）。启动器留在自己的**进程组 A**，对互斥探针加锁，**只写** `<workspace>/.cimedic/<outbox_id>/launcher.json`（`{launcher_pid, launcher_start（亚秒精度）, pgid_A, outbox_id}`），fsync 后回报 `ready`，然后等待放行（钩子 `disp.after_os_spawn` = 启动器已起、`launcher.json` 已写、尚未放行）。
3. 执行器在 **Goal 行锁下**复查（`assertLive({lock: true})`，钩子 `disp.between_recheck_and_release` = 复查已通过、放行尚未发出）。复查失败 → 结束启动器（向组 A 发信号）并按 C4-DSP-06 完成或放弃。
4. 通过则先持久化放行授权 `<workspace>/.cimedic/<outbox_id>/release_authorized`（C6-REV-08），再经管道发放行。
5. 启动器 fork 子进程：子进程 `setpgid` 建**进程组 B**、设置 `CIMEDIC_OUTBOX_ID=<outbox_id>`，然后阻塞在一条管道上；启动器写 `{worker,review}.pid`（`{pgid_B, leader_pid, leader_start}`），fsync 后才通知子进程 exec。子进程读到 EOF（启动器已死）就 `_exit`、不 exec。所以组 B 的身份记录严格先于 Worker 或测试进程的第一条指令。B 继承探针锁。启动器常驻作监督者：监视父管道（断开后 1 s 内向 `-pgid_B` 发 SIGKILL）、向生命周期记录器报告 `start`、每个信号与退出，确认 B 为空后记录并退出。审查进程启动前，启动器对快照调 `verifyWorkCopy`；不一致则不 exec，经管道回报 `snapshot_mismatch` 并退出（R44a）。
6. 执行器追加 `worker.started`（或 `review.started`），并立即再 `assertLive()` 一次。

**停止与回收的对象**（R45、R45a；停止通道、执行器自查与恢复者都按同一套规则）：
1. **向组 A 发信号之前先核验身份**：读 `launcher.json`，只有当 `launcher_pid` 当前存在、其启动时间等于 `launcher_start`（亚秒精度）、其进程组等于 `pgid_A`、且其命令行带 `--outbox <outbox_id>` 时，才向组 A 发信号；任一核验不通过或读不到 → **不发信号**，结论为「未确认」（名额与作用域保持占用）。
2. **向组 B 发信号之前同样核验**：pid 记录中的 `pgid_B` 只有在组长或组内某进程的环境含 `CIMEDIC_OUTBOX_ID=<outbox_id>` 时才对 `-pgid_B` 发信号；否则不发信号、结论为「未确认」。
3. **交接期间同时覆盖 A 与 B**：一次停止是一个循环——核验并结束组 A（若存在）→ **重新读取** `.cimedic/<outbox_id>/` 下的记录 → 若此时出现 `{worker,review}.pid`，核验后对 `-pgid_B` 发信号 → 再扫描带该 `CIMEDIC_OUTBOX_ID` 标记的进程并逐一核验后结束 → 直到「启动器不存在、组 B 为空（或从未出现）、标记扫描完整且为空」同时成立（R45a ③，扫描前留 1 s 让阻塞中的子进程在 EOF 后退出），或宽限用尽后改用 SIGKILL 再确认一次。这样，停止读到「只有 `launcher.json`」之后、启动器才写完组 B 记录并放子进程 exec 的交错，也会在同一次停止里被收住。
4. **确认**：上述三项同时成立才算 `confirmed_gone`；任一项读不到即「未确认」。
**归属判定**：一个进程属于该任务，当且仅当其 pgid 等于记录的 pgid，且组 B 的环境含该 `outbox_id` 标记，或组 A 的启动器满足规则 1 的四项身份（pid、启动时间、pgid、命令行 `--outbox <outbox_id>`）；证据不足一律未确认。**kill 与放行**（R47、C1-CON-07 v6.1）：看到 `kill_requested` 后不发放行；「最后一次复查通过」与「放行」之间提交的 kill 原理上挡不住：进程至多启动一次，并按 M5 停掉（C4-DSP-06a 行 10）。

### Requirement: C4-DSP-01 claiming lanes
The system SHALL run two claiming lanes per host — a normal lane executing at most `CIMEDIC_MAX_WORKERS + 2` `start_worker`/`run_review` commands, and a reserved stop lane executing at most `max(4, 2 × CIMEDIC_MAX_WORKERS)` `stop_worker` commands not counted against the normal lane; both SHALL wake on `commands_ready`, the normal lane SHALL poll at least every 1 s and the stop lane at least every 100 ms; each claim SHALL set the command lease to the executor's hard deadline plus 30 s; and the global Worker bulkhead (C2-CMD-04) SHALL hold across hosts.

#### Scenario: C4-DSP-01a lanes, leases and latency are observable
- GIVEN 下表的条件
- WHEN 执行该行的动作
- THEN 结果如表

Examples:

| 行 | 条件 | 动作 | 结果 |
|---|---|---|---|
| 1 | Dispatcher 空闲 | 入队 `stop_worker` 并提交，重复 20 次 | 提交到领取的 p95 ≤ 200 ms |
| 2 | `commands_ready` 门铃关闭 | 同上 | p95 ≤ 200 ms（靠 100 ms 轮询） |
| 3 | `CIMEDIC_TEST_TIME_SCALE` 未设置 | 三种命令各领取一次后读命令行 | `lease_expires_at − claimed_at` 为 720 s、390 s、45 s（±1 s） |
| 4 | `CIMEDIC_MAX_WORKERS=1`，隔舱由测试放宽，5 个 `run_review` 各运行 2 s | 全部完成 | `command.started`/`command.finished` 日志显示同时执行的普通命令 ≤ 3 |

#### Scenario: C4-DSP-01b global worker bulkhead honored across hosts
- GIVEN `CIMEDIC_MAX_WORKERS=2`，两个 Dispatcher 进程，6 个 Goal 各有一条 pending `start_worker`，fake Worker 每个运行 2 s，启动时对 `<CIMEDIC_DATA_DIR>/bulkhead/slot-0.lock` 或 `slot-1.lock` 之一加非阻塞 flock，两个都拿不到就写 `<CIMEDIC_DATA_DIR>/probe/OVERLAP-bulkhead` 并以 99 退出
- WHEN 全部完成
- THEN 没有 `OVERLAP-bulkhead`；进程生命周期记录器显示任何时刻并存的 Worker ≤ 2

### Requirement: C4-DSP-02 executor registry and test hooks follow the factory rules
The system SHALL build its executors through `CommandExecutorRegistry` and its test hooks through `FaultsFactory`, both using C1's factory helper: exactly one registration for each of `start_worker`, `stop_worker`, `run_review` and none for any other kind; a duplicate, missing or unknown registration, a `fake` executor or an `env` Faults implementation outside `NODE_ENV=test` SHALL fail start-up with exit code 78 and `/readyz` false; the Scheduler and Dispatcher SHALL obtain every port only by constructor injection from the composition root.

#### Scenario: C4-DSP-02a registry violations fail start-up
- GIVEN 下表的装配
- WHEN 启动宿主
- THEN 退出码 78，stderr 含表中错误码

Examples:

| 行 | 装配 | 错误码 |
|---|---|---|
| 1 | 多注册一个 kind `push` | `factory_unknown_kind`（`unexpected executor kind push`） |
| 2 | 缺 `run_review` | `missing executor run_review` |
| 3 | `start_worker` 注册两次 | `factory_duplicate_kind` |
| 4 | `NODE_ENV=production` 且执行器 kind 为 `fake` | `factory_fake_in_production` |
| 5 | `NODE_ENV=production` 且设置了 `CIMEDIC_TEST_FAULT` 或 `CIMEDIC_TEST_PAUSE_DIR` | `test hooks are only allowed when NODE_ENV=test` |

### Requirement: C4-DSP-03 executor port contract
The system SHALL call `execute` on the first claim and `recover` on every later claim; SHALL commit `complete` with `completeCommand(outbox_id, claim_token, drafts)` and discard it on `stale_claim`; SHALL turn `retry` (from `execute` or `recover`) into `failCommand(retry_in_ms)` with `min(30 000, 1000 × 2^(attempts−1)) × U(0.5,1.5)` for normal kinds and a fixed 200 ms for `stop_worker`, the store turning the fourth into `dead{error_code: claims_exhausted}` (C2-CMD-05); SHALL map `PermanentExecutorError(code)` to `dead{error_code: code}` subject to C4-DSP-08; and SHALL abort the execution's `signal` at its hard deadline, after which the executor SHALL end its own process group, confirm it gone and complete per kind: `start_worker` → `worker.exited{reason: timeout, detail: "executor hard deadline"}`; `run_review` → `review.rejected{outcome: timeout}` with all seven checks (R12); `stop_worker` → no event, `failCommand(retry_in_ms: 200)`.

#### Scenario: C4-DSP-03a executor results are handled per contract
- GIVEN 下表的执行器行为
- WHEN 运行
- THEN 结果如表

Examples:

| 行 | 执行器行为 | 结果 |
|---|---|---|
| 1 | 第一次领取后挂起，领取过期，另一 Dispatcher 重领 | 第二次调用的是 `recover`，`prior.events_for_outbox` 含第一次的事件 |
| 2 | `start_worker` 每次都在 `beginSpawn` 前返回 `retry` | 共领取 4 次，间隔落在 1/2/4 s 的 ±50%；之后存储在置 `dead{claims_exhausted}` 的同一事务里补写 `worker.exited{reason: crashed}`（R39）；C4 等这条事件，C3 据它进入 `recover`；Goal 离开 `working` |
| 3 | A 在领取过期后才返回 `complete`，B 已重领 | `stale_claim`；A 的结果未写；日志 `command.stale_completion` |
| 4 | `run_review` 在启动子进程前抛出含合成密钥与绝对路径的 Error | `dead{error_code: executor_failed}`；`last_error` 与日志不含密钥、路径、堆栈 |
| 5 | fake Worker 运行 3 s，第 1 s 查询 | 命令 `running`；结束后 `done` |
| 6 | 硬截止缩到 3 s，fake Worker 挂起且忽略 SIGTERM | 约 3 s 时 `signal` 中止；Worker 被 SIGKILL 并消失；`worker.exited{reason: timeout, detail 含 "executor hard deadline"}`；命令在租约到期前 `done` |
| 7 | `start_worker` 在 `beginSpawn` 前抛 `PermanentExecutorError("sandbox_unavailable")` | `dead{error_code: sandbox_unavailable}`；存储在同一事务里补写 `worker.exited{reason: crashed, exit_code: null}`（`outbox_id` 为该命令）并释放名额（R39a）；生命周期记录器 0 个进程（零次启动）；Goal 的停止原因仍为 `sandbox_unavailable`（C3 直接停止，R5；补写的退出只记录，C3-SM-03e） |
| 8 | `recover` 遇到 `spawn_host` 为别的主机（worktree）而返回 `retry` | 命令回到 pending，可再领；日志 `recover.foreign_host`；不写结果事件 |
| 9 | 硬截止缩到 3 s，fake 审查测试进程挂起 | 约 3 s 时审查进程被结束并消失；`review.rejected{outcome: timeout}`：七项检查齐全，`failed` 恰为 `ok: false` 的集合，`fresh_clone_tests.detail = "executor hard deadline"`，未执行项为 `not run (timeout)` |
| 10 | 硬截止缩到 3 s，`stop_worker` 执行挂起（fake） | 不写任何事件；`failCommand(retry_in_ms: 200)`；下一次领取由停止通道立即重试 |
| 11 | `run_review` 的启动器在放行后复核快照失败、回报 `snapshot_mismatch`（R44a） | 放行信号次数 1、测试执行次数 0；生命周期记录 `{kind: refused, reason: snapshot_mismatch}`；`review.rejected{outcome: checks_failed}`，`fresh_clone_tests.detail = "snapshot verification failed"`，七项齐全；不重跑、不 `dead` |

### Requirement: C4-DSP-04 only the current claim writes
The system SHALL write every progress event through `appendProgress` and every final result through `completeCommand`, both fenced by the current `claim_token`; an executor that receives `StaleClaim` SHALL stop its processes and write nothing more.

#### Scenario: C4-DSP-04a stale executor progress rejected and its worker stopped
- GIVEN A 的领取已被 B 接手，A 的 fake Worker 仍在运行（测试让 A 的 Dispatcher 进程 SIGSTOP 超过租约后 SIGCONT）
- WHEN A 调 `appendProgress([worker.output…])`
- THEN 抛 `StaleClaim`；事件流没有 A 的这条 `worker.output`；A 在 3 s 内停止自己的 Worker，之后不再写任何事件

### Requirement: C4-DSP-05 recovery never starts a second process
The system SHALL, in `recover` for `start_worker` and `run_review`, collect prior worktree traces (the command's `spawn_intent_at`, any `worker.started`/`review.started` for this `outbox_id`, the pid record `<workspace>/.cimedic/<outbox_id>/{worker,review}.pid`, and processes whose pgid equals the recorded one and whose environment carries `CIMEDIC_OUTBOX_ID=<outbox_id>`), stop every live owned process with the stop-and-reclaim rules above — the verified group A of a launcher that has only `launcher.json` (including one whose stale executor still holds the parent pipe), the verified `-pgid_B`, and every verified marker-carrying process — and confirm it gone, treating insufficient evidence as not confirmed (R45, R45a); SHALL return `retry` without completing when `spawn_host` differs from this host or ownership cannot be proven; for `start_worker`, whenever `spawn_intent_at` is set, SHALL complete with `worker.exited{reason: crashed, detail: "dispatcher lost before completion"}` (or nothing if `worker.exited` exists) and never spawn; SHALL call `execute` only when `spawn_intent_at` is null; and for `run_review` SHALL never rerun once the release was authorized — `<workspace>/.cimedic/<outbox_id>/release_authorized` exists, a `review.started` exists, or the lifecycle log records `start` for this `outbox_id` (C6-REV-08) — completing with `review.rejected{outcome: checks_failed}` whose `fresh_clone_tests.detail` is `interrupted; not rerun`, or with the cancellation result of C4-DSP-06 when `kill_requested` is true, and MAY rerun a review whose intent was recorded but whose release was never authorized (C6 U-r4-5); a pid trace with only `launcher.json` SHALL be confirmed gone per R45a ③ before completing.

#### Scenario: C4-DSP-05a crash at each spawn stage recovers without a second process
- GIVEN 在下表的 kill 点注入崩溃，2 s 后重启 Dispatcher，等领取过期后重领
- WHEN `recover` 运行
- THEN 结果如表；所有行的互斥探针都没有重叠标记

Examples:

| 行 | kill 点 / 情形 | 结果 |
|---|---|---|
| 1 | `disp.after_claim`（无意图） | `execute` 被调用，Worker 正常启动并完成；spawn 计数 1 |
| 2 | `disp.after_begin_spawn`（意图已落盘、尚未 spawn） | 无进程；`worker.exited{reason: crashed}`；spawn 计数 0 |
| 3 | `disp.after_os_spawn`（启动器已起、只有 `launcher.json`、未放行） | 启动器在宿主死后 1 s 内因管道断开退出（从未 fork）；恢复者确认启动器不存在且标记扫描为空（等待 1 s）后提交 `worker.exited{crashed}`；Worker 启动次数 0 |
| 4 | `disp.after_spawn`（已放行，`worker.started` 未提交）；测试让 Worker 脱离启动器 | `recover` 按 pid 文件停止 Worker 并确认消失；`worker.exited{crashed}`；没有新的 spawn |
| 5 | `disp.before_complete`（Worker 已自行退出，结果未提交） | 确认无存活进程；`worker.exited{crashed, detail 含 "dispatcher lost"}`；没有新的 spawn |
| 6 | `run_review` 的测试进程已放行（有 `review.started`）后宿主被杀 | 旧审查进程被停止；不重跑；`review.rejected{outcome: checks_failed}`，`fresh_clone_tests.detail = "interrupted; not rerun"`，七项齐全 |
| 7 | `run_review` 已登记意图、放行从未授权时被杀（无 `release_authorized`、无 `review.started`、记录器无 `start`） | 恢复后完整执行一次；只有一份 `review.*` 结论 |
| 8 | `run_review` 已放行后宿主被杀，之后 `requestKill(g)` 提交，领取过期后重领 | `recover` 停止旧审查进程并确认消失；不重跑；`review.rejected{outcome: cancelled}`：七项检查全部 `ok: false`，`failed` 恰为七个 check_id，`fresh_clone_tests.detail = "cancelled by kill"`，其余六项 `detail = "not run (cancelled)"` |
| 9 | 复用 C6-TR-03b [same-tick-reuse]：pgid 被同一时刻启动的无关进程复用 | 判为未确认；不杀该进程；`recover` 返回 `retry`，名额保持占用 |
| 10 | 复用 C6-TR-03b [post-leader-descendant]：组长退出后出现带标记的后代 | 后代被杀并确认消失；`worker.exited{crashed}` |
| 11 | 复用 C6-TR-03b [supervisor-killed]：监督者（组 A）被杀、Worker（组 B）仍在 | 恢复者凭 pid 记录找到组 B 并清理、确认；`worker.exited{crashed}`；探针无重叠 |
| 12 | `run_review` 的 `release_authorized` 已落盘、放行已发出，宿主在 `review.started` 与记录器 `start` 落盘之前崩溃（测试进程可能已启动） | 不重跑；旧审查进程（若有）被停止并确认消失；`review.rejected{outcome: checks_failed}`，`fresh_clone_tests.detail = "interrupted; not rerun"`，七项齐全（C6-REV-08a [f]） |
| 13 | 旧执行器 A 停在暂停点 `disp.after_os_spawn` 超过租约（仍持有父管道，启动器在等放行）；B 重领 | B 核验 `launcher.json` 身份后结束组 A、按 R45a ③ 确认后提交 `worker.exited{crashed}`；之后放行 A，A 写放行失败（管道已断）；Worker 启动次数 0 |
| 14 | [launcher-pid-reuse]：`launcher.json` 记录的启动器已退出，其 pid 被一个启动时间不同的无关进程复用 | 不向该进程（及其组）发任何信号；结论「未确认」；`recover` 返回 `retry`，名额保持占用；该无关进程仍存活 |

### Requirement: C4-DSP-06 no release after kill, stop, terminal or a lost claim
The system SHALL not send a release signal for a Worker or review test process once `kill_requested` is true, the Goal is terminal, a stop is requested for the Task, the budget is exhausted, or the claim is no longer live, checking at claim time, at `beginSpawn`, and under the Goal row lock right before every release (Worker once; review base and head each, R47); in the first four cases it SHALL complete with the C1-CON-07 cancellation result — `worker.exited{reason: cancelled}`, or `review.rejected{outcome: cancelled}` with all seven checks `ok: false`, `failed` equal to all seven check ids, `fresh_clone_tests.detail = "cancelled by kill"` and `not run (cancelled)` for the other six — and with a lost claim it SHALL end the launcher and write nothing; once released, a kill or stop SHALL stop the process group B (grace 2000 ms for kill, 5000 ms otherwise) and complete with `worker.exited{reason: killed}` or, for a review, the cancellation result; a kill that commits between the last re-check and the release SHALL result in at most one release and every process of the Task gone within the M5 bounds.

#### Scenario: C4-DSP-06a every gate of the launch refuses a dead permission
- GIVEN 下表的条件（暂停点用于制造交错：先在暂停点停住，提交表中的动作并确认其事务已提交，再放行）
- WHEN 执行器继续
- THEN 结果如表；互斥探针没有重叠标记

Examples:

| 行 | 条件 | 结果 |
|---|---|---|
| 1 | `requestKill(g)` 在领取前提交 | 领取即见 kill；spawn 计数 0；`worker.exited{cancelled}`；没有 `worker.started` |
| 2 | 停在 `disp.before_begin_spawn` 时 kill（PRD-S9b） | `beginSpawn` 返回 `kill_requested`；spawn 计数 0；`worker.exited{cancelled}` |
| 3 | 停在 `disp.after_begin_spawn`（启动器未起）时 kill（PRD-S9b） | 放行前复查见 kill → 结束启动器（组 A）；Worker 启动次数 0；`worker.exited{cancelled}`；3 s 内启动器不存在 |
| 4 | 已放行、Worker 运行中时 kill | 2 s 宽限停止；`worker.exited{killed}` 恰好一条 |
| 5 | `start_worker` 在隔舱排队时 Goal 已因预算停止 | 领取时见终态；spawn 计数 0；`worker.exited{cancelled}` |
| 6 | A 停在 `disp.after_claim` 超过租约（未登记意图），B 重领；放行 A | A 的 `beginSpawn` 返回 `not_live`；A 不 spawn、不写任何事件 |
| 7 | A 停在 `disp.after_begin_spawn`（启动器未起）超过租约；B 重领，见意图、无 `launcher.json`、无 pid 记录，按 C4-DSP-05 提交 `crashed`；放行 A | A 起了启动器，但放行前复查见 `live: false` → 结束启动器；Worker 启动次数 0；A 不写任何事件 |
| 8 | A 在 `disp.after_spawn` 停住超过租约（已放行） | B 的 `recover` 按 pid 文件停止 A 的 Worker 并确认消失后才提交 `crashed`；之后 A 的 `appendProgress` 得到 `StaleClaim`；全程探针无重叠 |
| 9 | 停在 `disp.after_begin_spawn` 时 Goal 因预算停止 | 放行前复查见 `goal_terminal` → 结束启动器；Worker 启动次数 0；`worker.exited{cancelled}` |
| 10 | 停在 `disp.between_recheck_and_release`（锁下复查已通过、尚未写放行）时 kill 提交，然后放行 | Worker 启动次数 ≤ 1：为 1 时放行后复查、执行器自查或停止通道见 kill，2 s 宽限停止，`worker.exited{killed}` 恰好一条；为 0 时（停止通道先结束了启动器）`worker.exited{cancelled}`；两种情况下从 `operator.kill` 提交起 3 s 内启动器与组 B 都不存在（R47、PRD-S9b(b)） |
| 11 | `run_review` 在领取前 kill | 审查测试进程启动计数 0；`review.rejected{outcome: cancelled}`：七项全部 `ok: false`，`failed` 恰为七个 check_id，`fresh_clone_tests.detail = "cancelled by kill"`，其余六项 `not run (cancelled)` |
| 12 | 执行器停在暂停点 `disp.after_os_spawn`（启动器在等放行，执行器仍持有父管道）时 kill，停止通道先执行 `stop_worker:<t>:kill` | 停止通道核验 `launcher.json` 后向组 A 发信号结束启动器，按 R45a ③ 确认消失；放行执行器后，它的放行前复查见 kill，不发放行；Worker 启动次数 0；`worker.exited{cancelled}` |
| 13 | [handover]：放行已发出；停止执行器停在 C6 暂停点 `stop.after_read_records`（只读到 `launcher.json`）时，启动器在 C6 暂停点 `launcher.after_pid_record` 写完组 B 记录；先放行启动器（子进程 exec），再放行停止执行器 | 停止执行器结束组 A 后重新读取记录，发现 `worker.pid`，核验后对 `-pgid_B` 发信号；组 A、组 B 都不存在后才确认；从 `operator.kill` 提交起 3 s 内两组都消失；`worker.exited{killed}` 恰好一条；探针无重叠 |

### Requirement: C4-DSP-07 kill grace and two stop paths
The system SHALL execute `stop_worker` with `grace_ms = 2000` whenever `kill_requested` is true at execution time regardless of the payload; SHALL shorten an already running non-kill stop's remaining grace to at most 2000 ms when kill is observed; SHALL stop a task by the stop-and-reclaim rules above — identity verified before every signal, group A and group B both covered while the launcher hands over, records re-read until A is gone, B is empty and the marker scan is empty — confirming per R45a ③; SHALL write no event from `stop_worker` except the R22 and R40 exceptions (C4-DSP-08); and SHALL have the executor that holds a Worker or review process re-check `assertLive()` on every wake (250 ms) and stop its own process when kill or a stop request is reported, a running review completing with `review.rejected{outcome: cancelled}` within 3 s of the kill.

#### Scenario: C4-DSP-07a either stop path is enough
- GIVEN 下表的条件（生产时序，不缩放）
- WHEN 执行动作
- THEN 结果如表

Examples:

| 行 | 条件 | 动作 | 结果 |
|---|---|---|---|
| 1 | `stop_worker:<t>{timeout, 5000}` 正在等一个忽略 SIGTERM 的 Worker | 1 s 后 `requestKill(g)` | Worker 在 kill 提交后 ≤ 2.7 s 内消失 |
| 2 | 所有 `stop_worker` 执行都被测试设为抛异常 | `requestKill(g)` | `start_worker` 执行器在唤醒后自行以 2 s 宽限停止；3 s 内消失；`worker.exited{killed}` 由它写且恰好一条 |
| 3 | Task 只有 `task.created`，`start_worker` 仍 pending（无进程） | 执行 `stop_worker:<t>:kill` | 发现无进程，完成命令，不写任何事件；之后 `start_worker` 被领取时按 C4-DSP-06 取消 |
| 4 | fake 审查测试进程运行 30 s（已放行） | 第 2 s 时 `requestKill(g)` | 3 s 内审查进程组不存在；`review.rejected{outcome: cancelled}` 恰好一份：七项全部 `ok: false`，`failed` 恰为七个 check_id，`fresh_clone_tests.detail = "cancelled by kill"`，其余六项 `not run (cancelled)` |

### Requirement: C4-DSP-08 confirm processes gone before a slot or scope is released
The system SHALL, when an executor of `start_worker` or `run_review` throws or returns `dead` after `beginSpawn` succeeded, not call `failCommand({dead})` (the store rejects it, C2 V2) but call `cleanup` and, if `confirmed_gone`, complete with `worker.exited{reason: crashed, detail: "executor failed"}` (`start_worker`) or `review.rejected{outcome: checks_failed}` with `fresh_clone_tests.detail = "executor failed"` (`run_review`), otherwise `failCommand(retry_in_ms: 5000)` logging `command.cleanup_unconfirmed`; a command that fails before `beginSpawn` MAY go `dead`, and when a `start_worker` without start traces (no `spawn_intent_at`, no `worker.started`) goes `dead` with any `error_code` — `claims_exhausted`, `executor_failed` or `sandbox_unavailable` alike — the store writes `worker.exited{reason: crashed, exit_code: null}` in the same transaction and releases the slot (R39a, C1-CON-07/07a; for `sandbox_unavailable` C3 still stops on `outbox.dead{sandbox_unavailable}` in the same step and only records the later `worker.exited`, C3-SM-03e, R5); and when the store reaps an exhausted command (C2 V1; C4 never holds an exhausted claim): for `start_worker` with `spawn_intent_at` or `worker.started` and no `worker.exited`, the R22 path — `stop_worker:<task_id>` enqueued or reactivated (R23), slot occupied until `worker.exited`, the stop executor writing `worker.exited{crashed}` with its own claim only after confirming, else `dead{worker_unconfirmed}`; for `run_review` with `spawn_intent_at` or `review.started` and no result, the R40 path — `stop_worker:<review task_id>{stop, 5000}` enqueued, the stop executor writing `review.rejected{outcome: checks_failed, fresh_clone_tests.detail: "interrupted; not rerun"}` with its own claim only after confirming, else `dead{worker_unconfirmed}` with the Goal's review scope kept occupied.

#### Scenario: C4-DSP-08a failures after the intent never free a slot early
- GIVEN 下表的条件；`CIMEDIC_MAX_WORKERS=1`；另有一条 pending `start_worker`（Goal B）等待名额
- WHEN 处理
- THEN 结果如表

Examples:

| 行 | 条件 | 结果 |
|---|---|---|
| 1 | Goal A 的执行器在 Worker 运行中抛普通 Error；`cleanup` 确认消失 | `worker.exited{crashed, detail: "executor failed"}`（不是 `dead`）；该事件提交时刻探针可获取；随后 Goal B 的 `start_worker` 被领取 |
| 2 | 同上但 `cleanup` 一次返回 `confirmed_gone: false`、下次确认 | 命令先 5 s 后可再领（`command.cleanup_unconfirmed`），下次确认后同行 1；其间 Goal B 未被领取 |
| 3 | `cleanup` 连续 4 次未确认（第 4 次 `failCommand` 被存储转为 `dead{claims_exhausted}`）；之后停止执行器能确认 | 同事务入队（或重新激活已完成的）`stop_worker:<t>`；停止执行器确认无进程后写 `worker.exited{crashed}`（`outbox_id` 为 `start_worker` 的 id）；此后 Goal B 才被领取 |
| 4 | 领取耗尽（4 次领取都在提交前被杀，意图已登记），停止执行器能确认 | 同行 3 |
| 5 | 同行 4，但停止执行器无法确认（fake 让 pid 文件的 `proc_start` 无法核验） | 不写 `worker.exited`；`stop_worker` 以 `dead{worker_unconfirmed}` 结束；名额仍被占；Goal B 未被领取（运维按 RUNBOOK） |
| 6 | `start_worker` 在 `beginSpawn` 之前连续失败至领取耗尽（无意图、无 `worker.started`） | 存储同一事务写 `outbox.dead{claims_exhausted}` 与 `worker.exited{crashed}`（`outbox_id` 为该命令）并释放名额；旧令牌的 `beginSpawn` 被拒；Goal 离开 `working`；生命周期记录器 0 个进程；Goal B 随后被领取（R39） |
| 7 | `run_review` 已放行后领取耗尽，审查进程仍活着；停止执行器能确认 | 存储入队 `stop_worker:<审查 task_id>`；停止执行器杀掉组 B、确认后写 `review.rejected{checks_failed}`，`fresh_clone_tests.detail = "interrupted; not rerun"`，七项齐全；此后该 Goal 的审查作用域才释放（R40） |
| 8 | 同行 7，但停止执行器无法确认 | 不写 `review.rejected`；`stop_worker` 以 `dead{worker_unconfirmed}` 结束；审查作用域保持占用（RUNBOOK） |

### Requirement: C4-DSP-09 per-goal lifetime scope
The system SHALL create, through `GoalScopeFactory.create(goal_id)` (C1 factory helper), one `LifetimeScope` per Goal per host, register in it the resources this host created for the Goal, and, only when the Goal is terminal and each of its commands on this host is `done`, or `dead` with every traced process confirmed gone by the executor or by the R22/R40 stop executor (never on `dead{worker_unconfirmed}`), dispose it: launchers and processes are always ended; review scratch copies are always deleted; Worker workspaces are deleted only for `finished` Goals and kept for `stopped` Goals (C7-KILL-04 lists them; RUNBOOK covers their removal).

#### Scenario: C4-DSP-09a terminal goal releases this host's resources by type
- GIVEN 下表的 Goal（每个都在本宿主执行过一个 Worker 与一个审查）
- WHEN Goal 终态、其命令都 `done` 或 `dead` 且进程已确认消失
- THEN 5 s 内 `scope.disposed{goal_id}` 出现一次；结果如表；进程生命周期记录器中没有存活的该 Goal 进程

Examples:

| 行 | Goal | 工作区 | 审查副本 |
|---|---|---|---|
| 1 | `finished(fixed)` | 已删除 | 已删除 |
| 2 | `stopped(kill_switch)` | 保留 | 已删除 |
| 3 | `stopped(internal_error)`，其 `start_worker` 为 `dead{claims_exhausted}`，`worker.exited{crashed}` 已由停止执行器补写 | 保留 | 已删除 |
