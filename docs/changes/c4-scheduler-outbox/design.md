# C4 scheduler-outbox — 设计（v4b3）

标注：**事实**＝设计稿、已核对文档或上游规格（C1 v4、GLOSSARY v4、PRD v4、`phase0/review/amendments-register.md` 的 R1～R36）写明的；**假设**＝本规格的选择；**待验证**＝开发时实测。v4b 按 H-12 只修 Critical（任务单 `phase0/review/r4b-brief-c4.md`，方案以登记表 R37～R50 为准，见 `reports/planner-response-r4b-*.md`）。v4 是 H-05 的最后一轮：处理两份第 3 轮审计（`reports/spec-auditor{1,2}-codex-c4-r3-*.md`）与开发者 D0 的 14 条 QUESTION（裁决见 `reports/planner-rulings-D0-*.md`），落实登记表第 4 轮 C4 待办。逐条处理见 `reports/planner-response-r4-*.md`。**范围**：全部 A 级；SQLite 复验随 c2b，容器查找随 c6b（R15）。

## 1. 对照 `03` §1 原则

| # | 原则 | 涉及？ | 怎么满足 |
|---|---|---|---|
| 1 | 真相只在 Postgres | 是 | 推进从数据库折叠到游标（C4-SCH-02）；spawn 意图在 spawn 之前持久化（R1）；投递次数在处理之前持久化（R30）；应急清理的事实取自命令表与事件流（D-9） |
| 2 | 一个目标一个推进者 | 是 | 租约 + fencing（C4-SCH-01）；`revoke_lease` 与 kill 槽接手都让 epoch 加一（C4-GRD-03、C4-KILL-03） |
| 3 | Super-agent 只做决定 | 是 | 决定只经「C3 check → `policy.*` → step → 命令入队」变成副作用；执行器注册表只有三种 kind |
| 4 | 分层单向 | 是 | 应用服务只依赖端口，端口实现由装配入口经工厂注入（D-12） |
| 5 | 成熟组件 | 否 | 无新依赖 |
| 6 | 出错时安全关闭 | 是 | 预留不足 2 000 不开轮；意图已登记就不重 spawn；放行前复查失败不放行；未确认进程消失不释放名额；L3 超限进死信并停止；测试钩子与 fake 在生产拒绝启动 |
| 7 | 15 分钟上手 | 间接 | 单进程同时跑 Scheduler 和 Dispatcher |
| 8 | 评测诚实 | 否 | 无 LLM 行为 |

## 2. 对照 `03` §5 工程实践

| 实践 | 怎么落实 |
|---|---|
| 5.1 契约优先 | 执行器端口契约（两段式启动顺序、截止、清理、各 kind 的结果形状）写在 `specs/dispatcher.md` 开头；结果形状引用 C1-CON-05/07 与 R12；对上游的要求见 `phase0/review/register-updates-r4-c4.md` |
| 5.2 六边形 | 端口 `CommandExecutor`、`Faults`；fake 只经工厂在 test profile 创建；验收与 chaos 用真实 Postgres 和真实子进程 |
| 5.3 小批量 + 开关 | 无新开关；估计 750 行（不含测试），超过 600 行：不拆，理由是 Scheduler、Dispatcher、守卫共享 kill、恢复与阶梯语义，任一部分单独都无法通过 chaos 验收 |
| 5.4 可观测与可靠 | 每次推进、每个命令执行一个 span；日志事件见各需求；端口超时与重试见第 4 节；L3 守卫（D-11） |
| 5.5 ADR | 依赖 ADR 0002、0003、0009；spawn 意图与两段式启动为 **ADR 0012**（Planner 已起草，R6） |
| 5.6 工厂 | C4 交付 `CommandExecutorRegistry`、`FaultsFactory`、`GoalScopeFactory`；不创建任何适配器 |
| 5.7 开闭原则 | 本 change 全部新增。扩展点：新命令种类 = C1 新命令契约 + 注册一个执行器；新的 L3 检测器 = 在 `systemLoopDetectors` 规则表加一个纯函数；新的钩子 = 在 `Faults` 名单追加（名单是对外测试契约，只增不改） |

