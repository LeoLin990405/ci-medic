# C6 specs: sandbox level, trust binding, stop procedure

### Requirement: C6-SBX-01 executors re-derive the required sandbox
The system SHALL, in the `start_worker` and `run_review` executors before `beginSpawn` and before each release — and never in `stop_worker`, `recover` or `cleanup`, which act only on the persisted command identity and process ownership (R4-C1) — re-derive the required level with the shared-kernel function `requiredSandbox(target, flags)` (delivered by C7a with `TRUSTED.lock`; `worktree` only for `origin: fixture` with `verifyWorkCopy` passing and both `worker.real` and `sandbox.container` off, else `container`), and refuse with `sandbox_unavailable` when the result is `container` or differs from `goal.received.sandbox_kind`.

#### Scenario: C6-SBX-01a required sandbox table
- GIVEN 下表每一行
- WHEN 执行器复算 `requiredSandbox`
- THEN 结果如表；结果为 `container` 的行，对应命令以 `dead{error_code: sandbox_unavailable}` 结束、零进程

Examples:

| 行 | 情形 | 结果 |
|---|---|---|
| a | 仓库自带 fixture `shop`，与 `TRUSTED.lock` 一致，开关都关 | `worktree` |
| b | `CIMEDIC_FIXTURES_ROOT` 指向仓库外目录（同名 fixture） | `container` |
| c | 清单改了一个字节 | `container` |
| d | 工作副本 base 的树与锁文件不同 | `container` |
| e | `fixtures/shop` 是指向仓库外的符号链接 | `container` |
| f | 同 a，但 `sandbox.container` 打开 | `container` |

