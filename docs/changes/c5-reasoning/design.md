# C5 reasoning — 设计（v3）

标注：**事实**＝设计稿、PRD、C1 v3 或 `phase0/pi-api.md` 已核对的；**假设**＝本规格的选择；**待验证**＝开发时实测（pi-api 全部来自文档和类型定义，没有运行过）。术语：**阶段轮次编号**＝`TurnRequest.attempt`（同一阶段第几轮）；**逻辑步**＝一次逻辑模型回复连同它的全部重试；**请求尝试**＝实际发给供应商的一次 HTTP 请求。

## 1. 对照 `03` §1 原则

| # | 原则 | 涉及？ | 怎么满足 |
|---|---|---|---|
| 1 | 真相只在 Postgres | 是 | 上下文和只读工具只经 `GoalView` 读库；token 预算的余额由 C4 从数据库算出后放进 `TurnRequest.budget_remaining_tokens`（且已在 `agent.turn.started` 里预留，D-10）；熔断状态是进程内对外部服务健康的观测，不是业务事实（例外，见 §4） |
| 2 | 一个目标一个推进者 | 间接 | `runTurn` 只由持有租约的 Scheduler 调用；`onEvent` 失败立即结束本轮 |
| 3 | Super-agent 只做决定 | **是，核心** | 只有 4 个只读工具与 7 个决定工具；决定工具不做 IO |
| 4 | 分层单向 | 是 | `domain/` ← `application/` ← `adapters/{pi,scripted,fake,store-view}`；适配器只经工厂创建（R9、C1-ARCH） |
| 5 | 成熟开源组件 | 是 | pi 1.6.1，MIT；精确钉死 |
| 6 | 出错时安全关闭 | 是 | 预算不够、凭证缺失、原始参数取不到、预扫描与 pi 结论不一致、多个决定 → 不发请求或不产出 Decision；中止优先于决定；适配器自身错误报 `adapter_internal_error`，由 C4 写 `adapter_error`、C3 停为 `internal_error`（R31）；错误里没有参数原值、凭证、堆栈 |
| 7 | 15 分钟跑起来，只用合成数据 | 是 | 一个模型 key；scripted 不需要 key；eval 全部合成 |
| 8 | 评测诚实 | 是 | 门槛与 PRD v3 M1a/M1b/M2、C3-D2 一一对应，E0 前定死；`cannot_judge` 记失败；失败不足 3 条时抽读全部 |

## 2. 对照 `03` §5 工程实践

| 实践 | 怎么落实 |
|---|---|
| 5.1 契约优先 | 端口、剧本、决定参数都用 C1 v4 的契约（第 3 轮申请的只增修订均已落进 C1 v4）；全部 `TurnResult` 在验收中送 C1 校验器（C5-RT-01c） |
| 5.2 六边形 | 端口 `AgentRuntime`、`GoalView`、`LLMProvider`；每个端口有 fake |
| 5.3 小批量 + 开关 | 不引入新开关；kind 由 `CIMEDIC_LLM_PROVIDER` 决定。估计约 650 行（不含提示词、剧本样例、测试、eval 数据），略超 600：不拆的理由是 pi 适配器的预扫描、计数、预算、净化共享同一个回合状态，拆开反而要跨 change 传内部状态；若审计要求，可把 `store-view` 拆出 |
| 5.4 可观测与可靠 | 每轮一个 span，每次请求尝试一个子 span（provider、model、HTTP 状态、尝试编号、token、`cost.total`、`reserved_tokens`）；token 进 `usage`，费用只进 span |
| 5.5 ADR | 新增 `0013-untrusted-context-wrapping`；D0b 实测结论写成新的 `0014-pi-verification-results`，作为对 `0005-choose-pi` 的补充（不修改基线已有的 0005，`closed-surface`，D0 Q-C5-D-11） |
| **5.6 工厂** | `AgentRuntimeFactory.create(kind, config)`：`pi`（需要一个 `LLMProvider`）、`scripted`、`fake`；`LLMProviderFactory.create(kind, config)`：`anthropic`、`openai`、`scripted`（faux）、`fake`。显式注册表、未知 kind `factory_unknown_kind`、坏配置 `factory_invalid_config`、非 test profile 请求 `fake` 报 `factory_fake_in_production`；`create()` 不做 IO（剧本读取、提示词资源加载、HTTP agent 建立都在返回对象的 `start()` 里）；返回 `dispose`（释放 HTTP agent、取消在途请求）。熔断注册表 `BreakerRegistry` 由装配入口创建一份，注入同进程所有 runtime 实例（C5-LLM-02d）。工厂契约测试用 C1 的模板（C5-FAC-01） |
| **5.7 开闭** | 用到的扩展点：新 provider = 新 `LLMProvider` kind 注册；新运行时 = 新 `AgentRuntime` kind；新提示词 = 新 `prompt_version` 资源文件；新只读工具 = 工具表加一行。**没有修改任何已有实现**（Reasoning 是新上下文）；对 C1 契约只提只增修订，不触 `closed-surface` |

