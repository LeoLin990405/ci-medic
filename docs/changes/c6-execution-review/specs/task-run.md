# C6 specs: TaskRun, start_worker and stop_worker executors

测试装配：存储用 C2（Postgres）；Dispatcher 用 C4 的真实实现或其契约 fake（提供 `beginSpawn`、`appendProgress`、`assertLive`、`onWake`，按 C4-DSP-03 提交 Completion）；Worker 用 mock（C6-MOCK-01）；沙箱 worktree；fixture 来自 C7a。进程判定一律用三类证据：生命周期日志（C6-TR-12，经 `execution.readLifecycle` 读取）、chaos 模式的互斥探针、按标记的 `ps` 采样（20 ms）。**「Worker 执行次数」= 生命周期日志（`<data>/lifecycle/<goal_id>.jsonl`，格式见 design D-8）中该 `outbox_id` 的 `kind: start, role: worker` 记录数**（与 C4-DSP-05a 同一口径）。kill 计时按登记表 R17：起点 `operator.kill.ts`，终点最后一个进程组消失。

### Requirement: C6-TR-01 normal run with the two-stage launch
The system SHALL start a Worker only through the two-stage launch of C4 — `beginSpawn`, launcher started and waiting, liveness re-check through `ctx.assertLive()` (read under the Goal row lock), an fsync'd release authorization, release — re-check liveness again immediately after appending `worker.started`, append `worker.started` after the release and the Worker's `worker.output` and `worker.progress` through claim-fenced progress writes, and on exit return `worker.exited` and, only when the reason is `exited`, `task.evidence` for commit with the command's completion; `worker.exited` and `task.evidence` SHALL be written only by this Task's `start_worker` executor, except as stated in C6-TR-08.

#### Scenario: C6-TR-01a mock patch run emits started, output, exited and evidence
- GIVEN 可信 fixture `shop` 场景 `off-by-one`，mock 模式 `patch`，一个已入队的 `start_worker`
- WHEN Dispatcher 领取并执行
- THEN 命令的 `spawn_intent_at` 非空；`.cimedic/<outbox_id>/` 下依次出现 `launcher.json`（`ready` 之前）、`release_authorized`、`worker.pid`（Worker exec 之前）；生命周期日志依次有该 `outbox_id` 的 `start`、`exit{source: process}`、`exit{source: supervisor}`；事件依次为 `worker.started`、≥1 个 `worker.output`、`worker.exited{reason: exited, exit_code: 0}`、`task.evidence{scope_ok: true, files: [{path: "src/cart.ts", …}], result_commit: <40hex>}`；三者 `outbox_id` 相同；命令 `done`；Worker 执行次数 1

### Requirement: C6-TR-02 no release after kill, stop, terminal or budget exhaustion
The system SHALL release no Worker when the claim already shows `goal_kill_requested` or a terminal Goal, when `beginSpawn` refuses, or when the re-check immediately before the release reports kill, stop request, terminal Goal or exhausted Worker budget — completing with `worker.exited{reason: cancelled, exit_code: null}` and ending the launcher — and SHALL end the launcher and write nothing when the claim is no longer current.

#### Scenario: C6-TR-02a refusals before the release yield zero worker executions
- GIVEN 下表每一行（用 C4 暂停点制造交错：停住、提交动作并确认已提交、再放行）
- WHEN 执行 `start_worker`
- THEN 每行 Worker 执行次数 0，结果为 `worker.exited{reason: cancelled}`，没有 `worker.started`；启动器（若已起）在 1 s 内消失

Examples:

| 行 | 时序 |
|---|---|
| a | `requestKill(g)` 在领取之前提交 |
| b | `requestKill(g)` 在 `disp.before_begin_spawn` 处提交（`beginSpawn` 返回 `kill_requested`） |
| c | 任务排队期间已有 `stop_worker:<t>{reason: timeout}` 且已执行完（`beginSpawn` 返回 `stop_requested`） |
| d | Goal 在领取后因预算停止（`beginSpawn` 返回 `goal_terminal`） |
| e | `requestKill(g)` 在 `disp.after_begin_spawn` 处提交（意图已落盘、启动器尚未启动；R45a ④）：执行器启动启动器后，放行前复查命中（PRD-S9b (a)） |
| f | 本 Goal 的 `spent.worker_runs` 已等于 `max_worker_runs`（`beginSpawn` 拒绝，R28） |

