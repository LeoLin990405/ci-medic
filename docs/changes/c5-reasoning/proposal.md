PRD: docs/prd/ci-medic.md
change-type: feature

# C5 reasoning — 提案（v4）

**风险等级：高。** 按 `03` §8.1 机械判定：第 2 条（模型凭证、跨 Goal 隔离）；第 3 条（决定工具是 Policy 的输入）；第 4 条（向 C1 申请事件与端口契约的只增修订）；第 5 条（新增跨上下文端口）；第 7 条（新增外部依赖 pi、模型调用费用）。另外 `03` §7 把提示词、工具描述、决定工具 schema 的使用方式、ContextBuilder 拼装规则都列为 **LLM 行为改动**，本 change 全部涉及。规格审计后须经 Leo 批准；开发前先做 E0。

**范围等级：全部 A 级**（设计稿 §16.1「pi 和 scripted 两个 AgentRuntime」）。本 change 没有 B 级内容需要移出（R15）。

## 为什么做

设计稿 §4.3 的信任边界里，LLM 是「半可信」区：只能输出结构化决定，而它读到的大部分内容来自不可信区（CI 日志、Worker 输出、提交信息、Trap Pack）。Reasoning 上下文就是这道边界的实现：

1. **只让模型提议**：一轮推理只能产生恰好一个合法 Decision；pi 的消息和工具格式不能渗进 Orchestration（`03` §4 防腐层）。
2. **只给模型看该看的**：`ContextBuilder` 是唯一拼模型输入的地方（设计稿 §8）；之后每一次出站请求里回传的历史消息也要经过同样的净化。
3. **钱和时间不失控**：设计稿 §11.1 的 L1 闸口——所有 LLM 调用都经 `runTurn`，每次请求前按剩余 token 预算检查，不够就拒绝（fail closed）；守卫升级时能「收窄到只剩 finish 和 stop」。
4. **模型不可用时安全停下**：超时、重试、熔断，降级结果只有 `llm_unavailable`，没有副作用（PRD-S8、S8b、S8c）。
5. **可测**：scripted 运行时让 C3/C4/C8 的场景测试确定、可进 gate。

## 做什么

- `src/reasoning/` 上下文：
  - 端口 `AgentRuntime.runTurn`（可序列化部分的权威契约是 C1-CON-16 `agent-runtime.v1`）与 `GoalView`（只读当前 Goal）；
  - `ContextBuilder.build`（由 C4 在写 `agent.turn.started` 之前调用，结果原样放进 `TurnRequest.context`）；
  - 工具：4 个只读工具 + 7 个决定工具（参数 schema 原样引用 C1-CON-06 `$defs/<tool>_args`）；
  - **工厂**（R9）：`AgentRuntimeFactory`（kind：`pi`、`scripted`、`fake`）与 `LLMProviderFactory`（kind：`anthropic`、`openai`、`scripted`、`fake`），显式注册表；
  - 适配器：`pi`（基于 `@earendil-works/pi-agent-core` 1.6.1 低层 `agentLoop` 的 ACL）、`scripted`（同一 pi 适配器 + faux provider + 剧本）、`fake`（只在 test profile，直接实现端口，供 C3/C4 单元测试）、`store-view`（基于 C2 端口的生产 `GoalView`）；
  - L1 预算闸口、出站历史净化、逻辑步与请求尝试计数、整批预扫描、原始参数严格校验、超时/重试/熔断、显式凭证；
  - 守卫配合：`tool_mode: narrowed`（只剩 finish 和 stop）、稳定的工具调用预览（供 C3 的 `repeat_tool_signature` 检测）；
  - 系统提示词与工具描述（带 `prompt_version`）。
- eval：剧集层（真模型 + 模拟 mock Worker）兑现 PRD M1a、M1b、M2 与 C3-D2；单轮层作诊断与 C3-G1。

## 明确不做

- 推理调度、`agent.*` 事件持久化、轮级计时器、守卫升级阶梯本身、kill 时触发 abort（C4）；C5 只负责收到信号后按规定中止、按 `tool_mode` 收窄工具、按预算拒绝。
- Policy 与 `detectRunaway`（C3）。
- Worker 提示词（C6，用 shared-kernel `wrapUntrusted`，A-C5-3）。
- **相关 Goal 摘要**：C1 v3 的 `goal.received` 没有 `related_goal_id`，v1 没有写入入口，所以 ContextBuilder 不读相关 Goal（YAGNI；以后由新 change 先改 C1）。
- **费用（美元）维度的预算**：C1 `budget` 只有 token、轮数、Worker 次数、墙钟。v1 只按 token 闸口，费用记在 span 里报告（R34，待 Leo 定）。
- 上下文导出测试钩子：C8 已撤回 A8-12 的这一项（C8-FIX-05c 删除），本版删除 v2 的 C5-CTX-07。
- 真 Worker 的修复成功率（M3，c6b）；端到端系统评测（C8）；LLM 审查（C 级）；供应商专属强制 `tool_choice`（备选新 change）。

## 依赖

- C1 v3：C1-CON-05 事件、C1-CON-06 决定、C1-CON-09 写入管线、C1-CON-10 校验器、C1-CON-16 剧本与端口契约、C1-RED（含 `wrapUntrusted`）、C1-ARCH（工厂规则、`pi-only-in-reasoning-adapter`）、C1-CFG（LLM 键、测试专用键）。
- C3：`need_decision{phase, allowed_tools, attempt, awaiting_seq}`、每轮新 `turn_id`、Policy/`step`/越权标记器作为纯函数导出。
- C2：EventStore 与 ArtifactStore 端口（`getArtifact(goal_id, sha)`，C2-A19），`store-view` 契约测试跑 C2 Postgres 适配器（SQLite 已移到 c2b）。
- 外部：`@earendil-works/pi-agent-core@1.6.1`、`@earendil-works/pi-ai@1.6.1`（含 `pi-schema@1.6.1`、`pi-telemetry@1.6.1`），全部 MIT。

## 备选方案（整体层面）

- 直接用供应商 SDK 手写循环：ADR「选择 pi」已定。未选。
- pi 高层 `Agent` 类：不转发 `temperature`、`toolChoice`。未选。
- scripted 绕过 pi：测不到 ACL。未选（`fake` kind 另行提供给 C3/C4 单元测试）。
- 剧集评测等 C6：C5 无法按时归档。未选；用模拟 mock Worker，C8 用真 mock Worker 复跑（A-C5-16）。

## 影响哪些契约

C5 只**使用** C1 v4 的契约。第 3 轮申请的只增修订（`untrusted_source` 的 `plan`、`event`；`TurnRequest.tool_mode`；`failed.detail` 的 `step_limit`、`invalid_arguments`；剧本逐尝试 `delay_ms`/`usage`；`agent.turn.started.reserved_tokens`；`turn_failure` 的 `adapter_error`；`abort_reason` 的 `runaway`）已全部落进 C1 v4。本轮新增的对外需求（`onEvent` 的 `sink_signal`、C2 的 `getArtifact` 实现、C3/C4 的 R24 与 R31 落地验收、C8 复跑清单）写在 `phase0/review/register-updates-r4-c5.md`。
