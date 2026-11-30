---
status: proposed
date: 2026-11-26
decision-makers: Leo
---
# 每个 Goal 一个无空洞序号（行锁分配）

## Context and Problem Statement
读者按序号推进游标。Postgres `bigserial` 在事务执行中分配、提交顺序可能不同：A 拿 101、B 拿 102，B 先提交，读者推进到 102 后永远漏掉 101（设计稿 §7.1）。

## Considered Options
1. 全局 `bigserial` + 只读「最小未提交事务之前」的前缀（快照技巧）
2. 全局串行锁
3. 每个 Goal 一个序号，`SELECT … FROM goals WHERE id=$1 FOR UPDATE` 后 `last_seq + 1`

## Decision Outcome
选 3。同一 Goal 的写者排队，分配到 n+1 的事务必须等分配 n 的事务提交，所以提交顺序 = 序号顺序；不同 Goal 互不阻塞。哈希链链头在同一把行锁下更新。

### Consequences
- 好：读者不会漏读；Goal 是聚合根，「一个事务只改一个聚合」天然成立。
- 坏：同一 Goal 内写入串行（可接受：一个 Goal 的事件率很低）；跨 Goal 的全局顺序不存在（不需要）。

### Confirmation
C2-CONC：20 个并发写者 × 50 事务 → 序号恰为 1..1000、链完整；3 个并发读者每次读到连续区间。变异检查：去掉行锁，测试应失败。

## More Information
- 数据流：`withGoalTx` → 锁租约行 → 锁 Goal 行 → 追加（锁内先查幂等键）→ 更新 `last_seq/last_hash` → 提交。
- 失败模式：长事务阻塞同一 Goal 的其他写者 → 推理不放进事务；`statement_timeout`、`idle_in_transaction_session_timeout`。
- **Revisit when**：单个 Goal 的写入率成为瓶颈；或需要跨 Goal 的全局有序消费。