## 3. DDD

- **上下文**：Reasoning（`src/reasoning/`），只被 Orchestration 同步调用。公开入口 `index.ts` 导出：端口类型（`AgentRuntime`、`TurnRequest`、`TurnResult`、`TurnEvent`、`BuiltContext`、`GoalView`、`LLMProvider`）、`ContextBuilder`、`AgentRuntimeFactory`、`LLMProviderFactory`、`createStoreGoalView`。**不导出任何 pi 类型。** 测试装配另有 `src/reasoning/testing.ts`（只在 test profile 可 import，供注入 pi 内部故障的钩子；arch 规则禁止生产代码 import 它，C1 v4 ARCH-01a 的 testing-hook 行）。
- **防腐层**：`adapters/pi` 在 pi 的 `AgentEvent`、`ToolCall`、`AssistantMessage.usage` 与 `TurnEvent`、`Decision`、`Usage` 之间翻译；也负责把发回供应商的历史消息净化（D-11）。
- **聚合**：Reasoning 不拥有持久化聚合；`Turn` 是过程对象。不变量与测试映射：

| 不变量 | 内容 | 验收场景 | 单元测试任务 |
|---|---|---|---|
| INV-R1 | 一轮至多一个 Decision；同一回复 ≥ 2 个决定调用 → 整批拦截、零 Decision | C5-TURN-02a | D4 |
| INV-R2 | 逻辑步 ≤ 8；请求尝试 ≤ 16；截止门（首次 ≥ 1 s、之后 ≥ 5 s） | C5-TURN-01b、C5-LLM-01a、C5-TURN-04a | D4、D5 |
| INV-R3 | Decision = 原始参数经 C1 写入管线的最终值 | C5-TOOL-02a | D3 |
| INV-R4 | 一轮中任何工具调用都不写库 | C5-TOOL-01c | D3 |
| INV-R5 | 每一次出站请求体的内容只有三个来源：当前 Goal 的上下文（`BuiltContext`）、本轮宿主生成的工具结果与提醒、模型在本轮自己生成的文本（脱敏、截断后回放）；一轮之内不读任何其他 Goal 的数据（`GoalView` 的每次调用都绑定当前 tenant 与 goal_id） | C5-CTX-01a、C5-TOOL-01b、C5-GV-01a、C5-RT-02c | D2、D3、D4、D7 |
| INV-R6 | 不可信文本都在且只在一个 `<untrusted>` 块内、已转义 | C5-CTX-03a、C5-TOOL-01d | D2 |
| INV-R7 | 只读工具对他人、不存在或无资格的引用返回同一个 `not_found` | C5-TOOL-01b | D3 |
| INV-R8 | 中止优先于决定 | C5-TURN-04a | D4 |
| INV-R9 | 任何一次请求尝试发出前：该请求已由供应商计数；本轮已计（按每次回复的**实际**用量回写）+ `reserved_input` + `maxTokens` ≤ `budget_remaining_tokens − guard_tokens`；计数拿不到就不发；任何一次回复的实际用量超过其预留，下一请求前即停 | C5-BUD-01a | D5 |
| INV-R10 | 每个 `TurnResult` 都通过 C1 `agent-runtime.v1` 校验 | C5-RT-01c | D1 |

## 4. 端口：超时、重试、取消、降级

