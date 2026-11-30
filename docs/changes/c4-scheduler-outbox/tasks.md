# C4 scheduler-outbox — tasks（v4b）

一张清单，按生命周期顺序（`03` §8.2）。「角色」列是该任务的唯一执行角色。证据写进 `reports/<role>-<task>-<YYYYMMDD-HHMM>.md`。

**基线**：C2、C3 已合并，且登记表第 4 轮裁决（R22～R31、C2 U3/U4、C5 U-2/U-9、C6 U5～U8）与 `phase0/review/register-updates-r4-c4.md` 中所有「必须」条目已在所属 change 合并后的 main。D1 只依赖 C1 合进 main（D0 Q-C4-D-01 的裁决）。C6 的条目是 C6 的准入条件；C4 用自带 fake Worker 可执行程序（按 C6 启动器约定）验收。**后端**：验收与 chaos 只在 Postgres 上跑；标 `[backend-neutral]` 的场景由 c2b 合并时在 SQLite 上复验。**时间**：`CIMEDIC_TEST_TIME_SCALE=0.01` 只用于 `shutdown-faults-chaos.md` 开头列出的恢复类用例；kill 与延迟类用例按生产时序；生产租约数值由 C4-DSP-01a 行 3 验证。**构造事件**只经正式入口（`createGoal`、`requestKill`、测试执行器的 `appendCommandEvents`、`completeCommand`）。

| ID | 角色 | 内容 | 验收标准 | 证据命令 |
|---|---|---|---|---|
| A0 | 审计者①② | 规格审计（绑定聚合哈希） | 两人都 MERGE | `shasum` 命令见 `changes/README.md` |
| A0b | Leo | 高风险批准；批准 register-updates-r4-c4 的上游增量 | DECISIONS.md 有记录 | — |
| A0c | Planner | 核对上游：登记表第 4 轮 C4 相关裁决与 register-updates-r4-c4 每条「必须」在所属 change 中的需求编号与已审计哈希；GLOSSARY 中 Spawn intent、Stop lane、Lifetime scope 与本规格一致（Spawn guard 已作废）；事件写入口（`appendCommandEvents`、`completeCommand`、`beginSpawn`、`noteDelivery`、`withEmergencyTx`、`revokeLease(goal_id, holder, epoch)`、`takeOverForKill`、`resumeKill`、`assertLive({lock})`）与 C2 名称一致；C1 v4 的 `TurnRequest` 字段（`budget_remaining_tokens`、`deadline_ms`、`tool_mode`）与 `agent.turn.started.reserved_tokens` 一致 | 列表无空项 | `grep -n` 各需求编号 |
| T1 | 测试者 | 按每个 `#### Scenario:` 写验收测试：`tests/acceptance/c4/`（SCH、TMR、TURN、GRD、DSP）与 `tests/chaos/`（SHUT、FAULT、CHAOS、KILL）；**Examples 表每一行一个用例**，测试名 `Scenario: <完整场景名> [<行号>]`；fake Worker（互斥探针）、`FakeAgentRuntime`、`FakeExecutors` 放 `tests/support/`，只写临时目录 | ①`gate:scenario-map` 通过；②行数核对：每个场景的用例数 = 其 Examples 表行数（无表则 1）；报告贴「场景名 → 表行数 → 用例数」三列清单；③ C4-KILL-01、02、03 每个变体 ≥ 20 个有效样本 | `npx vitest list tests/acceptance/c4 tests/chaos --json` |
| T2 | 测试者 | 在基线上运行，贴原始输出 | 全部 failed、无收集错误；通过 + 失败 + 跳过 + todo = 收集总数 | `npx vitest run tests/acceptance/c4 tests/chaos --reporter=json` |
| D0 | 开发者 | 读规格提 QUESTION | QUESTION 列表；涉及契约/安全的标「停等」 | `ls reports/` |
| D1 | 开发者 | 三个工厂（`CommandExecutorRegistry`、`FaultsFactory`、`GoalScopeFactory`）与 C1 工厂契约测试模板；kill 点与暂停点（C4-DSP-02、C4-FAULT-01） | Canon TDD 证据（测试清单、每个新测试的红与绿） | `npx vitest run tests/unit/orchestration/application/factories*` |
| D2 | 开发者 | Scheduler：租约、只折叠到游标、连续批 + 级联、kill 丢弃、定时器、应急停止、投影、唤醒、kill 保留槽、全局 kill 续做、`onCommitted`（C4-SCH、C4-TMR、C4-KILL-03/04） | 同上 | `npx vitest run tests/unit/orchestration/application/scheduler*` |
| D3 | 开发者 | 推理：预检、开始复查、工具事件、结果仲裁、中止映射（C4-TURN） | 同上 | `npx vitest run tests/unit/orchestration/application/turn*` |
| D4 | 开发者 | 守卫：L1 预检、`noteDelivery` 在处理前、L3 规则表、`detectRunaway` 每秒调用、升级阶梯及其恢复（C4-GRD） | 同上 | `npx vitest run tests/unit/orchestration/application/guards*` |
| D5 | 开发者 | Dispatcher：两条通道、截止与租约、退避、两段式启动顺序、恢复、仲裁、两条停止路径、确认消失后释放名额、作用域（C4-DSP） | 同上 | `npx vitest run tests/unit/orchestration/application/dispatcher*` |
| D6 | 开发者 | 优雅停机（C4-SHUT）；`gate/required-suites.json` 加 `"chaos"`；自检 `make gate` 全绿；全新子 Agent 对抗自审并修完 Important；开发报告 | 回执末行 `GATE PASS <sha> complete`；`test:chaos` ≤ 20 分钟 | `make gate` |
| A1 | 审计者①② | 代码审计（绑定 commit SHA），按「需求→场景→Examples 行→测试→代码」逐条打勾；随机抽 3 个新单测在实现前的提交上重跑须失败；做下面的变异检查 | 两人都 MERGE | 见审计报告 |
| A2 | 开发者 | 合并（`03` §8.3）+ 合并后 main 上重跑 gate | 回执 | `make gate` |
| A3 | 开发者 | 归档（`03` §8.4） | 四项齐全 | `ls docs/changes/archive/c4-scheduler-outbox` |

