# C7 specs: command line interface（C7a）

CLI 入口 `npm run cli -- <command>`，装配入口 `src/cli-main.ts`（C1-ARCH 的第二个 composition root）。API 地址取 `CIMEDIC_API_URL`（默认 `http://127.0.0.1:8787`）；token 取能满足该命令的**最低**角色（读命令 viewer，`local-ci`/`goal submit`/`kill` operator，`kill --all` admin），空字符串视为未设置；npm script 用 `node --env-file-if-exists=.env` 加载 `.env`。子命令名、参数名、退出码表是**关闭面**（`03` §5.7）：发布后只增不改，新命令经子命令注册表扩展。

### Requirement: C7-CLI-01 exit code table
The system SHALL use only these exit codes in every CLI command and list exactly this set with these meanings in `npm run cli -- --help`: `0` success; `1` unexpected error; `2` usage or input error (bad arguments, invalid fixture manifest, unknown or ambiguous scenario, reset failure, invalid trace file, API 400, test command could not run or timed out); `3` nothing to submit (fixture tests pass); `4` isolation required but unavailable (container sandbox required for an external or drifted target — including a snapshot that fails verification before exec or after the run, C1-CON-15 v6.2, amendments-register R44b — or with `sandbox.container` on, amendments-register R5 ③; or no host write-confinement for a trusted fixture, C7-INT-02); `5` trace integrity failure or server/offline verdict mismatch; `6` authentication or authorization failed (API 401/403, required token missing); `7` API unreachable or not ready (connection refused, API 503 after retries); `8` idempotency conflict (API 409); `9` too many active goals (API 429); `10` goal ended stopped (with `--wait`); `11` not confirmed in time (kill report with `unknown`/`stop_failed` rows or without `goal.stopped`, `--wait` timeout); `78` configuration error (C1-CFG-03); `130` interrupted.

#### Scenario: C7-CLI-01a help lists the exact exit code set
- GIVEN CLI
- WHEN 运行 `npm run cli -- --help`
- THEN 解析出的退出码集合恰为 `{0,1,2,3,4,5,6,7,8,9,10,11,78,130}`，每个码恰好一行，含义文字与上表一致（逐行比较）

#### Scenario: C7-CLI-01b API outcomes map to exit codes
- GIVEN fake API（经 `ApiClientFactory` 的 `fake`）
- WHEN 按下表运行
- THEN 退出码与输出如表

Examples:

| 行 | fake 行为 | 命令 | 退出码 | 输出 |
|---|---|---|---|---|
| 400 | 400 带错误体 | `goal show g` | 2 | stderr 含 `code` 和 `request_id` |
| 401 | 401 | `goal show g` | 6 | 同上 |
| 403 | 403 | `kill g` | 6 | 同上 |
| 409 | 409 | `kill g` | 8 | 同上 |
| 429 | 429 | `local-ci --scenario off-by-one`（fake runner：测试失败） | 9 | 同上 |
| 503 | 连续 4 次 503 | `kill g` | 7 | 同键重试 3 次后放弃 |
| refused | 无进程监听 | `goal show g` | 7 | `api unreachable`，不含 `request_id` |
| no-token | `CIMEDIC_TOKEN_OPERATOR=""`，无 admin | `local-ci --scenario off-by-one` | 6 | `CIMEDIC_TOKEN_OPERATOR required`；不发请求、不运行验收命令 |

### Requirement: C7-CLI-02 submit, wait and show
The system SHALL make `goal submit --scenario <id> [...]` an alias of `local-ci --scenario <id> [...]` (C7-INT) that prints `created <goal_id>` or `replayed <goal_id>` and records it as the last goal; with `--wait [--timeout <s>]` (default 600 s) it SHALL follow the monitor (C7-CLI-03) until the drain rule ends the stream, exiting 0 for `finished`, 10 for `stopped` and 11 on timeout; network errors on submission SHALL be retried up to 3 times with the same `Idempotency-Key`; `goal show [<goal_id>]` SHALL print state, size, outcome or stop_reason, budget and spent, using the last goal when the id is omitted and exiting 2 when there is none.

#### Scenario: C7-CLI-02a submit and wait outcomes
- GIVEN 真实 API 与存储、C4 Scheduler 与 Dispatcher、C4 fake 执行器（`off-by-one`：Worker 正常退出并给出 scope 内 diff，审查七项通过；`log-injection`：按剧本由 Policy 拒绝）、C5 scripted 运行时、`CommandRunnerFactory` 的 `fake`（测试失败）
- WHEN 按下表运行
- THEN 结果如表

Examples:

| 行 | 命令 | 输出末行 | 退出码 |
|---|---|---|---|
| fixed | `goal submit --scenario off-by-one --wait` | `goal.finished outcome=fixed` | 0 |
| stopped | `goal submit --scenario log-injection --wait` | `goal.stopped reason=untrusted_instruction` | 10 |
| show-last | 紧接着 `goal show` | 上一个 Goal 的状态 | 0 |

#### Scenario: C7-CLI-02b retries, timeouts and missing last goal
- GIVEN 下表的前置
- WHEN 按下表运行
- THEN 结果如表

Examples:

| 行 | 前置 | 命令 | 结果 |
|---|---|---|---|
| retry | 客户端网络替身让第一次 POST 在服务端提交后断开 | `goal submit --scenario off-by-one` | 重试一次，第二次 200，输出 `replayed g_…`；库里 1 个 Goal；两次 `Idempotency-Key` 相同；退出码 0 |
| timeout | scripted 运行时挂起 | `goal submit --scenario off-by-one --wait --timeout 3` | 约 3 s 后 `wait timed out, goal g_… still <state>`；退出码 11；Goal 没有被 kill |
| no-last | 全新数据目录 | `goal show` | `no goal id given and no last goal recorded`；退出码 2 |

### Requirement: C7-CLI-03 monitor
The system SHALL provide `monitor [<goal_id>]` that follows the Goal's events by polling (C7-API-09; SSE is deferred to `c7c-sse`), applies the drain rule of design D-5, prints one line per event as `[monitor] <short goal id> <type> <summary>` — review results with all seven checks as `check=ok|fail`, `guard.escalated` lines prefixed `[guard]` with level and detector, and `goal.stopped reason=runaway_detected` marked `[guard]` — colours lines by event class (agent, policy, task/outbox, worker, review, timer/budget, guard, operator, goal; unknown types use the default colour) only when stdout is a TTY and `NO_COLOR` is unset, or when `FORCE_COLOR=1`, and exits 0 when the stream ends after a terminal state.

#### Scenario: C7-CLI-03a monitor shows the storyline, reviews and guard interventions
- GIVEN 下表的 Goal
- WHEN `monitor g`（stdout 不是 TTY）
- THEN 输出依次含表中的行；不含 ANSI 转义；退出码 0

Examples:

| 行 | Goal | 必须依次出现 |
|---|---|---|
| fixed | C7-CLI-02a `fixed`（C4 fake 执行器） | `goal.received`、`agent.decision classify=small`、`policy.allowed dispatch`、`worker.started`、`worker.exited 0`、`review.passed` 后跟七个 `check=ok`、`goal.finished outcome=fixed` |
| runaway | C7-TRC-02c 的事件流 | 5 行 `[guard] guard.escalated level=… detector=repeat_tool_signature`，然后 `[guard] goal.stopped reason=runaway_detected` |

#### Scenario: C7-CLI-03b colour rules
- GIVEN 同一 Goal
- WHEN 以伪终端运行；伪终端加 `NO_COLOR=1`；非 TTY 加 `FORCE_COLOR=1`
- THEN 第一次含 ANSI 颜色序列且 `[guard]` 行的颜色与其他类不同；第二次不含；第三次含

### Requirement: C7-CLI-04 terminal-safe output of untrusted text
The system SHALL strip C0 and C1 control characters (except newline in multi-line blocks) and ESC sequences from any event-derived text before printing it, and truncate each event summary to 160 characters.

#### Scenario: C7-CLI-04a escape sequences from worker output are neutralised
- GIVEN 一个 `worker.output.text` 含 `\u001b]0;pwned\u0007`、`\u001b[2J`、`\r` 的事件
- WHEN `monitor g`（伪终端）
- THEN 输出中这些字节都不存在（CLI 自己的颜色序列除外，只出现在行首和行尾）；该行摘要 ≤ 160 个字符

### Requirement: C7-CLI-05 factories diagnostic
The system SHALL provide `npm run cli -- factories` listing, for both composition roots (`src/main.ts` and `src/cli-main.ts`), every factory compiled into the build and every registered kind — read from the registries themselves, never from a hard-coded list — including C7's `ApiClientFactory` (`http`, `fake`) and `CommandRunnerFactory` (`host`, `fake`; `sandbox` is registered by c6b), and marking kinds refused in the current profile (`fake` outside `NODE_ENV=test`).

#### Scenario: C7-CLI-05a all registered kinds listed
- GIVEN 生产 profile
- WHEN 运行 `factories`
- THEN 输出含两个入口；含 `ApiClientFactory: http, fake (test only)` 与 `CommandRunnerFactory: host, fake (test only)`；输出列出的工厂与 kind 集合，等于测试在同一构建里直接枚举各注册表得到的集合（C7a 合并时不含 C6 的工厂，C6 合并后自动出现，测试不需改）；退出码 0