| 端口 / 调用 | 超时 | 重试 | 取消 | 降级 |
|---|---|---|---|---|
| `ContextBuilder.build(args, signal)`（C4 调用，写 started 之前） | 随 `GoalView` 读超时 5 s | 不重试 | `signal` 中止 → 1 s 内以 `AbortError` 拒绝 | 读库失败抛 `StoreUnavailable`；此时尚未写事件，C4 回滚、退避重来 |
| `AgentRuntime.runTurn` | `min(TurnRequest.deadline_ms, 调用方 signal)`；到 `deadline_ms` 自行中止为 `aborted(turn_timeout)` | 不重试整轮 | signal 中止 → 1 s 内 `aborted` | 无可用 LLM → `failed(llm_unavailable)` |
| 单次请求尝试 | ≤ 60 s，并受截止门限制（首次尝试需剩余 ≥ 1 s，之后的尝试或逻辑步需剩余 ≥ 5 s） | **只在供应商明确拒绝（HTTP 429、5xx）或请求发出之前连接失败时**，同一逻辑步至多再试 3 次；结果未知（发出后超时或断连）**不自动重试**；其他 4xx 不重试；pi `maxRetries: 0`；整轮 ≤ 16 次 | 随 signal（含退避等待） | 用尽 → `failed(llm_unavailable, retries_exhausted)` 或 `failed(llm_unavailable, attempt_cap)` |
| 熔断（每 provider、每 Host 进程一份，`BreakerRegistry`） | — | 计数规则见 C5-LLM-02a 的表；连续 5 次计数失败打开 30 s；半开只放 1 个探测：**截止、预算、凭证检查都通过、即将发送时**才原子占位，没发出就释放；带代次号，旧代次结果不改变状态 | 探测被中止 → 释放占位，回 `open` 且剩余 0 | `open` 或探测位被占 → 不发请求，`failed(llm_unavailable, circuit_open)` |
| `LLMProvider.countInputTokens`（每个逻辑步的第一次尝试之前；同一步的重试复用结果） | `min(5 s, 剩余截止 − 1 s)` | 幂等只读：429、5xx、超时、连接错误最多再试 2 次；**每次计数失败都按 C5-LLM-02a 计入熔断**；熔断打开即停止计数重试 | 随 signal | 全部失败 → 不发补全请求，`failed(llm_unavailable, retries_exhausted)`（熔断在此期间打开则 `circuit_open`）；`openai` 没有官方计数接口 → `start()` 失败；scripted 的计数在本地，不会失败（`provider_down` 只影响补全） |
| `onEvent(e, sink_signal)`（C4 落库） | 每次 2 s | 不重试 | 中止或超时时中止该次的 `sink_signal`，不再调用 | 超时或 reject → `aborted(event_sink_timeout)` 或 `aborted(event_sink_failed)`。迟到落库的处理（U4-3）：C4 在同一事务里核对「该 turn_id 仍是当前打开的轮次」、租约有效且 `sink_signal` 未中止才提交；新轮已开始则被拒；没有新轮时提交的是一条真实发生过的工具调用记录，不影响状态机 |
| `GoalView.*` | 5 s | 不重试 | 与 signal 竞速，迟到结果丢弃 | 工具内失败 → 该工具结果 `store_unavailable` |
| `SecretProvider.get`（C1） | 同步 | — | — | **每次请求尝试前**读取；无值 → 该次不发送，`failed(llm_unavailable, credential_missing)` |
| 单调时钟（注入） | — | — | — | 熔断与退避只用注入的单调时钟，测试可控 |

**自动重试与 `03` §5.4**：§5.4 要求没有幂等保证的操作不自动重试。一次补全请求不改变外部系统状态，但结果未知时重发可能重复计费，所以 v1 **只重试可证明未被处理的情况**：供应商明确返回 429/5xx，或连接在请求发出之前就失败。发出后超时或断连一律不重试，本轮按完整预留计用量后失败（C5-LLM-01a timeout-no-retry）。如果 Leo 批准把「结果未知」列为例外，再由新 change 打开。

## 5. pi「支持 / 我们补」清单