## 变异检查（A1 必做；每项写明「确定触发的失败条件」）

| # | 变异 | 必须失败的用例与条件 |
|---|---|---|
| 1 | 初始状态改为 `fold(全部事件)` | C4-SCH-02a 行 1：出现 `goal.stopped(internal_error)` 或没有 `run_review` |
| 2 | 有积压时仍在本事务 step 新追加的事件 | C4-SCH-03b 行 2：游标 ≠ c + 200 |
| 3 | `recover` 在 `spawn_intent_at` 存在时调用 `execute` | C4-DSP-05a 行 2：spawn 计数 = 1（期望 0） |
| 4 | 去掉放行前复查（启动器立即放行） | C4-DSP-06a 行 3：Worker 启动次数 = 1（期望 0）；行 7：A 的 Worker 启动次数 = 1（期望 0） |
| 5 | 启动器不常驻（放行后 exec 替换自身）或不监视管道 | C4-SHUT-01a 行 1、C4-DSP-05a 行 3：宿主死后 1 s 时 Worker 或启动器仍存活 |
| 6 | `beginSpawn` 不核对 kill | C4-DSP-06a 行 2：spawn 计数 = 1 |
| 7 | `stop_worker` 走普通通道 | C4-KILL-01a：p95 > 300 ms（普通槽被占满，停止命令得不到槽） |
| 8 | 执行器异常直接 `dead`、不 `cleanup` | C4-DSP-08a 行 1：`outbox.dead` 出现且其提交时刻探针不可获取 |
| 9 | 决定事务不先处理积压 | C4-TURN-03a 行 4：出现 `agent.decision` 或 `start_worker` |
| 10 | 工具事件写入失败后继续推理 | C4-TURN-02a 行 3：第一个 turn_id 有 `agent.decision` |
| 11 | 应急停止的资源清单改用快照 | C4-SCH-03c 行 3：没有该 Task 的 `stop_worker` |
| 12 | 定时器先全部追加再 step | C4-TMR-01a 行 3：终态后出现 `turn:<T>` 的 `timer.fired`（存储拒绝，事务反复回滚，用例超时失败） |
| 13 | L3 计数包含 `worker.output` | C4-GRD-02b：出现 `guard.escalated(event_rate)` |
| 14 | 不调用 `resumeKill` | C4-KILL-04a：其余 2 个成员 1.5 s 内没有 `operator.kill` |
| 15 | 投递计数改为失败后才计 | C4-GRD-02a 行 4：3 次崩溃后仍在处理同一事件，没有死信 |
| 16 | 决定事务在 `kill_requested` 为真时仍调用 `check` | C4-TURN-03a 行 6：出现 `goal.finished` |
| 17 | 去掉放行后复查与执行器自查（只剩停止通道），并让停止通道延迟 2 s | C4-DSP-06a 行 10：进程组 3 s 后仍存在 |
| 18 | 开轮的预留沿用锁外算出的 `R` | C4-TURN-01b 行 4：出现 `agent.turn.started`（期望 `budget.exhausted`） |
| 19 | 决定事务不先触发到期定时器 | C4-TURN-03a 行 5：出现 `agent.decision` 或 `start_worker` |
| 20 | 决定事务在 `kill_requested` 为真时仍追加并结算决定 | C4-TURN-03a 行 8：终态为 `budget_exhausted` |
| 21 | `terminate` 一律等待 `worker.exited` | C4-GRD-03a 行 8：阶梯停在 `terminate`，没有 `goal.stopped` |
| 22 | 第 `guard_delivery_max` 次投递就转死信 | C4-GRD-02a 行 4：第 3 次投递没有到达 `sched.before_tx_commit` |

## 完成定义

`03` §8.3 五条与 §8.4 四条全部满足；`gate/required-suites.json` 含 `chaos`；A0c 核对表无空项；C4-KILL 的样本数与 T1 的行数核对清单在开发报告和审计报告中各贴一次原始输出。
