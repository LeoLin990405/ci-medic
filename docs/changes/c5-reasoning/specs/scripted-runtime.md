# C5 specs: scripted runtime

剧本格式以 C1 v4 `C1-CON-16 script.v1` 为准（`Fail` 与 `Reply` 可带 `delay_ms` 和 `usage`；`Entry.usage` 已删除）。`Fail` 的语义见 turn-runtime.md 开头（`connection` = 发出之前失败，`timeout` = 结果未知）。

**取哪份剧本**（C1 v6.1 `CIMEDIC_SCRIPT_PATH` 可选；C8 U4-18、U4-19）：设置了 `CIMEDIC_SCRIPT_PATH` 时，所有 Goal 都用这一份（进程级覆盖）；否则按 Goal 的 `target.{fixture, scenario}`（由 `TurnIndexReader.targetOf` 读出）取经 `fixtures/TRUSTED.lock` 校验过的 fixture 清单（`manifest_sha256` 一致）里该场景的 `script`；`target.origin` 不是 `fixture`、或该场景没有 `script` → `failed(llm_unavailable, script_exhausted)`。`start()` 预先校验 `CIMEDIC_SCRIPT_PATH`（若设置）与锁文件里全部可信场景的剧本。剧本消费计数仍按 Goal 计。

**选择规则**：一轮的剧本索引 `k` = `TurnIndexReader.countTurnsStartedBefore(goal_id, phase, turn_id)`，即存储里该 Goal、该 phase 中、`goal_seq` 小于**本轮 `turn_id` 对应的 `agent.turn.started`** 的 started 事件数；存储里还没有本轮的 started（脱离 C4 单独调用 `runTurn` 的测试）时，取该阶段已有 started 的总数（空库为 0）。`TurnIndexReader` 与 `GoalView` 分开，不计入只读工具的调用数（D0 Q-C5-D-10）。取 `phases[phase][k]`；不存在 → `script_exhausted`；该条目写了 `attempt` 且不等于请求的阶段轮次编号 → `script_mismatch`。崩溃中断的那一轮也计入 `k`，同名阶段重入接着往后取。每一轮使用**独立的** faux 实例，按逻辑步顺序消费 `steps`，同一逻辑步内按尝试顺序消费 `attempts`。`provider_down: true` 时每一次补全尝试都返回 `http_503`；scripted 的计数在本地完成（D-10），不受 `provider_down` 影响，所以 scripted 模式下每轮的失败次数与没有计数调用时相同。

### Requirement: C5-SCR-01 scripted mode needs no API key
The system SHALL run with `CIMEDIC_LLM_PROVIDER=scripted` (with or without `CIMEDIC_SCRIPT_PATH`) without any provider key, through the same pi adapter path (pre-scan, validation, counting, budget gate, breaker, history sanitizing) as real providers.

#### Scenario: C5-SCR-01a scripted classify without any key
- GIVEN 环境中没有任何 `*_API_KEY`；剧本 `classify` 一条：第 1 步 `classify` 参数非法，第 2 步合法 `classify(small)`
- WHEN 运行这一轮
- THEN `decision classify(small)`；第 1 步 `tool_returned.ok: false`（走了严格校验路径）

### Requirement: C5-SCR-02 invalid or unreadable script fails at startup
The system SHALL validate the script in `start()` and make start-up exit with code 78 if it is invalid or unreadable.

#### Scenario: C5-SCR-02a broken scripts
- GIVEN 下表的剧本
- WHEN 经 `src/main.ts` 启动
- THEN 退出码 78，stderr 如表，不含绝对路径

Examples:

| 行 | 剧本 | stderr 含 |
|---|---|---|
| bad-error | 某个 `Fail` 为 `{"error":"http_418"}` | `invalid script` 与出错的 JSON 路径 |
| missing | `CIMEDIC_SCRIPT_PATH` 指向不存在的文件 | `script unreadable` |
| lock-mismatch | 不设 `CIMEDIC_SCRIPT_PATH`；某个可信场景的 fixture 清单内容与 `TRUSTED.lock` 的 `manifest_sha256` 不符 | `script manifest mismatch` |
| lock-bad-script | 不设 `CIMEDIC_SCRIPT_PATH`；某个可信场景的 `script` 文件不合法 | `invalid script` 与该场景 id |

### Requirement: C5-SCR-03 deterministic selection from stored state
The system SHALL select entries only by the selection rule above, so that the same stored snapshot yields the same entry in any process and at any time, regardless of other concurrent turns.

#### Scenario: C5-SCR-03a selection cases
- GIVEN 下表的剧本与存储状态
- WHEN 运行表中的轮次
- THEN 结果如表

Examples:

| 行 | 剧本 `phases` | 存储状态 / 运行 | 结果 |
|---|---|---|---|
| crashed | `classify: [small, large]` | `classify` 已有 2 个 started（第 1 个之后崩溃），本轮是第 2 个 | `classify(large)` |
| explicit | `dispatch: [{attempt:1,…被拒}, {attempt:2,…合法}]` | 依次运行 attempt 1、2 | 分别取第 1、2 条 |
| mismatch | `dispatch: [{attempt:2,…}]` | 运行 attempt 1 | `failed(llm_unavailable, script_mismatch)` |
| re-entry | `dispatch` 2 条 | large：第一次进入用掉第 1 条，第二次进入 | 取第 2 条 |
| exhausted | 只有 `classify` | 运行 `dispatch` | `failed(llm_unavailable, script_exhausted)` |
| two-processes | `classify: [small, large]` | 同一快照，两个独立进程各运行一次 | 两次 decision 的 JCS 字节相同 |
| stale-turn | `classify: [small, large]` | 旧轮 T1（第 1 个 started）读库被延迟，期间 T2（第 2 个 started）已写入 | T1 仍取第 1 条，T2 取第 2 条 |
| by-scenario | 不设 `CIMEDIC_SCRIPT_PATH`；场景 x 的剧本 `classify: [small]`，场景 y 的剧本 `classify: [large]` | 两个 Goal 分别指向 x、y，各运行 `classify` 一轮 | 分别得到 `classify(small)`、`classify(large)` |
| no-script | 不设 `CIMEDIC_SCRIPT_PATH`；Goal 的场景没有 `script` | 运行一轮 | `failed(llm_unavailable, script_exhausted)` |

### Requirement: C5-SCR-04 simulated provider errors drive the real path
The system SHALL turn `Fail` items, their `delay_ms` and `usage`, and `provider_down` into provider responses that pass through the same retry, deadline, budget, usage and circuit-breaker logic as real errors.

#### Scenario: C5-SCR-04a simulated errors
- GIVEN 下表剧本
- WHEN 运行
- THEN 结果如表

Examples:

| 行 | 剧本 | 结果 |
|---|---|---|
| all-fail | `classify: [{steps: [{attempts: [503,503,503,503]}]}]` | `failed(llm_unavailable, retries_exhausted)`；熔断计数 +4 |
| provider-down | `provider_down: true`；连续为两个 Goal 各运行第一轮，再为第三个 Goal 运行 | 第一个 4 次尝试后失败；第二个第 1 次尝试后熔断打开（累计 5 次）；第三个 `circuit_open`，faux 请求 0（PRD-S8b） |
| delayed-fail | 一个 `Fail` 带 `delay_ms: 2000`、`usage: (40,0)` | 2 s 后才返回该失败；`usage` 计入 `(40,0)` |