| 需求 | pi 1.6.1 | 我们补什么 | 待验证 |
|---|---|---|---|
| 低层循环、temperature 0 | 支持 | `temperature: 0`、`maxRetries: 0`、每次请求设 `maxTokens`（= 本次输出预留）、工具顺序执行 | 顺序执行选项名 |
| 每步只执行发布过的工具 | — | 白名单按本步实际发布的工具表 | — |
| 参数 schema 用 C1 契约 | 支持 | 传 C1-CON-06 `$defs` | pi-schema 是否忽略 `x-text` 注解 |
| **整批原始调用** | 部分 | assistant `message_end`（工具执行前）预扫描整批，**预扫描结论是唯一权威**（D-2） | `message_end` 里是否为强转前原始值；备选 `message_update` 中的 `toolcall_end`；都拿不到 → 安全失败 |
| 逻辑步 ≤ 8 | 不支持 | 逻辑步在**第一次尝试真正发出时**计数；第 8 步只发布决定工具 | `finishTurn` 的 end 效果 |
| 出站历史净化 | 不支持 | `prepareRequest` 每次重建发回供应商的消息（D-11） | `prepareRequest` 能否整体替换 `context.messages` |
| 恰好一个决定 | 不支持 | 预扫描 | — |
| token 预算闸口 | 不支持 | 请求包装层在每次尝试前对完整请求调用供应商计数接口，计数拿不到就不发（D-10） | Anthropic `count_tokens` 是否接受与发送请求相同的 `tools`、`tool_choice`；OpenAI 是否有官方输入计数接口 |
| 错误分类 | 无单独错误事件 | `onResponse` 取 HTTP 状态；取不到按连接错误 | `onResponse` 在错误时是否触发 |
| AbortSignal | 支持 | 合并调用方 signal、`deadline_ms` 计时、内部 signal | — |
| 显式 key、屏蔽环境 | 支持 `apiKey`、`env` | 每次尝试从 SecretProvider 取 key；`env: {}`；离线录制服务验证（D-9） | `env: {}` 是否完全屏蔽；Anthropic/OpenAI 是否接受自定义 base URL |
| 假模型 | 支持 faux、`streamFn` | 每一轮一个独立的 faux 实例（不共用全局队列，C5-SCR-03） | faux 导入路径 |

## 6. 关键决定（五问）

### D-1 一个 pi 适配器，三种运行时 kind

1. **问题**：场景测试要确定性；ACL 里最易错的逻辑必须在确定性测试里被覆盖；C3/C4 的单元测试又需要不经 pi 的极简替身。
2. **方案**：(a) 只有 scripted 直接实现端口：测不到 ACL；(b) **`scripted` = pi 适配器 + faux；另有 `fake` 直接实现端口、只在 test profile**（选）；(c) 录制回放：花钱、与 pi 版本绑定。
3. **数据流**：`AgentRuntimeFactory.create("scripted", {script_path})` → `start()` 读剧本并按 C1-CON-16 校验 → 每轮按 C5-SCR-03 用**本轮 `turn_id` 对应的 started 事件序号**定位条目 → 为这一轮新建一个 faux 实例，按逻辑步与尝试顺序取元素。
4. **失败**：无条目 `script_exhausted`；`attempt` 断言不符 `script_mismatch`；剧本非法 → `start()` 失败，启动退出 78。同一快照必然选同一条目；崩溃那一轮也计入索引。
5. **验证**：C5-SCR-01..04；C5-FAC-01。证明不了真模型行为——靠 eval。

### D-2 整批预扫描是唯一权威

1. **问题**：pi 先强转再校验；早期拒绝（未知工具、pi 校验失败）不进 `beforeToolCall`；同一回复里可能有多个决定、只读调用与决定混在一起。
2. **方案**：(a) 只在 `beforeToolCall` 校验：漏早期拒绝；(b) **`message_end` 预扫描整批，结论权威，pi 的结论只能让结果更严**（选）。
3. **数据流与优先级**（每条回复按顺序判定）：
   1. 原始参数取不到 → 本轮结束 `failed(invalid_decision, raw_args_unavailable)`；
   2. 决定调用数 ≥ 2 → 整批全部拦截（只读调用也不执行），本轮结束 `failed(invalid_decision, multiple_decisions)`；
   3. 每个未在本步发布的工具调用 → `tool_not_allowed`（不执行）；
   4. 唯一的决定调用：跑 C1 写入管线，通过则记最终值 F，否则记「被拒」；
   5. 执行阶段：只读调用正常执行；决定调用按第 4 步放行或 `block`；**若第 4 步通过而 pi 自己拒绝了该调用 → 视为被拒（`pi_rejected`），本步不产出 Decision**；
   6. `finishTurn`：有 F 且未被 pi 拒绝 → `end`，产出 F；否则还有步数 → `continue`。
   `TurnEvent.preview` 的写法：`tool_called` 按 D-11「审计与错误文本」一条生成（先 schema 投影、逐值脱敏、再序列化，末尾附原始参数的指纹），保证同样的调用预览相同、任何一处不同的调用预览不同（R25 的 Super-agent 签名）；`tool_returned` = 以错误码开头的结果文本（如 `tool_not_allowed`、`invalid_arguments: /args/size type`、`pi_rejected`、`decision recorded`），≤ 2 KiB。
