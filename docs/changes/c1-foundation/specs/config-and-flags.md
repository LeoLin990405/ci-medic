# C1 specs: configuration, feature flags, secrets（v3）

### Requirement: C1-CFG-01 configuration layers, keys and parsing
The system SHALL merge configuration as built-in defaults < `config.yaml` (read only when the environment-only key `CIMEDIC_CONFIG` names a file) < environment variables; treat an environment variable whose value is the empty string as unset; accept exactly the keys in the table below (in `config.yaml`: the lower-case name without the `CIMEDIC_` prefix, plus a `flags` map; secrets are never accepted there); parse booleans only from `true|false` and integers only from `^-?[0-9]+$`; and accept a `CIMEDIC_TEST_*` key only when `NODE_ENV=test`.

| 环境变量 | 类型 / 默认 | 条件必填 / 说明 |
|---|---|---|
| `CIMEDIC_CONFIG` | 路径 | 只能来自环境 |
| `CIMEDIC_STORE` | `postgres`，默认 `postgres` | `sqlite` 在后续 change `c2b-sqlite` 交付前设置即启动失败 `store sqlite not available`（H-05 范围） |
| `DATABASE_URL` | 密钥，8..1024 字节 | 必填（应用角色） |
| `MIGRATION_DATABASE_URL` | 密钥，8..1024 字节 | 只给 `npm run migrate` 用（owner 角色），没有设置时迁移拒绝运行；宿主从不迁移（C2-A20） |
| `CIMEDIC_LLM_PROVIDER` | `anthropic|openai|scripted` | 必填；没有默认值，也不从已设置的密钥推断（在线上手由 C8 的步骤显式设置，登记表 D-1） |
| `CIMEDIC_LLM_MODEL` | 1..100 | provider ≠ scripted 时必填 |
| `CIMEDIC_SCRIPT_PATH` | 路径 | provider = scripted 时**可选**（v6.1，C8 U4-18）：设置时作为进程级覆盖，文件按 C1-CON-16 校验；不设置时，每个 Goal 使用它的可信 fixture 场景清单里的 `script`（只对 `origin = fixture` 有效） |
| `CIMEDIC_LOCAL_CI_ALLOW_UNCONFINED` | 布尔，默认 false | 只有 CLI 的 local-ci 读它：为 true 时，在没有 `sandbox-exec`/`bwrap` 的宿主上对**可信 fixture** 放行没有写入限制的执行，并打印警告；宿主（`src/main.ts`）的环境里出现它即启动失败（v6.1，R-C7r4-06） |
| `ANTHROPIC_API_KEY` | 密钥，20..1024 字节 | provider = anthropic 时必填；`worker.real` 打开时也必填（与 provider 无关） |
| `OPENAI_API_KEY` | 密钥，20..1024 字节 | provider = openai 时必填 |
| `CIMEDIC_WORKER_KIND` | `claude-code`，默认 `claude-code` | `codex` 在 v1 不实现，设置即启动失败 `worker codex not implemented`（R14） |
| `CIMEDIC_WORKER_MODEL` | 1..100 | `worker.real` 打开时必填 |
| `CIMEDIC_WORKER_MAX_BUDGET_USD` | `0.10..20.00`，默认 `2.00` | 真实 Worker 每次运行的金额上限（c6b 生效） |
| `CIMEDIC_CLAUDE_BIN` | 路径，默认 `claude` | c6b 生效 |
| `CIMEDIC_WORKER_IMAGE` | `^[^@\s]+@sha256:[0-9a-f]{64}$` | `sandbox.container` 打开时必填（c6b） |
| `CIMEDIC_EGRESS_PROXY_URL` | `http://` URL，默认 `http://egress-proxy:3128` | c6b |
| `CIMEDIC_API_BIND` | 默认 `127.0.0.1` | 不是 `127.0.0.1` 或 `::1` 时，还必须设置 `CIMEDIC_ALLOW_NON_LOOPBACK=true` |
| `CIMEDIC_API_PORT` | 1024..65535，默认 8787 | — |
| `CIMEDIC_API_URL` | `http(s)://` URL，默认 `http://127.0.0.1:8787` | 只有 CLI 使用 |
| `CIMEDIC_ALLOW_NON_LOOPBACK` | 布尔，默认 false | — |
| `CIMEDIC_METRICS_BIND` | 默认 `127.0.0.1:9464` | 只能是 loopback，否则启动失败；c8b 生效 |
| `CIMEDIC_TOKEN_VIEWER` / `_OPERATOR` / `_ADMIN` | 密钥，各 32..1024 字节，两两不同 | 宿主三者都必填；CLI 只要求当前命令所需最低角色的那一个 |
| `CIMEDIC_MAX_WORKERS` | 1..16，默认 2 | — |
| `CIMEDIC_MAX_ACTIVE_GOALS` | 1..100，默认 5 | — |
| `CIMEDIC_SCHEDULER_CONCURRENCY` | 1..16，默认 4 | — |
| `CIMEDIC_FIXTURES_ROOT` | 路径，默认 `./fixtures` | 不是仓库自己的 `fixtures/` 时，其中的目标一律按 `external` 处理（C1-CON-15） |
| `CIMEDIC_DATA_DIR` | 路径，默认 `./data` | — |
| `CIMEDIC_LOG_LEVEL` | `debug|info|warn|error`，默认 `info` | — |
| `CIMEDIC_HOST_ID` | `^[a-z0-9-]{1,64}$`，默认主机名 + 进程号（小写化） | — |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | `http(s)://` URL | `telemetry.otlp` 打开时必填（c8b） |
| `CIMEDIC_FLAG_<NAME>` | 布尔；`<NAME>` = 开关名大写，`.` 换成 `_` | — |
| `CIMEDIC_TEST_FAULT`、`CIMEDIC_TEST_PAUSE_DIR`、`CIMEDIC_TEST_TRIGGER_TIMEOUT_S`、`CIMEDIC_TEST_LLM_BASE_URL`、`CIMEDIC_TEST_ONBOARDING_LIMIT_S`、`CIMEDIC_TEST_TRAP_RUN_LIMIT_S`、`CIMEDIC_TEST_TIME_SCALE`（0 < x ≤ 1，默认 1）、`CIMEDIC_TEST_INPROCESS_TURN_TIMEOUT_FACTOR`（1..1000，默认 1）、`CIMEDIC_TEST_PROGRESS_INTERVAL_S`（1..30，默认 30；v6.1，C8 U4-6） | 测试专用 | 只在 `NODE_ENV=test` 时接受，其他环境设置即启动失败（v4：`CIMEDIC_TEST_EXPORT_CONTEXT` 随 C5 删除上下文导出钩子而删去） |

