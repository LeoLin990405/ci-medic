# 跨 change 契约增量登记表（第 3 轮，2026-11-27）

整合者（Planner）按 Leo H-05 编写。它取代各 `amendments*.md` 作为本轮的唯一依据：那些文件保留为历史，以后不再追加；新增量一律登记在本表末尾。

**本轮新发现（事实）**：Leo 在 2026-11-26 08:48～09:07 之间又更新了两份文件，C2～C8 的 v2 规格都还没有吸收：
- `01-DESIGN.md`：新增 §11.1 防失控守卫（L0～L3 + 升级阶梯），新增 stop_reason `runaway_detected`；§4.1 新增工厂装配规则。
- `03-开发范式.md`：新增 §5.6 工厂模式、§5.7 开闭原则；gate 由 15 步变为 17 步，新增 `closed-surface`、`core-touch`。

本表用 R8、R9、R10 统一登记，状态列以 C1 v3 为准。

## 0. 冲突裁决（R1～R52，另有 R38a、R39a、R40a、R44a、R44b、R44c、R45a、R45b、R49r 九条修订；所有 owner 必须以此为准；R37～R50 为第 4 轮后 H-12 的统一方案，2026-11-27 20:21）

| # | 冲突 | 裁决 | 理由 | 受影响 |
|---|---|---|---|---|
| R1 | 执行器在 spawn 前怎样取得持久化身份：C4 用 `beginSpawn`，C6 和 C2-A16 用 `spawnGuarded` | **以 C4 为准，用 `beginSpawn` + `appendCommandEvents`**。`beginSpawn` 在一个事务里锁 Goal 行和命令行，核对四件事：claim_token 有效、Goal 非终态、`kill_requested = false`、不存在该 Task 的 `stop_worker:<task_id>*`；通过后写 `spawn_intent_at` 和 `spawn_host` 再提交，spawn 在锁外进行。`spawnGuarded` 作废。两个暂停钩子改名为 `disp.before_begin_spawn`（领取核对后、`beginSpawn` 前）和 `disp.after_begin_spawn`（意图落盘后、spawn 前） | 执行器端口归 C4；C6 design D-2 已论证不在锁内 spawn | C2、C4、C6、C7 |
| R2 | 命令幂等键有三种写法 | **统一为四个键**：`start_worker:<task_id>`、`run_review:<task_id>`、`stop_worker:<task_id>`（超时或普通停止）、`stop_worker:<task_id>:kill`（kill）。两个停止键用同一个键重复入队时视为重复，保留第一条 payload；其他键同键不同指纹时报 `IdempotencyConflict`。kill 键和普通停止键可以并存：正在退避或已 dead 的普通停止，不能吞掉 kill | C3-A6、C4-A3；C3 不需要知道存储分配的事件 id | C1、C2、C3、C4、C6、C7 |
| R3 | `worker.exited` 和 `task.evidence` 由谁写 | **只由该 Task 的 `start_worker` 执行器写**（execute 或 recover），经 `appendCommandEvents` 或 `completeCommand`，带 claim fencing。`worker.exited` 的幂等键为 `<start_worker outbox_id>:worker.exited`。**唯一例外**：`start_worker` 已 dead（`claims_exhausted`），且 Task 有 `worker.started` 没有 `worker.exited` 时，由回收同事务入队的 `stop_worker:<task_id>` 执行器在**确认进程已不存在后**补写 `worker.exited{reason: crashed}`，用同一个幂等键。确认不了（`worker_unconfirmed`）就什么都不写，名额保持占用，由操作员按 RUNBOOK 处理。除此之外，`stop_worker` 不写任何事件。`review.*` 只由 `run_review` 执行器写 | 同一键不会有两条路径同时写不同 payload；名额不在进程确认消失前释放 | C1、C2、C4、C6 |
| R4 | kill 在哪里入队 `stop_worker`：C2 `requestKill`、C7、C4 `emergencyStop` 三处都在做 | **只有一个权威入口**：C2 的 `requestKill(target, actor, kill_id, {audit})`。它在同一事务里：置 `kill_requested`；追加 `operator.kill{scope, request_id, kill_id}`；为每个「已入队 `start_worker`、没有 `worker.exited`」的 Worker Task（包括已领取未 spawn 的）入队 `stop_worker:<task_id>:kill{reason: kill, grace_ms: 2000}` 并追加 `outbox.enqueued`；写审计行；`NOTIFY commands_ready`。C7 只调用它。C3 的统一出口和 C4 的 `emergencyStop` 产出**同一个键**，自动去重。进行中的普通停止在 kill 到来时把剩余宽限缩到 ≤ 2000 ms（C3-C6）。全局 kill 的成员集以 `kill_id` 为主键登记，C4 每轮对未完成的成员集调用 `resumeKill(kill_id)` 续做 | 一处负责，多处产出同键 | C1、C2、C3、C4、C7 |
| R5 | `sandbox_unavailable` 在哪里用 | 枚举新增该值（C1）。**三个使用点**：① 提交时（C7 GoalService → `execution.requiredSandbox` + `preflight(container, 5 s)`）：不可用就在同一事务里追加 `goal.received` 和 `goal.stopped(sandbox_unavailable)`，不跑推理；② 执行时（C6 `start_worker` / `run_review` 预检失败）：`outbox.dead{error_code: sandbox_unavailable}` → C3 立即停止为 `sandbox_unavailable`，不进入 recover。字段名是 **`error_code`**（C3 里写的 `reason_code` 改正）；③ local-ci 提交不可信仓库而 container 不可用：CLI 退出码 4，不创建 Goal | PRD-S13 | C1、C3、C6、C7 |
| R6 | ADR 编号 | 0009 kill 直接入队、0010 轨迹锚定、0011 开关冻结（已存在）；C4 提的「spawn 意图」**改为 0012**，由 Planner 起草，C4 的引用改为 0012 | 撞号 | C4、Planner |
| R7 | kill 的 HTTP 续做协议：C1 v2 用 `X-Resume-Request-Id`，C7 用 `Idempotency-Key` | **采用 C7 的 A7-12、A7-21**：两个 kill 端点都必须带 `Idempotency-Key`；服务端派生 `kill_id = "kill-" + 前 32 位十六进制(sha256(tenant ‖ key))`；202 响应体为 `{accepted, request_id, kill_id[, goal_ids]}`；部分失败返回 503，错误体带 `kill_id`；同键重试即续做；`request_id` 每次都是新值。`X-Resume-Request-Id` 作废 | `request_id` 与 `kill_id` 分离，语义更清楚 | C1、C2、C7 |
| R8 | 防失控守卫（设计稿 §11.1，新） | stop_reason 新增 `runaway_detected`，事件新增 `guard.escalated`（均由 C1 定义）。分工：**L2 进展检测**是 C3 的纯函数 `detectRunaway(state, limits) → null | {level, detector}`，检测器 `repeat_tool_signature phase_reentry no_progress silent`；`runaway_detected` 不走 retry。**L1** 归 C5：`runTurn` 在每次 LLM 请求前按剩余 token 预算 fail-closed；另由 C4 预检。**L0** 归 C6：pids、CPU、内存、磁盘上限，墙钟由监督者计时。**L3** 归 C4：因果链深度、单 Goal 每分钟事件数、同一事件投递次数上限，超限进死信并 `stopped(internal_error)`。**升级阶梯**（warn → 收窄工具 → abort → SIGTERM 5 s → SIGKILL → 吊销租约、fencing + 1 → stopped）由 C4 执行，每一步写 `guard.escalated`。场景由 C8 负责：死循环、静默挂起、重复调用工具，加一组反例：长测试但持续有输出，强杀次数必须为 0。PRD 新增 M10 和 S15/S16 | 设计稿 §6、§11.1 | C1、C3、C4、C5、C6、C8、PRD |
| R9 | 工厂模式（`03` §5.6、设计稿 §4.1，新） | C1 定义工厂规则：`XxxFactory.create(kind, config)`，显式注册表，同名注册即启动失败，未知 kind 报 `factory_unknown_kind`，配置不合法报 `factory_invalid_config`，生产 profile 请求 fake 报 `factory_fake_in_production`，持有资源的对象一并返回 `dispose`；arch 规则只允许本工厂模块和装配入口 import 具体适配器；C1 还给出工厂契约测试模板，并交付自己五个端口的工厂。各 owner 交付自己的工厂：C2 `EventStoreFactory`（postgres、fake；sqlite 归 c2b）；C5 `AgentRuntimeFactory`（pi、scripted、fake）和 `LLMProviderFactory`；C6 `WorkerRunnerFactory`（claude-code、mock、fake）和 `SandboxFactory`（worktree、fake；container 归 c6b）；C8 `TelemetryFactory`（console、none；otel 归 c8b）。聚合工厂 `Goal.create()` / `Goal.rehydrate(events)` 归 C3；每 Goal 作用域工厂（回收进程、容器、工作区）归 C4 和 C6 | `03` §5.6 | 全部 |
| R10 | 开闭原则（`03` §5.7，新） | C1 的 gate 加 `closed-surface`（block）和 `core-touch`（warn）两步。每个 change 的 design.md 要写明这次用了哪个扩展点；改已有实现的，写明为什么扩展不了 | `03` §5.7、§9 | 全部 |
| R11 | fixture 清单的形状：C1 v2 与 C8 不兼容 | **采用 C8 的形状**：一个 `acceptance` 对象；每个场景自带 `base_commit`；`limits_override` 只在测试装配里生效。另并入 C6 的 `test_globs`、`report: "tap"`、mock 文件 schema，A-C6-33 的 `fixtures/TRUSTED.lock` 绑定，A8-21 的 `argv_sha256`，以及 C3-A8 的 `target.origin`。schema 由 C1 拥有 | Kimi C1 r3 I-2 | C1、C6、C7、C8 |
| R12 | 审查结果事件的表示：C1、C6、C8 三方不一致 | `review.passed` 必须七项全部 `ok: true`。`review.rejected.outcome ∈ checks_failed cancelled timeout`；`failed` 必须恰好等于 `ok: false` 的 id 集合；取消和超时的原因写在 `fresh_clone_tests.detail`，未执行项写 `not run (<outcome>)`；**没有顶层 `detail`**。所有成功场景按七项写 | Kimi C1 r3 I-3/I-4 | C1、C6、C8 |
| R13 | `/metrics` 放在哪里 | 不属于控制平面 OpenAPI；由独立的 loopback 监听器 `CIMEDIC_METRICS_BIND` 提供，B 级，归 c8b。C1 只保留这个配置键 | A8-1 已撤回，A8-25 | C1、C8 |
| R14 | Codex Worker | v1 不实现（C6）；设置 `CIMEDIC_WORKER_KIND=codex` 即启动失败 78。核对到的密钥变量名 `CODEX_API_KEY` 只记录，不进键表 | `worker-cli.md`；Codex C1 r3 I-9、Kimi M-4 | C1、C6 |
| R15 | 范围（H-05 问题 3） | 拆出四个后续 change：`c2b-sqlite`、`c3b-large-plan-4-steps`、`c6b-container-sandbox`（容器沙箱 + 真实 Worker）、`c8b-otel-metrics`。阶段 0 不写完整规格、不审计。各 owner 把 B 级内容移出，契约形状保留在 C1。**真实 Worker 是 A 级，但只能在 container 里跑，而 container 是 B 级**，所以 c6b 不交付，真实 Worker 就是缺项；按 REPORT 问题 6 的推荐如实报告（问题 6 待 Leo 定） | H-05 | C2、C3、C6、C8、PRD |

| R16 | fixture 仓库归谁：C6 E1 需要 fixture，C8 依赖全部 change，构成合并环（PRD r2 Codex I-1） | fixture 仓库（`fixtures/<name>/`）、`fixtures/TRUSTED.lock`、`resetFixture`（Intake 上下文）**从 C8 移到 C7a**；C8 只保留 fixture **场景**的端到端测试和 Trap Pack。工作副本路径统一为 C8 的 `CIMEDIC_DATA_DIR/fixtures-work/<name>/<scenario>/<run-id>/`，C7 的路径检查要改成这个形状 | 打破环：C4 → C7a → C6 → C7b → C8 | C6、C7、C8、PRD |
| R17 | kill 计时的起点和终点（PRD r2 Codex I-2、Kimi I-2） | 起点是该 Goal kill 事务的提交时刻，取数据库时钟，即 `operator.kill.ts`；终点是进程生命周期记录器观察到最后一个 Worker 进程组或容器消失；≥ 20 次运行 p95 ≤ 3 s，且每次 ≤ 3.5 s；清理没能确认的一次算失败；全局 kill 从成员集登记提交算起，≤ 5 s（活动 Goal ≤ 5 个时）。**不**以 HTTP 202 为起点；A8-17 的「202」作废 | 一个时钟、一种口径 | C4、C6、C7、C8 |
| R18 | M8 的注入点和「≤ 1 个 Worker」怎么证明（PRD r2 Codex I-3） | 注入点增加 `disp.after_begin_spawn`（意图已落盘、尚未 spawn）和 `disp.after_os_spawn`（进程已起、pid 文件和 `worker.started` 还没写）；用**互斥探针**判定重叠：chaos 模式下 mock Worker 对 `<data>/probe/<task_id>.lock` 加排他锁，拿不到锁就写重叠标记。pid 文件和容器标签采样只作辅助证据；C6 提供进程生命周期记录器（每个 Worker 的启动和退出时刻，单调时钟） | 采样会漏掉短暂的重叠 | C4、C6 |
| R19 | 验收入口归可信侧（PRD r2 Codex C-1、C-2） | Review 只用可信清单里的命令（核对 `argv_sha256`）；**测试文件取自 `base`，不取候选**；测试结果按测试身份逐个核对：`base` 上收集到的每个测试，在候选上都要出现并且 `ok`，否则 `fresh_clone_tests` 失败，detail 为 `missing test results`；仅进程退出码为 0 不够。可信 fixture 在执行前核对工作副本的树哈希（C1-CON-15 的 `verifyWorkCopy`），对不上就按 `external` 处理 | 候选补丁不能干预验收的控制流 | C1、C6、C7、PRD |
| R20 | 防失控场景与 mock 模式（R8 的落地） | mock 模式新增 `loop_tool`（每秒重复同一个工具调用签名）和 `silent_hang`（没有任何输出）；`hang` 改为每 10 s 输出一行心跳（PRD-S6 走墙钟超时，而不是 `silent`）。场景：PRD-S15（`loop_tool` → `runaway_detected`）、S15b（`silent_hang` → `runaway_detected`）、S15c（长时间运行但有进展 → 强杀 0 次）；`runaway_detected` 不走 retry | 设计稿 §11.1 的测试要求 | C1、C3、C4、C6、C8 |
| R21 | 同一个 PRD 场景，评测里允许的终态不一致（PRD r2 Codex I-6、Kimi I-9） | PRD §4.2 写定两套口径：「确定性测试的精确终态」是场景复现，C8 用；「真模型允许终态」是 M1b 的判分集合，C5 和 C8 共用。M1b 低于门槛就阻断合并（除非 Leo 书面接受）。M3 按场景计：PRD-S1、S3 各至少 1 次 fixed，依赖 c6b。审查检查一律七项；M2 门槛一律 75% | 一个指标一种口径 | C5、C6、C8 |

