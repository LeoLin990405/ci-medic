# C7 specs: HTTP control plane（C7a）

**C7a 测试装配**（不依赖 C6）：真实 HTTP 服务（`127.0.0.1` 随机端口）+ C2 存储（`EventStoreFactory` 的 `postgres`；`fake` 只用于注入故障）+ fake Telemetry；需要推进 Goal 时用 C4 的 Scheduler、Dispatcher 与 **C4 的 fake 执行器**（`tests/chaos/fake-executors`，起真实子进程组）以及 C5 的 scripted 运行时。「计数存储」= 对每次读、写、事务计数的存储包装。合成 token：`TV`（viewer）、`TO`（operator）、`TA`（admin）。错误体按 C1-CON-12 断言；`/readyz` 的 503 用其专用 schema。带 `Examples:` 的场景每一行是一个测试用例，测试名 `Scenario: <场景名> [<行>]`。

### Requirement: C7-API-01 request id on every response
The system SHALL generate a new `request_id` (`r_` + ULID) for every HTTP request, ignore any client-supplied request id, return it in the `X-Request-Id` header of every response and in every error body (the `/readyz` 503 body has its own schema and carries no `request_id`), and attach it to every log line and every Telemetry span produced while handling that request.

#### Scenario: C7-API-01a request id returned, logged and traced
- GIVEN 两个带 `X-Request-Id: evil` 头的请求：`GET /v1/goals/<已存在的 id>`、`GET /v1/goals/<不存在的 id>`（都用 `TV`），以及一个 `GET /readyz`（数据库不可用，返回 503）
- WHEN 服务处理这三个请求
- THEN 三个响应的 `X-Request-Id` 都匹配 `^r_[0-9A-HJKMNP-TV-Z]{26}$`、两两不同、都不等于 `evil`；404 错误体的 `request_id` 等于其响应头；`/readyz` 的 503 体通过其专用 schema；每个请求期间的日志行和 span 的 `request_id` 都等于该请求的 id

### Requirement: C7-API-02 bearer token authentication and host check
The system SHALL reject, before authentication and without any store call, a request whose `Host` is not `127.0.0.1:<port>`, `localhost:<port>` or `[::1]:<port>` (unless `CIMEDIC_ALLOW_NON_LOOPBACK=true`) with 403 `forbidden`, including `/healthz` and `/readyz`; and SHALL authenticate by hashing the `Authorization: Bearer <token>` value with sha256 and comparing it in constant time against the sha256 of all three role tokens (always performing all three comparisons), rejecting missing, non-Bearer, empty, whitespace or unknown credentials, and tokens in query parameters or cookies, with 401 `unauthenticated`.

#### Scenario: C7-API-02a tokens map to roles with three comparisons
- GIVEN 测试装配注入一个计数的比较函数
- WHEN 按下表请求 `GET /v1/goals/<已存在的 id>`
- THEN 结果如表；每个请求都恰好调用 3 次比较函数

Examples:

| 行 | 凭证 | 结果 |
|---|---|---|
| viewer | `Bearer TV` | 200，日志 `detail.role: viewer` |
| operator | `Bearer TO` | 200，`operator` |
| admin | `Bearer TA` | 200，`admin` |
| unknown | 32 字符未知 token | 401 |

#### Scenario: C7-API-02b bad credentials and foreign hosts rejected
- GIVEN 计数存储
- WHEN 按下表请求
- THEN 结果如表；错误体和日志都不含提交的 token 值；计数存储的调用数为 0

Examples:

| 行 | 请求 | 结果 |
|---|---|---|
| missing | 无 `Authorization` | 401 |
| basic | `Authorization: Basic …` | 401 |
| empty | `Bearer `、`Bearer   ` | 401 |
| query | 无头，`?token=TA` | 401 |
| cookie | 无头，`Cookie: token=TA` | 401 |
| host | `Host: evil.example:<port>`，带 `TA` | 403 |
| host-health | `Host: evil.example:<port>` 的 `GET /healthz`、`GET /readyz` | 都是 403 |

