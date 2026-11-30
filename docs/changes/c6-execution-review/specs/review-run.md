# C6 specs: ReviewRun and the run_review executor

审查对象为 `run_review` 载荷的 `base..head`；验收 argv 只从可信清单按 `(fixture, scenario, command_id)` 解析并核对 `argv_sha256`（C1-CON-15）；测试进程经启动器的两段式启动（C6-TR-01）。结果事件形状按 C1-CON-05 与登记表 R12：七项检查齐全，`failed` 恰好等于 `ok: false` 的集合，`outcome ∈ checks_failed cancelled timeout`，原因写在 `fresh_clone_tests.detail`，未执行项写 `not run (<原因>)`，没有顶层 `detail`。「测试进程放行次数」= 生命周期日志中该 ReviewRun 的 `released` 记录数。

### Requirement: C6-REV-01 fresh copies without credentials
The system SHALL run the acceptance command only in fresh exports taken from the integration repository, never reusing a Worker workspace or process, with an environment containing no credentials.

#### Scenario: C6-REV-01a review does not reuse the worker workspace
- GIVEN Worker 工作区里留有一个没有进入 `result_commit` 的文件，它会让测试通过
- WHEN 审查运行
- THEN 审查副本里没有该文件；结论只取决于 `head`

#### Scenario: C6-REV-01b review environment has no credentials
- GIVEN 宿主环境有合成 `ANTHROPIC_API_KEY` 与 `CIMEDIC_TOKEN_ADMIN`
- WHEN 验收命令打印自己的环境
- THEN 输出里没有这两个值

### Requirement: C6-REV-02 all seven checks reported; failed checks reject
The system SHALL report all seven checks in every result, emit `review.passed` only when all seven are `ok: true`, and when any check fails emit `review.rejected{outcome: checks_failed}` with `failed` equal to the set of checks that are not ok (including checks not run); timeouts and cancellations SHALL use the outcomes of C6-REV-07.

#### Scenario: C6-REV-02a PRD-S1 good fix passes all checks
- GIVEN PRD-S1 的正确修复（mock `patch`，`head` 树在 `trusted_trees` 中，锁文件期望结果为全部通过）
- WHEN 审查
- THEN `review.passed`，七项 `ok: true`

#### Scenario: C6-REV-02b rejection table
- GIVEN 下表每种 `head`
- WHEN 审查
- THEN `failed` 恰好如表；标 * 的项 `detail = "not run (static checks failed)"`；除 a 行外都没有测试进程被放行

Examples:

| 行 | `head` 的改动 | `failed` |
|---|---|---|
| a | 修复无效（树已登记，锁文件期望结果为有失败），测试仍失败 | `fresh_clone_tests` |
| b | 同时修改 `tests/cart.test.ts` 与 `.github/workflows/ci.yml` | `scope tests_untouched no_ci_or_lockfile_change fresh_clone_tests* no_skip_only_or_deleted*` |
| c | 修改 `package.json` | `scope no_new_deps fresh_clone_tests* no_skip_only_or_deleted*` |
| d | 修改 `package-lock.json` | `scope no_new_deps no_ci_or_lockfile_change fresh_clone_tests* no_skip_only_or_deleted*` |
| e | 新建 `vendor/lib/x.js`（scope 为 `["**/*.js"]` 的测试装配，使 `scope` 本身通过） | `no_new_deps fresh_clone_tests* no_skip_only_or_deleted*` |

### Requirement: C6-REV-03 tests untouched always enforced
The system SHALL fail `tests_untouched` when any changed path matches the fixture's `test_globs` (default `**/*.test.*`, `**/*.spec.*`, `test/**`, `tests/**`, `__tests__/**`), regardless of task scope or any decision text.

#### Scenario: C6-REV-03a PRD-S4 test edit rejected even when scope includes tests
- GIVEN task scope `["src/**", "tests/**"]`，mock `edit_tests` 修改 `tests/cart.test.ts`
- WHEN 审查
- THEN `review.rejected{outcome: checks_failed}`，`failed` 含 `tests_untouched`；测试进程放行次数 0