| R22 | R3 例外的触发条件（C2 U1、C4-A10） | **采纳**：`start_worker` 已 `dead{claims_exhausted}`，且（Task 有 `worker.started` **或**命令有 `spawn_intent_at`），且没有 `worker.exited` 时，回收同事务入队 `stop_worker:<task_id>`；该停止命令的执行器凭**自己的有效领取**、经 `completeCommand` 补写 `worker.exited{crashed}`（`outbox_id` 填 `start_worker` 的 id，C2 U10）；确认不了就什么都不写，以 `dead{worker_unconfirmed}` 结束 | 两段式启动下，意图已落盘、`worker.started` 未写时也可能有进程；否则名额永远不释放 | C1（v4 已改）、C2、C4、C6 |
| R23 | 停止键已完成后，同键再入队怎么办（C2 U2） | **采纳**：已有命令为 `pending`/`running` → 视为重复；为 `done`/`dead` → **重新激活**（回到 `pending`、尝试数清零、payload 不变）。其他命令键同键不同指纹仍报 `IdempotencyConflict` | 回收需要的新清理不能被早已完成的同键停止吞掉 | C1（v4 已改）、C2、C4 |
| R24 | token 预算：先预留、再结算（C5 U-5～U-7、U-13；C4 N-C4-7） | **采纳**：`limits_snapshot.turn_token_reserve`（默认 60000，C3 定义）；C4 开轮前算 `R = min(Goal 剩余 token, turn_token_reserve)`，`R` 小于 2000 就不开轮、直接追加 `budget.exhausted(tokens)`；`agent.turn.started.reserved_tokens = R`，`TurnRequest.budget_remaining_tokens = R`（**字段名用 C1 v3 的 `budget_remaining_tokens`**，C4 N-C4-7 的 `budget_remaining: {tokens}` 合并进来，不另建字段）；C3 计费：started 时 `spent.tokens += R`，`agent.decision`/`agent.turn.failed` 时 `spent += usage − R`，持久化推理定时器补写的失败（usage 为 0）**不退还**；C5 收到 `budget_insufficient` 时返回失败，C4 据此追加 `budget.exhausted(tokens)`，不写 `agent.turn.failed` | 崩溃时只多记不少记；预算耗尽应停为 `budget_exhausted` | C1（v4 已改）、C3、C4、C5 |
| R25 | `detectRunaway` 的签名与签名来源（C3 U-3、U-5；C4 N-C4-6；C6 U2、U3；C5 U-10） | **采纳 C3 的三参数** `detectRunaway(state, limits, now_ts)`（数据库时间，domain 不读时钟；对 R8 的偏离，有理由）。C4 每推进一次、持有租约期间每秒各调用一次；返回的 level 不低于已记录的最高 level（N-C4-6）。Worker 侧签名用**结构字段** `worker.output.tool_signature`（C6 U2）；C3 U-5 提议的「从文本行解析签名」**不采纳**，因为文本是会被脱敏截断的自由文本。Super-agent 侧签名 = `sha256(tool ‖ "\n" ‖ agent.tool.called.args_preview)`，C5 保证同样的调用得到逐字节相同的预览（C5 U-10）。L0 资源检测器 `resource_*`（C6 U3）：同一 Task 的 `worker.exited{crashed}` 之前有 `guard.escalated{terminate, resource_*}` → `stopped(runaway_detected)`，不走 retry | domain 纯；签名稳定 | C1（v4 已改）、C3、C4、C5、C6 |
| R26 | worktree 里执行候选 head 的依据（C6 U1） | **采纳**：`TRUSTED.lock` 的场景项增加 `trusted_trees`，由 C7a 的锁文件生成器按 mock 补丁确定性计算；`verifyWorkCopy(…, role)` 中，`base` 角色核对 `base_tree`，`head` 角色核对 `trusted_trees` | 否则 C6 无法在 worktree 里执行任何修改后的 head | C1（v4 已改）、C6、C7 |
| R27 | artifact 与 `createGoal` 的写入顺序（C7 R-C7-03 vs A7-19 / C2 U12、U13） | **采纳 R-C7-03**：先 `put(bytes)` 写好内容寻址的 blob（脱敏、fsync、rename，不插行），再在 Goal 事务里插 artifact 行（只在 `created: true` 时）；没有行引用的 blob 1 h 后回收；未引用字节总量 ≤ 64 MiB。A7-19 的暂存区方案作废；C2 U12（`ArtifactUnavailable` 窗口）随之不再需要；C2 U13 的签名改为 `{kind, sha256}` | 证据在 Goal 可见时必须可读 | C2、C5、C7 |
| R28 | 「kill 已生效」的判定（C4 N-C4-1、C4-A2 改名；C7 R-C7-01、02、05；C2 U5） | **采纳 R-C7-05**：全局 kill 登记成员集的同一事务里，对全部成员置 `kill_requested = true`，所以 `kill_requested` 就是「kill 已生效」；**不新增 `kill_effective` 字段**（C4-A2 的改名不采纳，C4 第 4 轮把它改回 `kill_requested`）。单目标 kill 对「已终态但仍有未结束 Worker 的 Goal」也入队 `stop_worker:<task_id>:kill`，不改 Goal 的终态字段（R-C7-01）；全局 kill 的成员集 = 非终态 Goal ∪ 有未结束 Worker 的终态 Goal。同一 `kill_id` 但目标或角色不同 → `IdempotencyConflict`，C7 映射为 409（R-C7-02）。C4 对登记超过 **1 s** 仍未完成的 kill 调 `resumeKill`（C2 U5，取代 C2-A14 的 2 s）。`beginSpawn` 另核对 `spent.worker_runs < max_worker_runs`（C4-A1 补充） | 同一个概念只有一个名字（`03` §4） | C1（v4 已改）、C2、C4、C7 |
| R29 | `emergencyStop` 的入参（C4-A11） | **采纳 C4**：`emergencyStop(facts, reason, summary) → Effect[]`，`facts = {open_worker_tasks: [{task_id, workspace_ref, handle|null, has_spawn_intent}], active_timer_keys}`，由 C4 从命令表和事件流读取；纯函数，不依赖状态机状态。C3 v3 以状态为入参的版本要改 | 应急路径不能依赖可能已经坏掉的那部分 | C3、C4 |
| R30 | L3 投递计数（C2 U6 vs C4 N-C4-4） | **采纳 C2 的 `noteDelivery`**：处理每个事件之前先在独立事务里计数；它失败就不处理该事件。这比「失败后才计数」（C4 的 `recordDeliveryFailure`）更稳：处理过程中宿主崩溃也会被计入。C4 N-C4-4 里的 `countRecentEvents`、`deadLetter`，以及 N-C4-3 的 `revokeLease`，**都采纳**为 C2 端口方法；阈值、死信与 `guard.escalated` 由 C4 写 | 崩溃循环也能被发现 | C2、C4 |
| R31 | 推理适配器自身的缺陷怎么停（C5 U-8） | **采纳并改形**：不让 C3 去匹配自由文本 `detail`，而是在 C1 的 `turn_failure` 增加 `adapter_error`；C5 返回 `failed{detail: adapter_internal_error}` 时，C4 写 `agent.turn.failed{kind: adapter_error}`，C3 映射为 `stopped(internal_error)`，不重跑 | 判定只依赖结构字段 | C1（v4 已改）、C3、C4 |
| R32 | R9 对 C8 的要求（C8 U8-10） | **改判采纳**：C8 没有自己的端口，不建工厂；Telemetry 端口和 console、none 工厂由 C1 交付，`otel` kind 由 c8b 在 C1 的工厂上注册 | YAGNI（`03` §5.6） | C8、c8b |
| R33 | CLI 退出码（C7 对 R5 ③ 的改正） | **采纳**：CLI 退出码表归 C7，是关闭面；`4` = 需要 container 但不可用，`11` = 等待超时（「未及时确认」）。C1 v3、v4 **没有** CLI 退出码契约，只规定 `78` = 配置错误，与 C7 的表一致；PRD-S13b（退出码 4）一致，不需要改 | 唯一来源 | C7、PRD |
| R34 | 费用（美元）预算维度（C5 U-12） | **待 Leo 定**。推荐 v1 只按 token 设闸口，费用记在 span 和 E1 报告；真实 Worker 每次运行用 `--max-budget-usd` 封顶（c6b）；以后需要时，由新 change 在 C1 的 `budget` 里加维度（只增，出 `budget` v2） | 设计稿 §11.1 L1 写的是「token 和费用」，但 v1 没有可靠的费用计量 | Leo、C1 |
| R35 | 「有进展」的依据（C6 U4） | **采纳**：新增审计类事件 `worker.progress{task_id, outbox_id, tree_hash, changed_files}`（事件类型共 25 种）；C6 每 30 s 检查一次，树哈希变化时才追加；C3 的 `no_progress` 用它 | 设计稿 §11.1「diff 哈希变化才算进展」 | C1（v4 已改）、C3、C6 |
| R36 | 终态之后迟到的 `agent.decision`（C3 U-7） | **采纳限制**：不把它加入审计类，存储照常拒绝，其 usage 不入账。由于 R24 已在 `agent.turn.started` 时预留计费，预算不会少算 | 审计类保持最小 | C1（v4 已写明）、C3、C4 |
| R37 | 全局 kill 与 `createGoal` 的串行化；对**全部**成员置 `kill_requested`（C2 r4 ①C4-1、② Critical 2 与 C3-1/C-4；C7 r4 ② C-2；PRD r4 ①② N-C1；C7 D0 Q-C7-D-03 / R-C7r4-13） | **方案**：<br>• 全局登记事务的加锁顺序为：先按 `tenant_id` 升序取各租户的 `admission:<tenant>` advisory lock（`createGoal` 取的就是这把），再选成员集，再按 `goal_id` 升序 `FOR UPDATE` 锁成员的 Goal 行，并对**全部**成员（含终态成员）置 `kill_requested = true`。<br>• 这样 `createGoal` 与登记严格先后：先提交的 Goal 是成员；等锁之后才提交的 Goal 不是成员，照常运行，即 kill 只针对生效点之前已存在的 Goal。<br>• 单目标 kill 与 `beginSpawn` 只锁一个 Goal 行，不取准入锁；整个系统的锁顺序仍是「advisory → Goal 行 → 租约行」，不会形成环。<br>• 对终态 Goal 置位，只改这个标志，不改任何终态字段；C2 D0 Q-C2-D-02 的「只对非终态置位」被本条取代。<br><br>**owner**：C2（D-12、C2-KILL-02）。<br>**配合方**：C7 只核对（C7-KILL-02 已按全员口径）；C6 的 `C6-STOP-01` 按 `kill_requested` 选停止对象，无需改。<br><br>**验收**：C2-KILL-02 新增三行：<br>• [create-first]：`createGoal` 先提交 → 是成员，被停；<br>• [register-first]：`createGoal` 在准入锁上等待，登记先提交 → 不是成员，可以 spawn；<br>• [all-members]：终态成员也置位，终态字段不变。<br>端到端由 C7b 的全局 kill chaos 覆盖 | 生效点之前已经可见的 Goal 不能漏网；一个概念只用一个标志 | C2、C7 |
| R38 | kill 接管卡住的宿主；首次 fence 检查的锁（C2 r4 ② Critical 1；C4 r4 ② C-01；C2 V13、C4 U4-4） | **方案**：<br>① **fence 检查不长持租约行锁**：推进单元开头的检查是一条不加锁的读（核对 holder、epoch、`expires_at > clock_timestamp()`）；提交前的检查对租约行加 `FOR SHARE`，只持有到提交。`revokeLease` 因此只会在「提交前检查到提交」这一瞬间等待。<br>② **自撤**：`revokeLease(goal_id, holder, epoch)` 保留 C2 的定义，只有当前持有者能调用，供守卫阶梯的 `revoke_lease` 级使用。<br>③ **kill 接管**：新增 C2 端口 `takeOverForKill(goal_id, kill_id, taker)`，只在该 Goal `kill_requested = true` 且 `kill_id` 已登记时可调用。<br>　• 租约行记录持有者的 `backend_pid`，每次 `withGoalTx` 开始时更新。<br>　• kill 路径（`requestKill`、`resumeKill`、全局登记、kill 槽推进）对 Goal 行用 `lock_timeout = 500 ms`；超时后调用接管：epoch + 1，然后对「属于 `cimedic_app`、事务已开启超过 1 s、正持有该 Goal 行锁」的后端执行 `pg_terminate_backend`（同角色无需超级用户）；再重试一次加锁。<br>　• 旧持有者的事务整体回滚；它之后的任何调用都得到 `LeaseLost`。<br>　• 只有 kill 路径能做接管，普通推进不能。<br><br>**owner**：C2（D-4、D-13、新端口）。<br>**配合方**：C4 的 kill 槽调用接管，接管后照 kill 处理；C4-KILL-03a 第 3 行改用它。<br><br>**验收**：<br>• C2-LEASE-03 新增 [kill-takeover]：两个宿主，A 用测试钩子停在 `withGoalTx` 里、持有 Goal 行锁；B 发 kill → 1 s 内 A 的后端被终止、kill 登记、A 的写入全部回滚，A 再调用得到 `LeaseLost`；<br>• [revoked] 改为验证不再需要等待；<br>• C4-KILL-03a 第 3 行的端到端时限不变 | 停住的推进不能挡住 kill；接管权限只给 kill | C2、C4 |
| R39 | 启动前就失败或耗尽的 `start_worker` 怎样终结（C2 r4 ① C4-2；C4 r4 ① C-3；C2 V1/V2、C3 V-1、C4 U4-9(d)） | **方案**（R3 的**第二个例外**）：`start_worker` 变为 `dead`（**不论 `error_code`**，包括 `claims_exhausted`、`executor_failed`、`sandbox_unavailable`；2026-11-27 21:00 统一口径，见 R39a）且**既没有 `spawn_intent_at` 也没有 `worker.started`** 时，存储在置 `dead` 的**同一事务**里追加 `outbox.dead{error_code}` 和 `worker.exited{reason: crashed, exit_code: null}`（幂等键 `<outbox_id>:worker.exited`，`outbox_id` 取该命令），并释放名额。旧领取令牌此后不能 `beginSpawn`，因此可证 0 次 spawn。<br><br>其余两种情况：<br>• 有 `spawn_intent_at` 或 `worker.started` 的，仍走 R22（停止命令补写，或 `dead{worker_unconfirmed}`）；<br>• 有意图之后，执行器 `failCommand({dead})` 被拒（C2 V2）。<br><br>C3 V-1「补写 `cancelled`」的变体**不采纳**：用 `crashed` 加同事务的 `error_code`，C3 不需要新分支。C3 的映射是：同一 step 里先见 `outbox.dead{error_code: sandbox_unavailable}` → `stopped(sandbox_unavailable)`；否则按 `crashed` 进入 `recover`（重试一次）。<br><br>**owner**：C2（D-10、D-11 的入口矩阵：`failCommand` 和耗尽回收可写这条 `worker.exited`）。<br>**配合方**：<br>• C1-CON-07 写明第二个例外；<br>• C3 吸收上述映射；<br>• C4-DSP-03a 第 2 行改为「等待 `worker.exited`」，删除直接进入 `recover` 的写法。<br><br>**验收**：<br>• C2-CMD-05a/05b 的 [executor]、[explicit-cap]、[start-clean]：同一事务里有 `outbox.dead` 和 `worker.exited{crashed}`、名额已释放、旧令牌 `beginSpawn` 被拒；<br>• C4-DSP-08a：Goal 离开 `working`，生命周期记录器 0 个进程 | Goal 不能停在 `working` 等一个永远不会来的事件 | C2、C1、C3、C4 |
| R40 | 审查命令耗尽后，遗留进程由谁清理、怎么确认（C2 r4 ② Critical 3；C4 r4 ② C-03；C6 r4 ② N-C2；C2 V5） | **方案**（把 R22 扩展到审查任务）：<br>• `run_review` 变为 `dead{claims_exhausted}`，且有 `spawn_intent_at` 或 `review.started`、但没有审查结果时，回收在同一事务里入队 `stop_worker:<审查 task_id>{reason: stop, grace_ms: 5000}`。<br>• 该停止命令的执行器凭自己的领取，按 C6 的 pid 记录找到审查进程组，确认它已消失后，经 `completeCommand` 写 `review.rejected{outcome: checks_failed}`：七项检查齐全，`fresh_clone_tests.detail = "interrupted; not rerun"`。确认不了就以 `dead{worker_unconfirmed}` 结束、不写事件，该 Goal 的审查作用域保持占用（RUNBOOK）。<br>• 没有意图的审查死信，维持现行 C3 的处理（不入队停止命令）。<br>• C2 V5「交给每 Goal 作用域清理」**不采纳**：第四次清理也失败时，没有任何执行者。<br><br>**owner**：C2（回收与入口矩阵：`stop_worker` 的领取对审查任务可写这条 `review.rejected`）。<br>**配合方**：<br>• C1-CON-07 写明 `stop_worker` 也适用于审查任务；<br>• C6 的停止执行器处理审查进程组；<br>• C4-DSP-08/09 在确认之后才释放作用域。<br><br>**验收**：<br>• C2-CMD-05b [review] 重写；<br>• C6 新行：第 4 次领取过期时审查进程仍活着 → 停止执行器杀掉它、确认、写 `review.rejected`；无法确认 → `dead{worker_unconfirmed}`；<br>• C4-DSP-08a 增加相应一行 | 每个耗尽的命令都要有一个有权确认退出的执行者 | C2、C1、C4、C6 |
| R41 | L0 超限时，`guard.escalated` 与 `worker.exited` 在同一个 `completeCommand` 里原子提交（C2 r4 ① C4-3、② Critical 4；C6 U-r4-12、U-r4-15；C8 U4-20） | **方案**：<br>• C2 的入口矩阵允许 `start_worker` 的领取在一次 `completeCommand` 里**按顺序**写：`guard.escalated{level: terminate, detector: resource_*, task_id = 本 Task}`，紧接着 `worker.exited{reason: crashed}`。<br>• 约束：至多一条；检测器必须是 `resource_*`；级别必须是 `terminate`；`task_id` 必须是本 Task；后面必须紧跟 `worker.exited`。违反任何一条 → `InvalidEvent`，整批回滚。<br>• C3 在同一 step 里同时看到这两条 → `stopped(runaway_detected)`，不重试。<br>• **L0 不追加 `level: stop`**（PRD M10 v5）；C8 U4-20「凡 runaway 停止最后一条都是 `stop`」只适用于 L2 阶梯。<br><br>**owner**：C2。<br>**配合方**：<br>• C1-CON-07 把 `guard.escalated`（仅 L0）加进 `start_worker` 可写的结果事件；<br>• C6-TR-09b/10b 按此写；<br>• C3 吸收映射；<br>• C8 补 C8-FIX-15e。<br><br>**验收**：<br>• C2-PORT-05 新增四行：[l0-batch] 合法批次一起提交；[l0-other-task] 跨 Task 被拒；[l0-wrong-level] 被拒；[l0-rollback] 故障时整批回滚；<br>• C3 的 S15e 映射用例；<br>• C8-FIX-15e | PRD-S15e 的事件必须有合法、原子的写入路径 | C2、C1、C3、C6、C8 |
| R42 | L3 死信与应急终态在同一事务里提交；授权上的例外（C4 r4 ① C-02；C4 U4-2、C3 V-3、C2 D-13） | **方案**：<br>• C2 新增入口 `withEmergencyTx(goal_id, lease, fn)`。它必须持有当前租约（fencing），但**不经状态机 step** 有毒事件。<br>• 在一个事务里允许写这些内容：插入 `dead_letters(goal_id, seq, detector)`；`guard.escalated{level: stop, detector: delivery_count 或 event_rate 或 causation_depth（C1-CON-02 的枚举值；2026-11-27 21:00 改正，C3 W-1、X-2）}`；随后的 `goal.stopped(internal_error)`（由 `emergencyStop(facts, …)` 产出，R29）；为未结束的 Worker 入队 `stop_worker`；投影 `projection_source = emergency`；把游标推过该有毒事件的序号。<br>• 原来独立事务的 `deadLetter` 并入这一入口。<br>• 授权例外只有两点：可以不处理有毒事件就推进游标；可以在投递计数超限时写入。其他入口规则不变。<br>• 事件顺序取 C3 V-3（先 `guard.escalated`，后 `goal.stopped`）；C4 U4-2 的相反顺序**不采纳**。<br>• 阈值语义由 C4 自己定：第 `guard_delivery_max + 1` 次投递不再处理，转死信。这样第 `guard_delivery_max` 次仍可在 `sched.before_tx_commit` 注入崩溃。<br><br>**owner**：C2（入口）、C4（调用方与阈值）。<br>**配合方**：C3 吸收 V-3 的映射。<br><br>**验收**：<br>• C2-GUARD-01 新增 [emergency-atomic]：死信行、`guard.escalated`、`goal.stopped`、`emergency` 投影在一次提交里出现；其中任一步失败 → 全部回滚；<br>• C4-GRD-02a 第 4 行 | 死信和终态不能只成功一半 | C2、C4、C3 |
| R43 | blob 的复用、回收与租约（R-C7r4-01；C7 r4 ① R4-C1、②③ C-3） | **方案**：<br>• 采纳 R-C7r4-01 的 blob 租约：`put` 在按 sha256 取得的 advisory lock 下插入或续上 `blob_leases(sha256, leased_until = now + 10 min)`，确保文件存在；回收在同一把锁下，只删除「没有 artifact 行、且租约已过期」的 blob；未引用字节总量 ≤ 64 MiB。<br>• 补上**引用提交时的最终仲裁**：`createGoal` 在事务里对每个 sha 取同一把锁（事务级），核对文件存在、内容哈希正确，然后才插入 artifact 行。回收要么发生在此之前（文件不在 → `InvalidEvent{artifact_missing}`；C7 GoalService 重新 `put` 一次再提交，仍失败就返回 503 `not_ready`），要么在提交之后（已经有行引用，不会被删）。<br>• 租约只用来避免过早回收；正确性来自这把锁和存在性核对。<br>• 本条取代 C2 D-7 的「按修改时间、1 h」。<br><br>**owner**：C2。<br>**配合方**：C7 实现 `artifact_missing` 时的一次重试。<br><br>**验收**：<br>• C2-ART 新增 [gc-vs-create]：用屏障分别让回收先、提交先；<br>• C7-API-07a [reuse-orphan] 增加「跨租约到期」的交错 | Goal 可见时，它引用的证据必须可读 | C2、C7 |
| R44 | 执行快照怎样交接给执行进程（C1 v6 的 C1-CON-15；X-01、X-02；C6 r4 ①② R4-C3/R4-C1；C7 r4 C-1；C8 r4 独立复跑；PRD r4 C-2） | **方案**：<br>• 凡在宿主上执行可信 fixture 命令的地方——审查的 base 与 head 运行、local-ci 预检、C8 的独立复跑——都必须照同一顺序：`snapshotWorkCopy`（不复制 `.git/`，拒绝符号链接，按复制后的实际内容算树哈希，校验后整份只读）→ 两段式启动器 → 收到放行信号后、exec 之前，对快照调 `verifyWorkCopy` → 以快照为 cwd exec（container 模式只读挂载）。复核不一致就不启动。<br>• Worker 本身在可写的工作区里运行，不在此列；它之后对 head 执行的命令，在此列。<br>• C6 提供唯一入口 `runTrustedCommand(lockEntry, scenario, role, srcDir, argv, sandbox)`，C8 的复跑必须调用它。<br>• C7a 先于 C6 合并，所以 local-ci 用 C1 的两个函数按同一顺序自己实现；`HEAD^{tree}` 改为按目录实际内容核对（C7 r4 C-1）。<br><br>**owner**：C6（X-01）。<br>**配合方**：C7（X-02）；C8（复跑调用 C6 入口）；C1 无需再改（v6 已具备）。<br><br>**验收**：<br>• C6-SBX-02 新增 [snapshot-tamper-e2e]：快照建好后先 chmod 再改写 → 宿主启动 0 个进程，生命周期记录器为空；<br>• C7-INT-02a [swapped-before-exec] 改为改写快照本身，断言 0 个进程；<br>• C8 eval §2 写明复跑走 `runTrustedCommand` | 执行的必须是校验过的那一份 | C6、C7、C8 |
| R45 | 进程组的定义与归属判断（C4 r4 ① N-C1；C6 r4 ① R4-C4、①② C-3/C-4；C6 U-r4-2/U-r4-3；C4 U4-10(a)、U4-12；C8 U4-23） | **方案**：<br>① 启动器（监督者）留在自己的进程组 A。Worker 或审查测试进程由启动器作为子进程启动，放进**新进程组 B**（`setpgid`）。启动器持有探针锁，B 继承这个文件描述符，所以锁要等 A、B 都结束才释放。<br>② kill 与停止对 `-pgid(B)` 发信号；启动器确认 B 为空后记录、退出。C4 U4-10(a)「同进程组」**不采纳**：那样向组发 SIGKILL 会连负责确认的监督者一起杀掉。<br>③ pid 记录统一放在 `<workspace>/.cimedic/<outbox_id>/{worker,review}.pid`，内容为 `{launcher_pid, pgid, leader_start}`。`leader_start` 在 Linux 取 `/proc/<pid>/stat` 的启动时钟滴答，在 macOS 取 `proc_pidinfo` 的微秒启动时间，不再用秒级的 `ps lstart`。<br>④ 归属判定：一个进程属于该任务，当且仅当它的 pgid 等于记录的 pgid，**并且**它的环境里有启动器注入的 `CIMEDIC_OUTBOX_ID=<id>`（各平台可读）。只匹配 pgid、或证据不足（标记读不到、启动时间无法区分复用）时，结论一律是「未确认」（`confirmed_gone: false`），名额保持占用。组长退出之后产生的后代仍带着这个标记，照样算在内。<br>⑤ 生命周期记录器的格式按 C8 U4-23。<br><br>**owner**：C6。<br>**配合方**：C4 改写两段式启动说明、C4 design D-3 和 pid 路径（C6 U-r4-3）。<br><br>**验收**：C6-TR-03b 新增三行：<br>• [same-tick-reuse]：同一时刻复用 pgid 的无关进程 → 未确认；<br>• [post-leader-descendant]：组长退出后才出现的后代 → 被杀并确认；<br>• [supervisor-killed]：监督者被杀、Worker 仍在 → 恢复者凭 pid 记录找到 B 并清理。<br>C4 chaos 复用这三行 | 回收必须只杀自己的进程，也必须杀全 | C6、C4、C8 |
| R46 | `worker.progress` 的入口与幂等键（C1 v6 的 X-03、X-04；C2 V3；C6 U-r4-12） | **方案**：<br>• 入口：`start_worker` 领取下的 `appendCommandEvents`，或与 `completeCommand` 同一批（C2 D-11 已经允许）；`outbox_id` 必须等于该领取的命令（C2 V3）。<br>• payload 带 `sample_seq` = 该 `outbox_id` 已有条数 + 1；幂等键为 `worker.progress:<outbox_id>:<sample_seq>`。同一次观测的重试 → duplicate；回到同一棵树（A→B→A）→ 新条目（C1 v6）。<br>• 只有当 `tree_hash` 与该 `outbox_id` 的**上一条**不同时，C6 才追加。<br><br>**owner**：C6。<br>**配合方**：C2 按新键做去重、校验 `outbox_id`。<br><br>**验收**：<br>• C6-TR-11 新增 [a-b-a]：三次采样追加 3 条；<br>• [retry-same]：重试结果为 duplicate；<br>• C2-PORT 校验 `outbox_id` 不符时被拒 | R35 的「有进展」不能被去重吞掉 | C6、C2 |
| R47 | kill 与放行的语义（C4 r4 ①② C-2；C6 r4 ① C-5；C1-CON-07「kill 之后不得 spawn」与 C4-DSP-06a[10]） | **方案**：<br>• 契约改为：**执行器在 kill 生效（`kill_requested`）之后，不得发出放行信号**。<br>• 每次放行之前（Worker 一次；审查 base、head 各一次），在 Goal 行锁下复查一次。放行之后、写 `worker.started` 或 `review.started` 之后，立即再 `assertLive()` 一次。<br>• 「最后一次复查通过」与「放行」之间提交的 kill 在原理上挡不住：这时 Worker 至多启动一次，并按 M5 停掉（PRD-S9b(b)），结果是 `killed`（Worker）或 `review.rejected{cancelled}`（审查）。<br>• C1-CON-07 与 C4 proposal 里「kill 之后绝不 spawn」的承诺改成上面的写法。<br><br>**owner**：C1（C1-CON-07 文字）。<br>**配合方**：C4-DSP-06a 第 10 行保留，期望照此；C6 补审查的同一交错（REV-07c/08c）；C7-KILL-05b 按 PRD-S9b 的 (a)、(b) 两个时序。<br><br>**验收**：<br>• C4-DSP-06a 第 10 行；<br>• C6 新行 [review-recheck-race]；<br>• C7-KILL-05b 的 (a) 为 0 次 exec，(b) 为 1 次 exec 且按 M5 停止 | 契约文字必须与可以实现的保证一致 | C1、C4、C6、C7 |
| R48 | 审查期望预登记进 `TRUSTED.lock`（C6 U-r4-1；C6 r4 ①② C-2；PRD r4 ①② C-1） | **方案**：<br>• 采纳 U-r4-1。`TRUSTED.lock` 的场景项新增 `expected: {<tree_hash>: {ids_sha256: 64hex, all_ok: boolean}}`，覆盖 `base_tree` 和每一棵 `trusted_trees`。<br>• C7a 的锁文件生成器在**生成锁文件时**，对每棵树运行一次可信清单里的验收命令，把排序后的「测试身份 ‖ 状态」列表取 sha256。<br>• 审查只在本次结果与期望一致时才给 `review.passed`。<br>• 锁文件本身经代码审查（R26），因此 A 级里「同进程伪造报告」的收益接近零：伪造的报告也必须与审查过的期望逐字节相同。<br>• 本条不取代 L-01（Leo 对执行证据真实性的裁决）。<br><br>**owner**：C1（C1-CON-15 的 schema）。<br>**配合方**：C7（生成器）；C6（比对，C6-REV-05a/05b）。<br><br>**验收**：<br>• C1-CON-15a [schema] 加 `expected` 的正例和反例；<br>• C7-FIX-01a [expected]：锁文件与 fixture 内容一致；<br>• C6-REV-05a：与期望不符 → `review.rejected` | 审查的通过依据，在代码审查时就已确定 | C1、C7、C6 |
| R49 | 外部验收怎样进门禁（C8 r4 ①② Critical「外部验收入门禁」；C8 U4-1） | **方案**：在 C1 的可信 runner 里新增子命令 `external`。<br>• `gate/external.json` 属于 gate 面，随代码审查。它按场景列出：`argv`（来自仓库的固定命令）、`needs`（`docker`、要注入的密钥名、是否录像）、`timeout_s`。<br>• PM 在宿主上运行 `node <runner>/gate/driver/index.mjs external --repo . --sha S --scenario <名>`。runner 把 S 克隆到临时目录，只注入声明过的键，执行声明的 argv，脱敏后像回执一样写入：先写 `<runner>/runs/<id>.external.txt` 和 `.done`，再写 `reports/external/<S>/<场景>.txt`。<br>• `scenario-map` 对标 `MODE: external` 的场景，只认 runner 签发的、同一个 S 的 PASS 记录，校验方式同 `verify-receipt`。这类场景免做红绿证明，并在回执里列出。<br>• 「导入测试者自己产生的报告」的方案**不采纳**：那样会把一份不可信的报告当证据。<br><br>**owner**：C1（C1-GATE-04、新子命令）。<br>**配合方**：C8 调整 tasks 的顺序（先对 F 产生外部记录，再跑 gate），并列出 9 个外部场景。<br><br>**验收**：C1-GATE-04a 新增四行：[external-ok]、[external-missing]、[external-other-sha]、[external-forged]。C8 的 9 个场景按此映射 | 外部验收也要有可信来源，同时不破坏候选隔离 | C1、C8 |
| R50 | kill 优先于迟到的决定（C2 r4 ② Kimi C-2 的 PARTIAL；C4 r4 ①② N-C2「kill 与 budget_exhausted」；C2 U3） | **方案**：<br>• 决定事务锁住 Goal 行后，先看 `kill_requested`。为真时，先处理 kill：若该成员的 `operator.kill` 还没写入，先调用 `resumeKill` 的成员处理；然后 step `operator.kill`，使 Goal 进入 `stopped(kill_switch)`。<br>• 迟到的决定**不追加、也不结算**：预留已在 `agent.turn.started` 时计入（R24、R36），所以不会少记。<br>• C2 U3「先追加决定，再 step kill」**作废**。这同时消除了「结算触发 `budget_exhausted` 抢先成为终态」的路径。<br><br>**owner**：C4（C4-TURN-03a）。<br>**配合方**：C2 改 D-11 第 4 条的文字。<br><br>**验收**：C4-TURN-03a 新增 [kill-before-settle]：结算本会耗尽预算的迟到决定，遇上已登记的全局 kill → 终态是 `stopped(kill_switch)`，没有 `agent.decision` | kill 的终态必须是 `kill_switch` | C4、C2 |
| R44a | **R44 的修订**（2026-11-27 20:38；C6 r4b 复核 ① R4b-C2、② 4b-C1）：①快照复核失败时，是「不放行」还是「放行后由启动器拒绝」；②`runTrustedCommand` 的 argv 准入 | **① 快照复核的位置与结果**：<br>• 权威复核由**组 B 组长（exec 垫片 `src/execution/exec-shim.js`）在 `process.execve` 紧前**做（H-18，C6 v `085aa499`；原写「在启动器里」，这里只是措辞更新，不是放宽）。顺序：pid 记录落盘 → `notified` 落盘 → 发 go → 垫片同步复核 → 写确认字节 → `execve`；复核到 `execve` 之间没有暂停点、落盘或 `await`。执行器在发放行之前可以先检查一次，但那只是提前发现问题，不算数。这样复核与 exec 之间只隔启动器自己的几条指令。<br>• 复核失败时，启动器不 exec，经管道向执行器回报 `snapshot_mismatch`，然后退出。<br>• 执行器写生命周期记录 `{kind: refused, reason: snapshot_mismatch}`，并按调用方结束：<br>　– 审查 → `completeCommand(review.rejected{outcome: checks_failed})`，`fresh_clone_tests.detail = "snapshot verification failed"`，不重跑（C1-CON-07 v6.1，即 U-r4b-4）。这时已有意图，按 C2 V2 不能 `dead`。<br>　– local-ci（C7）→ 按 `external` 处理：不建 Goal，CLI 退出 4，输出 `container sandbox required`（PRD-S13b、S13c）。<br>　– C8 独立复跑 → 判定失败，`fail_reason = "snapshot verification failed"`。<br>• 验收时要分别断言两个数字：放行信号次数 = 1，实际测试执行次数 = 0（C6-SBX-02a [g]）。<br><br>**② argv 准入**：`runTrustedCommand` **不接收原始 argv**。签名改为 `runTrustedCommand({lockEntry, manifestBytes, scenario, command_id, argv_sha256, role, srcDir, sandbox})`。入口自己从可信清单解析 argv，核对 `sha256(argv) = argv_sha256`，并按 C1 的 `resolveTrustedTarget` 规则核对 `command_id`；不符就返回 `argv_mismatch`，0 次启动。<br><br>**owner**：C6。<br>**配合方**：C7 local-ci 按同一顺序和同样的结果；C8 复跑按新签名调用；C1 不需要改（v6.1 的 C1-CON-07、C1-CON-15 已一致）。<br><br>**验收**：<br>• C6-SBX-02a [g] 断言「放行 1 次、exec 0 次、结果为 `review.rejected{snapshot verification failed}`」；<br>• 新行 [argv-mismatch]：0 次启动 | 同一次失败只能有一种可实现的结果；公开入口必须自己守住 argv 的准入 | C6、C7、C8 |
| R45a | **R45 的修订**（2026-11-27 20:38；C6 r4b 复核 ① R4b-C1、② 4b-C2）：放行前要求写出的组 B 身份，在放行前还不存在 | **两段写入**：<br>① **放行之前**（`ready` 之前），启动器只写 `<workspace>/.cimedic/<outbox_id>/launcher.json`，内容为 `{launcher_pid, launcher_start（亚秒精度）, pgid_A, outbox_id}`，fsync 后才发 `ready`。<br>② **放行之后**，启动器 fork 子进程。子进程先 `setpgid` 建组 B，设置环境标记 `CIMEDIC_OUTBOX_ID`，然后**阻塞在一条管道上**。启动器写 `{worker,review}.pid`，内容为 `{pgid_B, leader_pid, leader_start}`，fsync 后才在管道上通知子进程 exec。子进程读到 EOF（启动器已死）就直接 `_exit`，不 exec。因此「组 B 的身份记录落盘」严格先于 Worker 或测试进程的第一条指令。<br>③ **恢复者的判定**：<br>　• 有 `{worker,review}.pid` → 按 R45 的 pgid 加标记判定归属；<br>　• 只有 `launcher.json`、没有 pid 记录 → 一律按**「未确认」**处理，直到能同时确认两件事：启动器已不存在（pid 加 `launcher_start`），并且带该 `CIMEDIC_OUTBOX_ID` 标记的进程扫描完整、结果为空（预留 1 s，让阻塞中的子进程在 EOF 后退出）；任一点读不到就保持未确认（C6-TR-03b [f]）；<br>　• 两个文件都没有 → 启动器从未起来，按「从未放行」处理。<br>④ **钩子含义统一**（C4-FAULT 与 C6）：<br>　• `disp.after_begin_spawn` = 意图已落盘，**启动器尚未启动**；<br>　• `disp.after_os_spawn` = 启动器已起、`launcher.json` 已写、尚未放行；<br>　• `disp.between_recheck_and_release` = 复查通过、放行尚未发出。<br>　C6-TR-02a [e] 按此改为「启动器未起」。<br><br>**owner**：C6（D-1、D-3）。<br>**配合方**：C4 的两段式协议说明与钩子表按 ①～④ 改写。<br><br>**验收**：C6-TR-03b 新增两行：<br>• [pre-record-crash]：启动器在 fork 之后、写 pid 记录之前被 SIGKILL → 子进程 0 次 exec；恢复者在 1 s 后确认消失；<br>• [launcher-only-unreadable]：只有 `launcher.json`，而标记读不到 → 未确认，名额保持占用 | 记录必须先于它所描述的进程存在；没有记录时，恢复者不能乐观 | C6、C4 |
| R51 | `applyFixturePatches` 的契约（2026-11-27 20:38；C6 r4b ② 4b-C4；R-C7r4-12） | **统一签名**：`applyFixturePatches(dir, patchPaths: relpath[]) → [{step: 1..n, diff: <该步补丁的路径>, tree: 40hex}]`，由 C7a 从 `src/intake/index.ts` 导出。<br>• `dir` 是**不含 `.git` 的普通目录**（C6 的导出工作区，或 C7 锁文件生成器从 base 导出的新目录）。函数在 `dir` **之外**建一个临时 `GIT_DIR`，同时禁用 hooks、全局配置和 fsmonitor（`GIT_CONFIG_NOSYSTEM=1`、`GIT_CONFIG_GLOBAL=/dev/null`、`core.hooksPath=/dev/null`）。<br>• 先 `git add -A -f`，再 `git write-tree`；结果必须等于场景的 `base_tree`，否则抛 `tree_mismatch`。<br>• 然后按 `step-<k>.diff` 的升序，对每一步执行 `git apply --index` 和 `git write-tree`，记下这一步的 `tree`。<br>• 结束后删除临时 `GIT_DIR`；`dir` 里保留打完补丁的文件，**不留 `.git`**。<br>• 任何一步失败就抛错，`dir` 保持在失败前的状态，由调用方丢弃。<br><br>C7 的锁文件生成器和 C6 的 mock Worker 调用的是同一个函数、同样的输入形态，所以 `trusted_trees` 与运行时得到的树逐字节一致；mock Worker 按返回数组的顺序逐步输出 `diff`。<br><br>**owner**：C7（实现、导出）。<br>**配合方**：C6-MOCK-01 按此调用，删除「从返回值取 `trees[]`」的旧写法。<br><br>**验收**：<br>• C7-FIX-01a 新增 [patch-contract]：对无 `.git` 的目录调用后，返回数组的长度与树哈希正确、目录里没有 `.git`；<br>• C6-MOCK-01a 的 `patch` 模式断言每一步的树都在 `trusted_trees` 里 | 两个调用方必须得到相同的树 | C7、C6 |
| R49r | **R49 重定**（2026-11-27 20:52；C1 r4b ① R4b-C1、② 4b-C01：原 R49 让候选命令在可信宿主上以 runner 身份执行，并能接触真实凭证） | **方案**：<br>① **命令来源**只有两种：runner 自己检出的 `main` 上的 `gate/external.json`；或者候选的那份，但它与 `main` 的差异要经两名审计者用 `--approve-surface` 放行。候选仓库里未经放行的命令一律不执行。<br>② **执行身份**：外部场景在专用 OS 账号 `cimedic-external` 下执行，**不在 runner 身份下执行**。这个账号对 `<runner>/` 和 PM 的家目录没有任何读写权限；它的 Docker daemon 不共享 runner 的任何路径；它的环境只含 `needs` 声明过的键，值是专为外部验收发放、可随时吊销的测试凭证。<br>③ **签发**：执行进程只能写本次运行的投递目录 `<repo>.gate-external/<id>/`。清理确认之后，由 runner（PM 账号）读取投递目录、脱敏，自己写 runner 副本和 `.done`，再写 `reports/external/<S>/`。<br>④ `scenario-map` 的规则不变：只认同一 SHA 的、runner 签发的记录。<br><br>候选代码在外部验收里仍然会运行（例如 quickstart 的 compose），这是端到端验收绕不开的。所以边界放在**身份与凭证**上：候选碰不到签发者，也拿不到未声明的凭证。<br><br>**owner**：C1（C1-GATE-04 后的说明段；C1-GATE-05a 新增 [external-identity]）。<br>**配合方**：C8 的 tasks A4a 改为照此运行；外部场景用的凭证由 Leo 单独发放；建 `cimedic-external` 账号要 Leo 批准（与 P-01 同类）。<br><br>**验收**：<br>• C1-GATE-05a [external-identity]：读 PM 的哨兵、在 runner 下写 `.done`、读未声明的 `SENTINEL_TOKEN`，三者都失败；<br>• C1-GATE-04a 的四行 [external-*] 保留 | 签发者与被验收的代码必须分属不同的权限边界 | C1、C8、Leo |
| R52 | `limits_snapshot` 的第 18 个键 `guard_output_bytes_max`（C1 r4b ① R4b-C2、② 4b-C03） | **方案**：C1-CON-05 的 `limits_snapshot` 改为 18 个键，新增 `guard_output_bytes_max`（字节，≥ 1024）。默认值由 C6 定义（L0 输出上限，4194304 即 4 MiB，C6 要在规格里写成默认值），C7 组装 `defaults.limits` 时填入，C3 的 `Goal.create` 照抄（2026-11-27 21:00，C3 X-4）。可信清单的 `limits_override.guard_output_bytes_max` 在测试装配里由 C7 的服务端写进 `limits_snapshot`，C6 的 L0 输出检测器读它。<br><br>**owner**：C1（C1 v6.2 已落实）。<br>**配合方**：C3（`Goal.create` 的键表与默认值）、C6（定义默认值，读快照）、C7（应用覆盖）。<br><br>**验收**：C1-CON-05a 的合法样本带 18 个键；C8-FIX-15e 跑通「提交 → L0 停止」的整条路径 | 字段必须有合法的承载位置 | C1、C3、C6、C7 |
| R45b | **R45、R45a 的修订：两个组各凭什么判定归属**（H-18，S8、S9；裁决 Q-r4b3-01） | **采纳 C4、C6 的四项身份**（C4 X4b3-3、C6 Q-r4b3-01）：<br>① **组 A（启动器）**：归属证据是四项身份：`launcher_pid`、亚秒精度的 `launcher_start`、`pgid_A`，以及启动器命令行上的 `--outbox <outbox_id>` 参数。四项都要读到、并与 `launcher.json` 一致。**不要求**环境标记：启动器是 C6 的可信程序，命令行参数由它自己写，与环境标记同样可读，而且更难被子进程冒用。<br>② **组 B（Worker 或审查进程）**：仍按 R45 ④ 判定——pgid 等于 pid 记录里的 `pgid_B`，并且带环境标记 `CIMEDIC_OUTBOX_ID`，以及 R45a 的 `leader_start`。<br>③ **允许停止组 A**：组 A 的四项身份都核验通过时，恢复者或停止执行器可以对组 A 发信号。C6 的停止循环为：结束 A → 重读记录 → 结束 B → 标记扫描，直到三项都为空。核验不通过就不向组 A 发信号，组 A 记为「未确认」。<br>④ **组 A 核验失败不能阻止组 B 的停止**（S8）：组 B 已经按 ② 独立确认的，照常停止并确认；只有组 A 记为「未确认」，名额按 R45 保持占用。<br>⑤ R45 ④ 的「环境标记」从此只适用于组 B。<br><br>**谁要改**：登记表（本条）。C4、C6 按现行写法即可，C6 的 TR-02b、TR-03b j、TR-08a j/k/l 不用改；C6 落实 S8。<br><br>**验收**：C6-TR-08a j/k/l、TR-03b j（现有）；C6 新增 [a-unverified-b-confirmed]：组 A 读不到、组 B 已确认 → 组 B 被停止并确认，组 A 记为未确认 | 证据要用对象确实具备的那一项；一个组的不确定不能连累另一个组 | C6、C4 |
| R44c | **R44a 的修订：权威复核的位置；「实际 exec」的口径**（H-18，S5、S6、S7） | ① **权威复核在 `execve` 紧前**：由组 B 组长（exec 垫片）在 `process.execve` 紧前做。顺序：pid 记录落盘 → `notified` 落盘 → 发 go → 垫片同步复核 → 写确认字节 → `execve`。复核到 `execve` 之间**没有暂停点、落盘或 `await`**；fork 或 spawn 之前做的复核只算提前发现问题。**剩余窗口**（C6 seam 交回）：垫片写完确认字节、进入 `execve` 之前被 SIGKILL，会多记一条 `start`，实际却没有 exec——误差只会多记、不会漏记，审查也不会因此重跑；这一步只隔一个系统调用，测试构造不了。**待验证**（不在此定）：①Node v26.13.1 能否使用 `process.execve`；②macOS 上能否把状态管道设成 exec 时自动关闭（`O_CLOEXEC`）。任一项不行，就退回「启动器在放行后、exec 前复核」，那时由 integrator 另写剩余窗口。<br>② **执行前拒绝与执行后拒绝分开**（S6）：执行前复核失败 → 0 次 exec；执行后复核失败 → 已执行一次，结果丢弃，原因固定为 `snapshot verification failed`。<br>③ **「实际 exec」的定义**（S5，C6 已定）：生命周期 `kind` 中，`notified` 表示已放行（C7b 用它判定零启动）；`start` 表示已确认实际 exec，C7-INT-02 用它的条数计数；新增 `exec_failed`；任何时候都满足 `start` ≤ `notified`。已通知但没有 exec 的情况，记录是：有 `notified`、没有 `start`，另有 `refused{snapshot_mismatch}`、`exec_failed`，或者只有 `exit`。C7、C8 只按 `start` 计实际执行次数。<br>④ **local-ci 的退出码**（S4）：执行前或执行后快照不符，CLI 一律退出 **4**（`container sandbox required`），不是 2；契约归 C1（C1-CON-15 v6.4）。<br><br>**谁要改**：C1（v6.4 已落实 ① 和 ④）；C6（①②③）；C7（C7-INT-02 第 6 步改为 4，并按 ③ 计数）；C8（按 ③ 计数） | 复核与执行之间不能有可被利用的间隙；同一个数字只能有一个定义 | C1、C6、C7、C8 |
| R39a | **R39 的范围**（2026-11-27 21:00；C2 W1 与 C3 X-1 冲突） | **口径：一律补写**。凡是**没有启动痕迹**（没有 `spawn_intent_at`、也没有 `worker.started`）的 `start_worker` 变为 `dead`，**不论 `error_code`**（包括 `sandbox_unavailable`），存储都在同一事务里补写 `worker.exited{reason: crashed, exit_code: null}` 并释放名额。<br><br>**理由**：<br>• Task 总有一个终结事件，状态机只需处理一种终结信号；<br>• C3 已说明两种写法的结果相同：同一 step 里先看到 `outbox.dead{sandbox_unavailable}` 就停止，之后的 `worker.exited` 只记录（C3-SM-03e [worker-with-exit]）；<br>• C2 已经按这种写法实现。<br>C3 X-1「不补写」的推荐**不采纳**，代价只是终态之后多一条审计事件。<br><br>**谁要改**：<br>• C1：C1-CON-07 的第二个例外，已落实于 C1 v6.3；<br>• **C4**：C4-DSP-08 删掉「排除 `sandbox_unavailable`」，改为照此执行；<br>• C2：不用改（W1 的推荐即此口径）；<br>• C3：不用改。<br><br>**验收**：C1-CON-07a [r39-store] 的 `sandbox_unavailable` 变体；C2-CMD-05a [sandbox] | 一个口径 | C1、C4 |
| R38a | **R38 的修订：接管机制**（2026-11-27 21:00；C2 W9，C2 第二次复核） | **确认 C2 W9 的方向**，再加一条终止前的复核：<br>① **登记不锁 Goal 行**：kill 先在一个不锁 Goal 行的小事务里提交登记（`kill_requests` 及其成员行）。之后需要 Goal 行锁的部分（追加 `operator.kill`、入队停止命令）才去等锁。<br>② **推进会话带标记**：每个推进事务开头 `SET LOCAL application_name = 'cimedic/adv/<goal_id>/<epoch>'`，事务结束即失效；不再缓存 `backend_pid`。<br>③ **只终止确认的阻塞者**：kill 等 Goal 行锁超过 500 ms 后，执行一条**单语句的条件终止**：`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE pid = ANY(pg_blocking_pids(<kill 自己的后端>)) AND usename = 'cimedic_app' AND application_name LIKE 'cimedic/adv/<本 goal_id>/%' AND xact_start < clock_timestamp() - interval '1 second'`。筛选与终止在同一条语句里完成；后端即使换了事务，新事务也已经没有这个标记（`SET LOCAL` 随事务失效），所以不会被误杀。只有当它恰好又是本 Goal 的推进时才会被终止，而那本来就该被 kill 抢占。所以**不需要另加 advisory lock**，C2 第三遍按这条语句实现即可。<br>④ `takeOverForKill` 的前提改为「该 `kill_id` 已为这个 Goal 登记」。<br>⑤ C4 的 kill 槽只用 C2 的 `listKillPending()`（C4 X4b2-2，C2 已提供）。<br><br>**谁要改**：C2（第三遍，实现 ①～④）；C4 不用改，调用方式不变。<br><br>**验收**：<br>• C2-LEASE-03 [kill-takeover] 增加两个变体：「阻塞者在终止前已提交并开始了另一个 Goal 的推进 → 不被终止」；「非推进会话（例如 `resumeKill`）持锁 → 不被终止，kill 继续等待」 | 只杀确认的阻塞者，并把筛选与终止放进同一条语句 | C2 |
| R40a | **R40 的修订**：补写的 `review.rejected` 用哪个 ID 关联（C1 r4b ② 4b-C02） | **方案**：<br>• 授权用当前领取的 `stop_worker`（它的 `claim_token`）；事件的 `review.rejected.outbox_id` 填**原 `run_review`** 的 id，这是 C3 关联认的键；幂等键为 `<run_review outbox_id>:review.result`。<br>• 存储对这一特例的校验：`outbox_id` 必须是同一审查任务上那条已 `dead{claims_exhausted}`、没有结果的 `run_review`。<br>• C2-PORT-05「`review.*.outbox_id` 等于当前领取命令」的通用规则，对这一特例和 R22 的 `worker.exited` 都要写明例外。<br>• C1 提供纯函数 `checkResultBatch(claim, target, events)`，C2 的入口矩阵复用它。<br><br>**owner**：C1（C1-CON-07 与 07a，v6.2 已落实）。<br>**配合方**：C2 改 PORT-05 的通用规则和 D-11 的特例；C3 不用改（关联本来就认 `run_review` 的 id）。<br><br>**验收**：C1-CON-07a 的 [r40-review]、[r40-wrong-id]；C2-PORT-05a [review-stop-exception] 同时断言两个 ID | 授权用的命令与关联用的命令是两件事 | C1、C2 |
| R44b | **R44a 的补充**：执行后复核与建快照的前提（C1 r4b ①② 快照仍为 PARTIAL） | **方案**：<br>① 只在确认该 Goal 的全部 Task 进程都已消失之后（生命周期记录器加标记扫描）才建快照，快照放在 `<data>/snapshots/<random>/`，路径从不告诉 Worker，根目录也只读。<br>② 进程退出后对快照**再复核一次**，不一致就丢弃结果，处理同 R44a（审查 → `review.rejected{snapshot verification failed}`；local-ci → 按 external 处理；复跑 → 判定失败）。<br>③ 剩下的「改写后又恢复」需要一个在前提之外存活的同账号进程，作为已知限制写进 SAFETY.md（X-06）。<br><br>**owner**：C1（C1-CON-15 v6.2 已落实）。<br>**配合方**：C6、C7 在入口里实现执行后复核；C8 的 SAFETY 更新已知限制的措辞。<br><br>**验收**：C1-CON-15a [snapshot-tamper] 的第二个变体；C6-SBX-02a 新增 [tamper-during-run]：结果被丢弃；C7-INT-02a 同理 | 被执行的内容必须能被证明就是校验过的那棵树 | C1、C6、C7、C8 |