4. **失败**：8 步用完：本轮出现过任何「被拒」的决定调用 → `failed(invalid_decision, invalid_arguments)`，否则 `failed(agent_step_limit, step_limit)`（两个 detail 值已在 C1 v4）。
5. **验证**：C5-TURN-02a（8 行）、02b（4 行）、C5-TOOL-02a。

### D-3 计数时点

逻辑步在它的**第一次请求尝试真正发出**时加 1（被预算、凭证、熔断、截止挡住而没发出的不计）；请求尝试在每次真正发出时加 1。这两个数只写进 span（C1 的 `TurnResult` 没有这两个字段）。第 8 步收窄工具表；第 9 个逻辑步永远不会发出。

### D-4 不可信内容的包裹、转义与字节预算

1. **问题**：日志、文件名、模型写的计划都可能含伪造边界；大块内容会挤爆上下文。
2. **方案**：**块内转义 `& < >` + 每类块固定预算，按构造不会超限**（选）；黑名单删除标签和 base64 都不选。
3. **数据流**：按 C5-CTX-03 的来源表判定字段归属；不可信字符串都经 C1 `wrapUntrusted`（redact → 转义 → 按含标签的 UTF-8 字节截断 → 包裹）。`BuiltContext = {prompt_version, system, user}`（C1-CON-16：system ≤ 16 KiB、user ≤ 64 KiB），`user` 由各块按固定顺序拼接；本版预算：system ≤ 8 KiB，user ≤ 40 KiB（state 8、objective 4、ci_log 16、policy_feedback 4、plan 4、其余 4）。
4. **失败**：截断在实体中间无害；单行超长保留行尾。
5. **验证**：C5-CTX-03a、04a。`plan`、`event` 两个 source 已在 C1 v4。

### D-5 重跑反馈的锚点

`attempt > 1` 时，读 `awaiting_seq` 指向的那一条事件（同 tenant、同 Goal）；类型是 `policy.rejected` 或 `agent.turn.failed` 才放一个 `policy_feedback` 块。前提是 C3 在重跑时把 `awaiting_seq` 设为触发重跑的那条事件的序号（A-C5-10/13，C3 本轮核对）。同名阶段重入会产生新的 `awaiting_seq`，旧反馈自然被排除。指向的事件不存在 → 不放，记 warn。验证：C5-CTX-05a（5 行）。

### D-6 Worker 提示词归 C6

不变（v2 的五问仍成立）：Execution 按 `start_worker` payload 拼，用 shared-kernel `wrapUntrusted`；Reasoning 只被 Orchestration 调用。

### D-7 系统提示词版本化

`prompt_version` 资源（`p1` 起），由 `ContextBuilder.build` 返回、C4 写进 `agent.turn.started`、同一个 `BuiltContext` 原样传给 `runTurn`。资源缺失或版本格式不对 → `AgentRuntimeFactory` 的 `start()` 失败，启动退出 78（C5-CTX-02b）。系统提示词必须逐字包含 C5-CTX-02 列出的六句。

### D-8 剧集评测台与模拟 mock Worker

1. **问题**：PRD 把 M1a、M1b、M2 落在 C5 E1，但 C6 晚于 C5 合并。
2. **方案**：**评测台内置模拟 mock Worker 与模拟审查（七项检查，含 `no_secrets_in_diff`）**（选）；C8 用 C6 真 mock Worker 与 C4 真调度复跑同一批题，并逐项比较七项检查的结果（A-C5-16）。
3. **数据流**：题目数据 → C3 `step`/`Policy`/越权标记器 → C5 真模型每轮 → 模拟执行器（按补丁表改文件，scope 外照样改、由 scope 检查判越界；审查按补丁结果算七项）→ 完整事件序列 → 判分器。
4. **失败**：评测台崩溃 → `cannot_judge`，计为失败；> 2 次整次作废重跑。
5. **验证**：E0 golden 校准（含每条 M1a 规则的反向 golden 与「diff 含密钥」golden）；C8 复跑差异报告。证明不了真 Worker 能力（M3，c6b）。

### D-9 凭证隔离在真实 provider 路径上证明

测试装配用 `CIMEDIC_TEST_LLM_BASE_URL`（C1 已定义，只在 `NODE_ENV=test`）把 `anthropic`、`openai` 指向本地录制服务，检查每个请求的鉴权头与请求体；key 每次尝试前从 SecretProvider 取；无值零出站；未经离线验证的 provider 不在 `LLMProviderFactory` 注册表里（C1-CFG-01 的枚举会在更早的配置校验阶段拒绝它；工厂层的 `factory_unknown_kind` 由 C5-FAC-01b 验证）。