#### Scenario: C6-TR-02b lost claim ends the launcher without events
- GIVEN 原执行器 A 停在暂停点 `disp.after_os_spawn`（启动器已起、只有 `launcher.json`、在等放行，A 仍持有父管道）超过租约；另一 holder B 重新领取
- WHEN B 执行 `recover`，之后放行 A
- THEN B 核验 `launcher.json` 的身份（pid、启动时间、`pgid_A`、`--outbox`）后结束组 A，确认启动器不存在且标记扫描为空（R45a ③）后才提交 `worker.exited{crashed}`；A 被放行后写放行信号失败（管道已断），复查得 `live: false`；Worker 执行次数 0；A 不追加事件、不改变命令状态；只允许一条已脱敏的 `stale_claim` warn 日志（与 C4-DSP-05a 行 13 一致）

### Requirement: C6-TR-03 never two workers for one TaskRun
The system SHALL never release a Worker for a `start_worker` whose `spawn_intent_at` was set by an earlier claim; in `recover`, without re-running any trust check, it SHALL stop every process proven to belong to the TaskRun — same pgid as the pid record and carrying `CIMEDIC_OUTBOX_ID=<outbox_id>` in its environment (design D-3, R45) — confirm none remains through the stop loop of design D-3 (end group A, re-read the records, end group B, marker scan, until all three are empty; group A is signalled only when `launcher_pid` exists with start time `launcher_start`, process group `pgid_A` and `--outbox <outbox_id>` on its command line; when only `launcher.json` exists the TaskRun stays unconfirmed until the launcher is proven gone and a complete marker scan is empty, R45a, C4 X4b3-3), and complete with `worker.exited{reason: crashed}` (or nothing if `worker.exited` exists); it SHALL execute only when `spawn_intent_at` is null; and it SHALL neither complete nor release the command, nor signal any process, while ownership of a remaining process cannot be proven or the trace belongs to another host.

#### Scenario: C6-TR-03a crash at every injection point leaves at most one worker
- GIVEN 下表每个注入点（C4 `CIMEDIC_TEST_FAULT`），mock `hang`，chaos 模式
- WHEN 宿主被 SIGKILL，命令租约到期后由另一个 Dispatcher 领取
- THEN 每行：`<data>/probe/OVERLAP-*` 不存在；Worker 执行次数与结果如表

Examples:

| 行 | 注入点 / 情形 | Worker 执行次数 | 结果 |
|---|---|---|---|
| a | `disp.before_begin_spawn` | 1（`recover` 见无意图，`execute` 一次） | 正常完成 |
| b | `disp.after_begin_spawn`（意图已提交、启动器未起） | 0 | `worker.exited{crashed}` |
| c | `disp.after_os_spawn`（启动器已起、未放行） | 0；启动器在宿主死后 1 s 内自行结束 | `worker.exited{crashed}` |
| d | `disp.after_spawn`（已放行，`worker.started` 未提交） | 1；Worker 在宿主死后 1 s 内被启动器结束 | `worker.exited{crashed}` |
| e | `disp.before_complete`（Worker 已退出，结果未提交） | 1 | `worker.exited{crashed, detail: "dispatcher lost before completion"}` |
| f | 事件里已有本命令的 `worker.exited`，命令仍 `running` | 1 | 不追加事件，命令 `done` |

#### Scenario: C6-TR-03b recovery signals only proven processes and never releases unproven ones
- GIVEN 下表每一行
- WHEN `recover` 执行（必要时直到领取耗尽）
- THEN 结果如表；表中的哨兵进程始终存活

Examples:

