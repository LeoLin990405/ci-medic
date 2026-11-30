---
status: proposed
date: 2026-11-27
decision-makers: Leo
---
# 先在行锁下持久化 spawn 意图，再在锁外启动进程

## Context and Problem Statement
`start_worker` 执行器在调用 spawn 之后、写入 `worker.started` 之前，宿主可能被杀。接手的 Dispatcher 只看事件的话，分不清「尚未启动」和「进程还在跑」，可能起第二个 Worker（违反 PRD M8：同一 Task 同时存活的 Worker ≤ 1）。另外，kill 可能恰好落在「检查未 kill」与「spawn」之间（PRD-S9b）。

## Considered Options
1. 直接 spawn，事后写 `worker.started`
2. 在 Goal 行锁内 spawn（锁内做 IO，阻塞同一 Goal 的所有写者，且 spawn 失败会拖长事务）
3. **`beginSpawn`**：在一个事务里锁 Goal 行和命令行，核对 claim_token 有效、Goal 非终态、`kill_requested = false`、不存在该 Task 的 `stop_worker:<task_id>*`；通过后写 `spawn_intent_at`、`spawn_host` 并提交；然后在锁外 spawn；结果经 `appendCommandEvents`（带 claim fencing）写回
4. `spawnGuarded`（C6 v2 提法）：作废，并入 3（登记表 R1）

## Decision Outcome
选 3。spawn 之后再核对一次 kill，发现已 kill 就立即停掉；进程身份由确定性名字（容器名/标签，或命令行里的 TaskRun 唯一标记 + pid 文件）确认。**恢复时只要看到 spawn 意图或任何进程痕迹，就只回收、不再 spawn**；重试由状态机新建 Task 和新命令完成。启动器看门狗和硬截止限定 Worker 的生命周期上限。

### Consequences
- 好：崩溃窗口里也能判断「可能已启动」；kill 与 spawn 的竞态有确定的结局（从未启动，或在 3 s 内被停掉）。
- 坏：意图落盘后、spawn 前崩溃时，恢复方会把一个从未启动的 Task 当作「可能已启动」，只回收不重试，由状态机按崩溃处理并重试一次——多花一次重试，换取绝不双开。

### Confirmation
C4 chaos：注入点 `disp.before_begin_spawn`、`disp.after_begin_spawn`、`disp.after_spawn` 处 SIGKILL，用互斥探针和真实进程计数断言同一 Task 同时存活 Worker ≤ 1；PRD-S9b 交错场景。

## More Information
- 来源：`phase0/review/amendments-register.md` R1、R6；C4 design；C6 design D-2（不在锁内 spawn 的论证）。
- **Revisit when**：Worker 改为远程执行（届时身份确认改由远端运行时提供）。