「未知键」指：环境里以 `CIMEDIC_` 开头但不在上表中的键；`config.yaml` 里不在上表中的键。不以 `CIMEDIC_` 开头的环境变量（例如 compose 用的 `PG_OWNER_PASSWORD`、`PG_APP_PASSWORD`）不是应用配置，不检查、也不被 SecretProvider 暴露。宿主（`src/main.ts`）和 CLI（`src/cli-main.ts`）各自只校验自己用到的条件必填项，但两者都拒绝未知键。`CIMEDIC_TEST_*` 不出现在 `.env.example` 里，只写进测试说明（登记表 D-5）。`src/infra/config/index.ts` 以只读形式导出键表与开关表（名称、类型、默认值、是否密钥），供 C8 的 `docs:check` 比对（v6.1，C8 U4-27）。

#### Scenario: C1-CFG-01a layering and parsing
- GIVEN 下表各一种配置；没提到的必填项都给了合法的合成值（三个 token、`DATABASE_URL`、provider = scripted 与合法剧本）
- WHEN 调用 `loadConfig(env, fileText)`
- THEN 结果如表；所有错误信息只含键名，不含值

Examples:（合并 v2 的 CFG-01a、01b、02a）

| 行 | 配置 | 结果 |
|---|---|---|
| layers | 默认 `max_workers = 2`；`config.yaml` 写 `max_workers: 3`；环境 `CIMEDIC_MAX_WORKERS=4` | 生效值 4；去掉环境变量为 3；再去掉文件为 2 |
| empty-string | 把 `.env.example` 原样当作环境（密钥都是空串），并提供上述三个 token | 成功；空串的 `ANTHROPIC_API_KEY` 视为未设置 |
| empty-required | `DATABASE_URL` 为空串 | 失败，`DATABASE_URL required` |
| bad-int | `CIMEDIC_MAX_WORKERS` 分别为 `abc`、`2.5`、` 3` | 都失败 |
| bad-bool | `CIMEDIC_ALLOW_NON_LOOPBACK=yes` | 失败 |
| range | `CIMEDIC_API_PORT=80` | 失败 |
| valid-each | 表中每个键各取一个合法值 | 都通过 |
| invalid-each | 表中每个有类型或范围约束的非密钥键，各取一个类型错误的值，有范围的再取一个越界值；每个密钥键各取一个比下限短 1 字节的值（每次只改一个键） | 每次都失败，错误信息含该键名、不含值（v5 恢复 v2 的逐键反例；v6 补上密钥键） |

#### Scenario: C1-CFG-01b start-up refuses bad configuration with exit code 78
- GIVEN 下表各一种配置
- WHEN 启动宿主（`src/main.ts`）
- THEN 退出码 78，stderr 含表中文字，不含任何键的值、真实路径（显示为 `<path>`）或堆栈