## 3. DDD

- **上下文**：Orchestration（`src/orchestration/application/`）。Scheduler、Dispatcher、守卫执行器是应用服务；业务规则在 C3（`Goal.rehydrate`、`step`、`check`、`detectRunaway`、`emergencyStop`）。
- **聚合**：只有 **Goal**。一次推进事务修改的是 Goal 聚合：事件流、投影、它发出的命令（outbox 行，transactional outbox 的消息）、定时器、游标。spawn 意图与投递次数是消息的投递状态；TaskRun 的进程、pid 文件不在事务里。所以「一个事务只改一个聚合」成立。
- **应用层不变量**：

| 编号 | 不变量 | 需求 |
|---|---|---|
| INV-C4-1 | 只在持有有效租约时提交对 Goal 的推进事务 | C4-SCH-01 |
| INV-C4-2 | 正常提交后，游标 c 的含义是「序号 ≤ c 的每个事件都已按序 step，其 effects 已与游标推进同事务提交」，且 `projection = fold(1..c)`（`projection_source: normal`）；应急停止后为 `emergency` | C4-SCH-03、04 |
| INV-C4-3 | 同一个 Task 任何时刻至多一个存活的 Worker 进程 | C4-DSP-05、06，C4-CHAOS-02 |
| INV-C4-4 | 命令的进度与结果只由当前领取写入 | C4-DSP-04 |
| INV-C4-5 | 看到 `kill_requested`、终态、停止请求、预算耗尽、领取失效后不发放行信号（每次放行前在 Goal 行锁下复查，R47）；最后一次复查与放行之间提交的 kill 至多放行一次，并在 M5 时限内停掉 | C4-DSP-06、C4-GRD-01 |
| INV-C4-6 | 每个超时的推理轮恰好一条 `agent.turn.failed(turn_timeout)`；每一轮至多一个被采纳的结果；终态之后不追加非审计类事件 | C4-TURN-03、04，C4-TMR-01 |
| INV-C4-7 | 隔舱名额只在该命令痕迹对应的进程确认不存在之后释放 | C4-DSP-08 |
| INV-C4-8 | 守卫级别单调不减；下一级只在上一级动作完成后记录 | C4-GRD-03 |

## 4. 端口：超时、重试、取消、降级

| 端口 | 超时 | 重试 | 取消 | 降级 |
|---|---|---|---|---|
| `EventStore`（C2，经 `EventStoreFactory`） | 语句 5 s、事务内空闲 10 s | `StoreUnavailable` → 回滚，退避 `min(30 s, 1 s × 2^(n−1)) × U(0.5,1.5)` 后重来；每次消费前 `noteDelivery` | 推进单元接受 `signal` | 该 Goal 暂不推进 |
| `AgentRuntime.runTurn`（C5，经 `AgentRuntimeFactory`） | `deadline_ms = limits_snapshot.turn_timeout_ms`，进程内计时；或持久化 `turn:<turn_id>` 到期 | 不重试整轮 | `signal.reason ∈ turn_timeout kill runaway lease_lost shutdown event_sink_failed event_sink_timeout`（C5 U-9） | `llm_unavailable` 由 C3 停止；`budget_insufficient` → `budget.exhausted`；`adapter_internal_error` → `adapter_error` |
| `ContextBuilder.build`（C5） | 随 C2 语句超时 | 不重试；`StoreUnavailable` → 退避，不写事件 | 随 `signal` | 无 |
| `CommandExecutor`（C6，经 `CommandExecutorRegistry`） | 执行硬截止（本地单调时钟）：`start_worker` 690 s、`run_review` 360 s、`stop_worker` 15 s；命令租约 = 硬截止 + 30 s；`onWake` 每 250 ms | 见 C4-DSP-03；第 4 次由存储转 `dead{claims_exhausted}` | 停机时不中止；kill 经停止通道、放行后复查与执行器自查 | 无 |
| `Faults`（经 `FaultsFactory`） | 同步；暂停点最多 60 s | — | — | 生产为 `none` |

