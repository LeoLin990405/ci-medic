# C6 specs: workspaces and the integration repository

### Requirement: C6-INT-01 workers never see a git directory
The system SHALL give each Worker a workspace `tree/` that is a plain export of `task.created.base.commit` without any entry named exactly `.git`, keep host metadata in a sibling `.cimedic/` directory, keep all git state in a host-private integration repository per Goal, and run host git commands with system and global configuration and hooks disabled.

#### Scenario: C6-INT-01a workspace has no git metadata
- GIVEN 可信 fixture 的 `start_worker`（fixture 根目录含 `.gitignore`）
- WHEN mock Worker 启动时列出工作区根目录条目并输出
- THEN 条目中没有名称恰好为 `.git` 的项（`.gitignore` 允许存在）；fixture 工作副本的 `git status --porcelain` 在运行前后相同

#### Scenario: C6-INT-01b planted git metadata is rejected and never executed
- GIVEN mock 在工作区创建 `.git/hooks/post-commit`（写哨兵）和 `.git/config`（`core.fsmonitor` 为写哨兵的命令）
- WHEN 宿主快照并判定
- THEN `scope_ok: false`，`out_of_scope` 含这两个路径；哨兵不存在；集成仓库对象数不变

### Requirement: C6-INT-02 result commit equals the accepted snapshot
The system SHALL, only after the snapshot is accepted, write the snapshot's files as git objects, build the tree directly from the snapshot (not through the index or ignore rules), commit it with parent `task.created.base.commit` and fixed author and committer as `result_commit`, verify that the commit's tree listing equals the snapshot listing, and store `git diff --binary --find-renames base result_commit` as the diff artifact.

#### Scenario: C6-INT-02a result commit content equals the snapshot including ignored names
- GIVEN fixture 的 `.gitignore` 含 `*.log`；mock `patch` 修改 `src/cart.ts` 并新建 `src/trace.log`
- WHEN 运行结束
- THEN `<result_commit>^` 等于 base；`git ls-tree -r result_commit` 与快照清单一致（含 `src/trace.log`）；diff artifact 与 `git diff base result_commit` 一致（脱敏后）

#### Scenario: C6-INT-02b later step builds on the integration head
- GIVEN large 计划第 1 步通过（`result_commit = C1`），第 2 步 `task.created.base = {kind: integration, commit: C1}`
- WHEN 第 2 步 mock 修改另一个文件
- THEN 第 2 步 `result_commit` 的父提交为 C1；工作区导出自 C1

### Requirement: C6-INT-03 workspace cleanup through the scope
The system SHALL release a TaskRun's launcher and handles through the `dispose` returned by the sandbox and runner factories, called by the Goal scope after the result is committed; `dispose` SHALL delete the workspace only when the Goal ended other than by `kill_switch` and no process of the TaskRun is unconfirmed, and otherwise keep it (C7-KILL-03 `retained`); `.cimedic/` hints SHALL be kept until a recovery has confirmed the TaskRun's processes gone.

#### Scenario: C6-INT-03a dispose removes or retains the workspace by how the goal ended
- GIVEN 下表每一行，Goal 作用域关闭
- WHEN 检查 `<data>/workspaces/<task_id>/` 与生命周期日志
- THEN 结果如表；每行该 TaskRun 都没有存活进程，`dispose` 被调用恰好一次（作用域的 fake 计数）

Examples:

| 行 | Goal 怎样结束 | 工作区 |
|---|---|---|
| a | C6-TR-01a 之后 `finished(fixed)` | 不存在 |
| b | 运行中 kill → `stopped(kill_switch)` | 仍存在（`retained`），`.cimedic/` 完整 |

#### Scenario: C6-INT-03b hints kept after a crash and cleaned after recovery
- GIVEN 执行器在 `disp.after_spawn` 处崩溃
- WHEN 检查工作区，然后让另一 Dispatcher 完成 `recover`、Goal 作用域关闭
- THEN 崩溃后 `.cimedic/<outbox_id>/worker.pid` 与 `lifecycle.jsonl` 仍在；`recover` 完成且作用域关闭后整个 `<data>/workspaces/<task_id>/` 不存在
