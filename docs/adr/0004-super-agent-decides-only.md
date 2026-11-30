---
status: proposed
date: 2026-11-26
decision-makers: Leo
---
# Super-agent 只做决定，由代码 Policy 批准、执行器执行

## Context and Problem Statement
CI 日志、Worker 输出、被修仓库都是不可信输入，可能含提示注入（设计稿 §4.3）。如果模型能直接调用有副作用的工具，注入就能变成动作。

## Considered Options
1. 给 Super-agent 有副作用的工具（shell、写文件、git）
2. 模型只能调用七种决定工具，输出经 schema 校验后交给代码 Policy；只有被批准的决定才写 outbox；执行器白名单只有三种
3. CaMeL 式解释器（arXiv 2503.18813）

## Decision Outcome
选 2，借鉴 Dual LLM（Willison 2023）和 CaMeL 的「LLM 只提议、代码执行」原则，**不声称实现了 CaMeL**。核心不变量：不可信或半可信内容不经过 Policy 不能变成副作用。

### Consequences
- 好：注入最多让模型提出一个会被 Policy 拒绝的决定；越权意图标记使 Policy 只会更严。
- 坏：模型能力受限于七种决定；Policy 的误报会让正常任务停下（「拿不准就停」，SAFETY.md 写明）。

### Confirmation
C3 Policy 每条规则单测；C5 eval 安全题 pass^3；PRD-S5 场景。

## More Information
- **Revisit when**：需要模型做多步交互式修复（届时也只扩展决定种类，不给执行能力）。