## 5. 关键决定（五问）

### D-1 推进单位：「连续批 + 级联」= 一个事务；游标只覆盖连续前缀

1. **问题**：积压 b 之后才追加的级联事件 x，若先于 b 被 step，`fold` 的序号顺序就被破坏；终态之后只能追加审计类事件（C1-CON-05）。
2. **方案**：(a) 级联一律留到下一事务；(b) 两个游标；(c) **在 Goal 行锁下把「游标之后到 `last_seq`」作为连续批按序 step，批到底才对本事务追加的事件级联，游标推进到已 step 的连续前缀末尾**（选）。
3. **数据流**：读游标 c → 分页 `Goal.rehydrate(1..c)` → 对批内**每个**事件调用 `noteDelivery`（独立的受 fencing 事务，R30；失败就不处理；某事件的计数达到 `guard_delivery_max + 1` 即转 D-9）→ `withGoalTx` → 读 c+1..`last_seq`（≤ 200）→ 逐个 step：`enqueue` 在锁下读到 `kill_requested = true` 时，除 `stop_worker` 外一律丢弃并记 `effect.dropped_after_kill`；`emit` 进入待追加；定时器增删立即执行 → 批到底：到期定时器按 key 升序逐个「标记 → 追加 `timer.fired` → step」，终态后剩余的取消；再依次追加并 step 待追加事件（级联深度 ≤ 16，并检查因果链深度，D-11）→ 批没到底：只追加不 step → 写投影（`projection_source: normal`）→ 提交。
4. **失败**：级联超限、`IdempotencyConflict`、L3 超限 → 回滚，走 D-9；`LeaseLost` → 放弃；`KillRequested`（存储兜底）、`GoalTerminal` → 回滚重来；`StoreUnavailable` → 退避重来；投递次数达上限 → D-11。
5. **验证**：C4-SCH-03b、C4-SCH-04a、C4-TMR-01a、C4-GRD-02a 行 3、4。

### D-2 一轮推理：预留、开始复查、结果仲裁

1. **问题**：推理期间可能来 kill、定时器、迟到结果；预算若在结束时才扣，崩溃时会少记；终态之后不能追加决定（R36）；全局 kill 登记后、成员的 `operator.kill` 入账前，`finish` 不能把 Goal 提交为 `finished`（第 3 轮审计 N-C2）。
2. **方案**：(a) 结束时扣费：崩溃少记，被 R24 否决；(b) 先追加决定再 step kill（C2 U3）：结算可能先把 Goal 停为 `budget_exhausted`，被 R50 作废；(c) **锁内按追平后的已用额重算预留并与 `agent.turn.started` 原子落盘；决定事务先仲裁 kill 与到期定时器，迟到的决定丢弃**（选）。
3. **数据流**：追上游标（C3 U-1）→ 预检（`kill_requested`、轮数、`R = min(剩余, turn_token_reserve)`，`R < 2000` 即 `budget.exhausted(tokens)`）→ `ContextBuilder.build` → 开始事务（处理积压 → 复查 → **锁内按追平后的 `spent.tokens` 重算 `R`**，`R < 2000` 即同事务追加 `budget.exhausted(tokens)`，否则追加 `agent.turn.started{…, prompt_version, reserved_tokens: R}`，C3 计入 `spent.tokens += R`；锁外算出的 `R` 只作预检）→ `runTurn({context, allowed_tools, budget_remaining_tokens: R, deadline_ms, tool_mode, signal})`（推理在独立异步任务里，推进循环不等它）→ 工具事件逐个小事务追加（核对 `sink_signal` 未中止、租约有效、该 turn_id 仍是当前打开的轮次，C5 U4-3；落库失败时 reject 该 `onEvent`，由 C5 以 `event_sink_failed` 结束本轮，C5 U4-12）→ 结果：
   - 决定（R50、第 4 轮 ② C-02）：锁住 Goal 行 → `kill_requested` 为真 → 决定不追加、不结算；成员的 `operator.kill` 未写入时回滚并调用 `resumeKill`，由推进 step `operator.kill` → `stopped(kill_switch)`；否则先处理积压、触发全部到期定时器 → 该轮仍是当前打开轮次且 Goal 非终态，才追加 `agent.decision`、逐个 step 级联（C3 V-13）、级联后非终态才 `check`；其余情况丢弃（日志）。
   - 失败：按 C4-TURN-04、06 映射；该轮已不是当前打开轮次或 Goal 已终态 → 不追加。