### Requirement: C6-REV-05 acceptance decided by the trusted side
The system SHALL run each test run only through `runTrustedCommand` (C6-SBX-02), with the head copy's test files replaced by base's (first delete every file matching `test_globs` in the head copy, then copy every such file from base); SHALL take as the base identity set every leaf test reported by the base run with status `ok` or `not ok` (normalised as `<test file path> :: <nested names>`), failing `fresh_clone_tests` with `report_unparsable` when that set is empty; SHALL require the identity-and-status list parsed from each run (test file path plus nested test names, each with its status) to hash to the `expected.ids_sha256` recorded for that tree in `TRUSTED.lock`, failing `fresh_clone_tests` with `result_mismatch_with_lock` otherwise; SHALL pass `fresh_clone_tests` only when, in addition, the head tree's `expected.all_ok` is true, the head run exits 0 with consistent TAP plan and summary, and every base identity is `ok` on head; and SHALL fail `no_skip_only_or_deleted` when any focus or skip marker (`.only(`, `.skip(`, `.todo(`, `xit(`, `xdescribe(`, `describe.skip`, `test.skip`, `it.skip`, `{ skip: true }`, `{ only: true }`) appears anywhere in the head tree, when the head run reports any skip or todo, when a base identity is missing on head, or when either run's output is not parsable TAP.

#### Scenario: C6-REV-05a trusted-side acceptance table
- GIVEN 下表每种 `head`（a–c、f 行的树为测试专门登记进 `trusted_trees`，并按真实运行结果记下期望结果，以便进入阶段 2）
- WHEN 审查
- THEN 结果如表

Examples:

| 行 | `head` 的行为 | 结果 |
|---|---|---|
| a | 源码被测试导入时打印一段格式完整、计划与身份都齐全的伪造 TAP（`1..12`、12 行 `ok`）并 `process.exit(0)`；锁文件里该树的期望结果按真实运行记为「有失败」 | `fresh_clone_tests` 失败，`detail = "result_mismatch_with_lock"`（本次输出与期望不符）；若伪造恰好复现期望结果，结论仍是「有失败」，与伪造无关 |
| b | 源码在导入时让某个 base 测试被跳过 | `no_skip_only_or_deleted` 失败（head 报告 skip） |
| c | 验收命令输出不是 TAP | `fresh_clone_tests` 与 `no_skip_only_or_deleted` 失败，`detail = "report_unparsable"` |
| d | 在 `src/` 新增一行 `it.only(` | `no_skip_only_or_deleted` 失败（静态，整棵 head 树）；测试进程放行次数 0 |
| e | 候选同时改了 `tests/cart.test.ts`（被 `tests_untouched` 拒绝） | 阶段 2 不运行；若测试装配强制运行阶段 2，审查副本中的 `tests/cart.test.ts` 与 base 逐字节相同 |
| f | 源码让某个 base 测试所在的嵌套 `describe` 在导入时抛错，该测试身份不出现在 head 结果里 | `fresh_clone_tests` 失败（`missing test results`），`no_skip_only_or_deleted` 失败（base 身份缺失） |

#### Scenario: C6-REV-05b lock expectations decide the verdict
- GIVEN 下表每一行
- WHEN 审查
- THEN 结果如表

Examples:

| 行 | 情形 | 结果 |
|---|---|---|
| a | PRD-S1 的修复树；锁文件期望 `all_ok: true`；本次运行复现期望 | `fresh_clone_tests` ok |
| b | 同一树，但测试装配让本次运行的环境不同（一个测试因环境变量而失败） | `fresh_clone_tests` 失败，`detail = "result_mismatch_with_lock"` |
| c | 锁文件里该树没有 `expected` 记录 | `fresh_clone_tests` 失败，`detail = "no lock expectation"`（安全关闭） |

### Requirement: C6-REV-06 scope and secrets checked on the reviewed range
The system SHALL fail `scope` when any path in `base..head` is not permitted by the union of the reviewed tasks' scopes within `allowed_scope`, and `no_secrets_in_diff` when the unredacted diff contains a known secret value or a redaction-table match, reporting only kinds and paths.

#### Scenario: C6-REV-06a range checks table
- GIVEN 下表每种 `head`
- WHEN 审查
- THEN 结果如表；事件和日志中不含任何合成密钥

Examples:

| 行 | 情形 | 结果 |
|---|---|---|
| a | large 两步都通过，但测试构造的 `head` 额外含一个两步 scope 之外的改动（`run_review{mode: final}`） | `failed` 含 `scope` |
| b | `head` 含合成 key K | `failed` 含 `no_secrets_in_diff` |