### Requirement: C7-API-03 role matrix enforced before any business data access
The system SHALL enforce every operation's `x-min-role` read from `contracts/openapi/v1.yaml` at startup (anonymous < `viewer` < `operator` < `admin`), returning 401 when no valid token is given to an operation that needs one and 403 `forbidden` when the role is insufficient, and SHALL perform no read, write or transaction on business data (goals, events, tasks, outbox, artifacts) before the role check passes; the only store call after a denial is the single audit insert of C7-AUD-02.

#### Scenario: C7-API-03a role matrix matches the contract for every operation
- GIVEN 契约中每个操作的 `x-min-role`
- WHEN 对每个操作按（无 token、`TV`、`TO`、`TA`）各请求一次（写操作带 `Idempotency-Key`）
- THEN `none` 的操作都不返回 401/403；其余：无 token → 401；角色低于要求 → 403；等于或高于 → 既不是 401 也不是 403。特别地：`TV` 对 `POST /v1/goals`、两个 kill 操作都是 403；`TO` 对 `POST /v1/kill` 是 403、`TA` 是 202

#### Scenario: C7-API-03b denied requests touch no business data
- GIVEN 计数存储
- WHEN 发出 C7-API-03a 中所有返回 401 或 403 的请求
- THEN 业务数据的读、写、事务计数都是 0；每个 403 恰好一次 `recordOperatorAction` 调用，401 为 0 次

### Requirement: C7-API-04 goal submission
The system SHALL, on `POST /v1/goals` with a valid `Idempotency-Key`, run the C1 write pipeline on the raw body, compute `request_hash` with C1 `requestHash`, merge the budget (C3-BUD-01), resolve `origin`, `manifest_sha256` and `argv_sha256` with C1 `resolveTrustedTarget` (never from the client), derive `sandbox_kind` with C1's pure `requiredSandbox(target, flags)` (C6 U-r4-4), write each `ci_log` (and the optional `worker_output`, R-C7r4-07) through `ArtifactStore.put` as an unreferenced, leased blob, and call `createGoal({draft, artifacts: [{kind, sha256}], audit})` (R27; `cmd.actor` from the authenticated role, C3 V-5), which inserts the Goal, `goal.received` and the artifact rows in one transaction (`source: "api"`, `external_ref: <key>`, `limits_snapshot`, `flags_snapshot`, `worker_kind`), returning 201 with the Goal view; when `createGoal` reports `InvalidEvent{artifact_missing}` (the blob was reclaimed before the reference was committed, R43) it SHALL `put` the same bytes once more and retry `createGoal` once, answering 503 `not_ready` if it fails again; `InvalidEvent{evidence_mismatch}` SHALL map to 400 `bad_input` and `StoreUnavailable{unreferenced_full}` to 503 (C2 V4); a request body SHALL never carry `limits_override` (400) — in `NODE_ENV=test` the server reads the scenario's `limits_override` from the trusted manifest and applies it to `limits_snapshot` (C8 U4-29); `worker_output` SHALL be rejected unless `worker_kind = mock`.

#### Scenario: C7-API-04a trusted fixture goal created with redacted evidence
- GIVEN 合法请求体：目标为可信 fixture `shop` 场景 `off-by-one`；`objective` 含 `TA` 的值；1 条 `ci_log` 含合成 Anthropic key；key `k-00000001`；`TO`；开关全关
- WHEN `POST /v1/goals`
- THEN 201，`state: classify`；第 1 个事件 `goal.received`：`source: api`、`external_ref: k-00000001`、`target.origin: fixture`、`manifest_sha256` 与 `acceptance.argv_sha256` 等于服务端从清单算出的值、`sandbox_kind: worktree`、`flags_snapshot` 含全部开关、`evidence` 含一个 `artifact:` 指针、`objective` 含 `[REDACTED:known_secret]` 而不含 `TA` 的值；`getArtifact(g, sha)` 的内容含 `[REDACTED:anthropic_key]` 而不含原值

