PRD: docs/prd/ci-medic.md

# C4 scheduler-outbox — 提案（v4b）

**风险等级：高**（`03` §8.1 第 3 条 kill 与守卫；第 4 条事件的写入时序与恢复语义；第 2 条隔离——执行器端口决定「何时允许进程启动」）。规格审计后须经 Leo 批准才能开工。**交付分级：全部 A 级**（设计稿 §16.1：kill、Postgres 上的 outbox 与租约、轨迹都依赖它）。

## 为什么做

C2 给了原子操作，C3 给了纯函数，但还没有东西把它们「转起来」：领租约、读事件、调状态机、跑一轮推理、把决定交给 Policy、提交、执行副作用、处理定时器、崩溃后接手、守住失控。设计稿 §5.2、§5.4、§7、§9.4、§11.1 描述的就是这一层，PRD 的 M5（kill）、M8（崩溃恢复）、M10（防失控）和 PRD-S8c、S9b 在这里兑现：

- 宿主在任意注入点被 SIGKILL，重启或别的副本接手后，Goal 的终态与不被打断时一致，或走规格写明的失败路径；
- **同一个 Task 永远不会同时有两个 Worker 进程**（互斥探针判定）；
- kill 提交后 3 s（p95）内该 Goal 的所有 Worker 进程组消失；执行器看到 kill 之后不再放行任何进程，而在「最后一次复查通过」与「放行」之间才提交的 kill，至多放行一次并按 M5 停掉（R47）；
- 空转与系统环被守卫按阶梯停下，不被当作普通崩溃重试。

不做会怎样：C3 的状态机没人调用；C6 的执行器没有调用方；恢复、kill 与守卫只停留在纸面。

## 做什么

- `src/orchestration/application/scheduler.ts`：租约、续约、fencing；只折叠到游标；「连续批 + 级联 = 一个事务」；`kill_requested` 为真时丢弃非停止命令；定时器逐个触发、终态即止；推理的预检、开始复查、工具事件、结果仲裁、中止映射；应急停止；kill 保留推进槽与全局 kill 续做；提交后钩子 `onCommitted`。
- `src/orchestration/application/dispatcher.ts`：普通通道与停止保留通道、执行硬截止与命令租约、退避、`completeCommand`、`appendProgress`、两段式启动的调用顺序、恢复协议、kill/停止/终态/预算与启动的仲裁（Worker 与审查）、确认消失后才释放名额。
- `src/orchestration/application/guards.ts`：L1 预检、L3 系统环检测（规则表）、升级阶梯的执行。
- 端口与工厂（`src/orchestration/ports/`、`application/factories/`）：`CommandExecutor` + `CommandExecutorRegistry`、`Faults` + `FaultsFactory`、`GoalScopeFactory`（`LifetimeScope`）。
- 优雅停机；chaos 测试套件 `tests/chaos/`（加进 `gate/required-suites.json`）。

## 明确不做

- 执行器的具体实现（启动器、沙箱、Worker CLI、审查）：C6；容器沙箱与真实 Worker：c6b（R15）。
- AgentRuntime、每次 LLM 请求前的 L1 闸口、熔断：C5。
- L2 进展检测的判定（`detectRunaway`）：C3；本 change 只执行它给出的升级级别。
- kill 的 HTTP/CLI 入口与清理后的最终副作用清单：C7。
- SQLite 上的复验：c2b。

## 依赖

- C1 v3（契约、配置、日志、工厂辅助）、C2（存储端口）、C3（`Goal.rehydrate`、`step`、`check`、`detectRunaway`、`emergencyStop`）、C5（`AgentRuntime`、`ContextBuilder`）、C6（三种执行器）。
- **合并前置条件**：登记表（`phase0/review/amendments-register.md`）第 4 轮裁决中由 C2/C3/C5/C6 落实的项，以及 `phase0/review/register-updates-r4-c4.md` 中标「必须」的条目已在其所属 change 的规格里落实并通过审计；C4 的 T2 基线包含这些上游变更。C4 的验收与 chaos 用真实 Postgres 和真实子进程（自带 fake Worker 可执行程序，按 C6 启动器约定启动），不能由 fake 存储满足。C6 合并后由 C6 的 chaos 用例用真实执行器复验。

## 备选方案（整体层面）

- 副作用在 Scheduler 里同步执行（不经 outbox）：违反设计稿 §7.2。
- 用 Temporal/DBOS 承担调度：ADR 0003 已排除。
- 每个事件一个事务、不级联：违反「决定和副作用意图在同一个事务提交」（设计稿 §1、§7.2）。

## 影响哪些契约

- 不新增事件类型、不改已有 payload（`guard.escalated` 由 C1 v3 定义，C4 只写入）。
- 对上游的要求见登记表 R22～R31 与 `phase0/review/register-updates-r4-c4.md`（C2：`beginSpawn` 的 `budget_exhausted`、`wrong_kind`、`already`，`noteDelivery`、`countRecentEvents`、`withEmergencyTx`（R42）、`revokeLease`（自撤）、`takeOverForKill`（R38）、`listIncompleteKills`/`resumeKill`、`projection_source`、心跳、存储补写 `worker.exited`（R39）与审查耗尽的停止命令（R40）；C3：`emergencyStop(facts, …)`、`detectRunaway(state, limits, now_ts)`、`guard.escalated` 的处理、预留计费；C5：`budget_remaining_tokens`、`tool_mode`、中止原因枚举；C6：常驻启动器、放行信号、生命周期记录器）。
- 配置键已由 C1 v4 收录：`CIMEDIC_SCHEDULER_CONCURRENCY`、`CIMEDIC_TEST_FAULT`、`CIMEDIC_TEST_PAUSE_DIR`、`CIMEDIC_TEST_TIME_SCALE`、`CIMEDIC_TEST_INPROCESS_TURN_TIMEOUT_FACTOR`（后四个只在 `NODE_ENV=test` 生效）。
- ADR：0012「spawn 意图先持久化、两段式启动」（Planner 已起草，R6）。