4. **失败**：决定提交前崩溃 → 重跑，第一轮的预留不退还（R24：只多记不少记）；被丢弃的结果只在日志。
5. **验证**：C4-TURN-01..07。证明不了：真实 provider 的 abort 延迟（C5）。

### D-3 spawn 意图先持久化、两段式启动、常驻监督者（ADR 0012）

1. **问题**：v1 的 spawn→pid 文件窗口；v2 没撤销旧执行者的启动许可；第 3 轮审计指出两点：(i) 启动器若 `exec` 替换自身，就没有进程留下来监视父管道（N-C1）；(ii) 复查与放行是两个操作，复查通过后仍可能有 kill 提交（两位审计者 C-2 PARTIAL）。
2. **方案**：(a) 锁内 spawn：C6 D-2 排除；(b) 把放行做成数据库条件写：提交之后到写管道之间仍有同样的窗口，没有本质改善；(c) **意图持久化 + 启动器在组 A 常驻监督、Worker 在新组 B + 每次放行前在 Goal 行锁下复查 + 放行后复查 + 停止路径兜底**（选，R45、R47）。对 (ii) 的结论（R47 已写入 C1-CON-07）：执行器看到 `kill_requested` 后不发放行；「最后一次复查通过」与「放行」之间提交的 kill 原理上挡不住，此时至多放行一次，被放行的进程已有 pid 记录、环境标记和组 B，kill 事务已入队 `stop_worker:<t>:kill`，放行后复查与执行器自查（250 ms）也会看到 kill，所以按 M5 停掉（PRD-S9b(b)，C4-DSP-06a 行 10）。
3. **数据流**（R45a）：① `beginSpawn` → 写 `spawn_intent_at`、`spawn_host`（`run_review` 的 head 第二次启动不再调用，C2 U4、C6 U-r4-7）。② spawn 启动器（组 A），它只写 `launcher.json`（`{launcher_pid, launcher_start, pgid_A, outbox_id}`）、加探针锁、回报 `ready`、等放行。③ 在 Goal 行锁下复查。④ 持久化 `release_authorized` 后发放行，或结束启动器。⑤ 启动器 fork 子进程，子进程建组 B、设标记后阻塞；启动器写 `{worker,review}.pid`（`{pgid_B, leader_pid, leader_start}`）并 fsync 后才让子进程 exec（审查前另做快照复核，R44a）；启动器常驻监督。⑥ 追加 `worker.started`，再 `assertLive()`。**停止与回收**：每次发信号前核验身份（组 A 按 `launcher_pid` + `launcher_start` + `pgid_A` + 命令行标记；组 B 按 pgid + 环境标记），核验不通过就不发信号、结论「未确认」；一次停止是循环——结束组 A → 重读记录 → 出现 pid 记录就结束组 B → 扫描标记进程 → 直到三项同时为空，覆盖启动器正在把子进程交接到组 B 的窗口（C4-DSP-06a 行 13）。生命周期上限：本地硬截止 690 s < 命令租约 720 s。`recover`：见意图不 spawn；`spawn_host ≠ 本机` 返回 `retry`。**部署约束**：worktree 只支持单宿主，多宿主须用容器（c6b），SAFETY.md 写明。
4. **失败**：A 在 ③④ 之间被暂停超过租约：B 的 `recover` 按 `launcher.json` 结束 A 的启动器并确认，A 恢复后写放行失败（管道已断）；A 在 ① 之后、② 之前被暂停：B 见意图但无任何记录，按「从未放行」提交 `crashed`，A 恢复后起的启动器在放行前复查时被结束。A 在 ④ 之后被暂停：B 按 pid 记录停掉组 B 后才提交 `crashed`。监督者被杀、组 B 仍在：恢复者凭 pid 记录找到组 B 清理（C4-DSP-05a 行 11）。
5. **验证**：C4-DSP-05a、C4-DSP-06a 行 3、6～8、10，C4-CHAOS-02a。