#### Scenario: C7-API-04b invalid submissions rejected without residue
- GIVEN 记录提交前的 Goal 数、`artifacts` 行数和未被引用的 blob 字节数
- WHEN 按下表提交
- THEN 结果如表；`message` 不含提交的值；标「拒绝」的行三项计数都不增加（在 `put` 之前就失败）

Examples:

| 行 | 请求 | 结果 |
|---|---|---|
| no-key | 不带 `Idempotency-Key` | 拒绝，400 |
| short-key | `Idempotency-Key: abcdefg`（7 字符）；另一次含空格 | 拒绝，400 |
| min-key | `abcdefgh`（8 字符），其余合法 | 对照行：201，Goal 数与 artifact 行数各 +1 |
| scope | `target.allowed_scope: []` | 拒绝，400 |
| budget | `budget.max_worker_runs: 100` | 拒绝，400 |
| commit | `base_commit` 39 位 | 拒绝，400 |
| oversize | 请求体 > 6 MiB | 拒绝，400 |
| client-origin | 请求体带 `target.origin: "fixture"` | 拒绝，400（客户端不能提供） |
| limits | 请求体带 `limits_override`（任何装配） | 拒绝，400（该值只从可信清单读取） |
| worker-output | `worker.real` 打开（`worker_kind` 不是 mock）时带 `worker_output` | 拒绝，400 |

### Requirement: C7-API-05 idempotent replay and conflicts
The system SHALL return 200 with the existing Goal when the same `Idempotency-Key` is replayed with the same `request_hash`, 409 `idempotency_conflict` when replayed with a different `request_hash`, check idempotency before capacity, and never create a second Goal for one key under concurrency.

#### Scenario: C7-API-05a replay, conflict and concurrency
- GIVEN 下表的前置状态
- WHEN 按下表提交
- THEN 结果如表

Examples:

| 行 | 前置 | 请求 | 结果 |
|---|---|---|---|
| replay | 已用 `k-00000002` 和体 B 创建 g | 同键同体 | 200，`id = g`；Goal 数、artifact 行数不变 |
| conflict | 同上 | 同键、`objective` 不同 | 409 `idempotency_conflict` |
| at-capacity | `CIMEDIC_MAX_ACTIVE_GOALS=1`，g 进行中 | 重放 g | 200（不是 429） |
| concurrent | 无 Goal（Postgres） | 10 个并发同键同体（体 B，含 1 MiB 日志）+ 1 个同键体 C | 结果恰为两种合法组合之一：B 先提交 → 1×201、9×200、1×409；C 先提交 → C 为 201、10×409。两种情况都只有 1 个 Goal、1 行 artifact；未被引用的 blob 字节数 ≤ 1 MiB 且在回收后为 0 |

### Requirement: C7-API-06 backpressure with bounded residue
The system SHALL return 429 `too_many_active_goals` with `Retry-After: 10` when the tenant already has `CIMEDIC_MAX_ACTIVE_GOALS` non-terminal Goals and the request is not a replay, checking capacity once before writing any blob (fast path) and again inside the Goal transaction (authoritative), leaving no artifact row; unreferenced blobs left by submissions rejected between the two checks SHALL total at most 64 MiB (503 `not_ready` beyond that) and be reclaimed after their lease expires (R-C7r4-01).

#### Scenario: C7-API-06a repeated rejected submissions do not grow storage
- GIVEN `CIMEDIC_MAX_ACTIVE_GOALS=1` 且已有一个进行中的 Goal；测试装配把 blob 租约设为 2 s、未引用上限设为 8 000 000 字节
- WHEN 按下表各用 20 个不同 key 提交 20 个各 1 000 000 字节的不同日志，然后等待 3 s 并触发一次回收
- THEN 结果如表；两行的 `artifacts` 行数都不变；回收后未引用 blob 字节数都是 0

Examples:

| 行 | 装配 | 结果 |
|---|---|---|
| fast-path | 正常 | 20 个都是 429（带 `Retry-After: 10`）；未引用 blob 字节数始终为 0 |
| race | 钩子让快速检查总是放行（模拟两次检查之间的竞态） | 前 8 个 429、后 12 个 503；任何时刻未引用字节数 ≤ 8 000 000 |