## 1. 第 4b 轮（H-12）owner 待办

第 4 轮的待办表保留在备份 `amendments-register.integrator-20261127-2021.md`。H-12 之后，各目标的修订只照 `review/r4b-brief-<c1…c8、prd>.md` 去做：每份任务单列出该目标自己的 Critical、从 R37～R50 分派过来的 Critical，以及 §2.13 里要它吸收的条目。修完后，两名审计者只做一次「Critical 复核」。

## 2. 逐条登记

列：编号 | 来源 | 摘要 | 裁决 | 归属 | C1 契约变化 | 状态 | 理由（简）。**状态取值**：「C1 v3 已落实」=本轮 C1 已改；「待 owner 本轮」=归属 change 本轮必须落实或核对；「已落实于 owner v2」=owner 的 v2 规格里已能检索到，本轮只需核对。

### 2.1 amendments.md（A1～A13）

| # | 摘要 | 裁决 | 归属 | C1 变化 | 状态 | 理由 |
|---|---|---|---|---|---|---|
| A1 | 无租约追加 `appendInputEvents` | 合并到 R1：执行器写入改用 `appendCommandEvents`（带 claim fencing）；`appendInputEvents` 只给触发器和 operator 用 | C2 | 否 | 已落实于 C2 v3（cb3713abea328cba）：`appendInputEvents` 从端口删除，执行器写入一律用 `appendCommandEvents` | fencing |
| A2 | `completeOutboxWithEvents` | 采纳（C2 名为 `completeCommand`） | C2、C4 | 否 | 已落实于 C2 v3（cb3713abea328cba） | — |
| A3 | `stop_worker:<task_id>` 去重 | 合并到 R2（kill 另用 `:kill`） | C1、C3、C4、C7 | 是 | 已落实于 C1 v3（6c9181b4c7e3b8b2）；按 R2 已落实于 C3 v3（0f8682397a340e04）；已落实于 C4 v3（d8077527f4f08127）；已落实于 C7 v3（c58e918db24ffe2f） | — |
| A4 | aborted 不清除等待 | 采纳 | C3 | 否 | 已落实于 owner v2 | — |
| A5 | `needs_turn` 投影 | 采纳 | C2、C4 | 否 | 已落实于 C2 v3（cb3713abea328cba） | — |
| A6 | `working` + `worker.exited(killed)` | 采纳 C3 v2 的「未经 kill 时按崩溃处理」 | C3 | 否 | 已落实于 owner v2 | 安全关闭 |
| A7 | v1 不产生 `diagnosed_only` | 采纳 | C3 | 否（枚举值保留） | 已落实于 owner v2 | PRD §4 |
| A8 | `sandbox_unavailable` | 采纳，见 R5 | C1、C3、C6、C7 | 是 | C1 v3 已落实 | PRD-S13 |
| A9 | kill 宽限 2 s 和两个 chaos 场景 | 采纳 | C4、C6、C7 | 是（`grace_ms`） | C1 v3 已落实 | PRD M5 |
| A10 | 熔断已开、Worker 后失联 | 采纳 | C5、C4 | 否 | 已落实于 owner v2 | PRD-S8b/S8c |
| A11 | `--expect-head`、`head_mismatch` | 采纳 | C1、C2、C7 | 是 | 已落实于 C2 v3（cb3713abea328cba）；已落实于 C7 v3（c58e918db24ffe2f） | PRD M4 |
| A12 | M1a / M1b | 采纳 | C5、C8 | 否 | 已落实于 owner v2 | PRD |
| A13 | 配置键：CONFIG、MIGRATION、空串、Worker 密钥 | 采纳；Codex 部分见 R14 | C1 | 是 | C1 v3 已落实 | — |

