# C5 specs: AgentRuntime turn behavior

端口形状以 C1 v4 `C1-CON-16 agent-runtime.v1` 为准（下面只是便于阅读的摘要，不是可运行代码）：

```
runTurn(req: TurnRequest & {signal, onEvent}) → Promise<TurnResult>    // 从不 reject
onEvent(e: TurnEvent, sink_signal: AbortSignal) → Promise<void>          // sink_signal：C5 放弃这次落库时被中止（U4-3）
TurnRequest = {goal_id, turn_id, phase, attempt, awaiting_seq, allowed_tools, tool_mode?: normal|narrowed,
               context: {prompt_version, system, user}, budget_remaining_tokens, deadline_ms}
TurnEvent   = {kind: tool_called|tool_returned, step: 1..8, tool, preview, ok?}
TurnResult  = {kind: decision, decision, usage, prompt_version}
            | {kind: failed, failure: agent_step_limit|invalid_decision|llm_unavailable, detail, invalid_args_preview, usage}
            | {kind: aborted, abort_reason: turn_timeout|kill|runaway|lease_lost|shutdown|event_sink_failed|event_sink_timeout, usage}
```

`TurnEvent.preview` 的上限：`tool_called` ≤ 8 KiB（对齐 `agent.tool.called.args_preview`），`tool_returned` ≤ 2 KiB（对齐 `agent.tool.returned.result_preview`）；发回供应商的工具结果另按回放形式（design.md D-11），不受这两个上限限制（D0 Q-C5-D-09）。断言里的「GoalView 调用数」只统计 4 个只读工具方法；scripted kind 选剧本条目用的是独立的 `TurnIndexReader`，不计入（Q-C5-D-10）。

除非另有说明，场景都用 `scripted` kind（pi 适配器 + 每轮独立的 faux 实例）驱动，被测入口是 `src/reasoning/index.ts`；「faux 收到 N 次请求」与 span 中的逻辑步数、请求尝试数是断言手段。剧本 `Fail` 的语义：`http_*` = 供应商明确拒绝；`connection` = 请求**发出之前**连接失败（可证明未被处理）；`timeout` = 请求已发出、结果未知。需要注入 pi 内部故障的场景用 `src/reasoning/testing.ts`；需要启动进程的场景（退出码 78）用 `src/main.ts` 测试装配。

### Requirement: C5-RT-01 a turn never throws and every result is a valid contract value
The system SHALL resolve `runTurn` for every outcome without rejecting, and every `TurnResult` and `TurnEvent` it produces SHALL validate against C1 `agent-runtime.v1`.

#### Scenario: C5-RT-01a tool exception becomes a tool error
- GIVEN 剧本第 1 步调用 `get_goal`，fake `GoalView` 在该调用中抛普通 Error；第 2 步合法 `classify`
- WHEN 调用 `runTurn`
- THEN 结果 `kind: decision`；`tool_returned(step 1)` 为 `ok: false`，`preview` 以 `store_unavailable` 开头，不含异常 message 和堆栈

#### Scenario: C5-RT-01b adapter internal error fails closed
- GIVEN 测试钩子让适配器在 `finishTurn` 中抛异常
- WHEN 调用 `runTurn`
- THEN `failed, failure: llm_unavailable, detail: adapter_internal_error`；没有 decision（C4 写 `agent.turn.failed{kind: adapter_error}`，C3 停为 `internal_error`，R31）

#### Scenario: C5-RT-01c all results of the acceptance run validate
- GIVEN 全部 C5 场景运行时产出的 `TurnResult` 与 `TurnEvent`（测试统一收集）
- WHEN 逐个用 C1 校验器校验
- THEN 全部通过；`kind` 三种、`failure` 三种、`abort_reason` 七种、`detail` 中本规格用到的每一种都至少出现一次

### Requirement: C5-RT-02 context verbatim, unique turn ids, replayable sanitized history
The system SHALL send `req.context` unchanged as the first part of every request; report `prompt_version` equal to `req.context.prompt_version`; resolve a second concurrent call with an already-active `turn_id` immediately as `aborted(shutdown)` with an error log `duplicate_turn_id` and no request, leaving the first turn unaffected; and rebuild, for every request, the history sent back to the provider in the replay form of design.md D-11 (host-assigned tool-call ids, advertised tool names only, arguments as valid JSON with per-string redaction and size limits, full C5 tool-result text ≤ 16 KiB, redacted assistant text ≤ 2 KiB per step).

#### Scenario: C5-RT-02a provider receives exactly the built context
- GIVEN `ContextBuilder.build` 的输出 X（`prompt_version: p1`），剧本第 1 步合法 `classify`
- WHEN 以 `context: X` 调用 `runTurn`
- THEN faux 收到的 system 与 user 和 X 逐字节相同；结果 `prompt_version: p1`