### Requirement: C7-API-07 evidence readable whenever the goal is visible
The system SHALL make every artifact referenced by `goal.received.evidence` readable by any host from the moment the Goal becomes visible: the blob is durably written and leased (C2, R-C7r4-01) before the Goal transaction commits, and reclamation never removes a blob that is leased or referenced.

#### Scenario: C7-API-07a second host reads the evidence immediately, even when reclamation races
- GIVEN 两个宿主进程共用同一数据库和数据目录；宿主 B 订阅门铃；测试装配把 blob 租约设为 2 s
- WHEN 按下表操作
- THEN 结果如表；每一行都只有一个 Goal

Examples:

| 行 | 操作 | 结果 |
|---|---|---|
| normal | 经宿主 A 提交一个带日志的 Goal | B 收到门铃后立即 `getArtifact` 成功、内容等于提交的脱敏日志 |
| crash-before-commit | 钩子让 A 在 `put` 之后、Goal 提交之前 SIGKILL；然后重放同一请求 | 重放前库里没有该 Goal；重放 201 后 B 能读到证据 |
| reuse-orphan | 先让一份同内容的孤立 blob 存在且租约已过期；钩子让 A 在 `put`（复用）之后、Goal 提交之前暂停，暂停期间 B 触发回收；然后放行 | 回收没有删除该 blob（A 的 `put` 已续租）；Goal 提交后 B 能读到证据 |
| lease-expiry | 测试装配把租约设为 1 s；钩子让 A 在 `put` 之后暂停 3 s（跨过租约到期），暂停期间 B 回收并删除了该 blob；然后放行 | A 的 `createGoal` 在事务内按 sha256 取锁、核对文件不存在 → `InvalidEvent{artifact_missing}`；GoalService 重新 `put` 一次并重试，201；B 能读到证据；只有 1 个 Goal |
| lease-expiry-twice | 同上，但钩子让重试的那次 `put` 之后也被回收 | 第二次仍 `artifact_missing` → 503 `not_ready`；没有 Goal、没有 artifact 行 |

### Requirement: C7-API-08 goal view and event pages
The system SHALL serve `GET /v1/goals/{id}` as the Goal view and `GET /v1/goals/{id}/events?after=&limit=` as `{events, next_after}` in ascending `goal_seq` after `after` (default 0), `limit` 1..500 (default 100), `next_after` = last returned `goal_seq` when the page is full, else `null`; malformed ids or parameters → 400, unknown ids → 404.

#### Scenario: C7-API-08a pages cover the stream exactly once
- GIVEN 下表的 Goal
- WHEN 按下表请求
- THEN 结果如表

Examples:

| 行 | 前置 | 请求 | 结果 |
|---|---|---|---|
| pages | 250 个事件 | `limit=100` 从 0 起按 `next_after` 翻页 | 100、100、50；`next_after` 100、200、`null`；拼接恰为 1..250 |
| full-last | 200 个事件 | 同上 | 第二页 100 个、`next_after: 200`；第三页 0 个、`null` |
| bad-params | — | `limit=0`、`limit=501`、`after=-1`、`after=abc` | 都是 400 |
| ids | — | 格式合法但不存在的 id；`g_x` | 404；400 |

### Requirement: C7-API-09 following a goal by polling with the drain rule
The system SHALL let a client follow a Goal by polling `GET /v1/goals/{id}/events?after=<last goal_seq>&limit=500` (continuing immediately while pages are full, otherwise every 1 s), and SHALL apply the drain rule of design D-5 — after a terminal event, stop once every Worker or review Task with an enqueued `start_worker` or `run_review` has its `worker.exited` or `review.*` result, or 5 s (database time) after the terminal event's `ts`, whichever is first — where the drain state is rebuilt from all events read since `after=0` whenever the client starts; `GET /v1/goals/{id}/stream` (SSE, B level, deferred to `c7c-sse`) SHALL answer 503 `not_ready` in v1.