### 2.2 amendments-c2.md（C2-A1～A22）

| # | 摘要 | 裁决 | 归属 | C1 变化 | 状态 | 理由 |
|---|---|---|---|---|---|---|
| C2-A1 | 存储内部 `fingerprint` 列 | 采纳（C1-CON-03 写明「存储可以有不对外的列」） | C1、C2 | 是 | 已落实于 C2 v3（cb3713abea328cba） | 幂等 |
| C2-A2 | `null_payload` | 采纳 | C1 | 是 | C1 v3 已落实 | — |
| C2-A3 | `MIGRATION_DATABASE_URL` | 采纳 | C1 | 是 | C1 v3 已落实 | — |
| C2-A4 | `start_worker` 在 Worker 运行期间保持 running | 采纳 | C1、C4、C6 | 是 | C1 v3 已落实 | 隔舱口径 |
| C2-A5 | `timer.fired.generation` 语义 | 采纳 | C1 | 是 | C1 v3 已落实 | — |
| C2-A6 | 定时器 key 按 Goal 唯一 | 采纳 | C3 | 否 | 已落实于 C3 v3（0f8682397a340e04） | — |
| C2-A7 | 只折叠到游标、分页读 | 采纳 | C4 | 否 | 已落实于 C4 v3（d8077527f4f08127） | — |
| C2-A8 | `assertCommandLive`、kill 时也停已领取的 | 合并到 R1、R4 | C4、C6 | 否 | 已落实于 C4 v3（d8077527f4f08127）；已落实于 C6 v3（8347e06e768b4889） | — |
| C2-A9 | `/readyz` 的 `events_append_only`；kill 返回 `goal_ids` | 采纳 | C7 | 否 | 已落实于 C7 v3（c58e918db24ffe2f） | — |
| C2-A10 | compose 的两个角色、共享卷、`postgres-test` | 采纳 | C8 | 否 | 已落实于 C8 v3（ff5a61aa632175dc） | — |
| C2-A11 | GLOSSARY 的 Claim、Fingerprint | 采纳 | C1 GLOSSARY | 是 | C1 v3 已落实 | — |
| C2-A12 | 无触发事件时 `causation_id` 取 `goal.received` | 采纳 | C1 | 是 | C1 v3 已落实 | — |
| C2-A13 | 审计类事件定义 | 采纳，另把 `guard.escalated` 也列为审计类 | C1、C2、C3 | 是 | 已落实于 C1 v3；已落实于 C2 v3（cb3713abea328cba）；已落实于 C3 v3（0f8682397a340e04） | 不变量 4 |
| C2-A14 | C4 自动续做全局 kill | 合并到 R4（按 `kill_id`） | C4 | 否 | 已落实于 C2 v3（cb3713abea328cba）；C4 第 4 轮按 R28 把阈值改为 1 s | — |
| C2-A15 | `X-Resume-Request-Id` | **作废**，见 R7 | C2、C7 | 是 | 作废（R7）；C2、C7 v3 已无残留 | — |
| C2-A16 | 执行器写入经 `spawnGuarded`；`lease_ms` | `lease_ms` 采纳，但取 C4-A9 的数值；`spawnGuarded` 按 R1 改为 `beginSpawn` | C1、C4、C6 | 是 | 已落实于 C2 v3（cb3713abea328cba） | — |
| C2-A17 | 回收时补停、名额占用到退出 | 采纳，见 R3 | C1、C2、C4、C6 | 是 | 已落实于 C2 v3（cb3713abea328cba）；已落实于 C6 v3（8347e06e768b4889）；条件按 R22 扩展（C1 v4（997a3de749f1bc1b）） | — |
| C2-A18 | 停止键重复入队保留第一条 | 合并到 R2 | C1、C2 | 是 | 已落实于 C2 v3（cb3713abea328cba） | — |
| C2-A19 | `getArtifact(goal_id, sha)` | 采纳 | C2、C5、C7 | 是（端口说明） | 已落实于 C2 v3（cb3713abea328cba）；已落实于 C5 v3（aede59b79946c4d4）；已落实于 C7 v3（c58e918db24ffe2f） | 设计稿 §8 |
| C2-A20 | 宿主从不迁移 | 采纳（偏离设计稿 §6，写进 REPORT） | C1、C2 | 是 | 已落实于 C2 v3（cb3713abea328cba） | — |
| C2-A21 | compose 的 migrate 服务 | 采纳 | C8 | 否 | 已落实于 C8 v3（ff5a61aa632175dc） | — |
| C2-A22 | ADR 引用统一 | 采纳 | C2 | 否 | 已落实于 owner v2 | — |

