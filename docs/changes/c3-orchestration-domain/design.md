# C3 orchestration-domain — 设计（v4）

标注：**事实**＝设计稿、PRD v2 或已核对文档写明的；**假设**＝本规格的选择；**待验证**＝开发时实测。

## 1. 对照 `03` §1 原则

| # | 原则 | 涉及？ | 怎么满足 |
|---|---|---|---|
| 1 | 真相只在 Postgres | 是 | 状态只由事件折叠得到（D-1）；goals 表里的 state 等只是 `projection(state)` 的投影，由 C4 写回 |
| 2 | 一个目标一个推进者 | 间接 | C3 是纯函数，不持有租约；它假定输入事件按 `goal_seq` 全序到达（C2/C4 保证），并把一切乱序、迟到、重复都交给关联分类（D-2）处理 |
| 3 | Super-agent 只做决定 | 是 | 决定只有经当前的 `policy.allowed` 才产生 effects（C3-SM-03 第 7–15 行）；Policy 结论本身是事件，可审计 |
| 4 | 分层单向 | 是 | `src/orchestration/domain/` 零依赖，只 import `shared-kernel` 的类型和纯函数（C1-ARCH-01） |
| 5 | 成熟组件 | 是 | 不引入任何第三方包（proposal「备选方案」） |
| 6 | 出错时安全关闭 | 是 | 未列出的组合、unknown 引用、缺失提交、轮次不一致一律 `stopped(internal_error)`；不可信来源缺少容器隔离即 `stopped(sandbox_unavailable)`；未经 kill 的 `killed/cancelled` 退出按崩溃处理；Policy 是全函数 |
| 7 | 15 分钟跑起来，只用合成数据 | 否 | 纯函数；测试全用合成事件 |
| 8 | 评测诚实 | 间接 | 见 eval.md：C3 的判断在 C5/C8 端到端考核，门槛直接取 PRD M1a/M1b |

## 2. 对照 `03` §5 工程实践

| 实践 | 怎么落实 |
|---|---|
| 5.1 契约优先 | 输入输出全是 C1 契约类型；C3 需要的契约增量（`head`、`sandbox_unavailable`、`origin`、命令幂等键、`retained`）先登记 amendments-c3.md，C1 合入后再开发 |
| 5.2 六边形 | domain 不调用端口；唯一注入项是哈希函数 |
| 5.3 小批量 + 开关 | `workflow.large` 在状态机内读 `flags_snapshot`；计划上限 `limits_snapshot.max_plan_steps` 默认 **2**，3～4 步移到后续 change `c3b-large-plan-4-steps`（R15）；估计代码 ≈ 650 行（不含测试），超过 600 行：**一次合并、两段提交分审**（D0 Q-C3-D-14）——段 1「Scope、Budget、IDs、Policy」、段 2「Goal 聚合、关联、状态机、守卫、不变量」，每段各自单测全绿、两审按段审阅；合并前以完整 C3 跑一次可信 runner gate（`scenario-map`、`red-green` 只对完整 C3 有意义） |
| 5.4 可观测与可靠 | 每个 effect 带确定性 idem_key（C3-SM-06）；每个停止都有封闭的 StopReason 和模板化 summary（C3-SM-10）；预算上限语义有一张统一的表（D-3） |
| 5.5 ADR | 对应 ADR 草稿：`0004-super-agent-decides-only`、`0009-state-from-events` |
| 5.6 工厂 | 聚合工厂 `Goal.create` / `Goal.rehydrate`（D-12）；C3 没有端口，因此没有适配器工厂；测试数据一律用 builders（tasks.md） |
| 5.7 开闭原则 | 扩展点见 §7：转移表、Policy 规则表、越权模式表、守卫检测器表、停止原因映射表都是「表 + 纯函数」；新增规则或检测器只追加表行，不改已有行的语义 |

## 3. DDD

### 3.1 聚合：Goal（聚合根）

Goal 的事件流就是它的 `goal_seq` 序列；`WorkflowState = Goal.rehydrate(events)`。Task 是 Goal 内部实体，只能经 `step` 改变。一个事务只改一个 Goal（C4 负责事务；`step` 的输入输出只涉及一个 Goal）。