#### Scenario: C7-API-09a following is complete and ends by the drain rule
- GIVEN 一个由 C4 Scheduler + Dispatcher（fake 执行器）+ scripted 运行时推进的 Goal
- WHEN 按下表运行 `npm run cli -- monitor <goal_id>`
- THEN 结果如表；每一行里 monitor 打印的事件序号拼起来恰为 1..`last_seq`，无重复、无缺口，退出码 0

Examples:

| 行 | 操作 | 结果 |
|---|---|---|
| live | 从提交起跟随到结束 | 在终态与排空后结束 |
| restart-after-terminal | 看到 `goal.stopped` 后杀掉 monitor；1 s 后才追加 `worker.exited`；重启 monitor | 重启后从 0 重读、打印到 `worker.exited`，随后立即结束（排空状态从历史重建） |
| late-exit | 不中断；`goal.stopped` 之后 1 s 追加 `worker.exited` | 打印 `worker.exited` 之后才结束 |
| stream-deferred | 同时请求 `GET /v1/goals/<id>/stream` | 503 `not_ready` |

### Requirement: C7-API-10 health and readiness
The system SHALL answer `GET /healthz` with 200 whenever the process is serving, and `GET /readyz` with 200 `{ready:true}` only when the checks `db`, `migrations`, `events_append_only`, `agent_runtime`, `flags_preconditions`, `sandbox`, `sandbox_topology` and `scheduler` (C1-CON-12) all pass, each limited to 2 s, otherwise 503 `{ready:false, failing:[…]}` listing only check names.

#### Scenario: C7-API-10a each failing check is reported alone
- GIVEN 下表各一种状态（其余检查都通过）
- WHEN 请求 `/readyz` 和 `/healthz`
- THEN `/readyz` 如表；所有行 `/healthz` 都是 200；503 响应不含连接串、路径或错误原文，并在 5 s 内返回

Examples:

| 行 | 状态 | `/readyz` |
|---|---|---|
| all-ok | 全部正常 | 200 `{ready: true}` |
| migrations | 迁移落后一版 | 503 `["migrations"]` |
| append-only | 以 owner 角色运行 | 503 `["events_append_only"]` |
| db | 数据库连接挂起 5 s | 503 `["db"]` |
| agent | provider 的 API key 缺失（测试装配绕过启动校验） | 503 `["agent_runtime"]` |
| flags | 某个开关的前置条件不满足 | 503 `["flags_preconditions"]` |
| sandbox | worktree 沙箱的隔离可用性检查失败 | 503 `["sandbox"]` |
| topology | worktree 沙箱下，最近 60 s 内另一个 holder 持有过租约 | 503 `["sandbox_topology"]` |
| scheduler | 30 s 内没有宿主续过租约或写过心跳 | 503 `["scheduler"]` |

### Requirement: C7-API-11 timeouts, cancellation, failure mapping and shutdown
The system SHALL limit read requests to 10 s (503 on expiry), let a write request that has started its store work run to completion regardless of the response deadline or client disconnect with a hard limit of 8 s (a global kill responds 202 once the member set is registered and processes members until that limit, leaving the rest to C4 `resumeKill`, R28), map store unavailability to 503 and unexpected exceptions to 500 `internal error`, never include stack traces, absolute paths, SQL or input values in a response, and on SIGINT/SIGTERM stop accepting connections, finish in-flight requests and exit 0 within 10 s.

#### Scenario: C7-API-11a failures map to safe responses
- GIVEN 下表的存储 fake
- WHEN 请求
- THEN 结果如表

Examples:

| 行 | fake | 请求 | 结果 |
|---|---|---|---|
| outage | 所有调用抛 `StoreUnavailable` | `GET /v1/goals/<id>`、`POST /v1/goals` | 都是 503 `not_ready` |
| slow-read | `getGoal` 挂起 20 s | `GET /v1/goals/<id>` | 约 10 s 后 503 |
| leak | 抛 message 为 `boom at /Users/x/secret.ts <TA>`、带堆栈的 Error | 任一请求 | 500 `internal error`；响应不含 `/Users/x`、`TA` 的值和 `at `；日志符合 C1-LOG-03 |