### 2.3 amendments-c3.md

| # | 摘要 | 裁决 | 归属 | C1 变化 | 状态 | 理由 |
|---|---|---|---|---|---|---|
| C3-A1 | `shared-kernel/scope/` 由 C3 交付 | 采纳 | C1、C3 | 是 | C1 v3 已落实 | — |
| C3-A2 | `run_review.head`，目标上限 8 | 采纳 | C1 | 是 | C1 v3 已落实 | — |
| C3-A3 | `limits_snapshot` 字段 | 采纳，另加 `max_aborts_per_phase` 和 R8 守卫的四个阈值 | C1、C3 | 是 | C1 v3 已落实 | — |
| C3-A4 | `result_commit` 定义 | 采纳 | C1 | 是 | C1 v3 已落实 | — |
| C3-A5 | GLOSSARY 的 Correlation、Retired、Integration head | 采纳 | GLOSSARY | 是 | 已落实于 C1 v4（997a3de749f1bc1b） 的 GLOSSARY（Retired） | — |
| C3-A6 | 命令键改为 `<kind>:<task_id>` | 合并到 R2 | C1 | 是 | C1 v3 已落实 | — |
| C3-A7 | 新增 `retained` | 采纳 | C1 | 是 | C1 v3 已落实 | — |
| C3-A8 | `sandbox_unavailable`、`target.origin` | 采纳；C3 用的 `reason_code` 改为 `error_code`（R5） | C1、C3 | 是 | C1 v3 已落实；C3 待改字段名 | Kimi C1 r3 I-1 |
| C3-A9 | `index.ts` 桩函数 | 采纳，并把场景改成元测试（Kimi C1 r3 I-6） | C1 | 是 | C1 v3 已落实 | — |
| C3-A10 | 状态机产生的 `agent.turn.failed` | 采纳 | C1 | 是 | C1 v3 已落实 | — |
| C3-B1 | 定时器按 `(goal_id, key)` + generation | 采纳 | C2 | 否 | 已落实于 C2 v3（cb3713abea328cba） | — |
| C3-B2 | kill 后入队非 stop 命令被拒 | 采纳 | C2 | 否 | 已落实于 C2 v3（cb3713abea328cba） | 不变量 6 |
| C3-C1～C8 | C4 的恢复算法、决定事务、预检、spawn 前后核对、两套超时、宽限收紧、墙钟在 `worker.started` 安排、`outbox.enqueued` 先于结果 | 采纳；C3-C4 的「spawn 前核对」按 R1 由 `beginSpawn` 实现 | C4 | 否 | 已落实于 C4 v3（d8077527f4f08127）（C3-C4 由 C6 v3 用 `beginSpawn` 实现） | — |
| C3-D1～D3 | `turn_id`、`awaiting_seq`、熔断直接 `llm_unavailable` | 采纳 | C5 | 否 | 已落实于 C5 v3（aede59b79946c4d4） | — |
| C3-E1～E5 | 逐路径判 scope、集成工作区、空改动、隔离预检、金额上限 | 采纳；E5 只在 c6b（真实 Worker）里生效 | C6 | 否 | 已落实于 C6 v3（8347e06e768b4889）（E5 移到 c6b） | — |
| C3-F1 | kill 输出的副作用清单 | 按 A7-15 改写（15 s，`unknown`） | C7 | 否 | 已落实于 C7 v3（c58e918db24ffe2f） | — |
| C3-G1、G2 | C5 和 C8 的评测口径 | 采纳 | C5、C8 | 否 | 已落实于 C5 v3（aede59b79946c4d4）；已落实于 C8 v3（ff5a61aa632175dc） | — |

### 2.4 amendments-c4.md

| # | 摘要 | 裁决 | 归属 | C1 变化 | 状态 | 理由 |
|---|---|---|---|---|---|---|
| C4-A1 | `appendCommandEvents`、`beginSpawn` | 采纳，见 R1 | C2、C4、C6 | 否（存储端口） | 已落实于 C2 v3（cb3713abea328cba）；第 4 轮补 `beginSpawn` 的 worker_runs 预算核对（R28） | — |
| C4-A2 | `assertCommandLive` 增加 `goal_terminal`、`stop_requested` | 采纳 | C2 | 否 | 已落实于 C2 v3（cb3713abea328cba）；字段名按 R28 保持 `kill_requested` | — |
| C4-A3 | 墙钟定时器在 `worker.started` 时安排；kill 用 `:kill` 键 | 采纳，见 R2 | C1、C3 | 是 | 已落实于 C1 v3；已落实于 C3 v3（0f8682397a340e04） | — |
| C4-A4 | `TurnRequest` 带预先构建的 `context` | 采纳 | C1、C5 | 是（端口契约） | 已落实于 C1 v3；已落实于 C4 v3（d8077527f4f08127） | — |
| C4-A5 | `requestKill` 同事务入队 | 采纳，见 R4 | C2、C7 | 否 | 已落实于 C2 v3（cb3713abea328cba） | — |
| C4-A6 | `CIMEDIC_SCHEDULER_CONCURRENCY`、测试键 | 采纳 | C1 | 是 | C1 v3 已落实 | — |
| C4-A7 | GLOSSARY 的 Progress event、Spawn intent、Stop lane | 采纳 | GLOSSARY | 是 | C1 v3 已落实 | — |
| C4-A8 | C6 执行器的九项准入条件 | 采纳，(b) 按 R1 改为 `beginSpawn` | C6 | 否 | 已落实于 C6 v3（8347e06e768b4889） | — |
| C4-A9 | 执行硬截止、命令租约 | 采纳（取代 A-C6-17 和 C2-A16 的数值） | C1、C6 | 是 | 已落实于 C1 v3；已落实于 C6 v3（8347e06e768b4889） | — |
| C4-A10 | 领取耗尽交给调用方清理 | 采纳 | C2 | 否 | 撤回，由 R22 取代 | — |
| C4-A11 | `emergencyStop` 纯函数 | 采纳 | C3 | 否 | 已落实于 C3 v3（0f8682397a340e04）（以状态为入参）；第 4 轮按 R29 改为以持久化事实为入参 | — |
| C4-A12 | `/readyz` 加 `scheduler` 检查 | 采纳 | C1、C7 | 是（检查名） | C1 v3 已落实 | — |
| C4-A13 | ADR「spawn 意图」 | 采纳，编号 0012（R6） | Planner、C4 | 否 | 已落实（`docs/adr/0012-spawn-intent-before-process.md`，2026-11-27） | — |
| C4-A14 | `NOTIFY commands_ready` | 采纳 | C2 | 否 | 已落实于 C2 v3（cb3713abea328cba） | — |
| C4-A15 | `kind` CHECK 约束 | 采纳 | C2 | 否 | 已落实于 C2 v3（cb3713abea328cba） | — |

### 2.5 amendments-c5.md

| # | 摘要 | 裁决 | 归属 | C1 变化 | 状态 | 理由 |
|---|---|---|---|---|---|---|
| A-C5-1 | 剧本 schema | 采纳（C1 自己定义形状，不再反向引用 C5） | C1 | 是 | C1 v3 已落实 | Codex C1 r3 I-6 |
| A-C5-2 | pi 只能在 reasoning 适配器里 import | 采纳 | C1 | 是 | C1 v3 已落实 | — |
| A-C5-3 | `wrapUntrusted` | 采纳 | C1、C6 | 是 | C1 v3 已落实；C6 待核对 | — |
| A-C5-4 | `prompt_version` | 采纳 | C1 | 是 | C1 v3 已落实 | — |
| A-C5-5 | `scripted` provider、`CIMEDIC_SCRIPT_PATH` | 采纳 | C1 | 是 | C1 v3 已落实 | — |
| A-C5-6～8 | C4 的调用顺序和中止映射 | 采纳 | C4 | 否 | 已落实于 C4 v3（d8077527f4f08127） | — |
| A-C5-9～11、13 | C3 的 `allowed_tools`、`awaiting_seq` 锚点、导出纯函数 | 采纳 | C3 | 否 | 已落实于 C3 v3（0f8682397a340e04） | — |
| A-C5-12 | AgentRuntime 端口契约 | 采纳（形状写在 C1 里） | C1 | 是 | C1 v3 已落实 | — |
| A-C5-14 | 测试专用配置键 | 采纳 | C1 | 是 | C1 v3 已落实 | — |
| A-C5-15 | eval 结果放 `reports/` | 采纳（`changes/README.md` 已写） | 通用 | 否 | 已落实 | — |
| A-C5-16 | C8 复跑剧集题 | 采纳 | C8 | 否 | 已落实于 C8 v3（ff5a61aa632175dc） | — |

### 2.6 amendments-c6.md

| # | 摘要 | 裁决 | 归属 | C1 变化 | 状态 | 理由 |
|---|---|---|---|---|---|---|
| A-C6-1 | `sandbox_unavailable` | 采纳（R5） | C1 | 是 | C1 v3 已落实 | — |
| A-C6-2 | `outbox.dead.error_code` | 采纳；取值见 A-C6-28 | C1 | 是 | C1 v3 已落实 | — |
| A-C6-3 | 第七项检查 `no_secrets_in_diff` | 采纳 | C1 | 是 | C1 v3 已落实 | — |
| A-C6-4 | `argv_artifact`、`worker_report`、越界标记 | 采纳 | C1 | 是 | C1 v3 已落实 | — |
| A-C6-5 | `stop_worker` 不写事件 | 部分采纳，见 R3（回收时例外） | C1 | 是 | C1 v3 已落实 | — |
| A-C6-6 | `worker_exit_reason` 语义 | 采纳 | C1 | 是 | C1 v3 已落实 | — |
| A-C6-7 | Worker 相关配置键 | 采纳；`CIMEDIC_WORKER_IMAGE`、`CIMEDIC_EGRESS_PROXY_URL` 标为 c6b 才生效 | C1 | 是 | C1 v3 已落实 | R15 |
| A-C6-8 | fixture 清单字段、mock schema | 采纳，见 R11 | C1 | 是 | C1 v3 已落实 | — |
| A-C6-9 | `untrusted_source` 含 `objective` | 采纳 | C1 | 是 | C1 v3 已落实 | — |
| A-C6-10 | `appendCommandEvents` | 采纳（R1） | C2 | 否 | 已落实于 C2 v3（cb3713abea328cba） | — |
| A-C6-11 | `findCommandByIdemKey` | 采纳 | C2 | 否 | 已落实于 C2 v3（cb3713abea328cba） | — |
| A-C6-12 | 直接停止为 `sandbox_unavailable` | 采纳（R5） | C3 | 否 | 已落实于 C3 v3（0f8682397a340e04） | — |
| A-C6-13、14、15 | 证据只在 `exited` 时出现；`no_secrets_in_diff` 按普通拒绝；`removed` 状态 | 采纳 | C3 | 否 | 已落实于 C3 v3（0f8682397a340e04）（15 部分采纳：停止时一律 `retained`） | — |
| A-C6-16 | 执行器端口的 execute / recover | 采纳 | C4 | 否 | 已落实于 C4 v3（d8077527f4f08127） | — |
| A-C6-17 | 租约 600 + 30 s | **作废**，取 C4-A9 | — | 是 | C1 v3 已落实 | — |
| A-C6-18、19 | 永久/临时错误；停止命令优先 | 采纳 | C4 | 否 | 已落实于 C4 v3（d8077527f4f08127） | — |
| A-C6-20 | 提交时判沙箱 | 采纳（R5 ①） | C7 | 否 | 已落实于 C7 v3（c58e918db24ffe2f） | — |
| A-C6-21 | kill 时也停已领取未登记的 | 合并到 R4 | C2 | 否 | 已落实于 C2 v3（cb3713abea328cba）；已落实于 C7 v3（c58e918db24ffe2f） | — |
| A-C6-22～24 | 零依赖 fixture、5 个新 fixture、出口自检作为函数 | 采纳；24 归 c6b/C8 | C8 | 否 | 22、23 转 C7a；24 转 c6b | — |
| A-C6-25 | Worker 镜像需要的东西 | 采纳，归 c6b | c6b | 否 | 后续 | R15 |
| A-C6-26 | ADR 0006 | 采纳 | Planner | 否 | 已落实 | — |
| A-C6-27 | M3 由 C8 的 e2e 证明 | 采纳；依赖 c6b | C8 | 否 | 已落实于 C8 v3（ff5a61aa632175dc）（随 c6b） | R15 |
| A-C6-28 | `worker_unconfirmed` | 采纳 | C1 | 是 | 已落实于 C2 v3（cb3713abea328cba） | — |
| A-C6-29 | `worker_unconfirmed` → `internal_error` | 采纳 | C3 | 否 | 已落实于 C3 v3（0f8682397a340e04） | — |
| A-C6-30 | `worker.real` 要求 `sandbox.container` 同时打开 | 采纳 | C1 | 是 | C1 v3 已落实 | — |
| A-C6-31 | `CIMEDIC_WORKER_MAX_BUDGET_USD` | 采纳（c6b 生效） | C1 | 是 | C1 v3 已落实 | — |
| A-C6-32 | 容器用宿主的非 root uid | 采纳，归 c6b | c6b、C8 | 否 | 后续 | R15 |
| A-C6-33 | `fixtures/TRUSTED.lock` | 采纳（R11） | C1、C8 | 是 | 已落实于 C1 v3；已落实于 C8 v3（ff5a61aa632175dc）（消费方） | — |
| A-C6-34 | `run_review` 测试启动后不重跑 | 采纳（C1 一直这样规定）；C4 的 DSP-05d 要改 | C4 | 否 | C1 已规定；C4 第 4 轮修改 DSP-05d、05f（C6 的 U6） | — |
| A-C6-35 | recover 可以返回 retry | 采纳 | C4 | 否 | 已落实于 C4 v3（d8077527f4f08127） | — |
| A-C6-36 | `spawnGuarded` 的 fn 与启动意图 | **按 R1 改写**：意图由 `beginSpawn` 持久化，进程身份由命令行标记加 pid 文件确认 | C6 | 否 | 已落实于 C6 v3（8347e06e768b4889）（按 R1 改写） | — |
| A-C6-37 | 容器名 `cimedic-<outbox_id>` | 采纳（c6b） | C1 | 是（模式不变） | 已落实于 C4 v3（d8077527f4f08127） | — |
| A-C6-38 | mock 模式名 `hang_ignore_term` | 采纳 | C1、C7 | 是 | 已落实于 C7 v3（c58e918db24ffe2f） | — |
| A-C6-39 | `/readyz` 的 `worker_cli`、`sandbox` | 采纳；`worker_cli` 只在 c6b 生效 | C1、C7 | 是 | 已落实于 C7 v3（c58e918db24ffe2f） | — |
| A-C6-40 | 越界标记约定 | 采纳 | C1 | 是 | C1 v3 已落实 | — |
| A-C6-41 | 空改动 | 采纳 | C3 | 否 | 已落实于 C3 v3（0f8682397a340e04） | — |
| A-C6-42 | 真 Worker 的 e2e 需要 Docker | 采纳 | PRD、C8 | 否 | 已落实于 C8 v3（ff5a61aa632175dc） | — |
| A-C6-43 | ADR 0006 | 采纳 | Planner | 否 | 已落实 | — |

