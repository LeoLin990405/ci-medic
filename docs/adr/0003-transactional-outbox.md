---
status: proposed
date: 2026-11-26
decision-makers: Leo
---
# 用 transactional outbox 执行副作用，不引入外部编排服务

## Context and Problem Statement
启动 Worker、跑审查都是真实副作用。必须保证「决定被记下 ⇔ 副作用意图被记下」，并且崩溃后不会悄悄起第二个 Worker（设计稿 §7.4）。

## Considered Options
1. 决定提交后直接在进程里 spawn
2. transactional outbox（同事务写事件和命令；dispatcher 领取执行；消费者幂等）
3. 外部持久化执行服务：Temporal（MIT，需单独服务，workflow 须确定性）、DBOS（MIT，只需 Postgres）、Restate（服务端 BSL）、Inngest（服务端 SSPL）

## Decision Outcome
选 2（microservices.io 的 Transactional Outbox 模式，消费者必须幂等）。只有三种命令 `start_worker stop_worker run_review`；没有 push/merge/评论类执行器。每次领取有 `claim_token`（fencing）；有 spawn 痕迹就不再 spawn。

### Consequences
- 好：状态模型只有一个（事件流）；哈希链审计掌握在自己手里；不增加评委要装的服务。
- 坏：重试、退避、租约、恢复协议要自己写和测（C4 chaos）。

### Confirmation
C4 chaos：在 `disp.after_claim`、`disp.after_spawn`、`disp.before_complete` 注入 SIGKILL，断言同一 Task 从未同时有两个 Worker 进程、终态符合规格。

## Pros and Cons of the Options
- 直接 spawn：最简单；崩溃窗口里决定和副作用不一致，违反 §7.2。
- Temporal：成熟；但双重状态模型、额外服务、确定性约束，72 小时内风险高。
- DBOS：最接近（只需 Postgres）；记为将来可迁移的替代。
- Restate / Inngest：服务端非 OSI 许可，排除（`03` §1 第 5 条）。

## More Information
- **Revisit when**：命令种类超过 10 种或需要长时间 saga；届时评估迁移到 DBOS。
