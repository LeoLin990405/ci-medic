# C7 specs: operator audit, trace export and verification（C7a）

篡改类场景用 C2 契约测试的辅助工厂以 owner 角色直接改库（与 C8 共用）。每个篡改场景都带一个未篡改的对照 Goal，断言它仍为 `chain ok`。哈希一律用 C1 的 `contracts/testing/hash-vectors.v1.json` 校准过的实现（C1-CON-13）。**三种链头**（design D-6）：事件末行（导出的最后一个事件的 hash）、数据库链头（goals 行的 `last_seq/last_hash`）、外部锚点（操作员保存的 `chain head` 行）。完整性失败退出 5，输入或用法错误退出 2。

### Requirement: C7-AUD-01 audit row committed with the action
The system SHALL record exactly one `operator_audit` row (`role`, `action`, `target`, `request_id`, database `ts`) for every accepted state-changing request, in the same transaction as the action, with the meanings of design D-9 (`goal_submit`, `goal_submit_replay`, `goal_kill`, `goal_kill_not_found`, `kill_global` = member set registered).

#### Scenario: C7-AUD-01a audit rows match accepted actions
- GIVEN 依次：一次新建提交、一次幂等重放、一次单 Goal kill、一次对未知 id 的 kill、一次全局 kill（`TA`）
- WHEN 读 `operator_audit`
- THEN 恰好五行，`action` 依次为 `goal_submit`、`goal_submit_replay`、`goal_kill`、`goal_kill_not_found`、`kill_global`，`request_id` 与各自响应头一致

#### Scenario: C7-AUD-01b failed or partial actions leave matching audit state
- GIVEN 下表的故障
- WHEN 执行动作
- THEN 结果如表

Examples:

| 行 | 故障 | 结果 |
|---|---|---|
| rollback | 存储钩子让 `createGoal` 在插入 `goal.received` 之后、提交之前抛错 | 503；没有新 Goal、没有该 `request_id` 的审计行、没有新的 artifact 行；本次 `put` 的 blob 未被引用，在租约到期后被回收（测试装配把租约设为 2 s 并触发回收，之后未引用字节数恢复原值） |
| partial-global | C7-KILL-02b `client-retry` 的部分失败与续做 | 只有一行 `kill_global`（登记时写）；续做后仍只有一行 |

### Requirement: C7-AUD-02 denied requests audited, unauthenticated requests counted
The system SHALL record one `operator_audit` row `<operation>_denied` for each 403 caused by an insufficient role, still returning 403 and logging `audit_write_failed` if that insert fails, and SHALL write no row for 401 or Host-rejected requests (logged and counted only).

#### Scenario: C7-AUD-02a denials audited, anonymous attempts only counted
- GIVEN 下表
- WHEN 请求
- THEN 结果如表；日志都不含 token 值

Examples:

| 行 | 请求 | 结果 |
|---|---|---|
| denied | `TV` 请求 `POST /v1/kill` | 403；一行 `role: viewer, action: kill_global_denied` |
| denied-audit-fails | 同上，钩子让 `recordOperatorAction` 抛错 | 仍 403；日志一行 `audit_write_failed`；没有任何 kill 生效 |
| anonymous | 100 个无 token 请求 | 都是 401；审计行数不变；日志 100 行 `auth_failed` |

### Requirement: C7-TRC-01 trace endpoint
The system SHALL serve `GET /v1/goals/{id}/trace[?expect_head=&expect_seq=]` by reading all events and the database head from one read-only snapshot, verifying with C2 `verifyChain(events, dbHead)` and, when given, against the expected head or sequence (`chain.ok = false, reason = head_mismatch, expected_head` set on mismatch), recording one `operator_audit` row `trace_export`, and returning the C1 trace JSON in which `chain.head`/`chain.head_seq` are the **database** head and `chain.length` is the number of events returned (R-C7r4-03); when the audit row cannot be written it SHALL return 503 and no trace data.