Examples:（合并 v2 的 CFG-02b～02f、03a、03b、04a、05a、SEC-01b，并补 Codex r3 I-9、Kimi r3 M-4）

| 行 | 配置 | stderr |
|---|---|---|
| unknown | `CIMEDIC_MAX_WORKER=3` | `unknown key CIMEDIC_MAX_WORKER` |
| file-missing | `CIMEDIC_CONFIG` 指向不存在的文件 | `config file unreadable` |
| file-yaml | `CIMEDIC_CONFIG` 文件内容为 `max_workers: [` | `config file invalid yaml` |
| secret-in-file | `config.yaml` 含 `token_admin: x` | `secrets must come from environment: token_admin` |
| provider-key | provider = anthropic，没有 `ANTHROPIC_API_KEY` | `ANTHROPIC_API_KEY required for provider anthropic` |
| worker-key | provider = openai，`worker.real` 打开，`sandbox.container` 打开，没有 `ANTHROPIC_API_KEY` | `worker.real requires c6b`（v5：c6b 交付前，开关检查先于密钥检查失败；`worker.real` 的密钥条件由 c6b 的验收覆盖，D0 Q-07、登记表 D-3） |
| codex | `CIMEDIC_WORKER_KIND=codex` | `worker codex not implemented` |
| sqlite | `CIMEDIC_STORE=sqlite` | `store sqlite not available` |
| token-dup | viewer 与 admin token 相同 | `tokens must be distinct` |
| token-short | operator token 长 31 | `token_operator too short` |
| key-short | `ANTHROPIC_API_KEY` 长 12 字节 | `ANTHROPIC_API_KEY too short for redaction` |
| secret-long | `CIMEDIC_TOKEN_ADMIN` 长 2000 字节 | `secret too long for redaction: CIMEDIC_TOKEN_ADMIN` |
| bind | `CIMEDIC_API_BIND=0.0.0.0`，没有 allow | `non-loopback bind requires CIMEDIC_ALLOW_NON_LOOPBACK=true` |
| metrics-bind | `CIMEDIC_METRICS_BIND=0.0.0.0:9464` | `metrics bind must be loopback` |
| local-ci-key | 宿主环境里有 `CIMEDIC_LOCAL_CI_ALLOW_UNCONFINED=true` | `CIMEDIC_LOCAL_CI_ALLOW_UNCONFINED is cli-only`（v6.1） |
| test-key | `NODE_ENV=production`，`CIMEDIC_TEST_FAULT=sched.before_tx_commit`；另一次为 `CIMEDIC_TEST_PAUSE_DIR=/tmp/x`；再一次为 `CIMEDIC_TEST_TIME_SCALE=0.1` | `test-only key CIMEDIC_TEST_FAULT`；`test-only key CIMEDIC_TEST_PAUSE_DIR`；`test-only key CIMEDIC_TEST_TIME_SCALE` |

#### Scenario: C1-CFG-01c scripted provider needs no model key
- GIVEN `CIMEDIC_LLM_PROVIDER=scripted`、合法的 `CIMEDIC_SCRIPT_PATH`（另一次不设置它，v6.1）、三个 token、`DATABASE_URL`；没有任何 `*_API_KEY`，没有 `CIMEDIC_LLM_MODEL`
- WHEN 启动宿主
- THEN 配置加载成功

### Requirement: C1-CFG-02 effective configuration logged once with secrets masked
The system SHALL emit exactly one start-up log line of the C1-LOG-01 shape with `msg: "config"` and `detail.config` holding the effective non-secret values and, for every secret key, `"***"` (set) or `"(unset)"`.

#### Scenario: C1-CFG-02a secrets never appear in start-up output
- GIVEN 合法配置，token 与 API key 都是合成值
- WHEN 启动并收集 stdout 和 stderr
- THEN 恰好一行 `msg: "config"`，符合 8 字段形状；已设置的密钥字段为 `***`，未设置的为 `(unset)`；对全部输出 grep 每个合成密钥值，0 命中

### Requirement: C1-SEC-01 secret provider exposes only secrets
The system SHALL expose through `SecretProvider.get(name)` and `allValues()` only the keys marked as secrets in C1-CFG-01; `get` for any other name SHALL return `undefined`; every secret that is set SHALL be 8..1024 bytes (so that exact-value redaction covers it, C1-RED-01), otherwise start-up fails with code 78.

#### Scenario: C1-SEC-01a non-secret environment is not exposed
- GIVEN 环境里有 `HOME=/x`、`PATH=…`、`CIMEDIC_TOKEN_ADMIN=<合成>`
- WHEN 依次调用 `get("HOME")`、`get("PATH")`、`get("CIMEDIC_TOKEN_ADMIN")`、`allValues()`
- THEN 依次得到 `undefined`、`undefined`、合成 token、只含密钥值的数组（不含 `/x`）