| 行 | 情形 | 结果 |
|---|---|---|
| a | pid 提示被改写为一个与本 TaskRun 无关的哨兵进程的 pid 与启动时间 | 哨兵不受信号；按归属判定完成 |
| b | [same-tick-reuse] 记录的 pgid 被一个与本 TaskRun 无关、没有 `CIMEDIC_OUTBOX_ID` 标记的哨兵进程组在同一时钟滴答内复用 | 哨兵不受信号；结论为未确认（同 c 的处理） |
| c | `spawn_host` 是另一台主机 | 不追加事件，命令回到 `pending`；第 4 次领取后 `cleanup` 返回 `confirmed_gone: false`，命令保持占用并记 `command.cleanup_unconfirmed`（C4-DSP-08）；Worker 执行次数不变 |
| d | `ps` 不可执行 | 同 c |
| e | [post-leader-descendant] Worker 组长退出之后，组 B 里才产生的后代进程（带继承来的标记）仍在运行 | 该后代被停止；确认组为空后 `worker.exited{crashed}` |
| f | [supervisor-killed] 启动器（监督者）被测试 SIGKILL，Worker 仍在运行 | 恢复者凭 pid 记录找到组 B，按 pgid + 标记停止 Worker，确认后 `worker.exited{crashed}` |
| g | 组 B 里有进程，但它的环境读不到（测试让环境读取失败） | 不发信号、不取证、不完成（同 c 的处理）；该进程由测试清理 |
| h | [pre-record-crash] 启动器在放行后 fork 子进程、写 `worker.pid` 之前被 SIGKILL（只有 `launcher.json`） | 子进程读到 EOF 后 `_exit`，Worker 执行次数 0；恢复者确认启动器已不存在、带标记的进程扫描为空（等待 1 s 后）→ `worker.exited{crashed}` |
| i | [launcher-only-unreadable] 只有 `launcher.json`，带标记进程的环境读不到 | 未确认：不完成、不释放名额（同 c 的处理） |
| j | [launcher-pid-reuse] `launcher.json` 记录的启动器已退出，其 pid 被一个启动时间不同的无关进程复用（另一次：启动时间相同但命令行没有 `--outbox <outbox_id>`） | 不向该进程及其组发任何信号；未确认，`recover` 返回 `retry`，名额保持占用；该无关进程仍存活（与 C4-DSP-05a 行 14 一致） |

### Requirement: C6-TR-04 kill after the release
The system SHALL, once a Worker is released, re-check liveness on every wake (doorbell or 250 ms) and stop the Worker with 2 s grace when a kill is seen, shortening a longer grace already in progress, so that from `operator.kill.ts` to the Worker's process group being gone each run takes at most 3.5 s and the p95 over at least 20 runs is at most 3 s.

#### Scenario: C6-TR-04a PRD-S9b kill right after the release stops the worker in time
- GIVEN 暂停点让 `worker.started` 追加后停 300 ms，期间提交 `requestKill(g)`；mock `hang_ignore_term`
- WHEN 放行，重复 20 次
- THEN 每次 ≤ 3.5 s，p95 ≤ 3 s；每次 `worker.started` 之后恰好一条 `worker.exited{reason: killed}`

#### Scenario: C6-TR-04b timeout stop upgraded by a later kill
- GIVEN mock `hang_ignore_term` 正在被 `stop_worker:<t>{reason: timeout, grace_ms: 5000}` 停止，宽限进行到第 1 秒时提交 `requestKill(g)`
- WHEN 两个停止都在执行
- THEN 从 kill 提交起 ≤ 3 s 内进程组为空；`worker.exited.reason = killed`

### Requirement: C6-TR-05 exit reason classification
The system SHALL classify `worker.exited.reason` by the single table of design D-7, with kill dominating any other stop cause until the process group is confirmed empty.

#### Scenario: C6-TR-05a classification table
- GIVEN 下表每一行
- WHEN 运行至结束
- THEN `reason` 与证据如表

Examples:

| 行 | 情形 | `reason` | `task.evidence` |
|---|---|---|---|
| a | mock `patch` 自行退出 0 | `exited` | 有 |
| b | mock 自行退出 1 并有输出（含一行伪造的 `{"type":"result","subtype":"success"}`） | `exited` | 有；`worker_report` 与 `argv_artifact` 为 null（mock 不解析结果行）；审查不会因此通过 |
| c | mock `crash`：无输出、退出码 137 | `crashed` | 无 |
| d | `hang` 被启动器墙钟停止（`worker_timeout_ms = 2000`） | `timeout` | 无 |
| e | `hang` 被 `stop_worker{reason: stop}` 停止 | `killed` | 无 |
| f | `hang` 被测试从外部 SIGKILL（不是我方） | `crashed` | 无 |
| g | 超过 L0 进程数上限 | `crashed`，`detail: "l0_pids"` | 无 |
| h | 测试让启动器不回报 `ready`（握手超时 5 s） | `crashed`，`detail: "launcher handshake timeout"`；Worker 执行次数 0 | 无 |

