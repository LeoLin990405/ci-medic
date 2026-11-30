---
status: proposed
date: 2026-11-26
decision-makers: Leo
---
# kill 在同一事务里直接入队 stop_worker

## Context and Problem Statement
kill 要求 p95 ≤ 3 s 内所有 Worker 消失（PRD M5）。如果 kill 只写 `operator.kill` 事件、等 Scheduler 拿到租约再经状态机入队 `stop_worker`，持有租约的宿主正忙于一轮推理时会拖慢停止。

## Considered Options
1. 只写事件，由状态机统一出口入队
2. kill 处理器在写 `operator.kill` 的同一事务里，为每个运行中（或已领取未登记）的 Worker 入队 `stop_worker`，幂等键 `stop_worker:<task_id>`；状态机统一出口用同一个键，自动去重

## Decision Outcome
选 2。`stop_worker` 只会减少副作用，是 kill 之后唯一允许入队的命令，绕过状态机入队不违反「不经 Policy 不产生副作用」的不变量（它不是由不可信内容驱动的）。

### Confirmation
C7 的 kill chaos（≥ 20 次取 p95，含忽略 SIGTERM 的 Worker 与 spawn 窗口用例）。

## More Information
- **Revisit when**：出现第二种「只减少副作用」的命令。
