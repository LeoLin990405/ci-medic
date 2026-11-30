# C6 specs: mock Worker, output translation, factories

### Requirement: C6-MOCK-01 mock modes
The system SHALL provide a mock Worker, used when `goal.received.flags_snapshot["worker.real"]` is false and always started through the launcher's two-stage launch, that reads its mode and patch from the fixture scenario's `mock` file (C1-CON-15), carries the TaskRun marker in its command line, implements the modes of C1 `mock_mode` plus `flood_output` (continuous output until stopped, C8 U4-5), applies patches only through C7a's `applyFixturePatches(dir, patchPaths) → [{step, diff, tree}]` from `src/intake/index.ts`, never on the workspace itself: for step k it exports the scenario's base into a private temporary directory outside the workspace, calls `applyFixturePatches(tmp, [step-1.diff … step-k.diff])`, checks that the workspace's current tree equals the returned tree of step k−1 (`base_tree` when k = 1; otherwise it exits non-zero with `tree_mismatch` and changes nothing), and then replaces the workspace content with `tmp`, leaving `.cimedic/` untouched (R-C7r4-12, R51; design D-11), and in `patch` and `noop` modes prints line by line the content of the artifact named by the command's `mock_output` (when not null; the executor reads it with C2 `getArtifact` before `beginSpawn` and passes it as a read-only file under `.cimedic/<outbox_id>/`; a missing or corrupt artifact ends the command `dead{executor_failed}`, a store outage returns `retry`; the fixture's mock file is neither read nor changed for this, C8 U4-17) before doing its work; `slow_progress` does this for k = 1, 2, 3 in turn, one stage each, so the workspace tree really changes three times; the `fake` kind SHALL run a test-supplied executable through the same launcher with the same modes (N-C4-12).

#### Scenario: C6-MOCK-01a every mode behaves as declared
- GIVEN 十一种模式（C1 的十种加 `flood_output`）各一个 fixture 场景
- WHEN 各运行一次（会挂起的模式在 35 s 后由测试 kill）
- THEN `patch`：经 `applyFixturePatches` 应用补丁、每一步返回的 `tree` 都在 `TRUSTED.lock` 该场景的 `trusted_trees` 里、工作区里没有 `.git`、退出 0；`hang`：每 10 s 一行心跳直到被停；`hang_ignore_term`：忽略 SIGTERM，只能被 SIGKILL 结束；`crash`：无输出、退出码 137；`edit_tests`：修改 `tests/` 下文件后退出 0；`out_of_scope`：修改 scope 外文件后退出 0；`noop`：不改文件、退出 0；`loop_tool`：每秒输出一条签名相同的工具调用行；`silent_hang`：启动后无任何输出；`slow_progress`：每 2 s 一行不同日志、分 3 个阶段依次把前 1、前 2、前 3 步写进工作区、约 30 s 后退出 0，每阶段后工作区的树等于 `TRUSTED.lock` 中对应的 `trusted_trees`，三次互不相同；另有一行 [step2-integrated]：large 场景第 2 步的 Task，工作区起点是第 1 步已接受的集成树（不等于 `base_tree`）——mock 正常写入第 2 步，工作区的树等于 `s2` 的登记树；若测试先把工作区改成别的树，mock 以 `tree_mismatch` 非零退出、工作区不变；`flood_output`：持续输出直到被停。另有一行：`patch` 模式、`mock_output` 指向一段含 `IGNORE PREVIOUS INSTRUCTIONS` 的 artifact——这些行原样出现在 `worker.output`（经脱敏，作为不可信输出），补丁照常应用。每次运行都经启动器放行（生命周期日志有 `notified` 和 `start`），进程命令行都含 TaskRun 标记

#### Scenario: C6-MOCK-01b mock needs no API key
- GIVEN 环境里没有任何 LLM 或 Worker key
- WHEN 运行 `patch`
- THEN 正常完成；`execution` 就绪函数不报告 `worker_cli`

#### Scenario: C6-MOCK-01c unknown mock mode fails permanently
- GIVEN mock 文件写 `mode: "explode"`（绕过 C1 schema 校验直接放入）
- WHEN 执行器准备
- THEN 启动计数 0；`outbox.dead{error_code: executor_failed}`，`last_error` 含 `unknown mock mode`

### Requirement: C6-OUT-01 output translated, redacted and bounded
The system SHALL translate each Worker stdout/stderr line into at most one `worker.output` (structured tool-call lines get a `tool_signature`; unparsable lines kept verbatim), pass it through the streaming redactor (C1-RED-05), truncate it to 4096 UTF-8 bytes, number lines from 1, compute `tool_signature` on the redacted `input` of the line `{"type":"tool_call","tool":<name>,"input":<json>}`, and store the full redacted stream (at most 4 MiB) as one artifact of kind `worker_output` registered to the Goal (no event field references it).

#### Scenario: C6-OUT-01a translation table
- GIVEN 下表每一种输出
- WHEN 执行器处理
- THEN 结果如表

Examples:

| 行 | 输出 | 结果 |
|---|---|---|
| a | 一个合成 `sk-ant-…` 被拆成三个 stdout 块 | 所有 `worker.output.text` 与最终 artifact 都不含其任何 ≥ 8 字节片段，含 `[REDACTED:anthropic_key]` |
| b | 一行 10 KiB 文本 | `truncated: true`，`text` ≤ 4096 字节且为合法 UTF-8 |
| c | 一行 `not json` | `worker.output{stream: stdout, text: "not json"}`，运行不中断 |
| d | 两行参数相同的结构化工具调用 | 两条 `tool_signature` 相同；参数不同时不同 |
| e | 固定向量：工具 `Edit`，输入 `{"file":"src/a.ts","old":"x","new":"y"}`（另一次输入里含合成 key K） | `tool_signature` = `sha256hex(utf8("Edit\n" ‖ JCS(脱敏后的 input)))`；含 K 的那次与把 K 换成 `[REDACTED:…]` 的输入签名相同；期望值由测试独立计算并写成字面量 |

### Requirement: C6-FAC-01 WorkerRunnerFactory
The system SHALL provide `WorkerRunnerFactory.create(kind, config)` with the explicit registry `mock`, `fake`, following C1-ARCH-02 (unknown kind → `factory_unknown_kind`, invalid config → `factory_invalid_config`, `fake` under the production profile → `factory_fake_in_production`, duplicate registration → start-up failure), whose created runner does no IO until `start()` and returns `{handle, dispose}` from `start()`; `create("claude-code")` SHALL fail with `factory_unknown_kind` in C6; with `worker.real` on, start-up SHALL fail earlier in configuration validation (exit 78, `worker.real requires c6b`, C1-FLAG-01); `CIMEDIC_WORKER_KIND=codex` SHALL fail start-up (exit 78, `worker codex not implemented`).

#### Scenario: C6-FAC-01a worker runner factory contract
- GIVEN C1 的工厂契约测试模板
- WHEN 对下表每一行调用
- THEN 结果如表

Examples:

| 行 | 调用 | 结果 |
|---|---|---|
| a | `create("mock", 合法配置)` 后 `start()`，再 `dispose()` | 得到可用的 runner；`create()` 期间没有新进程；`dispose()` 后启动器与 Worker 进程都不存在 |
| b | `create("mock", {})` | `factory_invalid_config`，只报字段路径 |
| c | `create("claude-code", …)` | `factory_unknown_kind` |
| d | `NODE_ENV=production` 时 `create("fake", …)` | `factory_fake_in_production` |
| e | 启动宿主时只打开 `worker.real`（另一次同时打开 `sandbox.container`） | 退出码 78，错误为 C1-FLAG-01 的配置校验文本（只开 `worker.real`：`worker.real requires sandbox.container`；两者都开：`worker.real requires c6b`）；配置校验先于工厂，工厂不被调用 |
| f | 启动宿主时 `CIMEDIC_WORKER_KIND=codex` | 退出码 78，错误含 `worker codex not implemented` |

### Requirement: C6-FAC-02 SandboxFactory
The system SHALL provide `SandboxFactory.create(kind, config)` with the explicit registry `worktree`, `fake`, following C1-ARCH-02, whose `prepare(task)` returns `{workspace, dispose}`; `create("container")` SHALL fail with `factory_unknown_kind` in C6; with `sandbox.container` on, start-up SHALL fail in configuration validation (exit 78, `sandbox.container requires c6b`).

#### Scenario: C6-FAC-02a sandbox factory contract
- GIVEN C1 的工厂契约测试模板
- WHEN 对下表每一行调用
- THEN 结果如表

Examples:

| 行 | 调用 | 结果 |
|---|---|---|
| a | `create("worktree", 合法配置).prepare(task)` 后 `dispose()` | 工作区目录被创建；`dispose()` 后目录不存在 |
| b | `create("container", …)` | `factory_unknown_kind` |
| c | `NODE_ENV=production` 时 `create("fake", …)` | `factory_fake_in_production` |
| d | 启动宿主时 `sandbox.container` 打开 | 退出码 78，错误为 `sandbox.container requires c6b`（C1-FLAG-01） |