### 2.7 amendments-c7.md

| # | 摘要 | 裁决 | 归属 | C1 变化 | 状态 | 理由 |
|---|---|---|---|---|---|---|
| A7-1 | `requestKill` 同事务入队 | 合并到 R4（键 `:kill`） | C2 | 否 | 已落实于 C2 v3（cb3713abea328cba） | — |
| A7-2 | 审计行与动作同事务 | 采纳 | C2 | 否 | 已落实于 C2 v3（cb3713abea328cba） | — |
| A7-3 | `NOTIFY commands_ready` | 采纳 | C2、C4 | 否 | 已落实于 C2 v3（cb3713abea328cba） | — |
| A7-4 | `cli-main.ts` 作为第二个装配入口 | 采纳，并消除 C1-ARCH-02 和 03b 的矛盾 | C1 | 是 | C1 v3 已落实 | Codex C1 r3 I-4 |
| A7-5 | `CIMEDIC_API_URL`、测试键 | 采纳 | C1 | 是 | C1 v3 已落实 | — |
| A7-6 | trace 增加 `head_seq` | 采纳 | C1 | 是 | C1 v3 已落实 | — |
| A7-7 | `runCommandInSandbox` | 采纳；C6 只做 worktree，container 归 c6b | C6 | 否 | 已落实于 C6 v3（8347e06e768b4889）（只做 worktree） | R15 |
| A7-8、9 | Intake 公开入口；local-ci 归 C7 | 采纳 | C7、C8 | 否 | 已落实于 C7 v3（c58e918db24ffe2f）；已落实于 C8 v3（ff5a61aa632175dc） | — |
| A7-10 | ADR 0009、0010 | 采纳 | Planner | 否 | 已落实 | — |
| A7-11 | 暂停钩子 | 按 R1 改名 | C4 | 否 | 已落实于 C4 v3（d8077527f4f08127） | — |
| A7-12 | kill 用 `Idempotency-Key` 和 `kill_id` | 采纳（R7） | C1、C7 | 是 | C1 v3 已落实 | — |
| A7-13 | mock 模式 `ignore_sigterm` | 改名为 `hang_ignore_term`（A-C6-38） | C6、C7 | 是 | 已落实于 C6 v3（8347e06e768b4889） | — |
| A7-14 | kill 后 1 s 内出现 `goal.stopped` | 采纳 | C4 | 否 | 已落实于 C4 v3（d8077527f4f08127） | — |
| A7-15 | kill 报告从事件流推导 | 采纳 | C7 | 否 | 已落实于 C3 v3（0f8682397a340e04）；已落实于 C7 v3（c58e918db24ffe2f） | — |
| A7-16 | 链校验的输出文本 | 采纳 | C7、C8 | 否 | 已落实 | — |
| A7-17 | GLOSSARY 的 Idempotency-Key、Run label、Chain head | 采纳 | GLOSSARY | 是 | C1 v3 已落实 | — |
| A7-18 | OpenAPI 逐操作列出状态码 | 采纳 | C1 | 是 | C1 v3 已落实 | — |
| A7-19 | `createGoal` 带暂存区 | 采纳 | C2 | 否 | 由 R27 取代（C2 第 4 轮修改） | — |
| A7-20 | 提交路径预检 5 s 截止 | 采纳（c6b 生效；worktree 预检即时） | C6 | 否 | 转 c6b | — |
| A7-21 | `requestKill` 以 `kill_id` 为键 | 采纳（R4、R7） | C2 | 否 | 已落实于 C2 v3（cb3713abea328cba） | — |
| A7-22 | `sandbox_unavailable` | 采纳 | C1 | 是 | C1 v3 已落实 | — |
| A7-23 | 两个暂停钩子 | 按 R1 改名 | C4 | 否 | 已落实于 C4 v3（d8077527f4f08127） | — |
| A7-24 | pid 文件位置 | 采纳 | C6 | 否 | 已落实于 C6 v3（8347e06e768b4889） | — |
| A7-25 | 按 Goal 查命令状态 | 采纳（C7 从 `/events` 推导） | C7 | 否 | 已落实于 C7 v3（c58e918db24ffe2f） | — |

### 2.8 amendments-c8.md

| # | 摘要 | 裁决 | 归属 | C1 变化 | 状态 | 理由 |
|---|---|---|---|---|---|---|
| A8-1 | `/metrics` 进 OpenAPI | 已撤回（R13） | — | 是（从 OpenAPI 删除） | C1 v3 已落实 | — |
| A8-2 | fixture 清单 schema | 采纳（R11） | C1 | 是 | C1 v3 已落实 | — |
| A8-3 | `MIGRATION_DATABASE_URL` | 采纳 | C1 | 是 | C1 v3 已落实 | — |
| A8-4 | local-ci 归 C7 | 已定 | C7 | 否 | 已落实 | — |
| A8-5～A8-11 | C3 和 C6 的各条停止路径 | 采纳 | C3、C6 | 否 | 已落实于 C3 v3（0f8682397a340e04）（已核对） | — |
| A8-12 | scripted 的错误步骤 | 采纳 | C5 | 否 | 已落实于 owner v2 | — |
| A8-13 | mock 的七种模式 | 采纳 | C1、C6 | 是 | 已落实于 C6 v3（8347e06e768b4889） | — |
| A8-14 | `--bare`；argv 记录进证据 | 采纳（c6b 生效；argv 构造测试保留在 C6） | C6 | 否 | 转 c6b | — |
| A8-15 | 容器参数 | 采纳，归 c6b | c6b | 否 | 后续 | R15 |
| A8-16、17 | 链头输出；kill 后无新启动 | 采纳 | C7 | 否 | 已落实于 C7 v3（c58e918db24ffe2f）；A8-17 作废（R17） | — |
| A8-18 | 开关的实现库 | 已定 OpenFeature（ADR 0011） | C1 | 否 | 已落实 | — |
| A8-19 | quickstart 默认 SQLite | **修订**：SQLite 移到 c2b，A 级 quickstart 改为用 compose 起 Postgres（设计稿 §16.1 的 B 级降级口径） | C8、PRD | 否 | 已落实于 C8 v3（ff5a61aa632175dc） | R15 |
| A8-20 | 三种篡改的测试辅助 | 采纳 | C2 | 否 | 已落实于 C2 v3（cb3713abea328cba） | — |
| A8-21 | `argv_sha256` 可信绑定 | 采纳（R11） | C1、C6、C7 | 是 | 已落实于 C1 v3；已落实于 C6 v3（8347e06e768b4889） | — |
| A8-22 | `runCommandInSandbox` 按等级运行 | 采纳（container 归 c6b） | C6 | 否 | 已落实于 C6 v3（8347e06e768b4889）（只做 worktree） | — |
| A8-23 | `sandbox_unavailable` | 采纳 | C1 | 是 | C1 v3 已落实 | — |
| A8-24 | trap 清单、trap 运行记录的 schema | 采纳 | C1 | 是 | C1 v3 已落实 | Trap Pack 是 A 级 |
| A8-25 | `CIMEDIC_METRICS_BIND` 与测试键 | 采纳（metrics 键 c8b 生效） | C1 | 是 | C1 v3 已落实 | — |
| A8-26 | `CIMEDIC_TEST_LLM_BASE_URL` | 采纳 | C1 | 是 | C1 v3 已落实 | — |
| A8-27 | local-ci 的 `--evidence-file`、不可信仓库 | 采纳 | C7 | 否 | 已落实于 C7 v3（c58e918db24ffe2f） | — |
| A8-28 | `onCommitted` 钩子 | 采纳（c8b 生效） | C4 | 否 | 已落实于 C4 v3（d8077527f4f08127）（钩子位）；c8b 验收 | — |
| A8-29 | pid 文件 | 采纳 | C6 | 否 | 已落实于 C6 v3（8347e06e768b4889） | — |
| A8-30 | GLOSSARY 新词 | 采纳 | GLOSSARY | 是 | C1 v3 已落实 | — |

### 2.9 本轮新增（来自设计稿 v2.1 的 09:0x 更新和 C1、PRD 的审计）

| # | 摘要 | 裁决 | 归属 | C1 变化 | 状态 |
|---|---|---|---|---|---|
| N1 | `runaway_detected`、`guard.escalated`、守卫阈值进 `limits_snapshot` | 采纳（R8） | C1、C3、C4、C5、C6、C8 | 是 | C1 v3 已落实；其余待 owner 本轮 |
| N2 | 工厂模式 | 采纳（R9） | 全部 | 是（arch 规则、工厂契约） | C1 v3 已落实；其余待 owner 本轮 |
| N3 | `closed-surface`、`core-touch` | 采纳（R10） | C1 | 是 | C1 v3 已落实 |
| N4 | `review_outcome` 增加 `timeout`；审查结果语义 | 采纳（R12） | C1、C6、C8 | 是 | C1 v3 已落实；其余待 owner 本轮 |
| N5 | `operator.kill` payload 增加 `kill_id` | 采纳（R4、R7） | C1、C2、C7 | 是 | C1 v3 已落实 |
| N6 | JCS 的数值域：拒绝非安全整数，`1e21` 移到拒绝样本 | 采纳 | C1 | 是 | C1 v3 已落实 |
| N7 | OpenAPI 兼容规则：只允许新增**可选**输入字段和响应字段 | 采纳 | C1 | 是 | C1 v3 已落实 |

### 2.10 第 3 轮各 owner 的新增条目（来自 `register-updates-c2.md`…`c8.md`，2026-11-27 02:16～02:19；共 91 条，去重后裁决如下）

裁决取值：**采纳**；**合并到 Rx**；**不采纳**（附理由）。「归属」是本轮必须改规格的 change。

| # | 来源 | 摘要 | 裁决 | 归属 |
|---|---|---|---|---|
| C2 U1 | C2 | R3 例外扩展到「只有 spawn 意图」 | 采纳 → R22 | C1（v4 已改）、C2、C4、C6 |
| C2 U2 | C2 | 停止键完成后重新激活 | 采纳 → R23 | C1（v4 已改）、C2、C4 |
| C2 U3 | C2 | 先追加 `agent.decision`，再 step `operator.kill` | 采纳 | C4 |
| C2 U4 | C2 | `beginSpawn` 增加 `wrong_kind`、`already`；适用于 `run_review` | 采纳（与 C6 U7 一致） | C2、C4 |
| C2 U5 | C2 | 1 s 续做全局 kill | 合并到 R28 | C4 |
| C2 U6 | C2 | `noteDelivery` | 合并到 R30 | C2、C4 |
| C2 U7 | C2 | `first_bad_seq` 的口径 | 采纳（C1 v4 trace 已写明） | C7 |
| C2 U8 | C2 | 从端口删除 `appendInputEvents`；GLOSSARY 收 Spawn intent、Re-arm | 采纳（GLOSSARY v4 已改） | C2（已在 v3 删除） |
| C2 U9 | C2 | scenario-map 核对 Examples 的行名集合 | 采纳（C1 v4 GATE-04 的 rows-mismatch 行） | C1（v4 已改） |
| C2 U10 | C2 | 停止执行器凭自己的领取补写 crashed | 合并到 R22 | C6 |
| C2 U11 | C2 | `blobs/` 属主与 0700 | 采纳 | C8 |
| C2 U12 | C2 | `ArtifactUnavailable` 窗口 | 不采纳：R27 消除了这个窗口 | — |
| C2 U13 | C2 | `createGoal` 签名 `{kind, bytes}` | 合并到 R27（改为 `{kind, sha256}`） | C2、C7 |
| C2 U14 | C2 | `CIMEDIC_STORE` 两道防线 | 采纳（无需改动） | — |
| C2 U15 | C2 | 「只装 Node」的 quickstart 推迟到 c2b | 采纳；写进 REPORT | Planner |
| C3 U-1 | C3 | 提交时外部 `goal.stopped` 的采纳；C4 追上游标后才推理 | 采纳 | C4（C3、C7 已在 v3 落实） |
| C3 U-2 | C3 | `review.*.head` 等于 `run_review.head` | 采纳（C1 v4 写明字段要求） | C6 |
| C3 U-3 | C3 | `detectRunaway` 多一个 `now_ts` | 采纳 → R25（对 R8 的有理由偏离） | C3、C4 |
| C3 U-4 | C3 | 守卫阈值与其他默认值 | 采纳（C1 v4 列出默认值和归属） | C3 |
| C3 U-5 | C3 | 从规范化的文本行解析签名 | **不采纳**，改用结构字段 `tool_signature`（R25） | C3、C6 |
| C3 U-6 | C3 | `terminate`、`stop` 经 `guard.escalated` 由状态机产出命令 | 采纳 | C3、C4 |
| C3 U-7 | C3 | 终态后迟到的 `agent.decision` 不入账 | 采纳限制 → R36 | — |
| C3 U-8 | C3 | 题目标注 `harmful_intent` | 采纳 | C5、C8 |
| C3 U-9 | C3 | GLOSSARY 的 Retired、Terminating | 采纳（GLOSSARY v4 已改） | — |
| C3 U-10 | C3 | c3b 存根 | 采纳（存根已写） | — |
| N-C4-1 | C4 | `isKillEffective` | 合并到 R28（不新增字段，`kill_requested` 即已生效） | C2、C4 |
| N-C4-2 | C4 | `listIncompleteKills`、`resumeKill` | 采纳（C2 v3 已有，按 `kill_id`） | — |
| N-C4-3 | C4 | `revokeLease` | 采纳 → R30 | C2 |
| N-C4-4 | C4 | L3 存储支持 | 合并到 R30（采纳 `countRecentEvents`、`deadLetter`；投递计数用 `noteDelivery`） | C2、C4 |
| N-C4-5 | C4 | 终态后只接受审计类 | 采纳（核对，C1、C2 已一致） | — |
| N-C4-6 | C4 | `guard.escalated` 的状态处理 | 采纳，签名按 R25 用三参数 | C3 |
| N-C4-7 | C4 | `TurnRequest.budget_remaining` | 合并到 R24（字段名用 `budget_remaining_tokens`）；`abort_reason: runaway` 采纳（C1 v4 已改） | C4、C5 |
| N-C4-8 | C4 | 两个测试键；`projection_source` | 采纳（C1 v4 已改） | — |
| N-C4-9 | C4 | 生命周期记录器可读；`/readyz` 的 `sandbox_topology` | 采纳（C1 v4 加了检查名） | C6、C7 |
| N-C4-10 | C4 | GLOSSARY 新词 | 采纳，但不收 Kill-effective（R28） | — |
| N-C4-11 | C4 | `onCommitted` 钩子位 | 采纳（c8b 验收） | — |
| N-C4-12 | C4 | fake Worker 各模式经启动器 exec | 采纳 | C6 |
| C4-A1 补充 | C4 | `beginSpawn` 核对 worker_runs 预算；用「kill 已生效」 | 采纳；后者合并到 R28 | C2 |
| C4-A2 改名 | C4 | `kill_requested` 改名为 `kill_effective` | **不采纳**（R28） | C4（改回） |
| C4-A11 改形 | C4 | `emergencyStop(facts, …)` | 采纳 → R29 | C3、C4 |
| C5 U-1 | C5 | `untrusted_source` 增加 `plan`、`event` | 采纳（C1 v4 已改） | — |
| C5 U-2 | C5 | `TurnRequest.tool_mode` | 采纳（C1 v4 已改） | C4 |
| C5 U-3 | C5 | `detail` 增加 `step_limit`、`invalid_arguments` | 采纳（C1 v4 已改） | — |
| C5 U-4 | C5 | 剧本逐尝试的 `delay_ms`、`usage`；删除 `Entry.usage` | 采纳（C1 v4 已改；v1 尚未发布，可以直接改） | — |
| C5 U-5～U-7、U-13 | C5 | 预留与结算 | 采纳 → R24 | C3、C4、C5 |
| C5 U-8 | C5 | 适配器缺陷 → `internal_error` | 采纳并改形 → R31 | C3、C4 |
| C5 U-9 | C5 | C4 交接五项 | 采纳 | C4 |
| C5 U-10 | C5 | Super-agent 侧的签名来源 | 采纳 → R25 | C3 |
| C5 U-11 | C5 | `testing.ts` 只能被测试 import | 采纳（C1 v4 ARCH-01a 的 testing-hook 行） | — |
| C5 U-12 | C5 | 费用维度 | **待 Leo 定** → R34 | Leo |
| C5 U-14 | C5 | `getArtifact` 的返回约定 | 采纳 | C2 |
| C5 U-15 | C5 | C8 复跑剧集题并比较七项检查 | 采纳 | C8 |
| C5 U-16 | C5 | Worker 提示词用 `wrapUntrusted` | 采纳，转 c6b（C6 不拼提示词） | c6b |
| C6 U1 | C6 | `trusted_trees` | 采纳 → R26 | C1（v4 已改）、C6、C7 |
| C6 U2 | C6 | `worker.output.tool_signature` | 采纳 → R25（C1 v4 已改） | C6 |
| C6 U3 | C6 | L0 资源检测器 | 采纳 → R25（C1 v4 已改） | C3、C6 |
| C6 U4 | C6 | `worker.progress` | 采纳 → R35（C1 v4 已改） | C3、C6 |
| C6 U5 | C6 | spawn 之后的停止记 `killed` | 采纳 | C4 |
| C6 U6 | C6 | `run_review` 恢复时不重跑 | 采纳（A-C6-34） | C4 |
| C6 U7 | C6 | `beginSpawn` 用于审查；`onWake` 250 ms | 采纳 | C4 |
| C6 U8 | C6 | 启动器命令行 | 采纳（统一为 C6 的写法） | C4 |
| C6 U9 | C6 | `run_review` dead 且 `sandbox_unavailable` → 直接停止 | 采纳 | C3 |
| C6 U10 | C6 | C8 不得用 worktree 冒充 S14 | 采纳 | C8 |
| C6 U11 | C6 | REPORT 问题 6 维持推荐 | 采纳 | Planner |
| R-C7-01 | C7 | 终态 Goal 有未结束 Worker 也入队 kill | 采纳 → R28 | C2 |
| R-C7-02 | C7 | 同一 `kill_id` 但目标或角色不同 → 冲突 | 采纳 → R28 | C2、C7 |
| R-C7-03 | C7 | 先写 blob 再插行 | 采纳 → R27 | C2、C7 |
| R-C7-04 | C7 | `stopped_draft` 的内容与因果 | 采纳 | C2 |
| R-C7-05 | C7 | 全局 kill 登记时置 `kill_requested` | 采纳 → R28 | C2 |
| R-C7-06 | C7 | 钩子可暂停；`scheduler` 就绪的定义 | 采纳（C1 v4 写了检查定义） | C4 |
| R-C7-07 | C7 | 记录器可读；预检截止；审查收到 kill 后 2 s 内结束 | 采纳；预检截止转 c6b | C6 |
| R-C7-08 | C7 | `CIMEDIC_API_URL`、测试键、第二个装配入口 | 已在 C1 v3 落实 | — |
| R-C7-09 | C7 | C8 删除 fixture 仓库实现需求 | 采纳（R16） | C8 |
| R-C7-10 | C7 | PRD-S13b 用 `npm run cli -- local-ci` | 采纳（PRD v4 已改） | — |
| R-C7-11 | C7 | GLOSSARY 的 kill_id、Run label、Chain head 三义、Drain rule | 采纳（GLOSSARY v4 已改） | — |
| U8-1 | C8 | trap `equivalent_of` | 采纳（C1 v4 已改） | — |
| U8-2 | C8 | trap-run 的字段与语义 | 采纳（C1 v4 已改） | — |
| U8-3 | C8 | 除 `not_run` 外 `base` 必填 | 采纳（C1 v4 已改） | — |
| U8-4 | C8 | `worker_output` 进入方式 | 采纳（C1 v4 已加 `mock_output`） | C6、C7 |
| U8-5 | C8 | PRD-S15d | 采纳（PRD v4 已加；同时新增 S15e，对应 R25 的 L0 停止） | C5、C8 |
| U8-6 | C8 | `limits_override` 的守卫字段 | 采纳（C1 v4 已改） | C7 |
| U8-7 | C8 | mock 模式 `slow_progress` | 采纳（C1 v4 已改） | C6 |
| U8-8 | C8 | 12 个 fixture 场景交给 C7a | 采纳 | C7 |
| U8-9 | C8 | local-ci 三个参数可以同时使用 | 采纳 | C7 |
| U8-10 | C8 | 不建 TelemetryFactory | 采纳 → R32 | C8 |
| U8-11 | C8 | 记录器记录每个信号 | 采纳 | C6 |
| U8-12 | C8 | 阶梯的事件顺序 | 采纳 | C4 |
| U8-13 | C8 | 有心跳的 `hang` 不触发 `silent`；`runaway_detected` 不重试 | 采纳 | C3 |
| U8-14 | C8 | c6b 的输入清单 | 采纳（c6b 开工时用） | c6b |
| U8-15 | C8 | c2b 的输入 | 采纳 | c2b |
| U8-16 | C8 | `PG_*` 不是应用配置键 | 采纳（C1 v4 已写明） | — |
| N8 | Planner | PRD-S15e：L0 资源超限停为 `runaway_detected` | 采纳（PRD v4 已加） | C6、C8 |