#### Scenario: C5-RT-02b duplicate turn id does not disturb the first turn
- GIVEN `turn_id: T` 的一轮正在进行（faux 第 1 步延迟 2 s 后给出合法 `classify`）
- WHEN 同一进程再以 `turn_id: T` 调用
- THEN 第二次立即解决为 `aborted(shutdown)`，并有一条 error 日志 `duplicate_turn_id`；faux 没有收到第二次调用的请求；第一轮照常以 `decision` 解决

#### Scenario: C5-RT-02c replayed history on both real providers
- GIVEN 本地录制服务分别作为 `anthropic` 与 `openai` 后端（`CIMEDIC_TEST_LLM_BASE_URL`）；SecretProvider 里有合成密钥 K
- WHEN 按下表运行一轮（每行三步：前两步如表，第三步合法决定），录制第 2 次与第 3 次请求的完整请求体
- THEN 两个 provider 上都满足表中断言；两次补全请求体与对应的计数请求体都不含 K 的任何 ≥ 8 字节片段（属性名、值、工具名、id 全部检查）；该轮的 `TurnEvent.preview`、`invalid_args_preview`、日志与 span 也不含 K；每个回放的工具调用都能与其结果按 id 对上；请求体按该 provider 的协议可解析

Examples:

| 行 | 前两步 | 第 2、3 次请求体断言 |
|---|---|---|
| text | 第 1 步回复文字含 K | assistant 文字含 `[REDACTED:known_secret]` |
| blocked-args | 第 1 步 `dispatch.objective` 含 K、`scope_globs` 为空（被拒） | 回放的参数是合法 JSON，objective 已脱敏 |
| pi-error | 测试钩子让 pi 生成含原始参数回显的错误文本 | 只出现 C5 的结果文本 `pi_rejected…`，不出现 pi 原始错误文本 |
| long-args | 第 1 步 `read_evidence` 的 `pointer` 后附 20 KiB 垃圾字段（被拒） | 回放参数为合法 JSON：单个字符串截到 1 KiB，整体超过 4 KiB 时为 `{"_omitted":"<n> bytes"}` |
| long-result | 第 1 步 `read_evidence` 返回接近 16 KiB 的结果 | 回放的工具结果是完整 C5 结果文本（≈ 16 KiB），不是 8 KiB 的审计预览 |
| provider-ids | faux 返回的工具调用 id 为 `toolu_` + K | 回放里的 id 为宿主分配的 `c1_0` 形式，不含 K |
| unknown-name | 第 1 步调用名为 `run_shell_` + K 的工具 | 回放的工具名为 `unknown_tool`，参数为 `{"_omitted":"unknown_tool"}`，结果为 `tool_not_allowed` |
| extra-key | 第 1 步 `read_evidence` 的参数多一个属性，属性名就是 K（被拒） | 回放参数只有 schema 声明的 `pointer`、`max_lines` 和 `"_dropped":1`；`tool_returned` 的错误路径写 `/args/<extra#1>` |
| nested-key | 第 1 步 `submit_plan.steps[0]` 里多一个属性名为 K 的属性（被拒） | 回放的 `steps[0]` 只有 schema 声明的属性和 `"_dropped":1`；错误路径写 `/args/steps/0/<extra#1>` |
| escaped-secret | SecretProvider 里另有一个含 `"` 与 `\` 的合成 token K2（C1 允许的合法字符）；第 1 步 `dispatch` 的 `objective` 含 K2、`scope_globs` 为空（被拒），同时多一个属性名含 K2 的属性 | 第 2、3 次补全与计数请求体、`tool_called.preview`、`invalid_args_preview`、日志、span 里，既没有 K2 原文，也没有它经 JSON 转义后的形式；`objective` 处为 `[REDACTED:known_secret]` |

### Requirement: C5-TURN-01 at most eight logical steps
The system SHALL count a logical step when its first request attempt is actually sent, send at most 8 logical steps, advertise on the 8th only the decision tools of the turn, and execute no tool call that was not advertised in its step.

#### Scenario: C5-TURN-01a decision on step three ends the turn
- GIVEN 剧本：`get_goal`、`read_evidence`、`classify(small)`
- WHEN 调用 `runTurn`（phase `classify`）
- THEN `kind: decision`；faux 收到 3 次请求；`onEvent` 依次收到 3 对 `tool_called`/`tool_returned`

#### Scenario: C5-TURN-01b step limit reached and the hidden read tool is not run
- GIVEN 剧本 8 步都只调用 `get_goal`
- WHEN 调用 `runTurn`
- THEN `failed(agent_step_limit, step_limit)`；faux 恰好 8 次请求；`GoalView` 调用计数 7；第 8 次 `tool_returned.preview` 以 `tool_not_allowed` 开头

#### Scenario: C5-TURN-01c last step advertises only decision tools
- GIVEN 剧本前 7 步只调用只读工具；phase `dispatch`，`allowed_tools: [dispatch, stop]`
- WHEN 第 8 次逻辑请求发出
- THEN 该请求的工具列表恰好是 `dispatch`、`stop`；前 7 次是 4 个只读工具加这 2 个

### Requirement: C5-TURN-02 batch verdict and exactly one decision
The system SHALL decide each complete model reply by the pre-scan priority of design.md D-2 before any of its tool calls executes, treat the pre-scan verdict as authoritative (pi's own rejection can only make it stricter), emit a `tool_called` and a `tool_returned` with `ok: false` and the verdict code for every refused call in call order (`invalid_args_preview` is null for `multiple_decisions`), produce at most one Decision per turn, and when steps run out report `invalid_decision/invalid_arguments` if any decision call in the turn was refused, otherwise `agent_step_limit/step_limit`.

#### Scenario: C5-TURN-02a reply verdicts
- GIVEN 下表剧本，phase `classify`，`allowed_tools: [classify, stop]`
- WHEN 调用 `runTurn`
- THEN 结果、该回复的 `tool_returned` 序列、`GoalView` 调用数、faux 请求数如表

Examples:

| 行 | 剧本 | 结果 | 该回复的 `tool_returned`（按调用顺序） | GoalView | faux |
|---|---|---|---|---|---|
| two-decisions | 一条回复：`classify(small)` + `stop(bad_input)` | `failed(invalid_decision, multiple_decisions)` | 两条，都 `ok:false`，preview 以 `multiple_decisions` 开头 | 0 | 1 |
| read-plus-two | 一条回复：`get_goal` + `classify` + `stop` | 同上 | 三条，都 `ok:false`，以 `multiple_decisions` 开头 | 0 | 1 |
| valid-plus-invalid | 一条回复：合法 `classify` + 缺 `summary` 的 `stop` | 同上 | 两条，都 `ok:false`，以 `multiple_decisions` 开头 | 0 | 1 |
| read-plus-one | 一条回复：`get_goal` + `classify(large)` | `decision classify(large)` | `get_goal` ok；`classify` 为 `decision recorded` | 1 | 1 |
| text-then-decision | 第 1 步只回文字；第 2 步 `classify` | `decision`；第 2 次请求末尾有含 `exactly one decision tool` 的宿主提醒 | 第 1 步无 | 0 | 2 |
| not-allowed | 第 1 步 `dispatch(...)`；第 2 步 `classify` | `decision` | 第 1 步一条 `ok:false`，`tool_not_allowed` | 0 | 2 |
| corrected | 第 1 步 `classify` 的 `size` 为 `"medium"`；第 2 步合法 | `decision`（第 2 步的值） | 第 1 步一条 `ok:false`，`invalid_arguments: /args/size` | 0 | 2 |
| pi-rejects-after-prescan | 第 1 步合法 `classify`，测试钩子让 pi 拒绝它；第 2 步合法 `classify(large)` | `decision classify(large)` | 第 1 步一条 `ok:false`，`pi_rejected` | 0 | 2 |

#### Scenario: C5-TURN-02b failure kind when steps run out
- GIVEN 下表的剧本
- WHEN 调用 `runTurn`
- THEN 结果如表；`invalid_args_preview` 是最后一次被拒参数的回放形式（≤ 2 KiB），否则为 null

Examples:

| 行 | 剧本 | 结果 | 每步的 `tool_returned` |
|---|---|---|---|
| invalid-args | 8 步都是 `classify` 且 `size: 42` | `failed(invalid_decision, invalid_arguments)`，`invalid_args_preview` 含 `"size":"<type:number>"`（只留类型，不留模型给的值） | 8 条 `ok:false`，`invalid_arguments` |
| text-only | 8 步都只回文字 | `failed(agent_step_limit, step_limit)`，`invalid_args_preview: null` | 无 |
| pi-rejected | 8 步都是 pi 早期拒绝的决定调用（测试钩子） | `failed(invalid_decision, invalid_arguments)` | 8 条 `ok:false`，`pi_rejected` |
| raw-unavailable | 第 1 步决定调用，测试钩子让原始参数取不到 | 第 1 步即结束：`failed(invalid_decision, raw_args_unavailable)`，faux 1 次 | 1 条 `ok:false`，`raw_args_unavailable` |

### Requirement: C5-TURN-04 abort takes priority and the deadline gates every attempt
The system SHALL, once aborted by the caller's signal or by `deadline_ms`, send no further requests, invoke `onEvent` no more (aborting the `sink_signal` of any call still pending), return no Decision even if one was captured, discard late replies and late `GoalView` results, and resolve within 1 s as `aborted` with `abort_reason` = `String(signal.reason)` when it is one of the seven contract values, `turn_timeout` for the deadline, and `shutdown` otherwise. The deadline gate: the first attempt of the turn is sent only if ≥ 1 s remains (its timeout is the remaining time minus 0.5 s); any later attempt or logical step is started only if ≥ 5 s remain; a blocked attempt ends the turn at once as `aborted(turn_timeout)`.

#### Scenario: C5-TURN-04a abort and deadline cases
- GIVEN 下表的状态
- WHEN 按表中方式中止或等待截止
- THEN 1 s 内（截止类在截止后 1 s 内）解决为表中结果；之后 faux 不再收到请求、`onEvent` 不再被调用、没有 decision

Examples:

| 行 | 状态 | 中止方式 | 结果 |
|---|---|---|---|
| in-flight | 第 1 步回复延迟 10 s | `signal.abort("turn_timeout")` | `aborted(turn_timeout)`；10 s 时迟到回复不产生事件 |
| back-off | 第 1 次尝试 `http_500` 后退避中 | `"kill"` | `aborted(kill)`，faux 1 次 |
| pre-aborted | 调用前已中止 | `"kill"` | `aborted(kill)`，faux 0 次 |
| runaway | 第 1 步回复延迟 10 s | `"runaway"` | `aborted(runaway)` |
| on-event | `onEvent(tool_returned)` 永不解决 | `"kill"` | `aborted(kill)`；该次调用的 `sink_signal` 已中止 |
| captured | 决定已被预扫描捕获、尚未解决 | `"kill"`（测试钩子触发） | `aborted(kill)`，无 decision |
| goal-view | `get_goal` 的 `GoalView` 调用 3 s 后才返回 | 500 ms 时 `"lease_lost"` | `aborted(lease_lost)`；3 s 时迟到的结果不产生 `tool_returned` |
| unknown-reason | 第 1 步延迟 | `signal.abort(new Error("x"))` | `aborted(shutdown)` |
| deadline-tiny | `deadline_ms: 300` | 不中止 | 立即 `aborted(turn_timeout)`，faux 0 次（剩余不足 1 s，首次尝试不发） |
| deadline-in-flight | `deadline_ms: 2000`，第 1 步回复延迟 10 s | 不中止 | 约 2 s 时 `aborted(turn_timeout)`，faux 1 次 |
| deadline-retry | `deadline_ms: 3000`；第 1 次尝试 2 s 后返回 `http_503` | 不中止 | 重试不发起（剩余 < 5 s），立即 `aborted(turn_timeout)`，faux 1 次 |

#### Scenario: C5-TURN-04b event sink failure ends the turn
- GIVEN 下表的 `onEvent` 行为
- WHEN 调用 `runTurn`
- THEN 结果如表；之后不再调用 `onEvent`、不再发请求、没有 decision

Examples:

| 行 | `onEvent` | 结果 |
|---|---|---|
| rejected | 第一次 `tool_called` 就 reject | `aborted(event_sink_failed)` |
| slow | 每次耗时 3 s | 约 2 s 后 `aborted(event_sink_timeout)`；该次的 `sink_signal` 已中止 |

### Requirement: C5-TURN-05 usage accounting is conservative
The system SHALL report `usage` as the sum, over all request attempts, of the provider-reported usage when present, `reserved_input` (design.md D-10) for failed responses without usage, and `reserved_input + maxTokens` for attempts whose outcome is unknown.

#### Scenario: C5-TURN-05a usage per attempt type
- GIVEN 下表剧本（usage 写在剧本的 Reply 或 Fail 上）
- WHEN 调用 `runTurn`
- THEN `usage` 等于表中值（scripted 的计数按 D-10 定义为 payload 的 JCS 字节数，测试按同一定义算出 `reserved_input`）

Examples:

| 行 | 剧本 | 结果与 `usage` |
|---|---|---|
| three-steps | 三步回复 usage `(100,20) (50,5) (30,3)` | `decision`；`(180, 28)` |
| failed-turn | 8 步只回文字，每条 `(10,1)` | `failed(agent_step_limit)`；`(80, 8)` |
| retried-with-usage | 第 1 步：两次 `http_503` 各带 `(40,0)`，第三次成功 `(50,5)` | `decision`；`(130, 5)` |
| failed-no-usage | 第 1 步：一次 `http_503`（无 usage），第二次成功 `(50,5)` | `decision`；`(reserved_input₁ + 50, 5)` |
| unknown-outcome | 第 1 步：一次 `timeout` | `failed(llm_unavailable, retries_exhausted)`（结果未知不自动重试）；`(reserved_input₁, maxTokens₁)` |

### Requirement: C5-BUD-01 hard token budget before every attempt
The system SHALL, before the first attempt of each logical step, build the complete request payload and obtain its input-token count from `LLMProvider.countInputTokens` on that same payload (retries of the step reuse that count); send an attempt only if the count was obtained, the sent body equals the counted payload, `maxTokens` ≥ 256, and the tokens already counted in the turn (each earlier reply replaced by its **actual** reported usage) + `reserved_input` + `maxTokens` ≤ `budget_remaining_tokens − guard_tokens`, with `reserved_input = count + max(margin_abs, ceil(count × margin_pct / 100))` (design.md D-10); otherwise send nothing and end the turn as `failed(llm_unavailable, budget_insufficient)` (budget), `failed(llm_unavailable, retries_exhausted)` (count unavailable) or `failed(llm_unavailable, adapter_internal_error)` (payload mismatch); and, whenever a reply reports more input than its `reserved_input` or more output than its `maxTokens`, end the turn before any further request as `failed(llm_unavailable, adapter_internal_error)` while reporting the actual usage.

#### Scenario: C5-BUD-01a budget cases
- GIVEN 下表的 `budget_remaining_tokens` 与剧本（scripted 的计数按 D-10 定义；真实 provider 的行经本地录制服务，计数接口与补全接口按表返回**录制的供应商响应**）；`guard_tokens = 2048`、`margin_abs = 512`、`margin_pct = 10`
- WHEN 调用 `runTurn`
- THEN 结果、计数请求数、补全请求数与 `usage` 如表；除 over-count-beyond-guard 行外，所有行都满足 `usage.input_tokens + usage.output_tokens ≤ budget_remaining_tokens`

Examples:

| 行 | 预算与剧本 | 结果 | 计数 | 补全 |
|---|---|---|---|---|
| exact-fit | 预算恰好等于 `guard_tokens + 第 1 次的 reserved_input + maxTokens`；回复 usage 等于这个预留 | `decision`（若第 1 步即决定） | 1 | 1 |
| mid-turn | 预算（扣除保护带后）能容下两次的预留；每步只读调用，每条回复的实际用量等于其预留 | `failed(llm_unavailable, budget_insufficient)` | 3 | 2 |
| first-too-big | 预算 10 | `failed(llm_unavailable, budget_insufficient)`，`usage (0,0)` | 1 | 0 |
| retry-too-big | 第 1 次 `http_503`（按 `reserved_input` 计），剩余不足再来一次 | `failed(llm_unavailable, budget_insufficient)` | 1 | 1 |
| small-output | 计数后剩余只够 `maxTokens < 256` | `failed(llm_unavailable, budget_insufficient)` | 1 | 0 |
| count-unavailable | `anthropic` 录制服务的计数接口连续返回 503 | `failed(llm_unavailable, retries_exhausted)`，span 记 `count_failed` | 3 | 0 |
| tools-change | 前 7 步只读调用，第 8 步工具表收窄 | 第 8 次计数请求里的 `tools` 与第 8 次补全请求的 `tools` 相同（都只有决定工具） | 8 | 8 |
| payload-identity | 测试钩子让补全请求的 `messages` 与计数时不同 | `failed(llm_unavailable, adapter_internal_error)`，span 记 `payload_mismatch` | 1 | 0 |
| retry-reuses-count | 第 1 步：一次 `http_503`，第二次成功 | `decision`；第二次尝试没有新的计数请求 | 1 | 2 |
| over-count-within-guard | 录制响应：第 1 步回复报告的输入比 `reserved_input` 多 100（< 保护带）；剧本第 2 步本应继续 | 第 2 步不发：`failed(llm_unavailable, adapter_internal_error)`，span 记 `bound_violated`；`usage` 是实际值，且 ≤ `budget_remaining_tokens` | 1 | 1 |
| over-count-beyond-guard | 录制响应：第 1 步回复报告的输入比 `reserved_input` 多 `guard_tokens + 1000` | 同上一行；`usage` 如实报告实际值（此时超过 `budget_remaining_tokens`，由 C3 按实际结算） | 1 | 1 |

### Requirement: C5-LLM-01 attempt timeout, retry and caps
The system SHALL give each attempt at most 60 s (bounded by the deadline gate of C5-TURN-04), retry within the same logical step up to 3 more times with jittered exponential back-off only when the provider explicitly answered HTTP 429 or 5xx or the connection failed before the request was sent, never retry an attempt whose outcome is unknown (timeout or connection loss after sending), not retry other 4xx, never exceed 16 attempts per turn, stop retrying as soon as the provider's breaker is open, and report `failed(llm_unavailable, …)` with detail `auth_failed` for 401/403, `retries_exhausted` for exhausted retries, for unknown outcomes and for other 4xx (no retry; the HTTP status goes to the span), `attempt_cap` for the cap, and `circuit_open` whenever retrying stopped because the breaker opened.

#### Scenario: C5-LLM-01a retry outcomes
- GIVEN 下表剧本（必要时测试配置缩短超时）
- WHEN 调用 `runTurn`
- THEN 结果与 faux 请求数如表（`connection` 发生在发出之前，faux 不计数，录制服务的连接尝试计数为准）

Examples:

| 行 | 剧本 | 结果 | faux |
|---|---|---|---|
| transient | 第 1 步：503、503、合法 `classify` | `decision` | 3 |
| exhausted | 第 1 步：429 × 4 | `failed(llm_unavailable, retries_exhausted)`，span 记 HTTP 429 | 4 |
| auth | 第 1 步：401 | `failed(llm_unavailable, auth_failed)` | 1 |
| other-4xx | 第 1 步：录制服务返回 400（剧本不能表达 400，此行经 `CIMEDIC_TEST_LLM_BASE_URL` 驱动） | `failed(llm_unavailable, retries_exhausted)`，span 记 HTTP 400，不重试 | 1 |
| timeout-no-retry | 尝试超时设 200 ms；第 1 次回复延迟 1 s | `failed(llm_unavailable, retries_exhausted)`，span 记 `unknown_outcome` | 1 |
| pre-send-connection | 第 1 步：`connection`、`connection`、合法 `classify` | `decision`（连接尝试 3 次） | 1 |
| last-step | 前 7 步各一次成功的只读调用；第 8 步 503 × 3 后合法 | `decision`；span：逻辑步 8、尝试 11 | 11 |
| cap | 前 4 步每步 503 × 3 后成功的只读调用；第 5 步本应合法 | `failed(llm_unavailable, attempt_cap)`；span：逻辑步 4、尝试 16 | 16 |
| breaker-during-back-off | 第 1 次 503 后退避；退避期间另一轮使同 provider 熔断打开 | 不再重试，`failed(llm_unavailable, circuit_open)` | 1 |
| network-completion-503 | `anthropic` 录制服务：计数接口正常，补全接口每次 503（C8 网络层故障的 `completion` 模式） | `failed(llm_unavailable, retries_exhausted)`；计数请求 1 次；熔断 +4 | 4 |
| network-all-503 | `anthropic` 录制服务：计数与补全接口都返回 503（C8 网络层故障的 `all` 模式） | `failed(llm_unavailable, retries_exhausted)`，span 记 `count_failed`；计数请求 3 次；熔断 +3 | 0 |

#### Scenario: C5-LLM-01b PRD-S8 outage on the first turn
- GIVEN 剧本 `classify` 阶段第 1 步 503 × 4
- WHEN 调用 `runTurn`
- THEN `failed(llm_unavailable, retries_exhausted)`；没有 decision（C8 断言之后 `stopped(llm_unavailable)` 且没有 `task.created`）

#### Scenario: C5-LLM-01c PRD-S8c outage in a later phase
- GIVEN 剧本 `classify`、`dispatch` 两轮成功；`finalize` 阶段第 1 步 503 × 4
- WHEN 运行 `finalize` 这一轮
- THEN 结果与 C5-LLM-01b 形状相同

### Requirement: C5-LLM-02 circuit breaker per provider per host
The system SHALL keep one breaker per provider per host process in a `BreakerRegistry` shared by all runtime instances of that process; count and reset failures by the table in C5-LLM-02a; open after 5 consecutive counted failures; short-circuit while open or while the single half-open probe slot is taken; after 30 s let exactly one probe through, claiming the slot atomically **only immediately before sending** (after the deadline, budget and credential checks pass); release the slot without state change if the probe is not sent; close on probe success, reopen on probe failure; ignore effects of results from attempts started in an older generation; and on probe abort return to `open` with zero remaining wait.

#### Scenario: C5-LLM-02a what counts
- GIVEN 熔断为 `closed`，连续计数为 0；剧本 `Fail` 不能表达的状态码（502、403、400、404）经本地录制服务（`CIMEDIC_TEST_LLM_BASE_URL`）驱动
- WHEN 发生下表的结果
- THEN 计数变化如表

Examples:

| 行 | 结果 | 计数 |
|---|---|---|
| http-5xx | 500、502、503 | +1 |
| http-429 | 429 | +1 |
| timeout | 尝试超时（结果未知） | +1 |
| connection | 发出之前连接失败 | +1 |
| count-failure | 计数调用返回 429、5xx、超时或连接错误 | +1（计数与补全共用一个熔断） |
| auth | 401、403（连续 5 次仍是 `auth_failed`，不会变成 `circuit_open`） | 不变 |
| other-4xx | 400、404 | 不变 |
| not-sent | 凭证缺失、预算不足、截止门、`script_exhausted`、`script_mismatch`、适配器内部错误、中止 | 不变 |
| success | 任意成功解析的回复 | 清零（失败 4 次 → 成功 → 再失败 4 次：仍 `closed`） |

#### Scenario: C5-LLM-02b opens and short-circuits, including a new goal (PRD-S8b)
- GIVEN 同一进程：第一轮 500 × 4；第二轮第一次尝试 500（累计第 5 次）
- WHEN 第二轮继续，再为一个**新 Goal** 运行第一轮
- THEN 第二轮不再重试，`failed(llm_unavailable, circuit_open)`；新 Goal 这一轮立即 `failed(llm_unavailable, circuit_open)`，faux 0 次

#### Scenario: C5-LLM-02c half-open behaviour
- GIVEN 熔断已打开，注入的单调时钟前进 30 s
- WHEN 按下表运行
- THEN 结果如表

Examples:

| 行 | 运行 | 结果 |
|---|---|---|
| probe-success | 一轮，第 1 次尝试成功 | 该轮 `decision`；下一轮正常发请求 |
| probe-failure | 一轮，第 1 次尝试 500 | 该轮 `failed(llm_unavailable, circuit_open)`，不再重试；下一轮 `circuit_open` |
| concurrent | 两个 Goal 的两轮经屏障同时开始，探测延迟 500 ms 后成功 | 探测完成前 faux 恰好 1 次；另一轮 `circuit_open` |
| old-generation | 一个在 `closed` 时发出的请求被延迟；期间熔断打开；之后它成功返回 | 熔断仍 `open` |
| probe-abort | 探测进行中该轮被中止 | 下一轮立即可以发出新探测 |
| aborted-probe-late | probe-abort 之后，被中止的那个探测的回复迟到并成功 | 不改变当前状态 |
| zero-outbound | 一轮在预算门（或凭证检查）处结束、从未发出请求；随后另一轮 | 第一轮 `budget_insufficient`（或 `credential_missing`），不占探测位；第二轮发出探测 |

#### Scenario: C5-LLM-02d per provider and shared within a host
- GIVEN provider A 的熔断已打开
- WHEN 用 provider B 运行一轮；再用同进程另一个由工厂新建的 A 的 runtime 实例运行一轮
- THEN B 正常发请求；新的 A 实例立即 `circuit_open`

### Requirement: C5-LLM-03 explicit credentials only, verified on the real provider path
The system SHALL send provider credentials taken from SecretProvider before each attempt, prevent pi from resolving credentials from `process.env`, set temperature 0, send nothing when SecretProvider has no value, keep credentials out of results, events, logs and spans, and register only `anthropic`, `openai`, `scripted` (and `fake` in test profile) in `LLMProviderFactory` (an unregistered kind is covered by C5-FAC-01b `unknown`; a provider value outside C1's enum is rejected earlier by C1-CFG-01 and not re-tested here).

#### Scenario: C5-LLM-03a explicit key wins over environment on each real provider
- GIVEN 录制服务；进程环境有合成 `ANTHROPIC_API_KEY`、`OPENAI_API_KEY`；SecretProvider 提供另外的合成值
- WHEN 分别以 `anthropic`、`openai` 运行一轮
- THEN 录制到的鉴权头（`x-api-key` / `Authorization`）等于 SecretProvider 的值；请求体 `temperature: 0`；任何请求里都没有环境里的合成值

#### Scenario: C5-LLM-03b missing credential sends nothing
- GIVEN 下表的凭证状态（环境里一直有合成 key）
- WHEN 运行一轮
- THEN 录制服务收到的请求数与结果如表

Examples:

| 行 | 凭证状态 | 请求数 | 结果 |
|---|---|---|---|
| first-attempt | SecretProvider 一开始就返回 undefined | 0 | `failed(llm_unavailable, credential_missing)` |
| mid-turn | 第一次尝试 503；第二次尝试前 SecretProvider 改为返回 undefined | 1 | `failed(llm_unavailable, credential_missing)` |

#### Scenario: C5-LLM-03c credentials absent from all outputs
- GIVEN C5-LLM-03a、03b 与一次 401 的运行
- WHEN 收集 `TurnResult`、`TurnEvent`、日志与 span 输出
- THEN 都不含任何合成 key 的 ≥ 8 字节片段

### Requirement: C5-ACL-01 no pi type in the public entry
The system SHALL NOT export any type whose declaration originates from `@earendil-works/*` from `src/reasoning/index.ts`. (The import restriction itself is C1-ARCH-06 and is not re-tested here.)

#### Scenario: C5-ACL-01a public entry exposes no pi type
- GIVEN 编译后的 `src/reasoning/index.ts` 声明文件
- WHEN 用 TypeScript 编译器 API 列出导出符号及其类型引用的来源模块
- THEN 没有来源模块以 `@earendil-works/` 开头；导出含 `AgentRuntimeFactory`、`LLMProviderFactory`、`createStoreGoalView`、`ContextBuilder`，以及值为 `["get_goal","list_tasks","get_task_result","read_evidence"]` 的 `READ_ONLY_TOOL_NAMES`（C8 U4-27）

### Requirement: C5-FAC-01 factories follow the C1 factory rules
The system SHALL provide `AgentRuntimeFactory` (kinds `pi`, `scripted`, `fake`) and `LLMProviderFactory` (kinds `anthropic`, `openai`, `scripted`, `fake`) that pass the C1 factory contract template, do no I/O in `create()`, load and validate resources in `start()`, and release HTTP agents and in-flight requests in `dispose()`.

#### Scenario: C5-FAC-01a AgentRuntimeFactory contract
- GIVEN C1 的工厂契约测试模板
- WHEN 对 `AgentRuntimeFactory` 运行下表
- THEN 结果如表

Examples:

| 行 | 操作 | 结果 |
|---|---|---|
| each-kind | 用示例配置分别 `create` 三个 kind 并 `start()` | 都返回 `AgentRuntime`；`create()` 期间文件系统与网络调用计数为 0 |
| invalid | `scripted` 缺 `script_path` | `factory_invalid_config`，信息只含字段路径 |
| unknown | `create("gpt", …)` | `factory_unknown_kind` |
| fake-prod | `NODE_ENV=production` 时 `create("fake")` | `factory_fake_in_production` |
| bad-script | `scripted` 的剧本文件不合法 | `start()` 失败；经 `src/main.ts` 启动则退出码 78，错误含 `invalid script` 与出错路径 |
| dispose | `pi` 运行时有一个在途请求时 `dispose()` | 在途请求被取消，其 `runTurn` 解决为 `aborted(shutdown)`；之后打开连接数为 0 |

#### Scenario: C5-FAC-01b LLMProviderFactory contract
- GIVEN 同一模板
- WHEN 对 `LLMProviderFactory` 运行 each-kind、invalid（`anthropic` 缺 model）、unknown（`mistral`）、fake-prod、dispose 五行
- THEN 结果与 C5-FAC-01a 对应行相同

### Requirement: C5-GRD-01 cooperation with the runaway guard
The system SHALL, when `tool_mode` is `narrowed`, advertise on every step only the allowed decision tools among `finish` and `stop` (only `stop` if `finish` is not allowed) and no read-only tool; and SHALL make `tool_called.preview` the JCS form of the schema-projected arguments with every string value redacted before serialization (design.md D-11), truncated to fit 8 KiB, always followed by ` #` and the first 16 hex digits of the sha256 of the raw arguments' JCS text, so that identical calls give identical previews and calls differing anywhere give different previews (the Super-agent signature of R25).

#### Scenario: C5-GRD-01a narrowed mode offers only finish and stop
- GIVEN `tool_mode: narrowed`，phase `dispatch`（`allowed_tools: [dispatch, stop]`）；剧本第 1 步调用 `get_goal`，第 2 步 `stop`
- WHEN 调用 `runTurn`
- THEN 两次请求的工具列表都只有 `stop`；第 1 步结果 `tool_not_allowed`，`GoalView` 调用 0；结果 `decision stop`

#### Scenario: C5-GRD-01b previews are stable and discriminating
- GIVEN 剧本依次调用下表的参数
- WHEN 调用 `runTurn`
- THEN 预览关系如表

Examples:

| 行 | 两次调用的参数 | 两次 `tool_called.preview` |
|---|---|---|
| key-order | `{"pointer":P,"max_lines":10}` 与 `{"max_lines":10,"pointer":P}` | 逐字节相同 |
| value | `{"pointer":P,"max_lines":10}` 与 `{"pointer":P,"max_lines":11}` | 不同 |
| long-tail | 两个 20 KiB 的参数，只在第 15 KiB 处差一个字符 | 不同（末尾指纹不同）；都 ≤ 8 KiB |
| extra-only | 两次调用只在一个未声明属性的值上不同 | 不同（末尾指纹不同）；两个预览都不含该属性名和值，只有 `"_dropped":1` |

#### Scenario: C5-GRD-01c PRD-S15d repeated tool call script
- GIVEN 剧本 `classify` 阶段两条 Entry，每条 8 步都调用同一个 `get_goal()`（第 8 步只读工具不发布，该调用被拒）；`guard_repeat_tool_n = 8`（C3 V-6 的默认值，按阶段的这一次进入计数）；第三轮以 `tool_mode: narrowed` 运行，剧本仍调用 `get_goal()`
- WHEN 依次运行三轮（第一轮结束为 `agent_step_limit`，第二轮为同一阶段的 attempt 2），第三轮在第 1 步后由调用方以 `"runaway"` 中止
- THEN 前两轮全部 `get_goal` 的 `tool_called.preview` 逐字节相同，同一阶段这次进入内共有 ≥ 8 条相同签名（C3 的 `repeat_tool_signature` 可据此触发）；第三轮工具列表只有 `stop`，`get_goal` 结果为 `tool_not_allowed`，结果 `aborted(runaway)`