### Requirement: C6-SBX-02 worktree executes only registered trees
The system SHALL, before `beginSpawn`, re-resolve the acceptance argv from the trusted manifest (unknown `command_id` or a hash different from `goal.received.acceptance.argv_sha256`), require each tree to be executed to pass `verifyWorkCopy` in the `base` role or in the `head` role (that is, to be the scenario's `base_tree` or one of its `trusted_trees`) and refuse a sandbox weaker than `goal.received.sandbox_kind`, ending the command `dead{sandbox_unavailable}` on any failure (never retried); SHALL run every trusted fixture command (review base and head runs, `runCommandInSandbox`) only through `runTrustedCommand({lockEntry, manifestBytes, scenario, command_id, argv_sha256, role, srcDir, sandbox})`, which takes no raw argv, resolves the argv itself from the trusted manifest and returns `argv_mismatch` with no start when its hash or `command_id` does not match, then — only after confirming that no process of any Task of the Goal remains (lifecycle log and marker scan; otherwise `retry` with no snapshot) — snapshots with `snapshotWorkCopy(srcDir, lockEntry, scenario, role)` into `<data>/snapshots/<random>/` (never disclosed to a Worker; root and content read-only, 0500/0400), starts the two-stage launcher, has the group B leader (the exec shim, whose pid record is already fsynced) run the authoritative `verifyWorkCopy` on the snapshot immediately before `execve` — with no pause point, persistence or `await` between them — exec'ing with the snapshot as cwd, and verifies the snapshot again after the process group is confirmed empty, discarding the run's result on a mismatch (R44, R44a, R44b); a pre-exec mismatch SHALL exec nothing (no `start` row) and a post-run mismatch SHALL leave the one execution that happened (`start` = 1) and discard its result; either SHALL be logged as `{kind: refused, reason: snapshot_mismatch}` with the fixed reason `snapshot verification failed`, and end a review with `review.rejected{outcome: checks_failed}` in the C1-CON-05 snapshot-fail shape (C2 V2 forbids `dead` after the intent); and in every refusal before exec (argv, tree, sandbox level, pre-exec snapshot mismatch) no test process SHALL be executed, while a post-run refusal SHALL report exactly one execution with its result discarded.

#### Scenario: C6-SBX-02a execution-time binding table
- GIVEN Goal 以 `worktree` 创建，下表每一行在对应命令执行前发生
- WHEN 执行该命令
- THEN 结果如表；执行前拒绝的行（a–d、g、h、k）实际执行 0 次（生命周期没有 `start`；a–d、h 行连放行也没有）；执行后拒绝的 i 行恰好执行一次（`start` = 1）且结果被丢弃；e、f 照常执行；所有行中宿主上的哨兵文件（候选代码若被执行会写它）都不存在

Examples:

| 行 | 命令 | 情形 | 结果 |
|---|---|---|---|
| a | `start_worker` | 清单在提交后被改动 | `dead{sandbox_unavailable}` |
| b | `start_worker` | `goal.received.sandbox_kind = container`（执行器不得降级） | `dead{sandbox_unavailable}` |
| c | `run_review` | `head` 的树不在 `trusted_trees`：候选在 scope 内的源码里加了「导入时写宿主哨兵」的初始化代码，静态检查全部通过 | `dead{sandbox_unavailable}` |
| d | `run_review` | 可信清单中 `command_id` 的 argv 哈希与 `goal.received.acceptance.argv_sha256` 不同 | `dead{sandbox_unavailable}`（不重试，D0 Q-C6-D-07） |
| e | `run_review` | large 第 2 步的单步审查：`base` 是第 1 步已接受的集成树（在 `trusted_trees` 中），`head` 是第 2 步的登记树 | 两次运行都被放行，得到结论事件 |
| f | `run_review` | 空改动：`head = base`（树等于 `base_tree`） | 两次运行都被放行，得到结论事件 |
| g | `run_review` | [snapshot-tamper-e2e] head 的快照建好并通过执行器的预查后，测试先 `chmod u+w` 再改写快照里的一个文件，然后放行（另一次：放行后停在 `shim.after_go`，即 pid 记录已落盘、尚未 exec，再改写，然后放行垫片） | 放行信号次数 = 1，`notified` = 1，测试实际 exec 次数 = 0：垫片在 execve 紧前的 `verifyWorkCopy` 不通过，生命周期日志有 `{kind: refused, reason: snapshot_mismatch}`、没有该次运行的 `start`；`review.rejected{outcome: checks_failed}`，`fresh_clone_tests.detail = "snapshot verification failed"`，其余六项 `not run (checks_failed)`，`failed` 为七项；不重跑 |
| h | 直接调用 `runTrustedCommand` | [argv-mismatch] 树是登记树，但传入的 `argv_sha256` 与可信清单解析出的 argv 不符（另一次：`command_id` 不在清单中） | 返回 `argv_mismatch`；启动器未启动，生命周期日志无记录，0 次启动 |
| i | `run_review` | [tamper-during-run] head 运行已放行、停在 C6 暂停点 `review.after_started` 时，测试（同账号、不属于该 Goal 任何 Task 的进程）`chmod u+w` 后改写快照里的一个文件、不恢复，然后放行 | 测试进程照常运行一次（`start` = 1）；组 B 确认为空后的复核不通过，结果被丢弃：生命周期 `{kind: refused, reason: snapshot_mismatch}` 在 `start` 之后；`review.rejected{outcome: checks_failed}`，形状同 g 行；不重跑。另一次改写后在进程退出前恢复原内容：复核通过、结论照常——这是已知限制（R44b ③、X-06，写进 SAFETY.md），场景只断言它与文档一致 |
| k | `run_review` | [kill-before-exec] head 运行放行后停在 `shim.after_go`（`notified` 已写、尚未复核和 exec）时提交 `requestKill(g)`，停止通道停掉组 B | 生命周期 `notified` = 1、`start` = 0：实际执行 0 次；`review.rejected{outcome: cancelled}`；`operator.kill.ts` 到组为空 ≤ 3 s |
| j | `run_review` | [snapshot-precondition] 审查准备快照时，本 Goal 另一 Task 的 Worker 进程仍在（测试暂停其 `stop_worker`） | 不建快照、不 `beginSpawn`，返回 `retry`；`<data>/snapshots/` 下没有新目录；该进程消失后重试照常 |

### Requirement: C6-SBX-03 untrusted target never runs in C6
The system SHALL start no Worker and no review process for a Goal whose `sandbox_kind` is `container`, ending such commands `dead` with `error_code: sandbox_unavailable`.

#### Scenario: C6-SBX-03a PRD-S13 untrusted repository requires container sandbox
- GIVEN `CIMEDIC_FIXTURES_ROOT` 指向仓库外目录（不可信）；Goal 记录 `sandbox_kind = container`（提交时直接停止属于 C7，R5；本场景测执行器一侧：命令仍被领取）
- WHEN 对该 Goal 的 `start_worker` 和 `run_review` 各执行一次
- THEN 两个命令都 `dead{error_code: sandbox_unavailable}`；生命周期日志与进程采样中从未出现该 Goal 的 Worker 或审查进程

### Requirement: C6-STOP-01 stop procedure, grace and kill timing
The system SHALL stop a Worker through its launcher with SIGTERM to the Worker's process group, the grace, SIGKILL and confirmation of an empty group within 250 ms; use 2000 ms grace whenever the Goal has `kill_requested` (shortening a longer grace in progress), else 5000 ms; signal group B only for processes whose pgid equals the pid record's and whose environment carries `CIMEDIC_OUTBOX_ID=<outbox_id>` (R45), and group A only when `launcher_pid` exists with start time `launcher_start`, process group `pgid_A` and `--outbox <outbox_id>` on its command line (C4-DSP-07, X4b3-3), treating anything less as unconfirmed for that group only — a group that fails verification is not signalled, but never prevents stopping the other, independently verified group, and the overall result stays unconfirmed until both are proven gone; when the launcher cannot stop the Worker itself, use the stop loop of design D-3 (end group A, re-read the records, end group B, marker scan, repeated until all three are empty); and meet the kill timing of PRD M5 (from `operator.kill.ts` to the last process group gone: each run ≤ 3.5 s, p95 ≤ 3 s over ≥ 20 runs).

#### Scenario: C6-STOP-01a PRD-S9 kill timing for a SIGTERM-ignoring worker
- GIVEN mock `hang_ignore_term`，worktree，Postgres
- WHEN 提交 `requestKill(g)`，重复 20 次
- THEN 每次 ≤ 3.5 s，p95 ≤ 3 s（测量值来自生命周期日志与 `operator.kill.ts`，写进测试输出）

#### Scenario: C6-STOP-01b unrelated process never signalled
- GIVEN 一个命令行不含标记、也不在该 Worker 进程组里的哨兵进程，其 pid 被写进 pid 提示
- WHEN `stop_worker` 执行
- THEN 哨兵存活；Worker 按启动器记录的进程组被停止

#### Scenario: C6-STOP-01c timeout grace shortened by kill
- GIVEN mock `hang_ignore_term` 处于 5 s 宽限的第 1 秒
- WHEN 提交 `requestKill(g)`
- THEN SIGKILL 在 kill 提交后 ≤ 2 s 发出（生命周期日志可见），进程组在 ≤ 2.5 s 时为空