### D-4 kill：一个权威入口、两条停止路径、保留通道、kill 槽、自动续做

1. **问题**：停止命令被普通执行槽挡住；全局 kill 中断后无人续做；租约被停滞宿主持有时 kill 槽拿不到租约，1 s 的 `goal.stopped` 承诺落空；轮询间隔本身可能吃掉 1 s（第 3 轮 I-2 PARTIAL）。
2. **方案**：**R4**：`requestKill(target, actor, kill_id, {audit})` 是唯一入口，同事务置 `kill_requested`、写 `operator.kill`、为每个已入队 `start_worker` 且无 `worker.exited` 的 Task 入队 `stop_worker:<task_id>:kill`、`NOTIFY commands_ready`；全局 kill 登记成员集的事务里已对全部成员置 `kill_requested`（R28），所以 `kill_requested` 就是「kill 已生效」，不另设字段。**停止**：保留通道（100 ms 轮询）+ 放行后复查 + 执行器自查（250 ms）。**kill 槽**：Scheduler 每 200 ms 用 C2 `listKillPending()` 查一次 `kill_requested` 为真而无 `goal.stopped` 的 Goal（含租约被他人持有的，`listGoalsToAdvance` 不返回它们）；对 Goal 行等锁 500 ms（`lock_timeout`）仍拿不到、或租约被别的持有者占着，就调用 C2 `takeOverForKill(goal_id, kill_id, taker)`（R38：epoch 加一、终止持锁超过 1 s 的旧后端），接手后照常处理 kill。普通推进不能接管。**续做**：每 500 ms `listIncompleteKills()`，对登记超过 1 s 的调用 `resumeKill(kill_id)`（R28）。
3. **数据流**：kill 事务提交（起点 `operator.kill.ts`，R17）→ 保留通道领取 → C6：SIGTERM → 2 s → SIGKILL → 记录器记录退出（终点）。并行地 kill 槽处理 `operator.kill` → `goal.stopped(kill_switch)`：通常 ≤ 1 s；若有停滞宿主在开启的事务里持有 Goal 行锁，则 ≤ 2 s（轮询 200 ms + `lock_timeout` 500 ms + C2 只终止开启超过 1 s 的事务 + 接管与提交 300 ms；C4-KILL-03a 行 4）。Worker 的 M5 不受影响：停止命令在 kill 事务（或 C2 首次 kill 的接管路径）里就已入队，停止通道发信号前不等 Goal 行锁。全局 kill 的成员边界取 C2 两阶段登记第二步的准入锁（R37），接管按成员集授权（X4b3-2）。预算：领取 p95 ≤ 300 ms；进程消失 p95 ≤ 3 s、每次 ≤ 3.5 s。
4. **失败**：停止通道全部失败 → 执行器自查兜底；两路都失败 → 本地硬截止兜底，C7 报告标未确认。`takeOverForKill` 打断一个健康的持有者 → 无害（fencing，它的事务回滚后看到 kill）。
5. **验证**：C4-KILL-01..04、C4-DSP-07a。

### D-5 两个循环、一个进程