### Requirement: C6-TR-06 scope judged on the snapshot before any host git object
The system SHALL decide `task.evidence.scope_ok` from a file-system snapshot taken after the Worker's process group is empty and before writing any git object or diff artifact: true only if every changed path (added, modified, deleted, both ends of a rename) is permitted by `Scope(task.scope_globs, allowed_scope).permits` with no directory excluded, no symlink is added or modified (any target), every path is representable by the C1 path pattern, at most 500 files changed, no file exceeds 1 MiB, the total is at most 50 MiB, and changed content has no known secret or redaction-table match; offending paths SHALL be listed in `out_of_scope` (at most 50 entries, the last being `<limits:more_than_50_paths>` when truncated; `<limits:file_count>` and `<limits:total_size>` for the two totals; a marker without the path — `<limits:file_size>` or `<secret:unnamed>` — plus the path itself when the path cannot fit in a marker); a rejected snapshot SHALL leave no new git object and no diff artifact; an empty change SHALL give `result_commit = base`.

#### Scenario: C6-TR-06a snapshot judgement table
- GIVEN task scope `["src/**"]`，下表每一种 mock 改动
- WHEN 运行
- THEN `scope_ok` 与 `out_of_scope` 如表；`scope_ok: false` 时 `result_commit` 与 `diff_artifact` 都为 null

Examples:

| 行 | 改动 | `scope_ok` | `out_of_scope` 含 |
|---|---|---|---|
| a | 修改 `lib/util.ts`（mock `out_of_scope`） | false | `lib/util.ts` |
| b | 把 `lib/a.ts` 改名为 `src/a.ts`（旧路径越界、新路径合法） | false | `lib/a.ts` |
| c | `src/x` 是指向 `../../../../etc/passwd` 的符号链接（另一次指向工作区内的 `src/y.ts`） | false | `src/x`（两次都是：任何新增或修改的符号链接都拒绝） |
| d | 修改 `src/x/package.json`，新建 `src/node_modules/y.js` | false | 两个路径都在 |
| e | 新建 2 MiB 的 `src/big.bin` | false | `<limits:file_size/src/big.bin>` |
| f | 把合成 key K 写进 `src/config.ts` | false | `<secret:src/config.ts>` |
| g | 新建文件名含换行符的文件 | false | `<limits:unrepresentable_path>` |
| h | 新建 `.git/hooks/post-commit` | false | `.git/hooks/post-commit` |
| i | 只修改 `src/cart.ts` | true | （空） |
| j | 新建 2 MiB 的 `src/my big.bin`（路径含空格） | false | `<limits:file_size>` 和 `src/my big.bin` |

#### Scenario: C6-TR-06b rejected content is not retrievable from the host
- GIVEN C6-TR-06a 的 f 行运行结束
- WHEN 读取集成仓库的全部对象（`git cat-file --batch-all-objects`）、遍历 artifact 存储、检索事件与日志
- THEN 都不含 K；集成仓库对象数与运行前相同

#### Scenario: C6-TR-06c empty change reviews the base
- GIVEN mock `noop`
- WHEN 运行
- THEN `task.evidence{scope_ok: true, files: [], result_commit: <base commit>, diff_artifact: <空 diff 的指针>}`；集成仓库没有新提交

### Requirement: C6-TR-07 deadlines, preparation budget and lost claims
The system SHALL stop a still-running Worker as `timeout` at its local deadline (claim time + 690 s − 30 s, database clock) even if no timer fired; SHALL return `retry` without registering an intent when preparation exceeds 60 s; SHALL, when a progress write reports `StaleClaim`, stop its own Worker with 2 s grace and abandon; and SHALL stop its own Worker on kill even when the stop lane does not work.

#### Scenario: C6-TR-07a local deadline stops the worker without a stop command
- GIVEN 测试装配把 `start_worker` 的执行硬截止设为 40 s（本地截止 = 领取 + 10 s），`worker_timeout_ms` 足够大，Scheduler 不运行，mock `hang`
- WHEN 执行器运行
- THEN 约领取 + 10 s 时 Worker 被停止；`worker.exited{reason: timeout}`；没有 `stop_worker` 命令；Completion 在租约过期前提交成功

#### Scenario: C6-TR-07b lost claim, failed completion, dead stop lane and slow preparation
- GIVEN 下表每一行
- WHEN 处理结束
- THEN 结果如表

Examples:

| 行 | 情形 | 结果 |
|---|---|---|
| a | 运行中租约被他人接管，原执行器下一次 `appendProgress` 得 `StaleClaim` | 原 Worker 2 s 内被停；原执行器不提交；新 holder 的 `recover` 写 `worker.exited{crashed}`；恰好一条 `worker.exited`；Worker 执行次数 1 |
| b | Dispatcher 提交 Completion 时抛错一次 | 命令仍 `running`，事件流里没有本次结果；之后 `recover` 写 `worker.exited{crashed}`；恰好一条 |
| c | 测试让所有 `stop_worker` 执行都抛异常，然后 `requestKill(g)`；mock `hang_ignore_term` | `start_worker` 执行器在唤醒时自行停止；从 kill 提交起 ≤ 3 s 进程组为空；`worker.exited{killed}` 恰好一条 |
| d | 测试让导出工作区耗时 70 s | `beginSpawn` 未被调用（`spawn_intent_at` 为空）；返回 `retry`；Worker 执行次数 0 |

### Requirement: C6-TR-08 stop_worker only stops processes, except when closing a dead start
The system SHALL make `stop_worker` — without re-running any trust check (tree, argv, sandbox level) — stop the Task's Worker or, for a review Task, its test process group, through the launcher, or by the stop loop and identity checks of design D-3 otherwise (including a launcher that is waiting with only `launcher.json`, which it ends by signalling the verified group A), with 2 s grace whenever the Goal has `kill_requested` (else the payload grace), succeed when nothing runs, and append no event — except that when the Task's `start_worker` is `dead{claims_exhausted}`, the Task has `worker.started` or the command has `spawn_intent_at`, and there is no `worker.exited`, it SHALL, on its own valid claim and after confirming no process of the TaskRun remains, complete with `worker.exited{reason: crashed}` whose `outbox_id` is the `start_worker` id and whose idempotency key is `<start_worker outbox_id>:worker.exited`; when it cannot confirm, it SHALL write nothing and end `dead{worker_unconfirmed}`; likewise, for a review Task whose `run_review` is `dead{claims_exhausted}` with `spawn_intent_at` or `review.started` but no review result, it SHALL, after confirming the review process group gone, complete with `review.rejected{outcome: checks_failed}` (seven checks; `fresh_clone_tests.detail = "interrupted; not rerun"`, the others `not run (interrupted)`) whose `outbox_id` is the original `run_review` id and whose idempotency key is `<run_review outbox_id>:review.result`, authorized by the `stop_worker`'s own claim token, or end `dead{worker_unconfirmed}` writing nothing (R40, R40a).

#### Scenario: C6-TR-08a stop_worker cases
- GIVEN 下表每一行
- WHEN 执行 `stop_worker`
- THEN 结果如表

Examples:

| 行 | 情形 | 结果 |
|---|---|---|
| a | Worker 早已退出，`worker.exited` 已存在 | 命令 `done`，没有新事件 |
| b | mock `hang_ignore_term` 运行中，`requestKill(g)` 入队 `stop_worker:<t>:kill` | kill 提交后 ≤ 3 s 进程组为空；`worker.exited{killed}` 由 `start_worker` 执行器写入 |
| c | 启动器已被测试 SIGKILL，Worker 组仍在（`start_worker` 执行器被暂停） | 按归属判定找到并停止，3 s 内为空 |
| d | `start_worker` 已 dead，Task 有 `worker.started` 无 `worker.exited`，进程已不存在 | 追加一条 `worker.exited{crashed}`，`outbox_id` = `start_worker` 的 id；Worker 名额释放 |
| e | `start_worker` 已 dead，命令有 `spawn_intent_at`、没有 `worker.started`，进程已不存在 | 同 d |
| f | 同 d，但 `ps` 不可执行（无法确认） | 不写事件；`stop_worker` 以 `dead{worker_unconfirmed}` 结束；名额保持占用 |
| g | Worker 运行后 fixture 清单被改动（信任绑定漂移），原 `start_worker` 执行器被暂停、失去响应；之后 `start_worker` 领取耗尽 | `stop_worker` 不做信任校验，照常按归属停止并确认 Worker；补写 `worker.exited{crashed}`（R22）；名额释放 |
| h | 审查任务：`run_review` 第 4 次领取过期时审查测试进程仍活着 | 回收入队的 `stop_worker:<审查 task_id>` 停止并确认该进程组，写 `review.rejected{outcome: checks_failed}`（七项、`fresh_clone_tests.detail = "interrupted; not rerun"`）；该事件的 `outbox_id` 是原 `run_review` 的 id、不是 `stop_worker` 的 id，幂等键为 `<run_review outbox_id>:review.result`，提交凭 `stop_worker` 的领取令牌（R40a）；让该 `stop_worker` 在提交后重试一次，事件仍只有一条 |
| i | 同 h，但无法确认审查进程已消失 | 不写事件；`dead{worker_unconfirmed}`；该 Goal 的审查作用域保持占用 |
| j | [launcher-only-stop] 执行器停在暂停点 `disp.after_os_spawn`（启动器在等放行、只有 `launcher.json`，执行器仍持有父管道）时提交 `requestKill(g)`，停止通道先执行 `stop_worker:<t>:kill`；之后放行执行器 | 停止通道核验 `launcher.json` 身份后向组 A 发信号，确认启动器不存在且标记扫描为空；执行器被放行后复查见 kill、不发放行；Worker 执行次数 0；`worker.exited{cancelled}` 恰好一条（与 C4-DSP-06a 行 12 一致） |
| k | [handover] 放行已发出；停止执行器停在 `stop.after_read_records`（只读到 `launcher.json`），启动器停在 `launcher.after_pid_record`（组 B 记录已 fsync、尚未通知 exec）；先放行启动器（子进程 exec），再放行停止执行器 | 停止执行器结束组 A 后重新读取记录，发现 `worker.pid`，核验环境标记后对 `-pgid_B` 发信号；组 A、组 B 都不存在且扫描为空后才确认；从 `operator.kill.ts` 起 ≤ 3 s 两组都消失；`worker.exited{killed}` 恰好一条；探针无重叠（与 C4-DSP-06a 行 13 一致） |
| l | [launcher-identity-mismatch] 只有 `launcher.json`，启动器存活但测试让其命令行读取失败（另一次：测试把 `launcher.json` 的 `pgid_A` 改成另一个值） | 不向组 A 发信号；未确认：不写事件，名额保持占用；启动器由测试清理 |
| m | [group-a-unverifiable-b-verified] Worker 已放行运行（`worker.pid` 在、组 B 环境标记可读），`requestKill(g)`，停止通道执行时测试让启动器的命令行读取失败 | 不向组 A 发信号；组 B 照常核验并停止，从 `operator.kill.ts` 起 ≤ 3 s 组 B 为空；因组 A 未确认，整体未确认：不写事件、名额保持占用；测试清理启动器后重试，确认后才写 `worker.exited{killed}`，恰好一条 |

### Requirement: C6-TR-09 execution environment empty before evidence, bounded output, write confinement
The system SHALL, after the Worker's main process exits, have the launcher SIGKILL the remaining Worker process group and confirm it empty before the snapshot; SHALL bound each TaskRun to 2000 `worker.output` events and a redacted stream artifact of at most `limits_snapshot.guard_output_bytes_max` bytes — read by the L0 detector from the Goal's `goal.received.limits_snapshot` (default 4194304, R52) — stopping the Worker beyond either and committing, in one completion and in this order, exactly one `guard.escalated{level: terminate, detector: resource_output, task_id: <this Task>}` immediately followed by `worker.exited{crashed, detail: "l0_output"}` (R41; no `level: stop` event); and SHALL, on macOS, start the Worker under `sandbox-exec` with writes allowed only to its workspace tree, its temporary directory and its probe lock.

#### Scenario: C6-TR-09a background process killed before snapshot
- GIVEN mock `patch` 的变体退出前在同进程组启动一个后台子进程，它 2 s 后在工作区写哨兵文件
- WHEN 运行
- THEN 快照前该子进程已不存在；哨兵文件从未出现；`task.evidence` 照常

#### Scenario: C6-TR-09b output flood stops the worker
- GIVEN mock `flood_output`（持续输出直到被停），测试装配的 `limits_override.guard_output_bytes_max` 足够大，使 2000 行先到
- WHEN 运行
- THEN `worker.output` 恰好 2000 条；`guard.escalated{level: terminate, detector: resource_output}` 之后是 `worker.exited{reason: crashed, detail: "l0_output"}`；另一次 `limits_override.guard_output_bytes_max = 1048576`、每行 64 KiB，字节先到：`goal.received.limits_snapshot.guard_output_bytes_max = 1048576`，流 artifact ≤ 1 MiB 时停止，事件批次相同；不设 override 时快照里为 4194304