#### Scenario: C7-TRC-01a trace of a finished goal verifies against its heads
- GIVEN 场景 small→fixed 跑完的 Goal g（scripted + mock），其末行 hash 为 H、seq 为 N
- WHEN 依次请求 `/trace`、`/trace?expect_head=H&expect_seq=N`、`/trace?expect_head=<另一个哈希>`、`/trace?expect_seq=<N−1>`
- THEN 前两次 200，`chain.ok: true`、`length = head_seq = N`、`head = H`、`events` 完整；第三、四次 200，`chain.ok: false`、`reason: head_mismatch`（第三次 `expected_head` 为传入值）；每次一行 `trace_export`

#### Scenario: C7-TRC-01b audit failure withholds the trace
- GIVEN 钩子让 `recordOperatorAction` 抛错
- WHEN 请求 `/trace`
- THEN 503；响应只有错误体，不含任何事件字段

### Requirement: C7-TRC-02 trace files are deterministic, safe and show guard interventions
The system SHALL make `npm run cli -- trace <goal_id> [--out <dir>]` write, via temp file and rename, `<dir>/trace.jsonl` (one JCS envelope per line in `goal_seq` order), `<dir>/trace.head.json` (`{db_head, db_head_seq}` from the server snapshot) and `<dir>/trace.md` with the fixed sections `## Summary` (goal id, objective, terminal state, chain verdict, length, end-of-events head), `## Guard interventions` (one row per `guard.escalated`: `goal_seq`, `level`, `detector`, `observed/threshold`, `task_id`, `turn_id`; `none` if there are none; a final line `stopped: runaway_detected` when the Goal stopped for that reason), `## Reviews` (one row per review result with all seven checks) and `## Events` (exactly one table row per event), default `<dir>` = `runs/<goal_id>/`; it SHALL print `chain ok` or `chain broken at seq <n> (<reason>)` followed by `chain head: <end-of-events hash> (seq <n>, length <n>)` and, when the database head differs from the end of the events, `database head: <hash> (seq <n>)`, and escape event-derived text in `trace.md` (`|` → `\|`, `<`/`>` → `&lt;`/`&gt;`, backticks escaped, newlines → space).

#### Scenario: C7-TRC-02a export prints verdict, the anchor line and the database head
- GIVEN 下表的 Goal
- WHEN 运行 `npm run cli -- trace g`
- THEN 结果如表

Examples:

| 行 | Goal | 结果 |
|---|---|---|
| intact | C7-TRC-01a 的 Goal | `runs/g/trace.jsonl` 行数 = N；`trace.head.json` 为 `{db_head: H, db_head_seq: N}`；`trace.md` 含四个章节标题，`## Guard interventions` 下为 `none`，`## Reviews` 一行含七个 check；输出两行 `chain ok`、`chain head: H (seq N, length N)`；退出码 0 |
| db-head-differs | 同一 Goal，用 owner 角色删掉最后 2 个事件、goals 行不变 | `trace.jsonl` 行数 = N−2；`trace.head.json` 仍为 `{db_head: H, db_head_seq: N}`；输出依次为 `chain broken: head_mismatch (database head seq N, events end seq N−2)`、`chain head: <第 N−2 个 hash> (seq N−2, length N−2)`、`database head: H (seq N)`；`trace.md` 的 `## Summary` 同时列出两者；退出码 5 |

#### Scenario: C7-TRC-02b rendering is deterministic and hostile text cannot change structure
- GIVEN 同一 Goal，另含一个 `worker.output.text` 为 `` | x | y |\n# Fake heading\n<script>alert(1)</script>`` 的事件
- WHEN 导出两次到不同目录
- THEN `trace.jsonl` 逐字节相同、`trace.md` 除 `generated_at` 一行外逐字节相同；`## Events` 的表格行数等于事件数；以 `#` 开头的行只有渲染器自己的章节标题；文件不含 `<script>`、含 `&lt;script&gt;`；该行含 `\|`