1. **问题**：Scheduler 与 Dispatcher 同进程还是分开。
2. **方案**：(a) 必须分进程；(b) **同进程、只经数据库交互**（选），chaos 拆成两个进程证明可分离；(c) 共享内存队列：违反原则 1。
3. **数据流**：Scheduler 普通推进槽 `CIMEDIC_SCHEDULER_CONCURRENCY` + 1 个 kill 槽；Dispatcher 普通通道 `MAX_WORKERS + 2`、停止通道 `max(4, 2 × MAX_WORKERS)`；轮询：推进 1 s、kill 槽 200 ms、普通领取 1 s、停止领取 100 ms、未完成 kill 500 ms、守卫每秒；心跳 10 s。
4. **失败**：门铃断开 → 只靠轮询；某循环异常 → 记 error、1 s 后重启该循环。
5. **验证**：C4-SCH-05a、C4-DSP-01a。

### D-6 优雅停机

1. **问题**：重启时不能丢事件、不能留半截状态。
2. **方案**：(a) 立即退出；(b) **停领取 → 中止推理（不写事件）→ 等事务 ≤ 5 s → 释放租约 → 不中止执行器 → 退出 0**（选）；(c) 停机时停执行器：误杀、多一次重试。
3. **数据流**：worktree 下常驻启动器在管道断开后 1 s 内结束 Worker，之后由恢复协议记为 `crashed`。
4. **失败**：等待超 5 s → 直接释放租约退出。
5. **验证**：C4-SHUT-01a。

### D-7 测试钩子

1. **问题**：恢复正确性要靠具名 kill 点与暂停点验证；钩子不能在生产生效。
2. **方案**：(a) 随机杀进程：不可复现；(b) **具名 kill 点 + 暂停点，经 `FaultsFactory` 只在 test profile 创建**（选）。
3. **数据流**：名单见 C4-FAULT-01（10 个 kill 点与 PRD M8 一致；8 个暂停点，含 R-C7-06 要求的两个 `begin_spawn` 点与本轮新增的 `disp.between_recheck_and_release`）。
4. **失败**：非 test 环境设置钩子变量 → 退出 78；暂停点 60 s 未放行 → 自动继续并 warn。
5. **验证**：C4-FAULT-01a、C4-DSP-02a 行 5。

### D-8 执行器时钟、截止、缩放与计时口径

1. **问题**：生产租约若照搬进恢复类 chaos，gate 超时；但缩放若作用于 kill 类用例，又与 2 s 宽限冲突（第 3 轮 I-4 PARTIAL）；M5 的起点（数据库时钟）与终点（单调时钟）不能直接相减（N-I6、I-05）。
2. **方案**：**硬截止 + 30 s = 租约；`CIMEDIC_TEST_TIME_SCALE` 只用于恢复类用例清单，只缩放硬截止与租约，不缩放停止宽限与 Goal 租约；kill 与延迟类按生产时序**（选）。**计时**：测试进程在 `requestKill` 调用前取本机单调时钟作起点（不晚于提交，偏保守），记录提交往返，与同机记录器的单调时钟相减；零进程样本计 0 且须证明无启动。
3. **数据流**：领取 → 准备 ≤ 60 s → 两段式启动 → Worker 墙钟 600 s → 收尾 ≤ 30 s → 硬截止到期 → 结束进程组、确认消失、按 kind 写结果（C4-DSP-03）。
4. **失败**：时钟偏差由 30 s 余量吸收；宿主暂停超过余量见 D-3 第 4 条。
5. **验证**：C4-DSP-03a 行 6、9、10，C4-DSP-01a 行 3，C4-KILL-02a。

### D-9 应急停止：以持久化事实清理

