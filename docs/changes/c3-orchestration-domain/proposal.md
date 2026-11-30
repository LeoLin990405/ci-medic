PRD: docs/prd/ci-medic.md

# C3 orchestration-domain — 提案

**风险等级：高**（`03` §8.1 第 3 条 Policy；第 4 条事件格式——本 change 决定状态机产出哪些事件；第 5 条对外接口——`src/orchestration/index.ts` 导出的 `Goal.create/Goal.rehydrate/step/projection/check/detectRunaway/emergencyStop` 是 C4、C5、C6、C7 的依赖）。规格审计后须经 Leo 批准才能开工。

## 为什么做

设计稿 §4.3 的核心不变量是：**不可信或半可信的内容，不经过 Policy 就不能变成副作用**。这条不变量落在 Orchestration 上下文 domain 层的两个纯函数上：

- `step(state, event)`：决定「下一步做什么」——要一个决定、排一个命令、还是停下；
- `check(state, decision)`：决定「模型提出的这个决定能不能生效」。

它们是全系统最该被穷举测试的部分：没有 IO、输入有限、结果必须确定。有洞，提示注入、无限重试、越界改文件就从这里漏过去；不确定，崩溃恢复时重放事件会得到不同结果；对迟到的结果分不清新旧，超时后的旧结果就能推进新任务（r1 审计 C-3）。

## 做什么

`src/orchestration/domain/`（纯函数，C1-ARCH-01）与 `src/shared-kernel/scope/`（ScopeGlob 值对象和匹配器，Execution、Review 也要用，见 design.md D-6）：

- **Goal 聚合与聚合工厂**：`Goal.create`（校验不变量、产出创建事件 `goal.received` 草稿）、`Goal.rehydrate`（从事件重建，不产出事件）、`step`、`projection`、`emergencyStop`；设计稿 §4.4 的 7 条不变量（INV-GOAL-1..7）。
- **结果事件的关联分类**：每个结果事件先判定为 current / stale / duplicate / unknown，只有 current 能推动状态（C3-COR）。
- **转移表**：10 个阶段 × 驱动事件，55 行（C3-SM-03）；统一停止出口与以持久化事实为入参的 `emergencyStop`（C3-SM-04，R29）；kill 独立停止键（C3-SM-11）；完整的草稿与命令载荷（C3-SM-10）；守卫事件的反应（C3-SM-12）。
- **L2 进展检测**：`detectRunaway` 纯函数与四个检测器（C3-RUN，设计稿 §11.1）；守卫停下的任务以 `runaway_detected` 结束、不重试。
- **large 工作流上限 2 步**（受 `workflow.large` 控制）；3～4 步计划移到后续 change `c3b-large-plan-4-steps`（amendments-register R15）。
- **Policy**：先行的结构检查 + 7 条规则（`state_tool schema count_limit scope evidence budget overreach_flag`），越权标记独立计算（C3-POL）。
- **Budget / Spent**：计费、上限语义、先计费再仲裁的顺序（C3-BUD）。
- **值对象**：`ScopeGlob`、`Scope`（有效范围 = 任务 glob ∩ Goal 授权范围 − 保护路径）、`Budget`、`Spent`、`StopReason`（复用 C1）、`Decision`（复用 C1 类型，构造时校验）。
- **确定性 ID 派生** `deriveId`（C3 交付纯函数，哈希函数注入）。

## 明确不做

- 调用模型、跑 Worker、读写存储、执行命令（C4/C5/C6）。
- JSON Schema 校验本身（C1 `validate.ts`）；Policy 接收「最终值是否通过 schema」的结果。
- 「任务明确允许修改测试」的机制：v1 **不提供**，Review 的 `tests_untouched` 检查总是生效（设计稿 §5.6 写「除非任务明确写了要改测试」，v1 收紧为「不允许」）。
- LLM 审查（`review.llm`，C 级）。
- 3～4 步的 large 计划（c3b）。
- 守卫升级阶梯的执行、L1 预算闸口、L3 系统环（C4、C5）；L0 硬限制（C6）。

## 依赖

- C1（契约、shared-kernel 值对象、写入管线、开关快照）。与 C2 并行。
- 本轮对外增量写在 `phase0/review/register-updates-c3.md`（第 3 轮起不再追加 `amendments-c3.md`），由 Planner 合进 `amendments-register.md`。

## 备选方案（整体）