#### Scenario: C7-TRC-02c guard interventions are listed in order
- GIVEN 一个事件流（scripted 构造）：同一 Task 依次 `guard.escalated` 的 `warn`、`narrow_tools`、`abort`、`terminate`、`stop`（detector `repeat_tool_signature`），最后 `goal.stopped(runaway_detected)`
- WHEN 导出
- THEN `## Guard interventions` 恰有 5 行，`level` 依次如上，每行含 detector、observed/threshold、`task_id`；末行 `stopped: runaway_detected`

### Requirement: C7-TRC-03 independent verification against three heads
The system SHALL provide `npm run cli -- verify-trace <goal_id | path/to/trace.jsonl> [--expect-head <hash>[@<seq>]]` (alias `trace <goal_id> --verify`) that recomputes the chain locally without trusting the server's verdict and reports, in this order: `chain broken at seq <n> (<chain_failure>)` for the first bad event (for `seq_gap` it adds `missing <m>`); `chain broken: head_mismatch (database head seq <n>, events end seq <m>)` when the database head (from the server, or from `trace.head.json` next to a file) differs from the end of the events; `chain broken: head_mismatch (anchor seq <n> hash <h>, events end seq <m> hash <h2>)` when `--expect-head` differs (hash only when `@<seq>` is omitted); and `server/offline verdict mismatch` when the server's verdict differs from the local one; it SHALL exit 0 when intact, 5 on any integrity failure, and 2 on unreadable, empty or malformed input or bad arguments.

#### Scenario: C7-TRC-03a PRD-S10 tampered trace detected
- GIVEN 下表的篡改（用 owner 角色改库，或改导出文件）；篡改前已导出一次并保存 `chain head: H (seq 40, length 40)`
- WHEN 按下表运行
- THEN 输出与退出码如表；对照 Goal 都是 `chain ok`、退出码 0

Examples:

| 行 | 篡改 | 命令 | 输出 | 退出码 |
|---|---|---|---|---|
| modify | 改第 5 个事件 payload 一个字符 | `trace g --verify` | `chain broken at seq 5 (payload_mismatch)` | 5 |
| delete-mid | 删第 8 个事件 | `trace g --verify` | `chain broken at seq 9 (seq_gap, missing 8)` | 5 |
| tail-db-head-kept | 删第 38–40 个事件，goals 行保持 `last_seq 40` | `trace g --verify` | `chain broken: head_mismatch (database head seq 40, events end seq 37)` | 5 |
| tail-db-head-rewritten | 同上，且把 goals 行改成第 37 个的值 | `trace g --verify` | `chain ok`（PRD M4 写明的限制） | 0 |
| tail-anchor | 同上一行 | `trace g --verify --expect-head H@40` | `chain broken: head_mismatch (anchor seq 40 hash H, events end seq 37 hash …)` | 5 |
| tail-anchor-hash-only | 同上一行 | `--expect-head H` | `head_mismatch (anchor …)` | 5 |
| file-actor | 导出文件第 12 行 `actor` 被改 | `verify-trace runs/g/trace.jsonl` | `chain broken at seq 12 (hash_mismatch)` | 5 |
| file-truncated | 导出文件删掉最后 2 行（`trace.head.json` 不变） | `verify-trace runs/g/trace.jsonl` | `head_mismatch (database head seq 40, events end seq 38)` | 5 |
| lying-server | trace 端点返回被篡改的事件但声称 `chain.ok: true` | `trace g --verify` | `server/offline verdict mismatch` | 5 |
| offline-ok | 未篡改的导出，API 已停止 | `verify-trace runs/g/trace.jsonl` | `chain ok` | 0 |

#### Scenario: C7-TRC-03b malformed input is an input error
- GIVEN 第 3 行不是合法 JSON 的 `trace.jsonl`；一个空文件；`--expect-head` 不是 64 位十六进制
- WHEN 分别运行 `verify-trace`
- THEN 依次输出 `invalid trace file: line 3`、`empty trace`、`invalid --expect-head`，退出码都是 2