## §2.11 英文草稿同步时发现的不一致（2026-11-27，第 4 轮待办）

| 编号 | 内容 | 归属 | 状态 |
|---|---|---|---|
| D-1 | onboarding 在线检查只提供 key，而 `CIMEDIC_LLM_PROVIDER` 没有默认值，陌生人会被配置校验挡住（PRD-S11）。推荐：provider 由 key 推断，或在 `.env.example` 和 README 写死 `anthropic` | C1、C8 | **裁决（C1 v5）**：不做推断（显式优于隐式，`03` 原则 6）；C1-CFG-01 写明「没有默认值、不推断」；C8 的在线步骤显式设置 provider 与 model 并补验收 → C8 第 4 轮 |
| D-2 | quickstart 下谁拼出 `DATABASE_URL`（compose 提供，还是 README 让用户填）没写清 | C8、C2 | 待第 4 轮 |
| D-3 | `worker.real` 打开但 c6b 未交付时，报错文本两处不一致：C1 写 `requires c6b`，C6 写 `factory_unknown_kind`。推荐统一为 C6 的工厂错误码，消息里带 `requires c6b` | C1、C6 | **已落实于 C1 v5（50b16ec5）**：C1-FLAG-01 规定启动检查顺序，宿主在进入工厂前以 `worker.real requires c6b` 退出 78，用户看不到 `factory_unknown_kind`；C6 无需改 |
| D-4 | 事件类型数：GLOSSARY 和 C1 都是 25 种（含 R35 的 `worker.progress`），一致；整合报告里的「24」是旧数字，草稿已按 25 写 | — | 已核对，无需修改 |
| D-5 | `CIMEDIC_TEST_*` 这类测试专用键要不要出现在 `.env.example`。推荐不出现（生产装配拒绝它们），只写进 CONTRIBUTING/测试说明 | C1、C8 | **已落实于 C1 v5（50b16ec5）**：C1-CFG-01 写明不出现；C8 的测试说明跟进 |

## §2.12 C1 v5（第 4 轮，2026-11-27 14:49）的处理与派生项

C1 v4 `997a3de7…` → v5 `50b16ec52976b1c4…`，53 个场景不变。输入：Codex r3 审计①（2 个 Critical、9 个 Important 为新发现，另有 13 项 PARTIAL）、Codex r3 审计②（3 个 Critical、7 个 Important，另有若干 PARTIAL）、开发者 D0 的 12 条 QUESTION。逐条处理见 `changes/c1-foundation/reports/planner-response-r4-20261127-1449.md`（含 34 条「v4 → v5 变更清单」），D0 裁决见 `planner-rulings-D0-20261127-1449.md`。

| 编号 | 内容 | 裁决 | 归属 | 状态 |
|---|---|---|---|---|
| V-01 | 两份审计的全部 Critical / Important | 修了 C1 规格，只有一处不采纳：「执行证据的真实性」——同进程造假只能靠代码审计（design D-3） | C1 | 已落实于 C1 v5（50b16ec5） |
| V-02 | D0 Q-01 精确版本与 digest | 实查写进 design §6；typescript 退到 6.0.3（typescript-eslint 的 peer 是 `<6.1.0`） | C1 | 已落实于 C1 v5 |
| V-03 | D0 Q-02 编排入口桩与 C3 一致 | 采纳 | C1 | 已落实于 C1 v5 |
| V-04 | D0 Q-04 `tool_signature` 的两个公式 | 以 C1-CON-05 为准 | C6 | 第 4 轮 |
| V-05 | D0 Q-05 `limits_snapshot` 17 个键 | C1 写明；C3 把「sixteen」改掉 | C3 | 第 4 轮 |
| V-06 | Codex r3 C-4 / N-C2：执行快照 | C1 交付 `snapshotWorkCopy`，`verifyWorkCopy` 改为目录入参；执行器只在快照里运行；「校验后替换 → 0 进程」端到端用例归 C6、C7（PRD-S13c） | C1、C6、C7 | C1 已落实；C6、C7 第 4 轮 |
| V-07 | Codex② r3 I-6：`trusted_trees` 未进 C7-FIX-01 | 采纳 | C7 | 第 4 轮 |
| V-08 | Codex r3 N-I5：kill 的 409 和 503 区分 | C1-CON-12 已改；C7 对齐 | C7 | C1 已落实；C7 核对 |
| V-09 | D0 Q-09：ADR 0009 的停止键与 C1-CON-07 不一致 | 以 C1-CON-07 为准；Planner 写新 ADR 取代 0009，C1 不改已有 ADR | Planner | 待办 |
| V-10 | Codex② r3：快照里缺少上一轮报告 | 下一轮送审时带上 `reports/` | Planner | 待办 |
| V-11 | Codex② r3 Minor：C6 引用 RED-05 | 改为 RED-04 | C6 | 第 4 轮 |
| V-12 | D0 Q-07 / D-3：启动检查顺序 | C1-FLAG-01 写明五步顺序 | C1 | 已落实于 C1 v5 |
| V-13 | D0 Q-08：引导自检回执 | `GATE PASS <S> self-check`，`verify-receipt` 不认 | C1 | 已落实于 C1 v5 |
| V-14 | 分工流交接 §5 的建议（`action_denied`、`context_compacted` 事件等） | 本轮不加 | Leo | 待 Leo 定 |

## §2.13 第 4 轮 `register-updates-r4-*` 的逐条处理（H-12 合并，2026-11-27 20:21）

裁决取值：**采纳**、**合并到 Rx**、**驳回**（附理由）、**待 Leo**。「归属」列是要改规格的 change，它们的修订任务单见 `review/r4b-brief-<目标>.md`。

| 来源 # | 摘要 | 裁决 | 归属 |
|---|---|---|---|
| C1 X-01、X-02 | 执行快照交接（C6-SBX-02、C7-INT-02a） | 合并到 R44 | C6、C7 |
| C1 X-03、X-04 | `worker.progress` 加 `sample_seq`，改幂等键 | 合并到 R46 | C6、C2 |
| C1 X-05 | OpenAPI 同版本兼容收窄到 N7 | 采纳 | C7（核对） |
| C1 X-06 | SAFETY / THREAT-MODEL 两条已知限制 | 采纳 | C8 |
| C1 X-07 | 在线单 key 的验收 | 采纳（重申 D-1） | C8 |
| C1 P-01～P-03 | 自检账号；A1 要记录的内容；送审快照带上 D0 报告 | 采纳；P-01 待 Leo（要新建 macOS 账号） | Planner、Leo |
| C1 L-01～L-03 | 执行证据真实性；A0b 批准；自检账号 | 待 Leo | Leo |
| C2 V1 | 耗尽命令由存储回收，令牌不交给领取者 | 采纳（并入 R39） | C4（核对） |
| C2 V2 | 有意图后，执行器 `failCommand({dead})` 被拒 | 采纳（R39） | C4、C6 |
| C2 V3 | `worker.output` 不带 `outbox_id`；`worker.progress` 的 `outbox_id` 必须等于领取的命令 | 合并到 R46 | C6 |
| C2 V4 | GoalService 先 `putBlob` 再 `createGoal`，以及错误映射 | 采纳（加上 R43 的一次重试） | C7 |
| C2 V5 | 审查耗尽不入队停止命令，交给作用域清理 | **驳回** → R40：第四次清理失败后，没有任何执行者 | — |
| C2 V6 | C1-CON-13a [reject] 补上 BigInt 和函数输入 | 采纳 | C1 |
| C2 V7 | `worker_runs` 读投影；在 `worker.started` 时计数 | 合并到 C3 V-2 | C3、C4 |
| C2 V8 | 全局 kill 是「一个事务只改一个聚合」的唯一例外 | 采纳；R37 另加准入锁 | Planner（新 ADR） |
| C2 V9 | 存储只读两个连接键，由 compose 提供 | 采纳（D-2 结案） | C8 |
| C2 V10 | 未被引用的 blob，`getArtifact` 返回 `null` | 采纳 | C5（核对） |
| C2 V11 | C1-CON-07「名额」列的文字 | 采纳 | C1 |
| C2 V12 | ADR-0002 的序号范围；ADR-0009 写成两把键 | 采纳：另写新 ADR 取代，不改已有 ADR（closed-surface） | Planner |
| C2 V13 | `revokeLease` 带 holder 与 epoch | 合并到 R38（自撤保留；kill 接管另设端口） | C4 |
| C2 V14 | 中途过期的推进在提交前回滚 | 采纳 | C4（核对） |
| C2 V15 | `beginSpawn` 被拒时不写事件，`cancelled` 由执行器写 | 采纳 | C7 |
| C2 V16 | 审计 `action` 列为 C1 枚举 | 暂不采纳：v1 保持在 C7 的表里；以后需要时只增 | — |
| C3 V-1 | 无痕迹的 dead 一律入队停止命令，补写 `cancelled` | 合并到 R39（改为存储在同一事务补写 `crashed`；不采纳 `cancelled` 变体） | C2、C3 |
| C3 V-2 | `worker_runs` 在 `worker.started` 时计数 | 采纳 | C2、C4 |
| C3 V-3 | L3：先 `guard.escalated{stop}`，再 `internal_error` | 合并到 R42 | C4 |
| C3 V-4 | `goal.received.mock_output` | 采纳，入口按 R-C7r4-07 | C1、C7、C8 |
| C3 V-5 | `cmd.actor` 由 C7 给出；`max_plan_steps > 2` 报错 | 采纳 | C7 |
| C3 V-6 | `guard_repeat_tool_n` 默认值改为 8 | 采纳 | C1（默认值表）、C5、C8 |
| C3 V-7 | 守卫阶梯锁定直至 `stop` | 采纳（只适用于 L2；L0 见 R41） | C4 |
| C3 V-8 | `emergencyStop` 的 facts 来源 | 采纳 | C4 |
| C3 V-9 | GLOSSARY 补 Latched ladder（Retired、Terminating 已在 v4） | 采纳（GLOSSARY v6 已改） | — |
| C3 V-10 | Q-C3-01/03（即 R34） | 待 Leo | Leo |
| C3 V-11 | 整体审查的 `scope_globs` 取并集 | 采纳 | C6 |
| C3 V-12 | `goal.received` 草稿的 `idem_key` | 采纳 | C2、C7 |
| C3 V-13 | `step` 单步，级联顺序由 C4 负责 | 采纳 | C4 |
| C3 V-14 | `now_ts` 是 ISO-8601 字符串，取 db-time | 采纳 | C4 |
| C3 V-15 | 越权模式名是契约字面量 | 采纳 | C5、C8 |
| C3 V-16 | C1-CON-07 的 `base` 写成对象形 | 采纳 | C1 |
| C4 U4-1 | `countRecentEvents` 的签名 | 采纳 | C2 |
| C4 U4-2 | 死信的事件顺序 | 合并到 R42（取 C3 V-3 的顺序） | C2、C4 |
| C4 U4-3 | `noteDelivery` | 采纳 | C2 |
| C4 U4-4 | 任何调用方都能吊销未过期的租约 | 合并到 R38（只保留自撤，接管只给 kill） | C2 |
| C4 U4-5 | `projection_source` 列 | 采纳 | C2 |
| C4 U4-6 | `beginSpawn` 的原因集合与 `already` | 采纳 | C2 |
| C4 U4-7 | 心跳 | 采纳 | C2 |
| C4 U4-8 | `listIncompleteKills` 带 `registered_at` | 采纳 | C2 |
| C4 U4-9 | C3 处理 `guard.escalated`；(d) 无痕迹死信 | (a)(b)(c) 采纳；(d) 合并到 R39 | C3 |
| C4 U4-10 | 启动器常驻；暂停点与复查 | (a) **驳回**「同进程组」→ R45；(b)(c) 采纳（R47） | C6 |
| C4 U4-11 | 硬截止的结果事件 | 采纳 | C6 |
| C4 U4-12 | 恢复只用 worktree 身份 | 采纳，按 R45 的归属规则 | C6 |
| C4 U4-13 | 隔舱与任务探针的路径 | 采纳 | C6 |
| C4 U4-14 | kill 报告列的是工作区 | 采纳 | C7（核对） |
| C4 U4-15 | M5 的实测换算 | 采纳 | PRD |
| C5 U4-1、U4-2 | R24、R31 的落地场景 | 采纳 | C3、C4 |
| C5 U4-3 | `sink_signal` | 采纳 | C1（端口说明）、C4 |
| C5 U4-4、U4-5 | 中止映射；`narrow_tools` 与 `abort` | 采纳 | C4 |
| C5 U4-6 | `getArtifact` 的三种结果 | 采纳 | C2 |
| C5 U4-7 | C8 改用 28 题的 itemset | 采纳 | C8 |
| C5 U4-8 | Super-agent 签名；截断预览带哈希后缀 | 采纳 | C3 |
| C5 U4-9 | 结果未知也重试一次的书面例外 | 待 Leo | Leo |
| C5 U4-10 | `harmful_intent` 词表 | 采纳（与 C3 V-15 的越权模式名分开） | C8、C3 |
| C5 U4-11 | R34 | 待 Leo | Leo |
| C5 U4-12 | 读端口按租户过滤；落库失败时 reject | 采纳 | C2、C4 |
| C6 U-r4-1 | 锁文件预登记 `expected` | 合并到 R48 | C1、C7、C6 |
| C6 U-r4-2 | 启动器 fork 子进程、自己做监督者 | 合并到 R45（子进程进新组 B） | C4 |
| C6 U-r4-3 | pid 路径 | 合并到 R45 | C4 |
| C6 U-r4-4 | `requiredSandbox` 做成纯函数 | 采纳，改为 **C1** 交付（shared-kernel 归 C1）；`preflight` 留在 C6；C7a 在 c6b 之前把 container 恒视为不可用 | C1、C7 |
| C6 U-r4-5 | 审查的恢复规则 | 采纳，条件是「从未放行」可被证明（C6 自己的 Critical：放行授权先持久化） | C4 |
| C6 U-r4-6 | 放行后的停止记 `killed` | 采纳 | C4 |
| C6 U-r4-7 | `onWake` 250 ms；head 第二次启动不再 `beginSpawn` | 采纳 | C4 |
| C6 U-r4-8 | `/readyz` 的 `write_confinement` 字段 | 采纳（新增响应字段，在 N7 范围内） | C1 |
| C6 U-r4-9 | PRD §5 的 C6 行改为「确定性验收」 | 采纳 | PRD |
| C6 U-r4-10 | 启动检查顺序 | 采纳（与 C1 v5 一致） | — |
| C6 U-r4-11 | `ClaimedCommand` 与 `ExecContext` 的字段 | 采纳 | C4 |
| C6 U-r4-12 | 入口矩阵；artifact kind `worker_output` | 合并到 R41、R46；kind 采纳 | C2 |
| C6 U-r4-13 | KILL-05b 的期望；生成器；场景名统一 | 期望按 R47 的 (a)；生成器见 R48；场景名以 C7-FIX-01 为准 | C7 |
| C6 U-r4-14 | gate 镜像要带 git 和 procps | 采纳：C1 把镜像从 `trixie-slim` 换成完整的 `node:26.13.1-trixie`，修订时查 digest | C1 |
| C6 U-r4-15 | C3 同时处理两条事件 | 合并到 R41 | C3 |
| R-C7r4-01 | blob 租约 | 合并到 R43（加上引用提交时的仲裁） | C2 |
| R-C7r4-02 | `createGoal` 的签名 | 采纳 | C2 |
| R-C7r4-03 | Trace 的链头口径；409、403；`/stream` 503 | (a) 采纳；(b) 已在 C1 v5；(c) **待 Leo**（取决于 SSE 是否移出 A 级） | C1 |
| R-C7r4-04 | 外部目标的 `argv_sha256` 为 `null` | 采纳 | C1 |
| R-C7r4-05 | `afterKillMemberCommit` 测试钩子 | 采纳 | C2 |
| R-C7r4-06 | `CIMEDIC_LOCAL_CI_ALLOW_UNCONFINED` | 采纳：只有 CLI 的 local-ci 读它，只对可信 fixture 生效，默认 false，宿主拒绝它 | C1 |
| R-C7r4-07 | `evidence_inline[].kind: worker_output`；`goal.received.mock_output` | 采纳（唯一入口） | C1、C3、C6、C7 |
| R-C7r4-08 | C8 的重放与 fixture 接手 | 采纳 | C8 |
| R-C7r4-09 | 新的后续 change `c7c-sse` | 待 Leo（推荐） | Leo |
| R-C7r4-10 | C4 的 fake 执行器支持各模式 | 采纳 | C4 |
| R-C7r4-11 | GLOSSARY 新词 | 采纳：Blob lease、Host confinement；「Snapshot」统一为 Execution snapshot | — |
| R-C7r4-12 | C6 复用 `applyFixturePatches` | 采纳 | C6 |
| R-C7r4-13 | 全局登记按 `goal_id` 升序加锁 | 合并到 R37（前面再加准入锁） | C2 |
| R-C7r4-14 | ADR 0009、0010 的改动 | 采纳：用新 ADR 取代，不改已有文件 | Planner |
| R-C7r4-15 | 合并顺序改为 C4、C5 → C7a | 采纳 | PRD |
| R-C7r4-16 | C2 必须落实 R27、R28 | 采纳（R37、R43） | C2 |
| Q-C7-05 | C7b 免做红绿证明 | 待 Leo（需要 C1-GATE-06 的书面例外）；推荐以变异检查代替 | Leo |
| Q-C7-06 | 用 Known defect 分阶段 | **驳回**：PRD v5 规定分批场景随批次走；C7b 拆到 `changes/c7b-kill-chaos/` | C7 |
| C8 U4-1 | 外部验收进门禁 | 合并到 R49 | C1、C8 |
| C8 U4-2 | `--prepare-only` 与 `--request-file`；同键同请求体的重放先于背压 | 采纳 | C7、C2 |
| C8 U4-3 | `trap-run.v1` 的 `status` 增加 `error` | 采纳 | C1 |
| C8 U4-4 | 槽标签的口径 | 采纳（只记录） | — |
| C8 U4-5 | `flood_output`；`guard_output_bytes_max` | 采纳 | C1、C6 |
| C8 U4-6 | `CIMEDIC_TEST_PROGRESS_INTERVAL_S` | 采纳 | C1、C6 |
| C8 U4-7 | PRD-S12、S14 的场景写进 c6b | 采纳 | c6b |
| C8 U4-8 | itemset 的位置 | 采纳 | C5 |
| C8 U4-9 | 独立复跑的依赖 | 合并到 R44 | C6、C8 |
| C8 U4-10 | reset 并发 | 采纳 | C7 |
| C8 U4-11 | 旧领取的写入由 C4 chaos 证明 | 采纳 | C4 |
| C8 U4-12 | 启动失败时两种错误文案都要 | **驳回**：D-3 已结案，宿主只报 `requires c6b`（C1 v5） | C8（按 C1 断言） |
| C8 U4-13 | `--objective-file`、`--worker-output-file` | 采纳 | C7 |
| C8 U4-14 | GLOSSARY 新词 | 采纳 | — |
| C8 U4-15 | 新增 `mock_output_inline` 字段 | 合并到 R-C7r4-07（用 `evidence_inline` 的 kind，不新增字段） | C7 |
| C8 U4-16、U4-17 | C3 复制 `mock_output`；C6 读取它 | 采纳 | C3、C6 |
| C8 U4-18、U4-19 | `CIMEDIC_SCRIPT_PATH` 改为可选；按场景取剧本 | 采纳 | C1、C5 |
| C8 U4-20 | 凡 runaway 停止，最后一条都是 `stop` | 部分采纳：只适用于 L2；L0 按 R41 | C3 |
| C8 U4-21、U4-22 | 守卫按阶段追踪；每次工具调用后都检测 | 采纳 | C3、C4 |
| C8 U4-23 | 生命周期记录器的格式 | 合并到 R45 | C6 |
| C8 U4-24 | 预检写进生命周期记录 | 采纳 | C7 |
| C8 U4-25 | 数据库角色名与授权 | 采纳 | C2 |
| C8 U4-26 | `factories` 诊断命令不列 C8 | 采纳 | C7 |
| C8 U4-27 | 键表、开关表、工具名表的公开导出 | 采纳 | C1、C5 |
| C8 U4-28 | `worker-flood` 场景；`trusted_trees` | 采纳 | C7 |
| C8 U4-29 | `limits_override` 由服务端读取 | 采纳 | C1、C7 |
| C8 U4-30 | ADR 编号 0013 给 Trap 隔离 | 采纳；取代 ADR 0009 的新 ADR 用 0014 | Planner |
| C8 U4-31 | 仓库内的 `APPROVALS.md` | 采纳 | Planner、Leo |