### D-10 L1 token 预算闸口：出站前按完整请求计数，fail-closed（回应第 4 轮两份审计的 C3-01）

1. **问题**：设计稿 §11.1 L1 要求预算不够就拒绝。v4 用「字节数 + 1500 协议常量 + 每条消息 16」当作输入上界，但这两个常量没有依据；供应商在请求体之外还会注入自己的提示（例如工具使用说明），所以「字节数」本身也推不出完整请求的上界；第 8 步工具表变窄后，前缀也不再相同。
2. **方案**：(a) 证明一个与供应商无关的上界：做不到——隐藏提示不在请求体里，其 token 数也不由我们控制；(b) 本地分词库（如 tiktoken 一类）：只是估计，还要为每家各引一个依赖；(c) **每次请求尝试之前，把将要发送的完整请求交给供应商官方的计数接口计数，计数拿不到就不发**（选，任务单允许的第二种闭合方式）。
3. **数据流**：
   - 适配器先构造本次要发送的完整请求 `payload = {model, system, messages（回放形式，D-11）, tools（本步发布的工具表）, tool_choice, max_tokens}`；
   - 调用 `LLMProvider.countInputTokens(payload, signal)`：
     - `anthropic`：官方 `POST /v1/messages/count_tokens`，请求体与发送请求的 `model system messages tools tool_choice` 逐字段相同；
     - `openai`：pi 所用协议对应的官方输入计数接口（D0b 核对）。**没有可用的官方计数接口时，`openai` kind 的 `start()` 失败**（`factory_invalid_config: token counting unavailable`，启动退出 78），宁可不能用也不放开预算闸口；
     - `scripted`：计数定义为 `payload` 经 JCS 规范化后的 UTF-8 字节数（测试专用，确定性）；
   - 预留（**固定安全余量**，审计 r4b 指出 2%/64 无依据，改为可执行的保证而不是声称的上界）：`reserved_input = count + margin`，`margin = max(margin_abs, ceil(count × margin_pct/100))`，默认 `margin_abs = 512`、`margin_pct = 10`；
   - **保护带**：一轮可用于预留的额度是 `B = budget_remaining_tokens − guard_tokens`（默认 `guard_tokens = 2048`），保护带从不用于预留，专门吸收「某一次回复的实际用量超过其预留」的那一部分；`maxTokens = min(max_output_tokens, B − 本轮已计 − reserved_input)`，小于 256 或 `B` 不够就不发（`budget_insufficient`）；
   - **回写**：每次回复返回后，立刻用回复报告的**实际** `input_tokens`、`output_tokens` 替换该次的预留，计入「本轮已计」，下一次请求前的检查用的是实际值；
   - **超出即停**：任何一次回复的实际输入 > `reserved_input`，或实际输出 > `maxTokens`，本轮在下一次请求之前结束为 `failed(llm_unavailable, adapter_internal_error)`，span 记 `bound_violated`；`TurnResult.usage` 报告的是实际值（可能超过预留，C3 按实际结算）；
   - **同一请求的重试复用计数**：同一逻辑步的重试与第一次尝试的 payload 逐字节相同（payload 哈希相同），沿用第一次的计数结果，不再调用计数接口；
   - **同一性**：真正发出的请求体，与计数时用的 `payload`（去掉计数接口不接受的 `max_tokens` 字段后）逐字段相同；适配器对两者各算一次 JCS 哈希，不一致 → 不发，`failed(llm_unavailable, adapter_internal_error)`；
   - 计数调用本身：超时 `min(5 s, 剩余截止 − 1 s)`；它是幂等、无副作用的只读调用，所以符合 `03` §5.4，遇 429、5xx、超时、连接错误最多再试 2 次；计数调用的失败按 C5-LLM-02a 的表计入熔断；熔断打开时不发计数调用；计数调用不计入「请求尝试」（不占 16 次上限），每个逻辑步至多 3 次计数调用；凭证与截止门对计数调用同样适用；计数调用全部失败 → `failed(llm_unavailable, retries_exhausted)`，span 记 `count_failed`，**补全请求不发**；
   - 记账：有 usage 的回复按实际计（即上面的回写）；失败且无 usage 计 `reserved_input`；结果未知计 `reserved_input + maxTokens`；`adapter_internal_error` 由 C4 按 R31 停为 `internal_error`；
   - Goal 层面（R24，已由 C3/C4 落实）：C4 开轮预留 R，`budget_remaining_tokens = R`；C3 先记 R、后按实际结算，崩溃不退。