1. **问题**：级联不收敛、幂等冲突、L3 触发时状态机不可信；积压里的资源不在快照中。
2. **方案**：(a) 照常 `step`；(b) 快照清理；(c) **读命令表与事件流得到 `facts`，调用 C3 `emergencyStop(facts, reason, summary)`（R29），单独事务原子提交**（选）。
3. **数据流**：回滚失败事务 → 读 `facts = {open_worker_tasks（启动命令已入队、无 worker.exited，含已 dead 的；带 has_spawn_intent）, active_timer_keys（定时器表）}`（C3 V-8）→ `emergencyStop` → C2 `withEmergencyTx`（R42）：L3 触发时插入 `dead_letters` 并追加 `guard.escalated{level: stop, detector}`；然后追加 `goal.stopped(internal_error)`（事件顺序取 C3 V-3，C3 对 L3 检测器的 `stop` 映射为 `internal_error`；取代 D0 Q-04 裁决里的相反顺序）；入队停止命令、写投影（`projection_source: emergency`）、游标推过有毒事件 → 一次提交。应急事务**不取消定时器**（`withEmergencyTx` 白名单不含 `cancelTimer`，C2-GUARD-01）：终态 Goal 不再被选中推进，C4-TMR-01 对终态 Goal 只取消不触发，所以残留的定时器不会产生事件。
4. **失败**：应急事务失败 → 退避重试；连续 5 次 → `emergency_stop_failed`，`/readyz` 的 `scheduler` 检查失败。
5. **验证**：C4-SCH-03c、C4-GRD-02a。

### D-10 「同时存活 ≤ 1」怎么判定

1. **问题**：采样会漏掉短命重叠。
2. **方案**：**互斥探针**（R18）：常驻启动器在放行前加锁并在 Worker 全程持有；第二个实例拿不到锁就写重叠标记。记录器与采样作辅助证据。
3. **局限**：从启动器进程创建到加锁之间不受检测；Worker 本身全程在检测范围内。
4. **失败**：探针目录不可写 → 用例失败（不跳过）。
5. **验证**：C4-CHAOS-02a；变异检查 3、4。

### D-11 防失控守卫的调度侧（R8、R24、R25、R30）

1. **问题**：事件库只记账，拦不住空转；第 3 轮审计指出：失败后才计数会漏掉「处理中崩溃」的循环；两参数的 `detectRunaway` 与「只在推进后调用」会漏掉无新事件的静默挂起；阶梯若「先记录后执行」，崩溃后可能跳过动作。
2. **方案**：**L1**：预留（D-2）与 `beginSpawn` 的核对。**L3**：处理前对批内每个事件 `noteDelivery`；第 `guard_delivery_max + 1` 次投递不再处理（第 `guard_delivery_max` 次仍处理、仍可在 `sched.before_tx_commit` 崩溃，R42）；追加时算因果链深度；`countRecentEvents(60 s, 排除 worker.output)`；超限走 D-9（`withEmergencyTx`：死信 + `guard.escalated{stop}` + `goal.stopped(internal_error)`），**不走阶梯**。**L2 与阶梯**：推进后、每个 `agent.tool.called` 提交后（C8 U4-22）与持租约期间每秒调用 `detectRunaway(state, limits, now_ts)`（`now_ts` 为数据库时钟的 ISO-8601 字符串，C3 V-14）；级别全 Goal 单调、到 `abort` 后锁定直至 `stop`，C4 按返回推进、不自己记级别（C3 V-7）；`terminate` 在没有未结束 Worker 时立即完成，`abort` 之后不再开新轮（纯推理空转也能走到 `stop`，C4-GRD-03a 行 8）；每一级的事件与状态机为它产出的命令同事务提交（`terminate`、`stop` 由 C3 产出命令，C3 U-6），所以「记录了却没执行」不会发生；C4 本地动作（`narrow_tools` 的 `tool_mode`、`abort`、`revoke_lease`）在提交后执行；下一级只在上一级完成后记录；重启后，新宿主没有在途推理、接手租约时 epoch 已加一，所以已记录的本地级别视为完成。Super-agent 空转先 `narrow_tools` 再 `abort`（U8-12）。备选「守卫只写日志」违反 §11.1。
3. **数据流**：见 C4-GRD-02、03。
4. **失败**：守卫误报由反例场景把关（C4-GRD-02b、PRD-S15c）；守卫自身异常记 error，不阻塞推进；投递次数由 C2 持久计数兜底。
5. **验证**：C4-GRD-01..03。证明不了：真实运行中阈值是否合适（C8、C5）。