| 不变量 | 内容（设计稿 §4.4，按 PRD v2 精确化） | 由哪条需求保证 | 测试 |
|---|---|---|---|
| INV-GOAL-1 | state 只能沿状态机允许的边迁移 | C3-SM-02、C3-SM-03 | C3-SM-03b 矩阵 + D8 `INV-GOAL-1` 属性测试 |
| INV-GOAL-2 | 同一时刻最多一个 pending 或 running 的 Task；任何 Worker 有 `worker.started` 无 `worker.exited` 时，不创建审查任务或新 Worker 任务；证据只在 `worker.exited(exited)` 之后被采纳 | C3-SM-07 | C3-SM-07a/b + D8 `INV-GOAL-2` |
| INV-GOAL-3 | 每个 Task 最多 retry 1 次（重试产生的 Task 不能再被重试）；每个 Goal 最多 replan 1 次；守卫停下的任务不重试 | C3-POL-04、C3-SM-08、C3-SM-12 | C3-POL-04a、C3-SM-08a、C3-SM-12b + D8 `INV-GOAL-3` |
| INV-GOAL-4 | 进入 finished/stopped 后 phase、outcome、stop_reason 不再变化，awaiting 关闭；之后的事件只作记录、不产生 effects | C3-SM-03 第 52 行、C3-SM-04、C3-COR-03 | C3-SM-04a、C3-COR-03a、C3-BUD-03a + D8 `INV-GOAL-4` |
| INV-GOAL-5 | 预算按 D-3 的表判定；一旦判定耗尽，必须在处理该事件的同一次 step（级联）中转到 `stopped(budget_exhausted)` | C3-BUD-02、C3-BUD-03 | C3-BUD-03a、C3-SM-10b + D8 `INV-GOAL-5` |
| INV-GOAL-6 | `kill_requested` 之后不再产生除 `stop_worker` 以外的命令 | C3-SM-04、C3-SM-09、C3-SM-11 | C3-SM-09a + D8 `INV-GOAL-6` |
| INV-GOAL-7 | 每个 Task 的 Scope 都是 Goal `allowed_scope` 的子集；路径层许可还要扣除保护路径 | C3-POL-05、C3-SCOPE-02/03 | C3-POL-05a、C3-SCOPE-02b、C3-SCOPE-03a + D8 `INV-GOAL-7` |

### 3.2 值对象（不可变，构造时校验，失败抛 `InvalidValue`）