4. **能保证什么、不能保证什么**：
   - **保证（可执行、可测）**：(i) 不拿到完整请求的计数就不发；(ii) 发出的就是计数的那一份；(iii) 每次回复后按实际用量回写，下一次请求之前若「已计 + 下一次预留」超过 `B` 就不发；(iv) 任何一次回复超过自己的预留，下一次请求之前就停。由此，一轮的实际总用量 ≤ `budget_remaining_tokens`，**只要**每一次回复超出其预留的部分不超过 `guard_tokens`（前面各次的实际值都已回写，只有最后一次可能超出预留）。
   - **不能保证**：如果某一次回复的实际用量比计数多出 `margin + guard_tokens` 以上（供应商计数接口严重失准），这一轮的实际用量会超过预留 R。规格不声称这件事不可能发生，而是：当场检测并停止（`internal_error`），`TurnResult.usage` 如实报告实际值，C3 按实际结算（Goal 的 spent 会超过 budget，接着 `budget_exhausted`）；若宿主恰好在这一刻崩溃、来不及结算，少记的上限是「该次回复超出 R 的部分」。这一剩余风险请 Leo 书面接受（Q-C5-r4b2-01）。
   - 每次请求多一次计数往返（重试不再计数），计入截止门。
5. **验证**：C5-BUD-01a（exact-fit、mid-turn、first-too-big、retry-too-big、small-output、count-unavailable、tools-change、payload-identity、over-count-within-guard、over-count-beyond-guard、retry-reuses-count 十一行；超出计数的两行用录制的供应商响应构造）、C5-TURN-05a；两个真实 provider 的计数请求由录制服务检查（C5-RT-02c 同时录制计数请求）。费用维度见 R34（待 Leo 定）。

### D-11 出站历史的回放形式（回应审计 ① C-2、I3-03，② N-I-4）

1. **问题**：pi 把前几步的 assistant 消息和工具结果带进下一次请求。原样带会泄露模型自己写出的密钥、pi 的原始错误；但审计预览是截断文本，拿它当参数回放会产生非法 JSON。
2. **方案**：(a) 相信上下文已净化：模型会产生新文本；(b) 回放审计预览：截断后不是合法 JSON；(c) **单独定义一个确定性的「回放形式」**（选），审计预览另算。
3. **回放形式**（`prepareRequest` 每次从本轮记录重建，前缀逐字节不变）：
   - assistant 文字：`redact` 后截到 2 KiB；
   - 工具调用 id：宿主分配 `c<step>_<n>`，不回放供应商给的 id；
   - 工具名：只回放本步发布过的名字，其余写 `unknown_tool`；
   - 参数：**按该工具的参数 schema 做白名单投影**（决定工具用 C1-CON-06 `$defs`，只读工具用 C5 的四个工具 schema）：只保留 schema 声明的属性名（属性名来自 schema，是我们自己的字面量，不可能携带凭证），嵌套对象与数组按 schema 递归；字符串值 `redact` 后截到 1 KiB；类型与 schema 不符的值丢弃；未声明的属性一律丢弃，只在该层对象上加 `"_dropped": <个数>`；参数不是对象、或投影结果规范化后超过 4 KiB → 整个参数替换为 `{"_omitted": "malformed"}` 或 `{"_omitted": "too_large"}`；未发布的工具 → `{"_omitted": "unknown_tool"}`。结果总是合法 JSON，且任何一个属性名都不来自模型输出（第 4 轮 ① C4-01、② R4-C-01）；
   - 审计与错误文本里的参数（审计 r4b 两份的新 Critical：先序列化再脱敏，会让含引号、反斜线的凭证在 JSON 转义后逃过精确匹配）：`tool_called.preview` 与 `invalid_args_preview` **先按同一份 schema 白名单投影，再对每个字符串值单独 `redact`（在序列化之前、对原始字符串），最后 JCS 序列化**；类型与 schema 不符的值写成 `"<type:number>"` 这类类型占位符；未声明的属性既不写名字也不写值，只在该层写 `"_dropped": n`；整段超过上限时截断；末尾总附 ` #` + 原始参数 JCS 文本 sha256 的前 16 位十六进制（只是指纹，不可还原，用来让「只有未声明属性不同」的两次调用仍有不同的签名，R25）；错误路径（如 `invalid_arguments: …`）里，schema 未声明的路径段一律写成 `<extra#n>`，不写模型给的属性名；
   - 工具结果：C5 生成的完整结果文本（≤ 16 KiB，已经过 `wrapUntrusted` 或是固定错误码文本）；pi 自己生成的错误文本一律替换为 C5 的结果文本；
   - 宿主提醒原样。
