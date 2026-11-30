# C2 specs: artifacts, kill requests, operator audit

### Requirement: C2-ART-01 content-addressed blobs and per-goal references
The system SHALL store an artifact's redacted bytes once under `<CIMEDIC_DATA_DIR>/blobs/<first two hex>/<sha256>` (temporary file, fsync, rename), with `putBlob(bytes)` writing only the blob and `putArtifact(goal_id, kind, bytes)` writing the blob and then, in one transaction, the artifact row and the Goal's reference; both return the sha256 of the redacted bytes.

#### Scenario: C2-ART-01a storing artifacts
- GIVEN 下表的内容
- WHEN 写入并读回
- THEN 结果如表

Examples:

| 行 | 内容 | 结果 |
|---|---|---|
| once | 同一 Goal 用 `putArtifact` 放两次相同内容 | sha256 相同；一个文件；第二次 `duplicate: true` |
| kind | 用 kind `worker_output` 放一段 Worker 输出 | 成功；kind 为 `ci_log`、`diff`、`argv`、`context`、`trace`、`worker_output` 之外的值 → `InvalidEvent` |
| redacted | 内容含合成 token | 文件不含原文；sha256 是脱敏后内容的哈希 |
| oversize | 脱敏后 10 MiB + 1 字节 | `InvalidEvent`；无文件、无行 |
| two-goals | A、B 各用 `putArtifact` 放相同内容，再分别 `getArtifact(A, sha)`、`getArtifact(B, sha)` | 一个文件、两行引用；两次读回的字节都等于脱敏后的内容 |
| blob-only | `putBlob` 后，不建任何引用，调 `getArtifact(A, sha)` | 返回 `null`（没有引用） |

### Requirement: C2-ART-02 reads are scoped, verified and do not follow links
The system SHALL make `getArtifact(goal_id, sha256)` return the bytes only when that Goal references the artifact and its regular file (reached without following symbolic links) verifies against the hash; return `null` when the Goal has no reference or the blob is missing; throw `ArtifactCorrupt` when the hash does not match or the path is not a regular file; throw `InvalidEvent` for a `sha256` not matching `^[0-9a-f]{64}$` before touching the filesystem; throw `StoreUnavailable` on storage failure (C5 U-14); and `start()` SHALL refuse a `blobs/` directory not owned by the current user or with permissions wider than 0700.

#### Scenario: C2-ART-02a read outcomes
- GIVEN 下表的情形
- WHEN `getArtifact` 或 `start()`
- THEN 结果如表

Examples:

| 行 | 情形 | 结果 |
|---|---|---|
| other-goal | A 放的 artifact，B 没有引用；`getArtifact(B, sha)` | `null`；`getArtifact(A, sha)` 返回内容 |
| missing | A 引用的 blob 文件被删除 | `null` |
| malformed | sha 为 `../../etc/passwd`、大写十六进制、63 位 | `InvalidEvent`，未读任何文件 |
| corrupted | blob 文件被改一个字节 | 抛 `ArtifactCorrupt` |
| symlink | blob 文件被替换成指向数据目录外的符号链接 | 抛 `ArtifactCorrupt`，未读取链接目标 |
| db-down | 数据库已停止 | 抛 `StoreUnavailable` |
| other-tenant | 绑定租户 `t2` 的存储实例读租户 `default` 中 A 引用的 artifact | `null` |
| dir-perms | `blobs/` 权限为 0777 时 `start()` | 启动失败 78，`blobs directory permissions too wide` |

### Requirement: C2-ART-03 repair, interrupted writes, cleanup and sharing
The system SHALL rewrite the file when content whose row exists is put again and its file is missing or corrupt; leave no referenced artifact after an interrupted write and recover on retry; clean temporary files only when they belong to a dead process of the same host or are older than 24 hours; and serve an artifact written by one store instance to another instance sharing the database and `CIMEDIC_DATA_DIR`.

#### Scenario: C2-ART-03a repair and recovery
- GIVEN 下表的情形
- WHEN 执行
- THEN 结果如表

Examples:

| 行 | 情形 | 结果 |
|---|---|---|
| missing | 删除已登记 artifact 的文件，再 `putArtifact` 同样内容并读 | put `duplicate: true`；读到原内容 |
| corrupt | 改写文件一个字节，再放同样内容并读 | 读到原内容 |
| before-rename | 钩子 `beforeArtifactRename` 抛错 | 无文件、无行、无引用；读为 `null` |
| after-rename | 钩子 `afterArtifactRename` 让插行失败；读；再放；再读 | 第一次读 `null`（无引用，blob 为未引用 blob）；第二次读到内容 |
| other-host | 实例 A（host `ha`）写临时文件后暂停；实例 B（host `hb`）此时 `start()` 清理；放行 A | A 的临时文件未删、put 成功；属于 `hb` 且 pid 已死的临时文件被删 |
| shared | 同一宿主上的两个进程连同一数据库与数据目录；A 放、B 以同一 Goal 读 | B 读到相同内容 |
| gc-vs-create | 一个 `putBlob` 写入的 blob 租约已过期、尚无引用；屏障让回收与引用它的 `createGoal` 交错，两种先后各一次 | 回收先：blob 被删，`createGoal` 抛 `InvalidEvent{artifact_missing}`，无 Goal；再 `putBlob` 一次后 `createGoal` 成功。提交先：回收在 per-sha 锁上等待，之后看到已有行而不删除，`getArtifact` 返回内容 |