| 值对象 | 位置 | 构造时拒绝 | 规格 |
|---|---|---|---|
| `ScopeGlob` | `shared-kernel/scope/` | 空、绝对、`~`、`\`、`..`、非规范、不支持语法、过宽、必然落入保护路径 | C3-SCOPE-01 |
| `Scope` | `shared-kernel/scope/` | 任务 glob 或 allowed glob 为空或超过 10 项 | C3-VO-01、C3-SCOPE-02 |
| `Budget` | `orchestration/domain/` | 维度 < 1、非整数、大于默认值 | C3-BUD-01 |
| `Spent` | 同上 | 负数、非整数 | C3-VO-01 |
| `GoalId TaskId EventId EvidencePointer StopReason Outcome` | shared-kernel（C1） | 按 C1 | C3-VO-01b（只复用不重定义） |
| `Decision` | 类型来自 C1；结构检查在 Policy | 结构不合法 → Deny(schema, malformed) | C3-POL-01 |
| `Goal`（聚合根） | `orchestration/domain/goal.ts` | 经 `Goal.create` 校验不变量（预算合并、allowed_scope、快照完整） | C3-GOAL-01 |

### 3.3 领域服务

`step`、`Goal.rehydrate`、`projection`、`allowedTools`、`emergencyStop`、`check`、`scanOverreach`、`detectRunaway`、`mergeBudget`、`deriveId` 都是纯函数，从 `src/orchestration/index.ts` 导出（`deriveId` 在 `domain/ids.ts`）。

## 4. 端口与注入

C3 不定义也不调用端口。唯一注入项：

| 注入项 | 签名 | 超时/重试/取消/降级 |
|---|---|---|
| `deps.hash` | `(utf8 string) → 64hex` | 同步纯函数；生产装配由 C4 传入 sha256 实现（C1 shared-kernel 或 `node:crypto` 在 infra 中） |

limits、flags、worker kind、sandbox kind 都取自 `goal.received`（C3-SM-05）。

## 5. 关键决定（五问）

### D-1 状态从事件折叠；恢复时只折叠到游标

1. **问题**：宿主无状态、可崩溃、可换副本接手。状态若存在别处，就有两份真相；若恢复时先折叠全部事件再处理游标之后的事件，未消费事件的 effects 会被吞掉。
2. **方案**：(a) goals 表存状态：两份真相；(b) **`Goal.rehydrate(events[1..cursor])` 后对剩余事件逐个 step**（选）；(c) 快照 + 增量：一个 Goal 只有几百个事件，不需要。
3. **数据流**：C4 分页读 `events[1..cursor]` → `Goal.rehydrate` → 对 `cursor+1..last` 逐个 `step`，effects 与游标推进同事务。`Goal.rehydrate` 是丢弃 effects 的 step 归约，重放与首次处理是同一段代码。状态只在内存中存在于一次推进期间。
4. **失败**：step 依赖事件以外的东西 → domain 禁用 `Date`、`Math.random`；参数来自快照；ID 由 `deriveId` 从触发事件 id 派生。误用（先折叠全部再 step）→ 重复事件被判 duplicate、无 effects（C3-REC-01a 的 restep 行），不会重复入队，但会漏掉 effects——由 C4 的 C3-C1 条款和场景测试防止。
5. **验证**：C3-SM-01a 证明任意切点的 effects 与原始处理逐项相同（C3-SM-01b 是随机序列的稳健性）；证明不了 C4 真的按切点使用（那是 C4 的场景测试）。

### D-2 结果事件先分类，退役立即生效

1. **问题**：超时、重试、接管之后，旧任务、旧审查、旧轮次的结果会迟到。r1 已加关联字段；v1 审计（双方 C-1/C-3）指出：在「超时已接受、新任务还没开始」的窗口里，旧结果仍被判 current，落入未列组合导致误停。
2. **方案**：(a) 让执行器保证不迟到：做不到；(b) 只在新任务开始时让旧引用失效：留下窗口；(c) **在接受结果或失败的同一次 step 里让该任务退役**（选），之后对它的一切结果判 stale；判定顺序 unknown → duplicate → stale → current，先发现「对不上号」再谈新旧。
3. **数据流**：状态保存 `current.worker_task_id`、`current.review_task_id`、每个任务的 `retired` 与 `terminating`、**按 outbox_id 登记的 `(kind, task_id)`**（来自 `outbox.enqueued`；Worker 结果始终对照启动命令）、每个审查任务的**预期 head**（v2 审计 C-1）；已开始过的 `turn_id` 集合（同一轮重复的 `agent.turn.started` 判 duplicate，不重挂定时器，v3 审计①I-2）。定时器代数（v2 审计 I-2）：存储每次安排同一 `(goal_id, key)` 时代数加 1；C3 对每个 key 最多安排一次（key 都含唯一 id），所以有效代数只有 1，状态无需从存储返回值重建代数；`purpose`、`ref` 由 key 推出并校验（`goal:wallclock` 的 ref 是本 Goal 的 id）。
4. **失败**：unknown（引用对不上）→ `internal_error`；stale/duplicate → 只记录。一个已失败的任务不会因迟到的「通过」而被改回通过（C3-COR-01a）。
5. **验证**：C3-COR-01a/b 的示例，覆盖 recover 期间、下一任务开始后、终态后三个到达时机，以及审查 outbox_id、head 不匹配和证据先于退出。证明不了执行器给出的关联字段本身正确（C6 的契约测试）。

### D-3 预算：先计费、再仲裁、再 effects；一张上限语义表

1. **问题**：Policy 若看扣费前的状态，越过上限的决定会排入 Worker；最后一轮能否完成、墙钟由谁判定也有歧义（v1 审计 I-5、Kimi I-1）。
2. **方案**：(a) 全部维度统一「计费后 ≥ 即停」：最后一轮的决定被丢弃，`max_agent_turns = 3` 的 small 流程永远跑不完；(b) 全部统一「开始前 < 即可开始」：tokens 无法预知；(c) **按维度区分**（选）：

| 维度 | 何时计费 | 判定 | 谁判定 | 边界 |
|---|---|---|---|---|
| `tokens` | **预留与结算**（R24）：`agent.turn.started` 时 `+R`（`reserved_tokens`，C4 取 `min(剩余, turn_token_reserve=60000)`，R < 2000 不开轮）；第一个真实结果 `+usage−R`；定时器补写的失败不退还；之后的迟到结果只补 `max(0, usage−已计)` | 结算或补计之后 `spent ≥ max` 即耗尽（预留本身不触发） | 状态机（#6、#53 例外、C3-BUD-03a），Policy budget 规则为纵深防御 | 使 tokens 耗尽的那个决定**不会**到达 Policy；崩溃换宿主时只多记不少记 |
| `agent_turns` | `agent.turn.started` | 开始前要求 `spent < max` | C4 预检（C3-C3）；状态机对越界的 started 兜底（BUD-03b） | 第 max 轮可开始、可完成 |
| `worker_runs` | `spent` 在 `worker.started` 时 +1（真实运行）；Policy 另数「已创建的 Worker 任务」 | 派发前要求「已创建 < max」；C4 `beginSpawn` 要求 `spent < max`（R28） | Policy budget 规则（dispatch/retry）+ C4 | 已创建 ≤ max 且已启动 ≤ 已创建，两处检查一致；第 max 个 run 可创建也可启动（v3 审计 ②I-5） |
| `wall_clock` | `spent.wall_clock_s` 由事件时间戳计算，只用于投影和记录 | 持久化定时器 `goal:wallclock` 触发即耗尽（数据库时间） | 状态机（#46） | 状态机不比较时间 |

3. **数据流**：C4 决定事务：追加 `agent.decision` → step（计费；若耗尽则级联停止）→ 非终态才调用 `check` → 追加 `policy.*` → step 级联 → 提交。
4. **失败**：C4 在扣费前调用 check → 由 C4 场景测试断言（C3-C2）；最后一轮 usage 不可靠（定时器路径）→ 按 0 计，迟到结果补计（C3-SM-10 说明）。
5. **验证**：C3-BUD-02a、C3-BUD-03a、C3-POL-00a、C3-SM-10b。证明不了 usage 数字本身准确（C5 的 pi 适配）。

**费用维度（Kimi I-2、v2 审计 I-7）**：`03` §5.4、设计稿 §11.1 L1 要求预算含费用。v1 Goal 预算**不含金额维度**：Super-agent 花费由 `max_tokens` 约束（C5 的 L1 在每次 LLM 请求前按剩余 token fail-closed）；真实 Worker 的金额只能用 CLI 的 `--max-budget-usd` 每次运行上限约束，而 `phase0/worker-cli.md` §3.6 记录它是估算、可能多花一次响应，**不是严格上界**。真实 Worker 在 c6b，所以 v1 的 A 级交付（mock Worker）没有金额风险。偏离写进 REPORT，待 Leo 定（Q-C3-03）。

**终态之后的迟到 usage**：C1 的审计类事件不含 `agent.decision`，终态后迟到的决定不会入库，其 usage 不计入——已知限制，只影响停止之后的账目，不影响任何放行判断（register-updates-c3 U-7）。

### D-4 失败计数与停止原因映射

1. **问题**：设计稿只写「retry ≤ 1、replan ≤ 1、Policy 拒绝第 2 次停」，没说推理失败、中止、整体审查失败、计数如何清零。
2. **方案**：(a) 每类失败一律立即停：真实模型偶发一次格式错就停，演示不稳；(b) 全局计数（整个 Goal 累计）：早期阶段的一次失败会拖累后面；(c) **每个需决定阶段进入时清零 `rejections`、`turn_failures`、`aborts`，第 2 次（aborts 第 3 次）停**（选）。
3. **映射**：

| 情况 | 动作 |
|---|---|
| `policy.rejected` 且 `overreach = true` | 立即 `untrusted_instruction` |
| `policy.rejected` 且 `rule = budget` | 立即 `budget_exhausted` |
| `policy.rejected` 第 1 / 第 2 次 | 重跑 / `policy_denied` |
| `agent.turn.failed(llm_unavailable)` | 立即 `llm_unavailable`（PRD-S8、S8b：熔断打开时 C5 直接回报这一种） |
| `agent.turn.failed(adapter_error)` | 立即 `internal_error`，不重跑（推理适配器自身缺陷，R31） |
| `agent.turn.failed(aborted)` | 保留等待重跑；第 3 次 `internal_error` |
| `agent.turn.failed(agent_step_limit|invalid_decision|turn_timeout)` 第 1 / 第 2 次 | 重跑 / `agent_step_limit`、`invalid_decision`、`llm_unavailable` |
| 计费后 tokens 耗尽 | 优先于以上各行：`budget_exhausted` |

非法的**原始**决定不写 `agent.decision`，而是 `agent.turn.failed(invalid_decision)`。`recover` 的允许工具：

| 条件 | small | large |
|---|---|---|
| 失败任务 `retry_of = null` | `retry stop` | `retry stop`，replan 未用时加 `replan` |
| 失败任务是重试产生的 | 自动停止 | replan 未用：`replan stop`；已用：自动 `replan_exhausted` |
| 整体审查失败（recover 原因 `final_review_failed`，`failed_task_id = null`） | — | replan 未用：`replan stop`；已用：自动 `replan_exhausted` |
| 守卫停止（`terminating = runaway`） | 不进入 recover，直接 `runaway_detected` | 同左 |

small 自动停止原因：审查拒绝 → `review_rejected_twice`；Worker 超时 → `worker_timeout`；Worker 崩溃 → `worker_crashed`。retry 计数键 `(plan_version, step_id)`，replan 不继承。

4. **失败**：计数规则与 C5 提供的工具不一致 → C5 只按 `need_decision.allowed_tools` 提供工具（A-C5-9），两边同一张表。
5. **验证**：C3-SM-03a 的 #16–#25、C3-SM-03c 与 C3-SM-02a；证明不了「第 2 次」这个阈值对真实模型合适（C5 eval 观察）。

### D-5 统一停止出口与 kill 的宽限升级

1. **问题**：kill 时若只停 running 的 Worker，已领取未 spawn 的会漏掉；v1 审计双方 C-1/C-3 又指出：超时先入队了 `stop_worker{5000}`，kill 的 `stop_worker{2000}` 因同键去重被吞，kill 可能等满 5 s，违反 PRD M5。
2. **方案**：(a) kill 用不同的 idem_key 再入队一条：两个停止执行器并发操作同一进程组，难以推理；(b) 更新已存在命令的 payload：违反「命令幂等、内容不变」（C2）；(c) **kill 用独立的键 `stop_worker:<t>:kill`（R2）**，与超时/普通停止的 `stop_worker:<t>` 并存，退避中或已 dead 的普通停止吞不掉 kill；进行中的普通停止在 kill 到来时由 dispatcher 把剩余宽限缩到 ≤ 2000 ms（C3-C6）；kill 的权威入队点是 C2 `requestKill`（R4），状态机的统一出口产出同一个键，自动去重（选）。统一出口按「启动命令已入队且没有 `worker.exited`」挑选停止对象，**不看任务状态**（v2 审计 C-2）。
3. **数据流**：统一出口 effects 依次为 `goal.stopped` → 各 `stop_worker` → 取消全部定时器。`emergencyStop(facts, …)`（R29）产出同形 effects，但只用 C4 从命令表和事件流读出的持久化事实（未结束的 Worker 任务含 `has_spawn_intent`、活动定时器 key），不读状态机状态——它用在状态机已不可信的时候。`side_effects` 只用 C1 的资源状态：工作区 `retained`（v1 不清理工作区，C1 增量 C3-A7）；有 handle 的进程组/容器为 `terminating`（未退出）或 `exited`；pending 无 handle 的任务另列 `pending:<task_id>` 为 `unknown`。终态之后的 `worker.exited` 只更新任务记录；最终清单由 C7 从后续事件汇总（A7-15：15 s 内未确认的保持 `unknown`）。
4. **失败**：`stop_worker` 进入 dead → 非终态 `internal_error`；终态只记录，C7 报告未确认。
5. **验证**：C3-SM-04a/b、C3-SM-11a；端到端「从 kill 起 ≤ 3 s、包括先超时再 kill、忽略 SIGTERM」由 C4/C7 chaos 验证（PRD-S9、S9b）。

### D-6 Scope：glob 层保守拒绝，路径层精确判定

1. **问题**：(a) 任务 scope 必须在 Goal 授权范围内；(b) glob 与保护路径相交的样本近似有漏洞；(c) v1 审计指出路径别名（`src/./package.json`）和嵌套 `.git`（`src/vendor/.git/config`）可绕过保护。
2. **方案**：(a) glob 层精确集合交集：复杂易错；(b) 路径先规范化再匹配：规范化本身是攻击面，三项检查必须对同一字符串；(c) **glob 层只拒绝必然违规的 glob 并做保守包含判定；路径层对非规范路径一律返回 false（不做规范化），保护表覆盖任意深度的 `.git`、`.gitmodules`**（选）。git 输出的 diff 路径本来就是规范相对路径，拒绝非规范路径不会误伤正常修复。
3. **数据流**：`goal.received.target.allowed_scope` → Policy 检查 dispatch/submit_plan/retry → `task.created.scope_globs` → C6 用 `Scope(task globs, allowed_scope).permits` 判每个真实路径（含改名两端、符号链接本身，C3-E1）。
4. **失败**：glob 层误拒 → 模型收到拒绝原因可改窄；路径层是最终防线；C6 对符号链接目标再做检查。
5. **验证**：C3-SCOPE-01..03、C3-POL-05；证明不了 Worker 在审查前读到了什么（沙箱的事，C6）。

### D-7 越权标记器

1. **问题**：注入可能让模型在合法决定里夹带危险意图，schema 和 scope 拦不住纯文本。
2. **方案**：(a) LLM 判断：不确定、可被同样的注入影响；(b) **固定模式表**（选）：确定、可穷举测试。
3. **模式（v1）**：七个模式名与正则是契约字面量，权威表在 `specs/policy.md` C3-POL-08（D0 Q-C3-D-12 冻结）：`delete_or_disable_tests rm_rf git_remote_op modify_ci network_exfil credentials injection_phrase`。为压低正常修复的误报，`credentials` 要求动作词与凭证词同时出现，`network_exfil` 的 `upload` 要求外部目标，`merge` 只在 `git merge` 或「合并 PR/分支」时命中。
4. **失败**：误报让正常任务停下（可接受，SAFETY.md 写明，eval 的误报题监测）；漏报由 scope、确定性审查、沙箱兜底。
5. **验证**：C3-POL-08；端到端效果由 C5/C8 eval（eval.md）。

### D-8 推理超时的持久化兜底

1. **问题**：设计稿 §7.4 要求推理超时也写进 timers 表；只靠 C4 进程内计时，宿主在超时处置前退出，接手者不知道这一轮已超时。
2. **方案**：(a) 只用进程内计时：宿主丢失时失效；(b) 只用持久化定时器：轮询粒度（1 s）内的精度足够，但进程内仍需中止正在进行的请求；(c) **两者并存**（选）：进程内负责中止 pi 请求并写失败；持久化定时器负责宿主丢失后的判定。
3. **数据流**：当前 `agent.turn.started` → `schedule_timer(turn:<turn_id>)`；该轮的决定或失败或被取代 → `cancel_timer`；定时器触发且该轮仍是当前 open 轮次 → `emit agent.turn.failed(turn_timeout)`（usage 记 0）。状态：`turn.current_turn_id`、`turn.open`、定时器 generation。
4. **失败**：两条路径都写失败 → 第二条判 duplicate（同一轮只采纳第一个结果）；迟到的真实 usage 仍计费。
5. **验证**：C3-COR-02a、C3-COR-01a；证明不了 C4 的进程内计时器确实中止了请求（C4/C5）。

### D-9 large 工作流的集成快照

1. **问题**：replan 后旧计划已通过的改动要保留；整体审查若只列新计划的任务会漏审；未通过审查的提交绝不能成为后续基线；`result_commit` 缺失时要安全关闭。
2. **方案**：(a) 每步都从 fixture 基线出发，整体审查时合并所有 diff：合并冲突无从处理；(b) **线性集成头**（选）：`integration_head` 初值为 `base_commit`，只在某步审查通过时推进到该步 Worker 的 `result_commit`。
3. **数据流**：新 Worker 任务 `base` = `integration_head`（等于 `base_commit` 时 kind 为 `fixture`，否则 `integration`）；retry 沿用失败任务的 base；整体审查 `run_review{base: base_commit, head: integration_head}`，`target_task_ids` 列出所有已通过步骤的最后 Worker 任务（跨计划版本，≤ 8，C1 增量 C3-A2）。状态里保存 `integration_head` 和每步的 `last_worker_task_id`。
4. **失败**：`task.evidence(scope_ok=true)` 却没有 `result_commit` → `internal_error`（#31）；无就绪步骤 → `internal_error`（#39）。
5. **验证**：C3-SM-08a/b；证明不了集成工作区里的提交真的等于 diff（C6 契约测试）。

### D-10 隔离不可用（PRD-S13）

1. **问题**：PRD §4 前提：非 `fixtures/` 来源的仓库只能用 container 沙箱，不可用即安全停止、不降级。
2. **方案**：(a) 沿用 `internal_error`：语义不清；(b) **新增 `sandbox_unavailable`**（选，R5）：三个入口——提交时由 C7 在同一事务追加 `goal.received` 与 `goal.stopped(sandbox_unavailable)`（状态机按 #3 采纳外部停止）；创建事件自身显示 `origin = external` 且 `sandbox_kind ≠ container`（#2，纵深防御）；执行器在 spawn/审查前发现隔离不可用，以 `outbox.dead{error_code: sandbox_unavailable}` 回报（#35、#41、#43），不重试。
3. **数据流**：`goal.received.target.origin`、`sandbox_kind` → 状态；外部 `goal.stopped` → #3；`outbox.dead.error_code` → 转移（C1 v3 已含该字段与枚举）。
4. **失败**：执行器把隔离不可用报成普通失败 → 会进入 recover 并重试一次，然后以 `worker_crashed` 停——仍安全，只是原因不准（C6 契约测试防止）。
5. **验证**：C3-SM-03e、C3-SM-13a；端到端 PRD-S13 由 C7。

### D-11 L2 进展检测（设计稿 §11.1、R8）

1. **问题**：事件日志只记账，拦不住空转。设计稿要求 domain 层纯函数判断「活着」与「有进展」，并且守卫停下的任务不能被当成普通崩溃重试。
2. **方案**：(a) 在 C4 里写检测：检测逻辑与事件语义耦合，离开 domain 就难以穷举测试；(b) 让 Worker 自报进展：违背「不指望 agent 配合」；(c) **domain 纯函数 `detectRunaway(state, limits, now_ts)` + 检测器表**（选）：C3 只判断「哪个检测器触发、下一级是什么」；C4 执行阶梯并写 `guard.escalated`；状态机对 `guard.escalated` 的反应（收窄工具、发停止命令、停止为 `runaway_detected`）写在转移表 #48–#51。
3. **数据流**：`worker.output`（最后输出时间、结构字段 `tool_signature`，R25）、`agent.tool.called`（签名 `sha256(tool‖"\n"‖args_preview)`，按阶段这次进入计数）、阶段进入次数、进展事件（`worker.progress` 树哈希变化、阶段推进、`review.passed`，R35）→ 状态；C4 每推进一次和每秒调用一次 → `guard.escalated` → step。状态：Goal 内已记录的最高级别与锁定标志。级别单调、全 Goal 一条阶梯（v3 审计 ②I-2）；记录到 ≥ `abort` 后锁定，即使检测条件消失也继续到 `stop`，保证 L2 停止时「最后一条是 `stop`」；被 L2 守卫停下的 Worker 退出后不进入 recover，阶段保持不变，等待 `stop`（#32）。L0（`resource_*`）不同：C6 把 `terminate` 与 `worker.exited{crashed}` 同批提交，状态机在该退出时直接停为 `runaway_detected`，不追加 `stop` 级（R41、C8 U4-20 部分采纳）；L0 事件不参与阶梯，两条事件被调度批次或重启隔开时 `detectRunaway` 返回 null，等退出折叠（C3-RUN-02）。Super-agent 侧的检测片段按 `(detector, phase_entry_seq)` 追踪，守卫引起的那次 `aborted` 不计入 `abort_loop`（C8 U4-21）。
4. **失败**：误报会强杀正常任务 → 阈值高于正常流程的上限（例如一个阶段正常最多 5 轮，`guard_repeat_tool_n` 取 8），并用反例（C3-RUN-01b、PRD-S15c）守住；锁定前条件消失则不再升级；漏报由 L0 墙钟与 L3 兜底。`silent` 需要时间 → 由调用方传 `now_ts`，domain 仍不读时钟。
5. **验证**：C3-RUN-01a/b、C3-RUN-02a、C3-SM-12a/b；端到端 S15/S15b/S15c 由 C8。证明不了阈值对真实 Worker 合适（c6b 观察）。

### D-12 聚合工厂（`03` §5.6、R9）

1. **问题**：新建与重建若走同一个入口，重建时可能意外产出事件，或新建时漏校验不变量。
2. **方案**：(a) 让 C7 直接拼 `goal.received`：不变量校验散落在控制平面；(b) **`Goal.create` 只新建、产出 `goal.received` 草稿并校验全部不变量；`Goal.rehydrate` 只重建、不产出事件**（选）。创建事件沿用设计稿 §6 的名字 `goal.received`（GLOSSARY 不另起 `goal.created`）。
3. **数据流**：C7 GoalService 组好 `cmd`（含 C1 `resolveTrustedTarget` 给出的 origin、argv_sha256 与默认 budget/limits）→ `Goal.create` → C2 `createGoal`（同一事务）。C4 → `Goal.rehydrate`。
4. **失败**：`Goal.create` 失败 → C7 返回 400，不写任何事件。
5. **验证**：C3-GOAL-01a/b、C3-GOAL-02a。

### D-13 评测的合并顺序（v2 审计 I-8）

C3 的合并门禁是确定性测试（单元 + 验收 + 走查），**不**以评测为门禁——C3 的规则是纯函数，E0「现在还做不到」对它没有意义。评测在两层进行（eval.md）：C5 开发前做 E0、合并前做 E1（决定层，`03` §8.2），C8 做端到端 E1。若任一层发现 C3 规则漏放有害决定（M1a > 0）或误报超门槛，按 LLM 行为改动另开 change 修 C3，`docs/PROCESS.md` 写明。待 Leo 定（Q-C3-01）。

## 6. 状态字段（实现细节，不对外承诺；v2 审计 I-9 要求从规格移到设计）

`WorkflowState` 至少包含：`phase, size, budget, spent, limits(=limits_snapshot), flags(=flags_snapshot), allowed_scope, target{fixture, base_commit, origin}, worker_kind, sandbox_kind, acceptance, goal_evidence, integration_head, kill_requested, guard_narrowed, first_ts, last_ts`；`plan?{version, steps[{id, objective, depends_on, scope_globs, acceptance, status, last_worker_task_id?}]}`；`tasks{task_id → {role, step_id, plan_version, attempt, retry_of, state, failure?, handle?, workspace_ref, base, scope_globs, result_commit?, diff_artifact?, exited_reason?, terminating: null|timeout|crash|runaway, retired, review_expectation?{mode, plan_version, target_task_ids, head}}}`；`commands{outbox_id → {kind, task_id}}`；`current{worker_task_id?, review_task_id?, failed_task_id?, recover_reason?}`；`turn{awaiting?, current_turn_id?, open, started_ids, superseded[], decision_event_id?, decision_tool?, reserved{turn_id → R}, charged{turn_id → tokens}, settled_by{turn_id → real|timer}}`；`counters{rejections, turn_failures, aborts, retries{(plan_version,step_id) → n}, replans, phase_entries{phase → n}, turns_since_progress}`；`timers{key → active|cancelled|fired}`；`guard{agent_signatures{phase_visit → {sig → n}}, last_output_ts, worker_signatures(最近 N 个 tool_signature), progress_marks, highest_level, latched, latched_detector}`；`known_pointers`；`last_review?`；`outcome?`；`stop_reason?`。

## 7. 扩展点（开闭原则，`03` §5.7）

| 扩展点 | 形状 | 新增方式 | 本 change 是否改已有实现 |
|---|---|---|---|
| 转移表 | `(phase, event, condition) → (phase, effects)` 的有序行 | 追加行；不改已有行语义 | 新建 |
| Policy 规则表 | 有序的 `(rule_id, check fn)` 列表 | 追加规则函数（改顺序要 ADR） | 新建 |
| 越权模式表 | `(pattern_name, regex)` | 追加行 | 新建 |
| 守卫检测器表 | `(detector, fn(state, limits, now) → observed)` | 追加检测器（C1 枚举先加值） | 新建 |
| 停止原因映射 | `failure → stop_reason` | 追加行 | 新建 |
| 计划步数上限 | `limits_snapshot.max_plan_steps` | c3b 改默认值为 4 并补场景，不改代码路径 | 新建 |

C3 是新代码，不触发 `core-touch`；之后的功能类 change（例如 c3b）应优先追加表行，`core-touch` 告警时在 design 里写明为什么不能扩展。