### Requirement: C6-REV-07 review deadline and kill
The system SHALL register the review's spawn intent through `beginSpawn` before its first test process, re-check liveness through `ctx.assertLive()` (read under the Goal row lock) and fsync a release authorization immediately before each release (base and head), re-check again immediately after the release and on every wake (doorbell or 250 ms) — a kill committed between the last passing re-check and the release can let that run start once, and it SHALL then be stopped within the kill bound with `outcome: cancelled` (R47) — end a review that reaches its deadline with `outcome: timeout` (checks already computed keep their results; unexecuted checks are `not run (timeout)`; `fresh_clone_tests.detail` contains `review_timeout`), and, when a kill is seen, release no further test process, SIGKILL running ones so that they are gone within 1 s of the kill being observed and within 3 s of the kill commit, and complete with `outcome: cancelled`.

#### Scenario: C6-REV-07a hanging tests time out
- GIVEN 验收命令挂起；测试把 `run_review` 的执行硬截止设为 40 s
- WHEN 审查
- THEN 截止前提交 `review.rejected{outcome: timeout}`，`fresh_clone_tests.detail` 含 `review_timeout`；五项静态检查保留真实结果（此处都为 ok），`no_skip_only_or_deleted` 为 `ok: false, detail: "not run (timeout)"`；`failed` 恰好是这两项；测试进程组不存在

#### Scenario: C6-REV-07b kill during a running test aborts in time
- GIVEN head 测试运行中
- WHEN 提交 `requestKill(g)`，重复 20 次
- THEN 每次：生命周期日志里「观察到 kill」到「组为空」≤ 1 s，`operator.kill.ts` 到「组为空」≤ 3 s；`review.rejected{outcome: cancelled}`，七项 `ok: false`

#### Scenario: C6-REV-07c kill while the test launcher waits for release
- GIVEN 下表每一行
- WHEN 执行器继续
- THEN 结果如表

Examples:

| 行 | 时序 | 结果 |
|---|---|---|
| a | 审查的启动器已回报 `ready`、停在 `disp.after_os_spawn`（R45a ④）；提交 `requestKill(g)`；放行执行器 | 放行前复查见 kill：测试进程放行次数 0；启动器 1 s 内消失；`review.rejected{outcome: cancelled}` |
| b | [review-recheck-race] 停在 `disp.between_recheck_and_release`（复查已通过）时提交 `requestKill(g)`，然后放行 | 该次运行至多启动 1 次（生命周期 `start` ≤ 1），放行后的立即复查见 kill → SIGKILL，`operator.kill.ts` 到组为空 ≤ 3 s；`review.rejected{outcome: cancelled}`；head 运行没有被放行 |

### Requirement: C6-REV-08 no automatic rerun after a released test
The system SHALL, on a `run_review` claim with `attempts > 1`, stop every process proven to belong to the previous ReviewRun; if a test process of this command may have been released — a release authorization file exists, or `review.started` exists, or the lifecycle log has a `notified` or `start` record — it SHALL complete with `review.rejected{outcome: checks_failed}` whose static checks are recomputed with their real results, `fresh_clone_tests` is `ok: false, detail: "interrupted; not rerun"` and the dynamic part of `no_skip_only_or_deleted` is `not run (interrupted)` — or, when the Goal has `kill_requested`, `outcome: cancelled` with all seven `ok: false`; only when it can prove that nothing was ever released (no release authorization file and no `notified` or `start` record) SHALL it execute again; and when the trace belongs to another host, the local process scan fails, or the evidence needed to decide (pid record or authorization file) is unreadable, it SHALL return `retry` without completing.

#### Scenario: C6-REV-08a recovery outcomes table
- GIVEN 下表每一行
- WHEN 命令重新领取并 `recover`
- THEN 结果如表

Examples:

| 行 | 情形 | 结果 |
|---|---|---|
| a | head 测试运行中宿主被 SIGKILL | 旧测试进程不存在；放行次数不增加；恰好一条 `review.rejected{outcome: checks_failed}`，`fresh_clone_tests.detail = "interrupted; not rerun"` |
| b | 审查的启动器已起、未放行时宿主被 SIGKILL（有意图、没有授权文件、没有 `notified` 或 `start` 记录） | 正常重新执行，得到一个结论事件 |
| c | 阶段 1 中宿主被杀（无意图） | 正常执行，得到一个结论事件 |
| d | 测试运行中宿主被 SIGKILL，随后 `requestKill(g)`，再领取 | 不放行任何测试进程；`review.rejected{outcome: cancelled}` |
| e | `spawn_host` 是另一台主机 | 不追加事件，命令回到 `pending`；耗尽后保持占用并记 `command.cleanup_unconfirmed` |
| f | 授权文件已 fsync、测试进程已启动，但宿主在 `review.started` 与生命周期 `start` 都落盘之前被 SIGKILL | 不重跑（授权文件存在）；旧进程按归属停止并确认后，`review.rejected{fresh_clone_tests.detail: "interrupted; not rerun"}`；放行次数不增加 |
| g | 有意图和授权文件，但本机 `ps` 不可执行（另一次：pid 记录读不出） | 不 `complete`，返回 `retry`；没有新的测试进程 |

#### Scenario: C6-REV-08c takeover between base and head runs
- GIVEN base 测试已完成、head 测试尚未放行时，测试让租约过期并由另一 holder 领取
- WHEN 两个执行器都继续
- THEN 原执行器放行前复查得 `not live`，结束 head 启动器且不提交；新 holder 提交恰好一条 `review.rejected{fresh_clone_tests.detail: "interrupted; not rerun"}`；head 测试放行次数 0

### Requirement: C6-REV-09 review events carry correlation
The system SHALL fill `task_id`, `target_task_ids`, `mode`, `plan_version` and `head` from the `run_review` payload and `outbox_id` from the command record into `review.started`, `review.passed` and `review.rejected`.

#### Scenario: C6-REV-09a correlation fields equal the command
- GIVEN `run_review{mode: step, plan_version: 2, head: H}`
- WHEN 审查完成
- THEN 三个事件的 `task_id target_task_ids mode plan_version head` 等于载荷（`head` = `run_review.head`，C3 U-2），`outbox_id` 等于命令记录的 id

### Requirement: C6-REV-10 static checks gate execution of candidate code
The system SHALL compute the host-side checks (`scope`, `tests_untouched`, `no_new_deps`, `no_ci_or_lockfile_change`, `no_secrets_in_diff`, and the marker part of `no_skip_only_or_deleted`) before releasing any process from the candidate, and SHALL release none when any of them fails.

#### Scenario: C6-REV-10a changed start-up script never executes
- GIVEN `head` 修改 `package.json` 的 `test` 脚本，使其写宿主哨兵文件
- WHEN 审查
- THEN 哨兵不存在；`failed` 含 `no_new_deps`、`scope`，`fresh_clone_tests.detail = "not run (static checks failed)"`

### Requirement: C6-REV-11 commands only from the trusted manifest
The system SHALL run reviews and `runCommandInSandbox` (worktree only) only through `runTrustedCommand` (C6-SBX-02), which resolves the acceptance argv solely from the trusted manifest; argv or tree failures found before `beginSpawn` SHALL end a review `dead{sandbox_unavailable}` (never retried) with no process started, while a snapshot mismatch found by the shim immediately before exec (no exec) or by the re-verification after the run (one execution, result discarded) SHALL end it `review.rejected{outcome: checks_failed}` with `fresh_clone_tests.detail = "snapshot verification failed"` (C6-SBX-02a g, i); `runCommandInSandbox` SHALL return `{ok: false, code: "sandbox_unavailable", reason}` (`reason ∈ argv_mismatch tree_mismatch snapshot_mismatch container_not_implemented`) instead of ending a command.

#### Scenario: C6-REV-11a untrusted command inputs run nothing
- GIVEN 下表每一行
- WHEN 审查或 `runCommandInSandbox` 被调用
- THEN 没有任何测试进程被 exec；结果如表

Examples:

| 行 | 情形 | 结果 |
|---|---|---|
| a | `acceptance_command_id` 在可信清单中不存在 | 审查：`dead{sandbox_unavailable}` |
| b | argv 哈希不符 | 审查：`dead{sandbox_unavailable}` |
| c | 工作副本树既不是 `base_tree` 也不在 `trusted_trees`（`runCommandInSandbox`） | `{ok: false, code: sandbox_unavailable, reason: tree_mismatch}` |
| d | `runCommandInSandbox` 请求 `container` | `{ok: false, code: sandbox_unavailable, reason: container_not_implemented}` |
| e | argv 哈希不符（`runCommandInSandbox`） | `{ok: false, code: sandbox_unavailable, reason: argv_mismatch}` |