### D-12 工厂与每 Goal 作用域

1. **问题**：进程按 Goal 回收；但 kill 之后工作区必须保留供操作员检查（C7-KILL-04），含 `dead` 命令的 Goal 也要能回收（第 3 轮 I-04）。
2. **方案**：**`GoalScopeFactory.create(goal_id)` → `LifetimeScope`，按资源类型释放**（选）：Goal 终态、本宿主上它的命令都 `done`，或 `dead` 且进程已由执行器或 R22/R40 的停止执行器确认消失时才 `dispose`（`dead{worker_unconfirmed}` 时保持占用）；启动器与进程一律结束；审查副本一律删除；Worker 工作区只在 `finished` 时删除，`stopped` 时保留。`CommandExecutorRegistry`、`FaultsFactory` 用 C1 的工厂辅助。
3. **数据流**：装配入口创建三个工厂并注入；Dispatcher 首次处理某 Goal 的命令时创建作用域；满足条件后 `dispose`。
4. **失败**：`dispose` 失败 → 记 error，资源留给 C6 的孤儿扫描；作用域只在内存，崩溃后靠 `recover` 与孤儿扫描。
5. **验证**：C4-DSP-02a、C4-DSP-09a。

## 6. 第 4 轮落实的登记项

| 来源 | 内容 | 位置 |
|---|---|---|
| R22、R23 | 回收条件含 `spawn_intent_at`；停止执行器凭自己的领取补写；停止键重新激活 | C4-DSP-08 |
| R24 | 开轮预留、最小 2 000、`budget_insufficient` → `budget.exhausted`、字段 `budget_remaining_tokens`、`reserved_tokens` | C4-TURN-01、03、06，C4-GRD-01，D-2 |
| R25 | `detectRunaway(…, now_ts)` 每次推进与每秒；级别单调 | C4-GRD-03，D-11 |
| R28 | 字段名 `kill_requested`；登记 1 s 后续做 | C4-KILL-04，D-4（`kill_effective` 与 `isKillEffective` 删除） |
| R29 | `emergencyStop(facts, …)` | C4-SCH-03c，D-9 |
| R30 | 先 `noteDelivery` 再处理；`countRecentEvents`、`deadLetter`、`revokeLease` | C4-SCH-03、C4-GRD-02、03，D-1、D-11 |
| R31 | `adapter_error` | C4-TURN-06a 行 5 |
| C2 U3 | 先追加 `agent.decision` 再 step `operator.kill` | C4-TURN-03 |
| C2 U4 | `beginSpawn` 的 `wrong_kind`、`already`，用于 `run_review` | dispatcher.md 端口、D-3 |
| C5 U-2 | `tool_mode: narrowed` | C4-TURN-01b、C4-GRD-03a 行 2 |
| C5 U-9 | 交接五项（`prompt_version`、中止映射、`signal.reason` 七个值、`deadline_ms`、工具事件核对当前轮） | C4-TURN-01、02、04 |
| C6 U5 | 放行后的停止记 `killed` | C4-DSP-06 |
| C6 U6 | 审查恢复不重跑 | C4-DSP-05 |
| C6 U7 | `onWake` 250 ms；`beginSpawn` 用于审查 | dispatcher.md 端口、C4-DSP-07 |
| C6 U8 | 启动器命令行 | dispatcher.md 开头、D-3 |
| R-C7-06 | 两个钩子可暂停；`scheduler` 就绪定义 | C4-FAULT-01、C4-SCH-05 |
| C8 U8-12 | 阶梯顺序；`terminate` 后 5 s SIGKILL；Super-agent 先 `narrow_tools` 再 `abort` | C4-GRD-03 |
| C3 U-1 | 追上游标后才推理 | C4-TURN-01 |
| R6 | ADR 0012 | §2 |