#### Scenario: C7-API-11b writes survive disconnects and shutdown
- GIVEN 下表的时序
- WHEN 按下表操作
- THEN 结果如表

Examples:

| 行 | 时序 | 结果 |
|---|---|---|
| disconnect | 钩子让 `createGoal` 暂停 6 s 后提交；客户端 5 s 后断开；之后客户端同键同体重放 | 重放 200、返回已创建的 Goal；库里 1 个 Goal、1 行 `goal_submit` |
| shutdown | 钩子让 `createGoal` 暂停 6 s；暂停期间服务收到 SIGTERM | 该请求 201；新连接被拒绝；进程在 SIGTERM 后 10 s 内以 0 退出 |
| disconnect-and-shutdown | 同上，客户端在第 5 s 断开且服务在第 3 s 收到 SIGTERM | Goal 已提交；进程 10 s 内退出 0；重启后同键重放 200 |
| global-budget | 存储钩子让每个成员的 kill 事务耗时 3 s，共 5 个成员 | 约 8 s 内返回 202（`goal_ids` 为 5 个）；全部成员的 `kill_requested` 都为 true（登记时已置）；其余成员在 C4 `resumeKill` 后都有 `operator.kill` |

### Requirement: C7-API-12 sandbox requirement decided at submission
The system SHALL, when `resolveTrustedTarget` returns a code (the target is `external`, including a trusted fixture whose manifest drifted, PRD-S13c) or `requiredSandbox` returns `container`, treat the container sandbox as unavailable — in v1 it always is, because c6b is not delivered, and C7a SHALL NOT call any container preflight (C6 U-r4-4); when c6b lands it registers a preflight with a 5 s limit whose failure has the same effect — and call `createGoal` with `stopped_draft` so that `goal.received` (with `target.origin: "external"` and `acceptance.argv_sha256: null`, R-C7r4-04) and `goal.stopped{reason: sandbox_unavailable}` are appended in the same transaction, starting no reasoning, Worker or review, and return 201 with the stopped Goal view; a replay SHALL return 200 with the same Goal and append nothing.

#### Scenario: C7-API-12a PRD-S13 external target is stopped when no container sandbox is available
- GIVEN 下表的目标（v1：container 恒不可用，没有预检调用）
- WHEN 提交，然后同键同体重放
- THEN 每行提交都是 201，`state: stopped`、`stop_reason: sandbox_unavailable`；事件流恰为 `goal.received`、`goal.stopped`，两者都通过 C1-CON-05 的信封与 payload 校验（`goal.stopped.actor: host`、`causation_id` 指向 `goal.received`、`side_effects: []`）；没有 `agent.turn.started`、`task.created`，也没有任何子进程被启动（测试进程采样）；重放 200、同一 Goal、事件数仍为 2

Examples:

| 行 | 目标 | 额外断言 |
|---|---|---|
| external | `fixture` 名不在仓库 `fixtures/` 下 | — |
| drifted | 可信 fixture，但清单字节的 sha256 与 `TRUSTED.lock` 不一致（PRD-S13c） | — |
| container-flag | 可信 fixture，`sandbox.container` 打开 | — |
| no-preflight | `external`，测试装配记录 Execution 预检的调用次数 | 调用次数为 0 |

### Requirement: C7-API-13 responses conform to the contract
The system SHALL return, for every operation and status code it emits, headers and bodies that validate against `contracts/openapi/v1.yaml`.

#### Scenario: C7-API-13a every emitted response validates
- GIVEN C7a 全部验收场景（`http-api.md`、`kill.md`、`audit-and-trace.md`）运行期间记录的每个 HTTP 响应
- WHEN 用契约中该操作、该状态码的 schema 校验响应体，并检查 `X-Request-Id` 头
- THEN 全部通过；出现契约未声明的状态码即测试失败