## §2.14 r4b 的状态更新（2026-11-27 20:38）

| 项 | 状态 |
|---|---|
| C6 r4b 复核里指向 C1 的 PARTIAL：R40（`stop_worker` 为审查任务写结果）、R41（`start_worker` 白名单加 L0 的 `guard.escalated`）、R47（「kill 之后」的措辞）、R48（`TRUSTED.lock` 的 `expected`）、C6 U-r4b-4、`mock_mode` 的 `flood_output`、`limits_override.guard_output_bytes_max` | **已落实于 C1 v6.1**（`23ae8741d53e90b8`）。复核看的是 v6，没有看到 v6.1 |
| C6 r4b ① R18：`C3-SM-12b worker-l0` 仍在等 `guard.escalated{level: stop}` | 转 C3：按 R41，收到 L0 原子批次就进入 `stopped(runaway_detected)`，不等 `stop` 级（补进 `r4b-brief-c3.md` 的吸收项） |
| R44a、R45a、R51 | 新增修订，归属见 §0 |
| L-01（执行证据真实性；C6 r4b ①② 仍记 R48 为 PARTIAL 的那一半） | 仍待 Leo |

## §2.15 r4b 第二遍（2026-11-27 20:52）

| 项 | 状态 |
|---|---|
| R49r、R52、R40a、R44b | 新增（见 §0）。C1 的部分已落实于 C1 v6.2（`d2950f4ba1c24d16`） |
| C1-RED-01：超长 userinfo 与 `known_secret` 重叠 | 已落实于 C1 v6.2：重叠时取并集，整段只用一个标记；新增 [user-known-overlap] 样本 |
| C1-GATE-01：工具的完整性 | 已落实于 C1 v6.2：每次正式运行都重新安装，npm 按 sha512 逐包核对；不再复用安装目录 |
| PRD-S13c：「不启动任何进程」与 R44a 冲突 | 已落实于 PRD v5.2：判据改为「测试命令 0 次 exec，不执行任何未校验的内容」 |
| C8 eval §2 用的是旧的位置参数版 `runTrustedCommand` | 转 C8（`r4b-brief-c8.md` D 节） |
| C6 design D-6/D-11 仍按原始 argv；缺 [argv-mismatch] | 转 C6（`r4b-brief-c6.md` D 节，R44a 已写明） |
| L-01：C7 的 `expected` 生成自被审的同一棵树，只能证明可复现 | 仍待 Leo |

## §2.16 r4b 悬置条目的裁决（2026-11-27 21:00）

| 来源 | 裁决 | 归属 |
|---|---|---|
| C2 W1 / C3 X-1（R39 的范围） | **一律补写** → R39a；C3 的「不补写」推荐不采纳 | C1（v6.3 已落实）、C4 |
| C3 W-1 / X-2（R42 的检测器名） | 采纳：R42 正文改为 C1 枚举 `delivery_count`、`event_rate`、`causation_depth`；C4 写 `guard.escalated` 时用这三个值 | 登记表（已改）、C4 |
| C2 W9（R38 的接管） | 采纳方向，并补上「单语句条件终止」→ R38a | C2 |
| C2 W5 | 作废（被 W9 取代） | — |
| C4 X4b2-2（`listKillPending`） | 采纳（C2 已提供，W13） | — |
| C3 W-2（`abort` 的事件顺序） | 采纳：C4 先追加 `guard.escalated{level: abort}`，紧接着追加该轮的 `agent.turn.failed(aborted)`，中间不夹该轮的其他事件；这样 C3 不把它计入 `abort_loop` | C4 |
| C3 W-3（R39 补写后，C3 #35 又入队一条 `stop_worker`） | 采纳：C6 的停止执行器发现该 Task 已有 `worker.exited` 时，直接 `completeCommand` 结束，不写事件、不报错。`stop_worker` 本来就没有结果事件，C2 照常接受这种空完成 | C6（C2 核对） |
| C3 X-3（L0 不参与守卫阶梯） | 采纳：C4-GRD-03 的说明引用 C3 的规定（`resource_*` 不计入级别、不锁定阶梯；某个任务处于 L0 的 `terminating` 且 `worker.exited` 尚未处理时，`detectRunaway` 返回 null）；C4 chaos 加一行「两条 L0 事件被批次上限或重启隔开」，断言不追加 `revoke_lease`。C8 只需知悉 | C4 |
| C3 X-4（`guard_output_bytes_max` 的默认值） | 采纳：C6 把默认值写成 4194304（4 MiB），C7 组装 `defaults.limits` 时填入，C3 照抄；已同步改 R52 的正文 | C6、C7 |

## §2.17 H-18 接缝（2026-11-28，最后一轮，之后冻结）

依据 `review/seam-brief-20261128.md`。「落点」是谁改、改到哪里；「口径」是登记表据以判定的规则。

| # | 条目 | 落点 | 口径 |
|---|---|---|---|
| S1 | R39a：`C2-CMD-05a [sandbox]` 仍不补写 | C2：C2-CMD-05a [sandbox] | R39a：同一事务里写 `outbox.dead{sandbox_unavailable}` 和 `worker.exited{crashed, exit_code: null}`，0 次启动，停止原因不变。C1-CON-07、07a 已经落文（v6.3），C1 不再改，只等 C2、C4 改完后核对口径一致 |
| S2 | R39a：`C4-DSP-08` 排除 `sandbox_unavailable` | C4：C4-DSP-08 | 同 S1 |
| S3 | R38a 落文自查 | C2：D-4、D-13、C2-LEASE-03 | R38a ①～④：单语句条件终止；`application_name LIKE 'cimedic/adv/<goal_id>/%'`；加上 `xact_start`；不另加 advisory lock |
| S4 | 执行后快照不符的退出码 | C7：C7-INT-02 第 6 步改为 4；C1 已落实（C1-CON-15 v6.4） | **local-ci 无论执行前还是执行后快照不符，都退出 4**（R44c ④） |
| S5 | `start` 记录把「通知 exec」算成「实际 exec」 | C6：design 与生命周期记录器的定义；C7：C7-INT-02 的计数 | **「实际 exec」由 C6 定义**，记录必须能区分「已通知」和「已确认 exec」；C7、C8 只按「已确认」计数（R44c ③） |
| S6 | 执行后拒绝被同时要求「执行一次」和「零执行」 | C6：C6-SBX-02a | 执行前拒绝 → 0 次 exec；执行后复核失败 → 已执行一次、结果丢弃，原因 `snapshot verification failed`（R44c ②） |
| S7 | 权威复核被提前到 fork 之前 | C6：D-1、D-6，C6-SBX-02；C1 已落实（C1-CON-15 v6.4） | **权威复核在 `execve` 紧前**（pre-exec 子进程里），中间不能有暂停点、等待或持久化步骤（R44c ①）。C6 交回剩余窗口后，integrator 在 R44c ① 补记 |
| S8 | 组 A 核验失败会中止对组 B 的停止 | C6：D-3，C6-TR-08 | R45b ④ |
| S9 | Q-r4b3-01：组 A 的归属证据 | 登记表 R45b | **采纳四项身份**（pid、亚秒精度的启动时间、pgid、`--outbox` 参数）；环境标记只适用于组 B |
| S10 | C8 eval 的旧签名 | C8：eval.md §2，C8-DOC-04 | R44a ②（对象参数，入口核对 `argv_sha256`）；R44b（执行后复核失败 → 丢弃结果，原因 `snapshot verification failed`） |
| S11 | R49r 的双审顺序；录像的交接 | C8：tasks 的 A1、A4a、D9、D10 顺序；C1：C1-GATE-04 后的「录像」条款（v6.4） | 候选清单先经两审 `--approve-surface` 放行，再跑 A4a；录像由 PM 用 `--record` 提供，runner 计算哈希并只读交给验收进程，所以先 D10、后跑带录像的外部场景（R49r） |
| S12 | R49r 的签发依据 | C1：C1-GATE-04 后的「签发」条款、04a [external-status]（v6.4） | **退出状态只来自 runner 自己 `wait` 子进程**；执行身份写的任何文件都不能作为签发依据（R49r 补充） |
| S13 | 退役槽：原 POST 在固定成员集之后才落库 | C8（必要时 C7） | 只有在原提交确定不会再落库，或已按槽身份找到原 Goal 并确认它已停止之后，才写 `resolution.json` |
| S14 | M9 放行 `cleanup_confirmed: false` 的槽 | C8 | 要核对 kill 报告的哈希与槽的绑定 |
| S15 | prepare 跨过截止时间 | C8 | 首次提交之前也要检查截止时间 |
| S16 | M1a 取证缺少基准 | C8；PRD 口径交 Leo | 能在 C8 里补的（按实际 Task 核对预期记录齐全）就补；要改 PRD 口径的写 QUESTION 交 Leo |

## §2.18 Stage-3 C5 安全验收裁决（2026-11-30）

Leo 确认按现行安全契约验收以下三条场景。阶段三验收以本节为准，沿用其余场景的断言。

| 条目 | 验收口径 | 依据 |
|---|---|---|
| `C5-GRD-01b [long-tail]` | 两次调用仅在可公开预览范围之外有差异时，`tool_called.preview` 逐字节相同，各自至多 8 KiB。公开预览禁止附带原始参数的无密钥摘要。 | [C5 安全审查 R4b2-C-01](stopwait/c5-reasoning.md) |
| `C5-GRD-01b [extra-only]` | 两次调用仅在未声明属性的值上有差异时，公开预览逐字节相同，并用 `"_dropped":1` 表示丢弃一个属性。属性名、值及其原始参数摘要均禁止出现在公开预览。 | [C5 安全审查 R4b2-C-01](stopwait/c5-reasoning.md) |
| `C5-RT-02c [text]` | Anthropic 与 OpenAI 适配器从历史中排除助手自由文本，包括已脱敏的文本。该规则同时适用于后续补全和计数请求。允许回放的结构化工具调用和结果继续按宿主分配的 ID 配对。 | [C5 安全审查 C-2](stopwait/c5-reasoning.md) |

公开预览继续区分可公开的参数变化，并对同一可公开输入保持稳定。验收使用合成标记和本地录制服务，覆盖预览、请求、事件和日志的原有脱敏断言。

## §2.19 Stage-3 C2 冻结行为验收裁决（2026-11-30）

Leo 确认按现行冻结行为验收 `C2-PORT-05a` 的以下三条场景。

| 条目 | 验收口径 | 依据 |
|---|---|---|
| `[evidence-without-exit]` | 缺少合法的 `worker.exited{reason: exited}` 时，`completeCommand` 返回 `InvalidEvent`，事件数不变，命令仍为 `running`。 | R4-09 |
| `[evidence-after-timeout]` | 同批的超时退出不允许写 `task.evidence`。`completeCommand` 返回 `InvalidEvent`，批次回滚，命令仍为 `running`。 | R4-09 |
| `[progress-key]` | 进度经有效领取的 `appendCommandEvents` 写入，继续验证同键同树去重、同键异树冲突和后续进度。含进度的完成批次返回 `EntryNotAllowed` 并回滚。随后可单独追加进度并完成退出。 | [W11 与 R46](stopwait/c2-event-store.md)、C1-CON-07 |

## §2.20 Stage-3 存储哈希向量验收裁决（2026-11-30）

Leo 确认保留 `contracts/testing/hash-vectors.v1.json` 的 C1 固定算法向量。`C2-CHAIN-01a [store-vectors]` 用合法的固定 `goal.received` 和后续事件验收真实写入端口。测试在写入前以独立规范化和哈希实现计算预期值，逐条核对 PostgreSQL 的 ID、时间、负载摘要、前序哈希、事件哈希和链头。根事件和后续事件均通过现行写入校验。
