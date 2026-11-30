---
status: proposed
date: 2026-11-26
decision-makers: Leo
---
# 选择 pi 作为 Super-agent 运行时

## Context and Problem Statement
需要一个能定义工具、限步、中止、订阅事件、注入假模型的 TS Agent 运行时（设计稿 §5.3）。

## Considered Options
1. `@earendil-works/pi-agent-core` + `pi-ai` 1.6.1（MIT）
2. 直接用各家 SDK 自写循环
3. 其他 Agent 框架

## Decision Outcome
选 1（设计稿指定；`phase0/pi-api.md` 核对：MIT，直接依赖只有 MIT/Apache-2.0，Node ≥ 22.19.0）。需要自己补的：强制恰好一个决定工具（`finishTurn` + 最后一步 `prepareRequest` 收窄工具）、8 步上限（`finishTurn` 计数）、强转前严格校验（`beforeToolCall`）、token 合计；`Agent` 类不转发 temperature，用低层 `agentLoop`。假模型用 `fauxProvider` / 自定义 `streamFn`。pi 类型只在 `src/reasoning/` 内（ACL）。

### Confirmation
C5 小样实测（D 任务第一项）与契约测试；scripted 适配器跑全部场景。

## More Information
- 失败模式：核对结论与实测不符 → 设计稿 §15：中止能力缺失用宿主超时兜底；假模型无法注入就在 AgentRuntime 端口层替换；**不支持工具调用则停下问 Leo**。
- **Revisit when**：pi 2.x 破坏性变更；或 `finishTurn` 语义与预期不符。