### Requirement: C2-KILL-01 kill request on one goal
The system SHALL execute `requestKill(goal_id, actor, kill_id, {request_id, audit})` in two durable steps: **K1** commits `kill_requests{kill_id, scope: goal, target, actor, state: registered}` in a transaction that takes no Goal row lock (the same `kill_id` with another target or actor raises `IdempotencyConflict`); **K2**, in one transaction under the Goal row lock and without requiring the lease (if the lock is not obtained within 500 ms the kill path takes over with `takeOverForKill`, which K1 already authorizes, C2-LEASE-03), sets `kill_requested` (on a terminal Goal only this flag changes), appends `operator.kill{scope: "goal", request_id, kill_id}` with idem_key `kill:<kill_id>`, enqueues `stop_worker:<task_id>:kill{reason: kill, grace_ms: 2000}` with its `outbox.enqueued` for every worker task whose `start_worker` was enqueued and which has no `worker.exited`, inserts exactly one audit row, marks the request `completed` and signals `commands_ready`. A repeat with the same parameters SHALL be a no-op only when the request is `completed`; otherwise it, like `resumeKill(kill_id)`, SHALL perform K2 (R4, R28, R37, R38).

#### Scenario: C2-KILL-01a single-goal kill outcomes
- GIVEN 下表的情形
- WHEN `requestKill`
- THEN 结果如表

Examples:

| 行 | 情形 | 结果 |
|---|---|---|
| running | B 持有 g 的租约；Task t1 运行中（有 `worker.started`），Task t2 已领取未 spawn，Task t3 pending | `kill_requested`；一条 `operator.kill`；`stop_worker:t1:kill`、`:t2:kill`、`:t3:kill` 三条命令及其 `outbox.enqueued`；一行审计；B 的租约不变 |
| repeat | 同 `kill_id`、同目标、同 actor 再调 | 无新事件、无新命令、无新审计行 |
| other-target | 同 `kill_id`，目标换成另一个 Goal | `IdempotencyConflict` |
| other-actor | 同 `kill_id`、同目标，actor 换成 `operator:admin` | `IdempotencyConflict` |
| terminal-idle | Goal 已 `finished`，没有未结束的 Worker Task | 追加 `operator.kill`；`kill_requested = true`；`state`、`outcome` 不变；不入队 |
| terminal-live | Goal 已因超时 `stopped(worker_timeout)`，Task t1 有 `worker.started` 无 `worker.exited` | 追加 `operator.kill`；`kill_requested = true`；入队 `stop_worker:t1:kill`；`state`、`stop_reason` 不变 |
| with-normal-stop | t1 已有 pending 的 `stop_worker:t1{timeout}` | 两条停止命令并存 |

### Requirement: C2-KILL-02 global kill fixes its members under the admission locks, takes effect when flagged, and is resumable from every step
The system SHALL execute `requestKill("*", actor, kill_id, {request_id, audit})` in four durable steps, each resumable by `resumeKill(kill_id)` and by a repeat of the same request: **G1** commits `kill_requests{kill_id, scope: global, actor, state: registered}` taking no lock; **G2**, under the `admission:<tenant>` advisory locks taken in ascending `tenant_id` (the lock `createGoal` takes) and without any Goal row lock, selects the member set — every non-terminal Goal plus every terminal Goal that still has an unfinished worker task — and commits it with exactly one audit row (`state: members_fixed`), so that a Goal whose creation committed before G2 is a member and one that waited on the admission lock is not (R37); **G3** locks the member Goal rows `FOR UPDATE` in ascending `goal_id` (a row not obtained within 500 ms is taken over with `takeOverForKill`, which committed membership authorizes, C2-LEASE-03) and sets `kill_requested = true` on **every** member in one commit (`state: effective`; the kill is effective from this commit); **G4** processes each member in its own Goal transaction as K2 of C2-KILL-01 without further audit rows (each commit observable through the test hook `afterKillMemberCommit(goal_id)`), then marks the request `completed`. `listIncompleteKills()` SHALL return every request not `completed`, with its state; `resumeKill` SHALL be idempotent and safe under concurrency; an unregistered `kill_id` cannot be resumed.

#### Scenario: C2-KILL-02a global kill reaches every member with one audit row
- GIVEN 下表的情形
- WHEN `requestKill("*", "operator:admin", kill-g1…)`
- THEN 结果如表

Examples:

| 行 | 情形 | 结果 |
|---|---|---|
| members | 3 个进行中的 Goal、1 个已 `finished` 且无未结束 Worker 的 Goal、1 个已 `stopped` 但 Task 仍有 `worker.started` 无 `worker.exited` 的 Goal | 返回 4 个 goal_id；4 个成员各一条 `operator.kill{scope: global}`；终态成员入队 `stop_worker:<t>:kill`；`operator_audit` 恰好一行；请求已完成；无崩溃时每个成员在登记提交后 1 s 内处理完（用 `afterKillMemberCommit` 取每个成员的提交时刻） |
| all-members | 同上 | 4 个成员**全部** `kill_requested = true`，包括终态成员；终态成员的 `state`、`outcome`、`stop_reason` 不变；无未结束 Worker 的已结束 Goal 不是成员、无新事件 |
| create-first | 钩子让 `createGoal(B)` 提交后，G2 才开始 | B 是成员；G3 之后 B `kill_requested = true`；B 的 `beginSpawn` 为 `kill_requested` |
| register-first | G2 已取得准入锁时，`createGoal(B)` 发起（在准入锁上等待）；G2 提交后 B 才提交 | B 不是成员；B `kill_requested = false`；B 的 Worker 命令 `beginSpawn` 成功 |
| member-takeover | B 在 G1 提交之后、G2 之前创建（因此是成员），B 的推进随后持有 B 的 Goal 行并停住 | G3 在 B 的行上等 500 ms 后按成员资格接管、终止 B 的推进；1 s 内 B `kill_requested = true`，G4 完成 |

#### Scenario: C2-KILL-02b members are killed from registration on
- GIVEN 钩子让全局 kill 在 G3 提交后、处理任何成员前中断
- WHEN 对一个进行中的成员分别入队 `start_worker`、对其已领取的 Worker 命令和 Review 命令调用 `beginSpawn`、领取其命令、调用 `assertCommandLive`
- THEN 该成员 `kill_requested = true`；入队 `KillRequested`；两次 `beginSpawn` 都为 `kill_requested`；领取结果 `goal_kill_requested: true`；`assertCommandLive.kill_requested: true`

#### Scenario: C2-KILL-02c resume without a client retry completes the set
- GIVEN 钩子在下表所示的提交之后让 kill 中断（模拟调用方崩溃）；关闭存储再 `start()`；客户端不重发
- WHEN `listIncompleteKills()`，再由两个调用方并发对返回的 `kill_id` 调 `resumeKill`
- THEN 结果如表；所有行都满足：再次 `resumeKill` 无操作，审计行数不增加；对未登记的 `kill_id` 调 `resumeKill` 抛 `GoalNotFound`

Examples:

| 行 | 中断位置 | 结果 |
|---|---|---|
| after-g4-partial | 全局 kill 的 G3 之后、G4 处理任何成员之前；之后新建一个 Goal | 返回该 kill（`state: effective`）与全部未处理成员；续做后每个成员恰好一条 `operator.kill`，请求完成，审计一行；新建的 Goal 不受影响 |
| after-g1 | 全局 kill 的 G1 之后（还没有成员集）；之后新建 Goal C | 返回该 kill（`state: registered`）；续做从 G2 开始：成员集按续做时的准入锁确定（C 是成员）；随后 G3、G4 完成，审计一行 |
| after-k1-terminal-live | 单 Goal kill 的 K1 之后；目标 g 已 `stopped(worker_timeout)`，Task t1 有 `worker.started` 无 `worker.exited` | `listIncompleteKills` 返回它（`state: registered`），`listKillPending()` 返回 g；续做（或同参数重发 `requestKill`）执行 K2：`operator.kill` 一条、`stop_worker:t1:kill` 已入队、`kill_requested = true`，终态字段不变，请求完成 |

#### Scenario: C2-KILL-02d member finishing before processing is only recorded
- GIVEN 登记后、处理前，进行中的成员 g2 的推进单元写入 `goal.finished`（`kill_requested` 已为 true 不阻止它结束），且 g2 没有未结束的 Worker
- WHEN `resumeKill`
- THEN g2 只多一条 `operator.kill`，`state`、`outcome` 不变，没有入队命令

### Requirement: C2-AUD-01 operator audit is append-only
The system SHALL insert one `operator_audit` row per audited action with validated structural metadata timestamped by the database clock, and the application role SHALL have no UPDATE, DELETE or TRUNCATE on that table.

#### Scenario: C2-AUD-01a audit rows recorded and immutable
- GIVEN 下表的操作
- WHEN 执行
- THEN 结果如表

Examples:

| 行 | 操作 | 结果 |
|---|---|---|
| record | `recordOperatorAction({role: admin, action: kill_global, target: "*", request_id, kill_id})` | 一行，字段一致，`ts` 来自数据库时钟 |
| update | app 角色 `UPDATE operator_audit SET action='x'` | `42501` |
| delete | app 角色 `DELETE FROM operator_audit` | `42501` |
| truncate | app 角色 `TRUNCATE operator_audit` | `42501` |
