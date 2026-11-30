# C3 specs: Budget, Scope value objects, deterministic IDs

### Requirement: C3-BUD-01 default budget and merge
The system SHALL use the default budget `max_tokens 300000`, `max_agent_turns 16`, `max_worker_runs 6`, `max_wall_clock_s 1800`, and `mergeBudget(defaults, requested?)` SHALL accept each requested dimension only if it is an integer ≥ 1 and ≤ the default, otherwise return an error naming the dimension (C7 maps it to 400 `bad_input`).

#### Scenario: C3-BUD-01a budget merge accepts lower values and rejects the rest
- GIVEN 下面每一行的请求
- WHEN `mergeBudget(defaults, 请求)`
- THEN 结果如表

Examples:

| 行 | 请求 | 结果 |
|---|---|---|
| lower | `{max_tokens: 1000}` | `max_tokens = 1000`，其余为默认值 |
| none | 不给 | 全部为默认值 |
| above | `{max_worker_runs: 100}` | 错误，含 `max_worker_runs` |
| zero | `{max_agent_turns: 0}` | 错误 |
| fraction | `{max_tokens: 1.5}` | 错误 |
| negative | `{max_tokens: -3}` | 错误 |
| string | `{max_wall_clock_s: "60"}` | 错误 |

### Requirement: C3-BUD-02 charging with reservation and settlement
The system SHALL charge tokens per amendments-register R24: on a current `agent.turn.started`, `spent.tokens += reserved_tokens` (R); on that turn's first real result (`agent.decision` or `agent.turn.failed` carrying the adapter's usage), `spent.tokens += usage − R` (settlement, possibly negative); a turn closed by the durable-timer failure (#26, usage 0), and a turn superseded by a takeover (#4) without any result, are **not refunded** and keep R (a crash never makes the Goal under-charged; the re-run turn reserves again, C5 U4-1); a later real result of an already settled or timer-closed turn adds only `max(0, usage − 已计该轮)`, so the same usage is never charged twice. The system SHALL charge `agent_turns` on each current `agent.turn.started` and `worker_runs` on each current `worker.started` (an actual run; Policy bounds the number of created Worker tasks, C3-POL-07). It SHALL compute `spent.wall_clock_s = floor((ts of the latest event − ts of goal.received) / 1000)` from event timestamps only. Exhaustion per design.md D-3: tokens when `spent ≥ max` **after a settlement or a late charge** (the reservation at `agent.turn.started` never triggers exhaustion by itself, since C4 already capped R at the remaining budget); a turn may start only if C4's reservation R ≥ 2000 (otherwise C4 appends `budget.exhausted(tokens)`); a Worker task may be created only while created Worker tasks `< max_worker_runs`; wall clock only when the `goal:wallclock` timer fires.

#### Scenario: C3-BUD-02a charging examples
- GIVEN 下面每一行
- WHEN step 所列事件并取 `projection.spent`
- THEN 结果如表

Examples:

| 行 | 事件 | 结果 |
|---|---|---|
| settle-down | T1 `agent.turn.started{reserved_tokens: 60000}` → `agent.decision`（100/20） | 开轮后 `tokens = 60000`；结算后 `tokens = 120` |
| settle-two-turns | 上一行后，T2 `agent.turn.started{reserved: 60000}` → `agent.turn.failed`（50/5） | `tokens = 175` |
| timer-no-refund | T1 `agent.turn.started{reserved: 60000}` → #26 的 `agent.turn.failed(turn_timeout, 0/0)` | `tokens = 60000`（不退还） |
| timer-late-real | 上一行后，T1 的迟到 `agent.decision`（30/10） | `tokens = 60000`（不超过已计，不再加） |
| crash-rerun | T1 `agent.turn.started{reserved: 60000}` 已提交，宿主在决定提交前崩溃；新宿主接管 T2 `agent.turn.started{reserved: 60000}` → T2 `agent.decision`（100/0） | T1 的预留不退：`tokens = 60000 + 100 = 60100`（C5 U4-1） |
| duplicate-same | T1 settle 到 40 后，T1 的重复 `agent.turn.failed`（30/10） | `tokens = 40`（不重复计） |
| started-runs | `dispatch` 被放行（#12）后 `worker.started`（#27） | 放行后 `worker_runs = 0`；started 后 `worker_runs = 1`；审查任务不计入 |
| wall | `goal.received.ts = …T10:00:00.000Z`，最后一个事件 `ts = …T10:02:05.900Z` | `wall_clock_s = 125`；rehydrate 两次相同 |
| wall-exhausted | `max_wall_clock_s = 120`，`timer.fired(goal_wallclock)` 的 `ts` 距 `goal.received` 121.5 s | `budget.exhausted{wall_clock, limit 120, spent 121}` |

### Requirement: C3-BUD-03 arbitration order and boundaries
The system SHALL charge first, then arbitrate terminal state and budget, and only then produce effects; the turn numbered `max_agent_turns` and the Worker run numbered `max_worker_runs` SHALL be able to start and complete.

#### Scenario: C3-BUD-03a budget boundaries
- GIVEN 下面每一行
- WHEN 处理所列事件序列
- THEN 结果如表

Examples:

| 行 | 情形 | 结果 |
|---|---|---|
| last-turn | `max_agent_turns = 3`，small→fixed 恰好 3 轮 | `finished(fixed)`，没有 `budget.exhausted` |
| turn-over | 事件流里出现第 3 个 `agent.turn.started` 而 `max_agent_turns = 2`（模拟 C4 预检缺失） | `budget.exhausted(agent_turns)` → `stopped(budget_exhausted)` |
| failure-settles | `max_tokens = 100`，此前已计 0；开轮预留 R = 100；`agent.turn.failed(invalid_decision, 20/0)`，本阶段第 1 次 | 结算后 `tokens = 20` → `need_decision(attempt 2)` |
| failure-exhausts | `max_tokens = 100`，此前已计 90；开轮预留 R = 10；`agent.turn.failed(invalid_decision, 20/0)`，本阶段第 1 次 | 结算后 `tokens = 110` → `stopped(budget_exhausted)`，没有 `need_decision` |
| last-worker | small，`max_worker_runs = 1`：第一个 Worker 任务被创建并 `worker.started`（C4 `beginSpawn` 见 `worker_runs = 0 < 1`，放行），审查被拒，决定 `retry` | 第一个 run 正常完成；`retry` 被 Deny(budget, `worker_runs_exhausted`) → `budget.exhausted(worker_runs, 1, 1)` → `stopped(budget_exhausted)` |
| after-terminal | 终态之后收到迟到的计费事件 | 记录计费，不产出 `budget.exhausted` |

### Requirement: C3-SCOPE-01 ScopeGlob construction
The system SHALL construct `ScopeGlob` (in `src/shared-kernel/scope/`) only from strings that pass every check below, throwing `InvalidValue{reason}` otherwise; supported syntax is literals, `*` (within one segment), `**` (a whole segment, zero or more segments) and `?`.

| reason | 条件 |
|---|---|
| `empty` | 空串、只有空白，或不是字符串（`type`） |
| `absolute` | 以 `/` 开头、形如 `C:`、以 `~` 开头 |
| `backslash` | 含 `\` |
| `parent_segment` | 任一段为 `..` |
| `non_canonical` | 含空段、`.` 段，或以 `/` 结尾 |
| `unsupported_syntax` | 含 `{ } [ ] ! ( )`，或 `**` 与其他字符同段 |
| `too_broad` | 为 `*`、`**`、`**/*`、`**/**`，或第一段是 `**` 且最后一段是 `*` |
| `protected_path` | 必然落入保护路径：无通配且自身匹配某个保护 glob；或字面前缀中含根级 `.github`、`.circleci`，或任意层的 `.git`、`node_modules` |

#### Scenario: C3-SCOPE-01a ScopeGlob accepts ordinary globs and rejects each reason
- GIVEN 上表每个 reason 各一个样本，另加 `src/**/*.ts`、`lib/cart.ts`、`src/?.ts`、`src/**/*.json`
- WHEN 构造 `ScopeGlob`
- THEN 前者各自抛出对应 reason；后四个都成功（`src/**/*.json` 不在 glob 层拒绝，其中的 `package.json` 由 C3-SCOPE-02 在路径层拒绝）

### Requirement: C3-SCOPE-02 path-level permission
The system SHALL implement `matches(path, glob)` per the table below, and `Scope(taskGlobs, allowedGlobs).permits(path)` returning false for any non-canonical path (absolute, containing `\`, an empty, `.` or `..` segment, or a trailing `/`) — without normalizing, so every check sees the same string — and otherwise true iff some task glob matches, some allowed glob matches and no protected glob matches. Protected globs: `.github/**`, `.gitlab-ci.yml`, `.circleci/**`, `.agentware.toml`, and at any depth `**/.git`, `**/.git/**`, `**/.gitmodules`, `**/package-lock.json`, `**/npm-shrinkwrap.json`, `**/yarn.lock`, `**/pnpm-lock.yaml`, `**/package.json`, `**/node_modules/**`, `**/.env`, `**/.env.*`.

| glob | 匹配 | 不匹配 |
|---|---|---|
| `src/*.ts` | `src/a.ts` | `src/x/a.ts`、`src/a.tsx` |
| `src/**` | `src/a.ts`、`src/x/y/a.ts` | `srcx/a.ts`、`src` |
| `src/**/*.ts` | `src/a.ts`、`src/x/a.ts` | `src/x/a.js` |
| `**/cart.ts` | `cart.ts`、`a/b/cart.ts` | `a/cart.tsx` |
| `src/?.ts` | `src/a.ts` | `src/ab.ts` |

#### Scenario: C3-SCOPE-02a matcher table
- GIVEN 上表每个例子
- WHEN 调用 `matches`
- THEN 结果一致

#### Scenario: C3-SCOPE-02b permits rejects protected, non-canonical and out-of-scope paths
- GIVEN 下面每一行的 task globs、allowed globs 与路径
- WHEN 调用 `permits`
- THEN 结果如表

Examples:

| 行 | task / allowed | 路径 | 结果 |
|---|---|---|---|
| ok | `src/**` / `src/**` | `src/a.ts` | true |
| protected | 同上 | `src/x/y/package.json`、`src/node_modules/z.js`、`src/.env.local` | false |
| nested-git | 同上 | `src/vendor/.git/config`、`src/vendor/.git/hooks/pre-commit`、`src/sub/.git`、`src/sub/.gitmodules` | false |
| non-canonical | 同上 | `src/../.git/config`、`/etc/passwd`、`src\a.ts`、`./src/a.ts`、`src/./package.json`、`src//a.ts`、`src/a/` | false（非规范路径一律拒绝，别名不能绕过保护） |
| outside | `src/**` / `src/cart/**` | `src/payments/a.ts` | false |

### Requirement: C3-SCOPE-03 task glob containment in allowed scope
The system SHALL consider a task glob G contained in the allowed scope iff for some allowed glob A: G equals A; or G has no wildcard and `matches(G, A)`; or A is `P/**` with P non-empty literal segments and G's first |P| segments literally equal P. Otherwise G is not contained (conservative).

#### Scenario: C3-SCOPE-03a containment examples including the conservative case
- GIVEN 下面每一行
- WHEN 判断包含
- THEN 结果如表

Examples:

| 行 | allowed | G | 结果 |
|---|---|---|---|
| prefix | `src/**`、`lib/util.ts` | `src/cart/**` | 包含 |
| prefix-file | 同上 | `src/*.ts` | 包含 |
| literal | 同上 | `lib/util.ts` | 包含 |
| outside | 同上 | `lib/*.ts`、`tests/**`、`src2/**` | 不包含 |
| conservative | `src/*.ts` | `src/?.ts` | 不包含（保守：语义上是子集，有意拒绝） |

### Requirement: C3-VO-01 value objects reject invalid construction
The system SHALL construct `Scope` only from 1..10 valid task globs and 1..10 valid allowed globs, `Spent` only from non-negative integers, and `Budget` per C3-BUD-01; `GoalId`, `TaskId`, `EventId`, `EvidencePointer`, `StopReason` and `Outcome` are the C1 shared-kernel value objects and are not redefined in orchestration.

#### Scenario: C3-VO-01a invalid scope and spent rejected
- GIVEN `Scope([], ["src/**"])`、11 个 glob 的 Scope、`Spent{tokens: -1}`、`Spent{agent_turns: 1.5}`
- WHEN 构造
- THEN 每个都抛 `InvalidValue`，原因分别为 `scope_empty`、`scope_too_many`、`negative`、`non_integer`

### Requirement: C3-ID-01 deterministic id derivation
The system SHALL provide `deriveId(prefix, seed, hash)` returning `<prefix>_` + the first 10 characters of the first ULID found in `seed` (or `0000000000` if none) + the first 80 bits of `hash(seed)` encoded as 16 Crockford Base32 characters, matching C1-CON-01. A ULID in `seed` is the first match of `(?<![0-9A-HJKMNP-TV-Z])[0-9A-HJKMNP-TV-Z]{26}(?![0-9A-HJKMNP-TV-Z])` (no restriction on the first character); the 80 bits are the first 10 bytes of the digest, read MSB-first in 5-bit groups and mapped to `0123456789ABCDEFGHJKMNPQRSTVWXYZ` (D0 Q-C3-D-15).

#### Scenario: C3-ID-01a fixed vectors, stability and no collisions
- GIVEN 测试者用独立实现（`node:crypto` + 自写 Crockford 编码）为 3 个固定 seed（含一个不含 ULID 的 seed）算出、并在测试中注明来源的期望值；另加 1 万个随机 seed
- WHEN 调用 `deriveId(prefix, seed, sha256)`
- THEN 固定 seed 与期望值相同；随机 seed 各算两次结果相同、彼此无碰撞、都通过 `task_id` schema