- 用现成状态机库（XState）：引入第三方依赖进 domain，违反 C1-ARCH-01「domain 零依赖」；而且我们的状态由事件折叠，库的「当前状态对象」反而成了第二份真相。
- 把 Policy 写成规则引擎（OPA/Rego）：多一种语言和一个运行时，72 小时不划算；规则只有 7 条，纯函数足够，且每条都能单测。

## 影响哪些契约

- 实现 C1-CON-02 的 `goal_state` 含义、C1-CON-05 关联字段的使用、C1-CON-06 决定的语义检查。
- C1 增量（C3-A1..A10，C1 v3 已落实）：`run_review` 增加 `head`、上限放宽到 8；`limits_snapshot` 字段；`ScopeGlob` 放 `shared-kernel/scope/`；命令幂等键改为 `<kind>:<task_id>`；`side_effects.final_state` 增加 `retained`；StopReason 增加 `sandbox_unavailable`、`outbox.dead` 增加 `reason_code`、`goal.received.target` 增加 `origin`；各上下文 `index.ts` 的公开函数先以 `NotImplemented` 桩存在（干净的基线红）。
- 对设计稿的细化或偏离（写进 REPORT「与设计稿不一致」）：
  1. 设计稿 §5.7 的 WORK/REVIEW/FINISH 展开为 10 个阶段，每个需要决定的阶段对应一轮推理。
  2. 一轮推理失败（步数超限、没给出合法决定、超时）在同一阶段允许重跑 1 次，第 2 次失败才停止。
  3. 被 Policy 拒绝且带越权标记的决定**立即**停止为 `untrusted_instruction`，不等第二次拒绝。
  4. `dispatch`、`submit_plan`、`retry` 的文本会转给 Worker，所以这三种决定带越权标记时直接拒绝（标记只让 Policy 更严，从不用来放行）。
  5. 保护路径表比设计稿 §9.2 第 4 条多了依赖清单（`package.json`）、`.env*`、`node_modules/`、`.agentware.toml`。
  6. 请求的预算只能比默认值小。
  7. large 工作流的每个 Step 也允许 1 次 retry（设计稿只写了 replan ≤ 1）。理由：Worker 偶发超时不值得推翻整个计划。
  8. 推理超时同时由进程内计时（C4）和持久化定时器 `turn:<turn_id>`（本 change）兜底，后者在宿主崩溃后生效（r1 I-4）。
  9. v1 不产生 `diagnosed_only`：Policy 拒绝 `finish(diagnosed_only)`（PRD v2 §4 前提，amendments A7）。
  10. 新增 StopReason `sandbox_unavailable`（PRD-S13，amendments A8）。
  11. Goal 预算不含金额维度（`03` §5.4、设计稿 §11.1 L1 要求含费用）：Super-agent 由 tokens 约束；真实 Worker（c6b）的 `--max-budget-usd` 只是估算上限，不严格（design D-3，待 Leo 定 Q-C3-03）。
  12. Worker 墙钟定时器在 `worker.started` 时才安排，而非入队时（amendments-c4 C4-A3：排队时间由 Goal 墙钟兜底）。
  13. 未经 kill 的 `worker.exited(killed|cancelled)` 按崩溃处理（安全关闭），取代 amendments A6「只记录」的写法。
  14. `detectRunaway` 多一个参数 `now_ts`（R8 写的是两个参数），因为 `silent` 检测需要当前时间而 domain 不能读时钟。
  15. 由状态机之外写入的 `goal.stopped`（C7 提交时的隔离预检，R5①）被当作驱动事件采纳（转移表第 3 行）。
  16. `max_plan_steps` 默认值由 4 改为 2（R15），且 v1 无论快照如何都以 2 为上限；设计稿 §5.3 的「≤ 4 步」由 c3b 交付。
  17. token 计费改为预留与结算（R24）；`worker_runs` 改为在 `worker.started` 计数，Policy 另数已创建的 Worker 任务（与 C4 `beginSpawn` 的 R28 检查一致）。
  18. 守卫阶梯全 Goal 单调、记录到 `abort` 后锁定直至 `stop`；被 L2 守卫停下的 Worker 退出后不进入 recover、等 `stop`；L0 的 `terminate` 与退出同批，退出即 `runaway_detected`、不追加 `stop`（PRD M10 v5、R41）。
  19. `start_worker` 死信（`claims_exhausted`、`executor_failed`）一律先停、等 `worker.exited`，不直接 recover——领域层看不到 `spawn_intent_at`（v3 审计 C-1）。