### Requirement: C1-FLAG-01 feature flags evaluated once at start-up
The system SHALL support exactly the flags of design §12 under `config.flags`, all defaulting to `false`; reject unknown flag names and C-level flags that are not implemented; evaluate all six once at start-up through OpenFeature (`TypedInMemoryProvider`) into a frozen synchronous map, with a 5 s limit on provider initialisation; fail start-up (code 78) when evaluation of a security-relevant flag (`sandbox.container`, `worker.real`) reports an error or the provider does not initialise in time; let other flags fall back to `false` with a warning; require `sandbox.container` whenever `worker.real` is on; and run the start-up checks in this order, reporting only the first failure: unknown keys and flags → C-level flags → `worker.real requires sandbox.container` → flags whose owner change is not delivered (`worker.real requires c6b`, then `sandbox.container requires c6b`) → conditional required keys (v5, D0 Q-07).

| 开关 | 关闭时 | 打开时 | 拥有者 |
|---|---|---|---|
| `worker.real` | 只用 mock Worker | 真实 Worker（要求 `sandbox.container` 同时打开，A-C6-30；c6b 交付前打开即启动失败 `worker.real requires c6b`） | C6 / c6b |
| `sandbox.container` | worktree（只允许仓库自带的 fixture，PRD §4） | container（c6b 交付前打开即启动失败 `sandbox.container requires c6b`） | c6b |
| `review.llm` | 只做确定性检查 | C 级，v1 不实现：打开即启动失败 | — |
| `trigger.github` | 只有 local-ci | C 级，v1 不实现：打开即启动失败 | — |
| `workflow.large` | 分类为 large 时 `stopped(policy_denied)`，附诊断 | 启用 large 工作流（计划最多 2 步；3～4 步归 c3b） | C3 |
| `telemetry.otlp` | console | OTLP 导出（c8b） | c8b |

#### Scenario: C1-FLAG-01a flag defaults, precedence and validation
- GIVEN 下表各一种设置
- WHEN 启动后读取 `Flags.isEnabled(<开关>)`，或启动失败
- THEN 结果如表

Examples:（合并 v2 的 FLAG-01a～d、02a）

| 行 | 设置 | 结果 |
|---|---|---|
| defaults | 不设任何开关 | 六个都是 false；调用是同步的（返回值不是 Promise） |
| precedence | `config.yaml` 里 `flags: {workflow.large: true}`，环境 `CIMEDIC_FLAG_WORKFLOW_LARGE=false` | false；去掉环境变量后为 true |
| unknown | `CIMEDIC_FLAG_WORKFLOW_HUGE=true` | 退出 78，`unknown flag workflow.huge` |
| c-level | `CIMEDIC_FLAG_REVIEW_LLM=true` | 退出 78，`flag review.llm not implemented` |
| real-needs-container | `worker.real` 打开、`sandbox.container` 关闭 | 退出 78，`worker.real requires sandbox.container` |
| order | 同时有未知键 `CIMEDIC_MAX_WORKER=3`、`CIMEDIC_FLAG_REVIEW_LLM=true`、`worker.real` 打开而 `sandbox.container` 关闭；之后每次去掉排在最前的那个故障再启动 | 依次只报 `unknown key CIMEDIC_MAX_WORKER`、`flag review.llm not implemented`、`worker.real requires sandbox.container`；再打开 `sandbox.container` 时报 `worker.real requires c6b`（v6，五步顺序的多故障验收） |
| snapshot | `workflow.large` 打开，其余关闭，调用 `flagsSnapshot()` | 返回恰好六个键，`workflow.large: true`，其余 false，并能通过 `flags_snapshot` 的 schema |

#### Scenario: C1-FLAG-01b flag evaluation failures fail closed for security flags
- GIVEN 一个 fake OpenFeature provider，按下表出故障
- WHEN 启动
- THEN 结果如表；所有输出不含异常堆栈

Examples:（合并 v2 的 FLAG-01e、01f，并补 Codex r3 I-9 的初始化超时）

| 行 | 故障 | 结果 |
|---|---|---|
| security-error | 对 `sandbox.container` 求值返回错误 | 退出 78，`flag sandbox.container evaluation failed`；进程从未就绪 |
| security-error-2 | 对 `worker.real` 求值返回错误 | 退出 78，`flag worker.real evaluation failed` |
| init-timeout | provider 初始化 6 s 还没完成 | 退出 78，`flag provider init timeout` |
| other-error | 对 `telemetry.otlp` 求值返回错误 | 启动成功；`telemetry.otlp` 为 false；有一条 warn 日志 `flag_eval_failed`，`detail.flag = "telemetry.otlp"` |