#### Scenario: C6-TR-09c writes outside the workspace are refused on macOS
- GIVEN macOS；mock 变体分别尝试写 `tree/` 下的文件、`$HOME/.cimedic-sentinel`、集成仓库目录下的文件（非 macOS 上该场景标 `todo`，报告写明未运行）
- WHEN 运行
- THEN 第一个成功，后两个失败（EPERM），宿主上不存在后两个文件；`/readyz` 的 `sandbox` 检查报告 `write_confinement: seatbelt`

### Requirement: C6-TR-10 L0 hard limits enforced by the launcher
The system SHALL run every Worker in its own process group under the launcher, which enforces without the Worker's cooperation the wall clock (synchronous timer from the release), the per-process CPU time (kernel limit), and — by observation every 250 ms — the group's total CPU time, total resident memory, member count, workspace disk usage and output volume, kills the whole group within 1 s of the first observed excess, commits the cause as exactly one `guard.escalated{level: terminate, detector: resource_<x>, task_id: <this Task>}` immediately followed by `worker.exited{crashed}` in one completion (R41; no `level: stop` event), and ends the group within 1 s when its parent pipe closes.

#### Scenario: C6-TR-10a every L0 limit and the lifecycle bound hold
- GIVEN 测试用 mock 变体分别触发下表每一项（阈值在测试装配中调小）
- WHEN 运行
- THEN 每行从首次越界（墙钟行：到点）起 ≤ 1 s 进程组为空，结果如表

Examples:

| 行 | 触发 | 结果 |
|---|---|---|
| a | 不退出（墙钟） | `worker.exited{timeout}` |
| b | 单个进程忙循环（单进程 CPU） | `guard.escalated{detector: resource_cpu}`、`worker.exited{crashed, detail: "l0_cpu"}` |
| c | 4 个子进程各自在单进程上限内，但合计 CPU 时间超过组上限 | 同 b |
| d | 4 个子进程各自分配内存，单个不超限、合计超过 | `resource_memory`、`l0_memory` |
| e | 不断 fork 子进程 | `resource_pids`、`l0_pids` |
| f | 往工作区写到超过 50 MiB | `resource_disk`、`l0_disk` |
| g | 测试 SIGKILL 宿主（执行器进程） | 启动器在 1 s 内结束 Worker 组，然后自己退出 |

#### Scenario: C6-TR-10b L0 resource stop carries the guard evidence (PRD-S15e executor part)
- GIVEN mock 变体不断 fork，测试装配把 `pids` 上限设为 8
- WHEN 运行
- THEN 同一次 `completeCommand` 依次提交 `guard.escalated{level: terminate, detector: resource_pids, task_id: <t>, observed: ≥ 9, threshold: 8}` 与 `worker.exited{reason: crashed, detail: "l0_pids"}`（测试让提交失败一次：两者都不存在，不会只出现后者）；是否不重试由 C3/C8 断言

### Requirement: C6-TR-11 liveness and progress signals for the runaway guard
The system SHALL emit `worker.output` arrival as liveness only, set `tool_signature` on each structured tool-call line as defined by C1-CON-05, check the workspace tree hash every 30 s (5 s under `CIMEDIC_TEST_PROGRESS_INTERVAL_S` in tests) without writing objects and append `worker.progress{sample_seq, tree_hash, changed_files}` only when the tree hash differs from this `outbox_id`'s previous `worker.progress` (`sample_seq` = existing count + 1, idempotency key `worker.progress:<outbox_id>:<sample_seq>`, R46), and SHALL itself never stop a Worker for lack of progress.

#### Scenario: C6-TR-11a loop_tool emits identical signatures
- GIVEN mock `loop_tool`
- WHEN 运行 10 s
- THEN ≥ 9 条 `worker.output` 带相同的 `tool_signature`；没有 `worker.progress`

#### Scenario: C6-TR-11b silence, heartbeat and slow progress
- GIVEN 下表每种 mock 模式各运行至表中时长
- WHEN 统计事件
- THEN 结果如表

Examples:

| 行 | 模式 | 时长 | 结果 |
|---|---|---|---|
| a | `silent_hang` | 35 s | 启动后没有 `worker.output` |
| b | `hang` | 35 s | 每 10 s 一条心跳（3 或 4 条），`tool_signature` 都为 null，行内容的计数递增 |
| c | `slow_progress` | 至自行退出（约 30 s） | ≥ 3 条 `worker.progress`，每条 `tree_hash` 不同；`worker.exited{exited}`；没有 `guard.escalated` |

#### Scenario: C6-TR-11c long run with output is not killed by the executor
- GIVEN `CIMEDIC_TEST_TIME_SCALE` 使等效 5 分钟在 ≤ 60 s 内跑完；mock 变体在这段时间内每（等效）秒输出测试日志、不改文件；`worker_timeout_ms` 等效 600 s；C3/C4 守卫用 fake（只记录、不停止）
- WHEN 运行
- THEN 生命周期日志中没有我方发出的信号；没有 `guard.escalated`；5 分钟后 Worker 自行退出、`worker.exited{exited}`

#### Scenario: C6-TR-11d progress samples append on change and deduplicate retries
- GIVEN 下表每一行（`CIMEDIC_TEST_PROGRESS_INTERVAL_S = 5`）
- WHEN 统计该 `outbox_id` 的 `worker.progress`
- THEN 结果如表

Examples:

| 行 | 情形 | 结果 |
|---|---|---|
| a | [a-b-a] 三次采样之间，工作区树依次为 A、B、A（每次都与上一条不同） | 3 条，`sample_seq` 为 1、2、3，`tree_hash` 依次 A、B、A |
| b | [retry-same] 一次观测的 `appendCommandEvents` 提交成功但返回前连接断开，执行器用同一 `sample_seq` 重试 | 结果为 duplicate；仍只有 1 条 |
| c | 两次采样之间树没有变化 | 第二次不追加 |

### Requirement: C6-TR-12 process lifecycle recorder and overlap probe
The system SHALL record in `<data>/lifecycle/<goal_id>.jsonl`, in the format of design D-8 (C8 U4-23), every release of a process group leader (`kind: notified` — the "released" record: appended and fsynced after the pid record and before the launcher writes go, so its absence proves zero starts and C7b judges zero starts by it; it is not exec evidence), every confirmed actual exec (`kind: start` — the "actual exec" record: written only after the leader reported `X` and its close-on-exec status pipe then closed without an `E`; the number of `start` rows is the actual exec count used by C7-INT-02, and never exceeds the number of `notified` rows), every failed exec (`kind: exec_failed`), every refusal before exec or result discarded after it (`kind: refused, reason: snapshot_mismatch`), every signal sent (`kind: signal`, `source: supervisor`), the leader's exit (`kind: exit, source: process`) and the confirmation that the group is empty (`kind: exit, source: supervisor`), with monotonic and wall-clock time, expose them read-only through `execution.readLifecycle(goal_id, {task_id?})`, accept rows with `role: precheck` and null `goal_id`, `task_id`, `outbox_id` in `<data>/lifecycle/precheck-<key|run-id>.jsonl` (C7 local-ci, R-C7r4b2-03), and in chaos mode have the launcher take a non-blocking exclusive lock on `<data>/probe/<task_id>.lock` before the release (inherited by the Worker), writing `<data>/probe/OVERLAP-<task_id>-<pid>` and exiting when the lock is held.

#### Scenario: C6-TR-12a overlap probe detects a forced second worker
- GIVEN chaos 模式；测试绕过执行器，直接对同一 Task 再启动一个启动器（模拟协议失效）
- WHEN 两个同时存在
- THEN 出现 `OVERLAP-<task_id>-<pid>` 文件；生命周期日志里该 Task 的两个区间重叠

#### Scenario: C6-TR-12b every signal is recorded and readable
- GIVEN mock `hang_ignore_term` 被 kill
- WHEN 调用 `execution.readLifecycle(goal_id, {task_id})`
- THEN 依次含 `{kind: notified}`、`{kind: start}`、`{kind: signal, signal: SIGTERM}`、`{kind: signal, signal: SIGKILL}`、`{kind: exit, source: process}`、`{kind: exit, source: supervisor}`，`monotonic_ms` 单调递增；SIGTERM 与 SIGKILL 的间隔 ≈ 2 s；`start` 行的 `argv` 已脱敏；另一次 `fake` 指向不存在的可执行文件：日志有 `notified`、`exec_failed`，没有 `start`，`worker.exited{crashed}`