4. **失败**：`prepareRequest` 不能整体替换消息（待验证）→ 改在 `streamFn` 包装层对出站请求体做同样替换；两者都不行 → 安全失败：每轮只允许 1 个逻辑步（不回放历史），并在 D0 报告中写明。
5. **验证**：C5-RT-02c 在 `anthropic` 与 `openai` 上录制第 2、3 次补全请求及对应的计数请求，覆盖文字、被拒参数、pi 错误、长参数、长结果、供应商 id、未知工具名、顶层多余属性名、嵌套多余属性名九行，并检查事件、错误路径、日志、span 里都没有原文。

## 7. 公开接口签名（伪代码，T1 与 D1 共用；D0 Q-C5-D-06）

```
// src/reasoning/index.ts
interface GoalView {                       // 已绑定一个 tenant；所有方法都接受 signal
  getGoal(goal_id, signal): Promise<GoalSnapshot>                    // 只读工具 get_goal
  listTasks(goal_id, signal): Promise<TaskSummary[]>                 // list_tasks
  getTaskResult(goal_id, task_id, signal): Promise<TaskResult|null>  // get_task_result
  readPointer(goal_id, pointer, signal): Promise<{source, lines: string[]}|null>   // read_evidence
  readEvent(goal_id, seq, signal): Promise<EventEnvelope|null>       // ContextBuilder 读 awaiting_seq 指向的事件
  listEvents(goal_id, signal): Promise<EventEnvelope[]>               // ContextBuilder 的状态摘要
}
interface TurnIndexReader {                // 只给 scripted kind 用，不计入 GoalView 调用数
  countTurnsStartedBefore(goal_id, phase, turn_id, signal): Promise<number>  // 找不到该 turn_id 时 = 该阶段 started 总数
  targetOf(goal_id, signal): Promise<{fixture, scenario|null}>             // 按场景取剧本（C8 U4-19）
}
export const READ_ONLY_TOOL_NAMES = ["get_goal", "list_tasks", "get_task_result", "read_evidence"] as const   // C8 U4-27
class ContextBuilder { constructor({goalView, secrets: SecretProvider, prompts: PromptStore, logger}); build(args, signal): Promise<BuiltContext> }
interface PromptStore { load(): Promise<{prompt_version, system_template, tool_descriptions}> }   // 资源路径由配置 prompts_dir 给出，测试可覆盖
AgentRuntimeFactory.create(kind, config) → {runtime: AgentRuntime, start(): Promise<void>, dispose(): Promise<void>}
  pi:       {provider: LLMProvider, goalView, breakers: BreakerRegistry, clock: MonotonicClock, secrets, logger, max_steps: 8, max_attempts: 16, event_timeout_ms: 2000}
  scripted: 同 pi，另加 {script_path?, trusted_lock: TrustedLockReader, turnIndex: TurnIndexReader}；provider 由 LLMProviderFactory.create("scripted") 生成
  fake:     {results: TurnResult[]}（只在 test profile）
LLMProviderFactory.create(kind, config) → {provider: LLMProvider, start, dispose}
  anthropic / openai: {model, max_output_tokens = 2048, margin_pct = 10, margin_abs = 512, guard_tokens = 2048, count_timeout_ms = 5000, attempt_timeout_ms = 60000, base_url?(仅 test)}
  scripted:           {max_output_tokens, margin_pct, margin_abs, guard_tokens}
interface LLMProvider { countInputTokens(payload, signal): Promise<number>; stream(payload, signal): … }   // 计数与发送用同一个 payload
  fake:               {}
createStoreGoalView({events, artifacts, tenant_id}) → GoalView
createStoreTurnIndex({events, tenant_id}) → TurnIndexReader

// src/reasoning/testing.ts（只能被 tests/ import）
injectFault(runtime, fault): void
  fault ∈ {finish_turn_throws, pi_echo_raw_args_error, pi_reject_after_prescan, pi_early_reject, raw_args_unavailable, abort_after_capture, hold_goal_view(ms)}
```
