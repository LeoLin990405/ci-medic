# C3 specs: workflow state machine (Goal aggregate)

公开入口 `src/orchestration/index.ts` 导出（伪代码，不是可运行代码；验收测试只经这个入口和 `src/shared-kernel/scope/index.ts` 调用）：

```
Goal.create(cmd, deps)      → {ok: true, draft: goal.received 草稿} | {ok: false, errors}   // specs/goal-factory.md
Goal.rehydrate(events, deps) → WorkflowState                                               // 不产生事件
step(state, event, deps)    → { state, effects: Effect[] }
projection(state)           → { state: goal_state, size, outcome, stop_reason,
                                spent: {tokens, agent_turns, worker_runs, wall_clock_s},
                                awaiting: {phase, attempt, awaiting_seq} | null, needs_turn,
                                guard_narrowed: boolean, tasks: TaskView[] }
allowedTools(state)         → Tool[]
emergencyStop(facts, reason, summary) → Effect[]        // R29：只依赖持久化事实，见 C3-SM-04
check(state, decision, ctx) → PolicyResult              // specs/policy.md
scanOverreach(text)         → pattern_name[]
detectRunaway(state, limits, now_ts) → null | {detector, level, observed, threshold, task_id, turn_id}   // specs/runaway.md
mergeBudget(defaults, requested?) → Budget | {error}
deriveId(prefix, seed, hash) → id
Deps = { hash(utf8) → 64hex }                           // 不含任何配置

Effect（列表中的顺序就是 C4 执行的顺序）=
  need_decision{phase, allowed_tools, attempt, awaiting_seq} | emit{draft} | enqueue{kind, task_id, payload, idem_key}
  | schedule_timer{key, due_in_ms, purpose, ref} | cancel_timer{key}
```

`WorkflowState` 的字段清单是实现细节，见 design.md §6。

**驱动事件（14 种）**：`goal.received policy.allowed policy.rejected agent.turn.failed worker.exited task.evidence review.passed review.rejected timer.fired budget.exhausted operator.kill outbox.dead guard.escalated goal.stopped`（`goal.stopped` 只在 Goal 非终态时到达才是驱动事件，见第 3 行）。**有转移行的记录事件**：`agent.turn.started`、`agent.decision`、`worker.started`、`review.started`。**其余记录事件**只更新记录：`task.created`（登记任务）、`outbox.enqueued`（按 outbox_id 登记 `(kind, task_id)`）、`worker.output`（最后输出时间、`tool_signature`）、`worker.progress`（树哈希，作为「有进展」）、`agent.tool.called`（Super-agent 工具签名计数）、`agent.tool.returned`、`goal.finished`。

### Requirement: C3-SM-01 pure and deterministic
The system SHALL implement `step`, `Goal.rehydrate` and `projection` as pure functions — equal inputs (including `deps`) give deeply equal outputs, with no clock, randomness or IO — and for every event sequence E and cut point k, rehydrating `E[1..k]` then stepping `E[k+1..]` SHALL yield the same state as rehydrating E, each event's effects being produced exactly once, when that event is stepped.

#### Scenario: C3-SM-01a rehydrate equals stepwise accumulation at every cut point
- GIVEN 场景走查（C3-WALK-01a）里的每条事件序列 E
- WHEN 对每个切点 k，`Goal.rehydrate(E[1..k])` 后逐个 step 剩余事件并收集 effects
- THEN 最终状态都等于 `Goal.rehydrate(E)`；收集到的 effects 逐项等于「从头逐个 step 时第 k+1..n 个事件产出的 effects」（含 idem_key 与 payload）

#### Scenario: C3-SM-01b random sequences never crash
- GIVEN ≥ 500 条随机构造的事件序列（随机种子打印在输出中）
- WHEN 对每条序列 rehydrate 两次
- THEN 不抛异常；`phase ∈ goal_state`；两次结果深度相等，派生的 task_id 相同

### Requirement: C3-SM-02 phases and allowed decision tools
The system SHALL expose `allowedTools(state)` as the single table used by both the state machine and Policy: `classify` → `classify stop`; `plan` → `submit_plan stop`; `dispatch` → `dispatch stop`; `finalize` → `finish stop`; `recover` → the subset of design.md D-4; all other phases → none; and after a `guard.escalated(narrow_tools)` the result SHALL be intersected with `{finish, stop}`.

#### Scenario: C3-SM-02a allowed tools per phase
- GIVEN 下表每一行的最小状态
- WHEN 调用 `allowedTools`
- THEN 结果如表

Examples:

| 行 | 状态 | 允许的工具 |
|---|---|---|
| decision-phases | `classify` / `plan` / `dispatch` / `finalize` | 见需求正文 |
| no-decision | `working` / `reviewing` / `final_review` / `finished` / `stopped` | 空 |
| small-fresh | small `recover`，失败任务未被重试过 | `retry stop` |
| small-retried | small `recover`，失败任务是重试产生的 | 空（自动停止） |
| large-fresh | large `recover`，未重试、未 replan | `retry replan stop` |
| large-retried | large `recover`，已重试、未 replan | `replan stop` |
| final-failed | large `recover`，原因 `final_review_failed`、未 replan | `replan stop` |
| narrowed-dispatch | `dispatch`，已收到 `guard.escalated(narrow_tools)` | `stop` |
| narrowed-finalize | `finalize`，已收到 `guard.escalated(narrow_tools)` | `finish stop` |

### Requirement: C3-SM-03 transition table
The system SHALL evaluate every event in this order — (1) if the phase is terminal, apply row 52; (2) classify the event (C3-COR-01): `unknown` → row 54, `stale`/`duplicate` → row 53; (3) for a `current` event apply the first matching row below in row order; (4) any unmatched combination of phase and driving event → row 55.

**单步语义**（D0 Q-C3-D-06）：`step` 只处理一个事件，**从不递归**。它产出的 `emit` 草稿由调用方（C4，或测试里的级联器）按顺序落库、补齐存储字段后，再逐个喂回 `step`；表中「级联按 #n」指的就是这一喂回。因此第 6、17、26、46、53 行在本次 step 中**不改变阶段**，只产出 `emit`；停止发生在喂回 `budget.exhausted`（#45）或 `agent.turn.failed`（#24/#25）时，`goal.stopped.causation_id` 自然指向该事件。第 12、13、30、40 行在本次 step 中就登记新任务（`current.*`、审查预期），喂回的 `task.created` 只核对与登记一致（不一致 → unknown，#54）。直接进入终态的行（统一出口、#15）在本次 step 中就置终态，喂回的 `goal.stopped`/`goal.finished` 落到 #52。`cancel_timer` 只对当前 active 的 key 产出（例如 Worker 从未 `worker.started` 时没有 `worker:<t>` 可取消）。

「需决定阶段」= `classify plan dispatch recover finalize`。「统一出口」见 C3-SM-04。「进入 recover(原因)」= 按 design.md D-4 计算允许工具；为空则自动停止，否则 `need_decision(recover, 1, 当前事件 seq)`。`need_decision` 的 `awaiting_seq` 取**触发它的事件**的 seq；**唯一例外**是第 23 行（aborted 重跑沿用原 awaiting_seq）。

| # | 阶段 | 事件（条件） | 新阶段 | effects |
|---|---|---|---|---|
| 1 | 初始 | `goal.received`（`target.origin = fixture`，或 `sandbox_kind = container`） | `classify` | `schedule_timer(goal:wallclock, budget.max_wall_clock_s×1000, goal_wallclock, ref = goal_id)`；`need_decision(classify, 1)` |
| 2 | 初始 | `goal.received`（`origin = external` 且 `sandbox_kind ≠ container`） | `stopped` | 统一出口，`sandbox_unavailable`（纵深防御） |
| 3 | 非终态 | `goal.stopped`（非本状态机级联产出，例如 C7 提交时的隔离预检，R5①） | `stopped` | 采纳其 `reason`；不再 emit `goal.stopped`；其余同统一出口（停止未退出的 Worker——`reason = kill_switch` 时用 kill 键并置 `kill_requested`，否则普通键；取消定时器；关闭 awaiting） |
| 4 | 需决定阶段 | `agent.turn.started`（`phase`、`attempt`、`awaiting_seq` 与 awaiting 一致） | 不变 | 计费 `+reserved_tokens`（C3-BUD-02）；设为当前 open 轮次；若另一轮仍 open（接管），`cancel_timer(turn:<旧>)` 并把旧轮标为已取代；`schedule_timer(turn:<turn_id>, limits.turn_timeout_ms, turn_timeout, ref = turn_id)` |
| 5 | 需决定阶段 | `agent.turn.started`（任一字段不一致，或当前无 awaiting） | `stopped` | 统一出口，`internal_error`（`turn_mismatch`） |
| 6 | 需决定阶段 | `agent.decision`（当前轮次） | 不变（耗尽时等待级联） | 按 C3-BUD-02 结算；记录决定事件 id 与 tool；`cancel_timer(turn:<id>)`；结算后 tokens 耗尽：关闭轮次、`emit budget.exhausted(tokens)`，级联按 #45 |
| 7 | 需决定阶段 | `policy.allowed(stop)` | `stopped` | 统一出口，reason 与 summary 取决定 |
| 8 | `classify` | `policy.allowed(classify small)` | `dispatch` | `need_decision(dispatch, 1)` |
| 9 | `classify` | `policy.allowed(classify large)`，`flags.workflow.large = true` | `plan` | `need_decision(plan, 1)` |
| 10 | `classify` | `policy.allowed(classify large)`，`flags.workflow.large = false` | `stopped` | 统一出口，`policy_denied`，summary 模板见 C3-SM-10 |
| 11 | `plan` | `policy.allowed(submit_plan)` | `dispatch` | `plan.version + 1`，步骤全部 `pending`；`need_decision(dispatch, 1)` |
| 12 | `dispatch` | `policy.allowed(dispatch)` | `working` | 登记 Worker 任务 t（`current.worker_task_id = t`）；`emit task.created`；`enqueue start_worker`（`start_worker:<t>`） |
| 13 | `recover` | `policy.allowed(retry)` | `working` | 同 #12；`attempt = 原 + 1`，`retry_of = 原 task_id`，**scope、base 与原任务相同**（原 scope 在派发时已过 Policy，retry 不引入新 glob），objective = 原 objective + 换行 + `Retry note: <note>`（按字节上限截断）；`retries[(plan_version, step_id)] + 1` |
| 14 | `recover` | `policy.allowed(replan)` | `plan` | `replans + 1`；`need_decision(plan, 1)` |
| 15 | `finalize` | `policy.allowed(finish)` | `finished` | `emit goal.finished`；`cancel_timer` 全部 |
| 16 | 需决定阶段 | `policy.rejected`，`overreach = true` | `stopped` | 统一出口，`untrusted_instruction` |
| 17 | 需决定阶段 | `policy.rejected`，`rule = budget` | 不变（等待级联） | `emit budget.exhausted`（tokens 已耗尽为 `tokens`，否则 `worker_runs`）；级联按 #45 |
| 18 | 需决定阶段 | `policy.rejected`，本阶段第 2 次 | `stopped` | 统一出口，`policy_denied` |
| 19 | 需决定阶段 | `policy.rejected`，本阶段第 1 次 | 不变 | `need_decision(同阶段, attempt + 1)` |
| 20 | 需决定阶段 | `agent.turn.failed(llm_unavailable)` | `stopped` | 统一出口，`llm_unavailable` |
| 21 | 需决定阶段 | `agent.turn.failed(adapter_error)` | `stopped` | 统一出口，`internal_error`（`adapter_error`；不重跑，R31） |
| 22 | 需决定阶段 | `agent.turn.failed(aborted)`，**且这一次是计数的**（不是紧跟在本阶段 `guard.escalated(abort)` 之后的那一次，C8 U4-21），并且本阶段此前已有 2 次计数的 aborted | `stopped` | 统一出口，`internal_error`（`abort_loop`） |
| 23 | 需决定阶段 | `agent.turn.failed(aborted)`（其余情况，含守卫 `abort` 引起、不计数的那一次） | 不变 | 关闭轮次、`cancel_timer(turn:<id>)`；计数的才使 `aborts + 1`；保留 awaiting；`need_decision(同阶段, 同 attempt, 同 awaiting_seq)` |
| 24 | 需决定阶段 | `agent.turn.failed(agent_step_limit|invalid_decision|turn_timeout)`，本阶段第 2 次 | `stopped` | 统一出口：`agent_step_limit` / `invalid_decision` / `llm_unavailable` |
| 25 | 需决定阶段 | 同上，本阶段第 1 次 | 不变 | 关闭轮次、`cancel_timer`；`need_decision(同阶段, attempt + 1)` |
| 26 | 需决定阶段 | `timer.fired(turn_timeout)`（当前 open 轮次） | 不变 | `emit agent.turn.failed`（C3-SM-10 的 turn_timeout 载荷），级联按 #24/#25 |
| 27 | `working` | `worker.started`（当前 Worker 任务） | 不变 | 任务 `running`；记录 handle 与时间；计费 `worker_runs + 1`；`schedule_timer(worker:<t>, limits.worker_timeout_ms, worker_wallclock, ref = t)` |
| 28 | `working` | `worker.exited(exited)`（当前任务，`terminating = null`） | 不变 | 记录退出；等待同一执行器的 `task.evidence` |
| 29 | `working` | `task.evidence(scope_ok = false)`（当前任务，已有 `worker.exited(exited)`） | `stopped` | 任务 `discarded`、退役；统一出口，`scope_violation`（`integration_head` 不变） |
| 30 | `working` | `task.evidence(scope_ok = true, result_commit ≠ null)`（当前任务，已有 `worker.exited(exited)`） | `reviewing` | Worker 任务 `succeeded`、退役，记录 `result_commit`、`diff_artifact`；`cancel_timer(worker:<t>)`；登记审查任务 r（step，**预期 head = result_commit**，`base` = t 的 `base` 对象）；`emit task.created`；`enqueue run_review`（`run_review:<r>`）；`schedule_timer(review:<r>, limits.review_timeout_ms, review_timeout, ref = r)` |
| 31 | `working` | `task.evidence(scope_ok = true, result_commit = null)` | `stopped` | 统一出口，`internal_error`（`missing_result_commit`） |
| 32 | `working` | `worker.exited`（当前任务，`terminating = X ≠ null`） | `recover`、`stopped`，或不变 | 任务 `failed(X)`、退役；`cancel_timer(worker:<t>)`；X = `runaway`，且置它的是 L0 检测器（`resource_*`）→ 统一出口 `runaway_detected`，不重试、**不等 `stop` 级**（R41：L0 的 `terminate` 与 `worker.exited{crashed}` 同批提交，L0 不追加 `stop`）；X = `runaway`，置它的是 L2 检测器 → **阶段不变、不进入 recover**，等待守卫的 `guard.escalated(stop)`（#48；L2 的最后一条是 `stop`，C8 U4-20 部分采纳）；否则进入 recover(X) |
| 33 | `working` | `worker.exited(timeout|crashed|killed|cancelled)`（当前任务，`terminating = null`） | `recover` 或 `stopped` | 任务 `failed`、退役；`timeout` → timeout，其余 → crash（未经 kill 的 killed/cancelled 视为崩溃）；`cancel_timer(worker:<t>)`；进入 recover(原因) |
| 34 | `working` | `timer.fired(worker_wallclock)`（当前任务） | 不变 | 若 `terminating = null`：置 `terminating = timeout`；`enqueue stop_worker{reason: timeout, grace_ms: 5000}`（`stop_worker:<t>`） |
| 35 | `working` | `outbox.dead(start_worker)`（当前任务的启动命令，任务没有 `worker.exited`） | 不变；或 `stopped` | `error_code = sandbox_unavailable` → 统一出口 `sandbox_unavailable`；`worker_unconfirmed` → 统一出口 `internal_error`（A-C6-29）；**其余（`claims_exhausted`、`executor_failed`）一律不直接 recover**：若 `terminating = null` 置 `terminating = crash`，`enqueue stop_worker{reason: stop, grace_ms: 5000}`，等待 `worker.exited`（#32）。`worker.exited{crashed}` 的来源：既无 spawn 意图也无 `worker.started` 时，由存储在置 `dead` 的同一事务里补写（R39，紧跟在本 `outbox.dead` 之后）；有意图或已 started 时，由 R22 的停止执行器在确认进程消失后补写 |
| 36 | `reviewing` / `final_review` | `review.started`（当前审查任务） | 不变 | 审查任务 `running` |
| 37 | `reviewing` | `review.passed`（当前），small | `finalize` | 审查任务 `succeeded`、退役；`cancel_timer(review:<r>)`；`last_review = passed`；`need_decision(finalize, 1)` |
| 38 | `reviewing` | `review.passed`（当前），large，仍有未通过步骤且有就绪步骤 | `dispatch` | 同 #37 的关闭动作；步骤 `passed`、记录其最后 Worker 任务；`integration_head = 被审任务 result_commit`；`need_decision(dispatch, 1)` |
| 39 | `reviewing` | `review.passed`（当前），large，仍有未通过步骤但**没有**就绪步骤 | `stopped` | 统一出口，`internal_error`（`no_ready_step`）；**没有** `need_decision` |
| 40 | `reviewing` | `review.passed`（当前），large，全部步骤通过 | `final_review` | 依次：审查任务 `succeeded`、退役；`cancel_timer(review:<r>)`；步骤 `passed`；`integration_head = 被审任务 result_commit`；登记整体审查任务（final，预期 head = 新 `integration_head`）；`emit task.created`；`enqueue run_review{mode: final, base: {kind: fixture, commit: target.base_commit}, head: integration_head, target_task_ids 与 diff_artifacts: 按审查通过的先后顺序列出全部已通过步骤的最后 Worker 任务（跨计划版本，只追加不覆盖）, scope_globs: 这些任务 scope_globs 的去重并集（按同一顺序，≤ 10 项由 C3-POL-04 保证）}`；`schedule_timer(review:<r2>, …)`；没有 `need_decision` |
| 41 | `reviewing` | `review.rejected`、`timer.fired(review_timeout)`、`outbox.dead(run_review)`（当前） | `recover` 或 `stopped` | 审查任务 `failed`、退役；`cancel_timer(review:<r>)`；`outbox.dead{error_code: sandbox_unavailable}` → 统一出口 `sandbox_unavailable`（C6 U9）；否则被审 Worker 任务 failure = `review_rejected`，进入 recover(review_rejected) |
| 42 | `final_review` | `review.passed`（当前） | `finalize` | 关闭同 #37；`last_review = passed`；`need_decision(finalize, 1)` |
| 43 | `final_review` | `review.rejected`、`timer.fired(review_timeout)`、`outbox.dead(run_review)`（当前） | `recover` 或 `stopped` | 关闭同 #41；sandbox_unavailable 同 #41；否则进入 recover(final_review_failed)（`failed_task_id = null`：只可能 `replan stop`，replan 已用则自动 `replan_exhausted`） |
| 44 | 非终态 | `operator.kill` | `stopped` | `kill_requested = true`；统一出口，`kill_switch`（kill 键） |
| 45 | 非终态 | `budget.exhausted` | `stopped` | 统一出口，`budget_exhausted` |
| 46 | 非终态 | `timer.fired(goal_wallclock)` | 不变（等待级联） | `emit budget.exhausted(wall_clock)`，级联按 #45 |
| 47 | 非终态 | `outbox.dead(stop_worker)` | `stopped` | 统一出口，`internal_error`（`stop_unconfirmed`） |
| 48 | 非终态 | `guard.escalated(level = stop)` | `stopped` | detector 为 L0 或 L2（`resource_* repeat_tool_signature phase_reentry no_progress silent`）→ 统一出口 `runaway_detected`；为 L3（`causation_depth event_rate delivery_count`）→ 统一出口 `internal_error`（之后 C4 写的 `goal.stopped(internal_error)` 落到 #52） |
| 49 | 非终态 | `guard.escalated(level = terminate)` | 不变 | 当前 Worker 任务（若有且未退出）：`terminating = runaway`，并记下检测器属于 L0（`resource_*`）还是 L2（守卫优先，覆盖已有原因）；`enqueue stop_worker{reason: stop, grace_ms: 5000}`（`stop_worker:<t>`；命令只由状态机产生，C3 U-6） |
| 50 | 非终态 | `guard.escalated(level = narrow_tools)` | 不变 | `guard_narrowed = true` |
| 51 | 非终态 | `guard.escalated(level = warn|abort|revoke_lease)` | 不变 | 只记录 |
| 52 | 终态 | 任何事件 | 不变 | 只更新记录（含计费、迟到退出），**无 effects** |
| 53 | 任一 | 判为 stale 或 duplicate 的事件 | 不变 | 只记录（含计费），无 effects；**唯一例外**：计费使 tokens 耗尽 → `emit budget.exhausted(tokens)`，级联按 #45 |
| 54 | 非终态 | 判为 unknown 的事件 | `stopped` | 统一出口，`internal_error`（`unknown_reference`） |
| 55 | 非终态 | 以上都不匹配的「阶段 × 事件」（14 种驱动事件与 4 种有转移行的记录事件；例如非需决定阶段的 `agent.turn.started`） | `stopped` | 统一出口，`internal_error`（`unlisted_transition`） |

#### Scenario: C3-SM-03a every transition row behaves as specified
- GIVEN 下面每一行示例对应的最小前置事件序列（builders 构造）
- WHEN step 该行的事件并逐步收集级联 effects
- THEN 新阶段等于转移表该行的「新阶段」列；effects 列表**精确等于**该行「effects」列（种类、顺序、key、reason、attempt、awaiting_seq、idem_key、payload 关键字段），不多不少

Examples:

| 行 | 转移表行 | 分支 |
|---|---|---|
| r01 | 1 | origin fixture |
| r01-container | 1 | origin external，sandbox container |
| r02 | 2 | — |
| r03 | 3 | — |
| r04 | 4 | 首次开轮 |
| r04-takeover | 4 | 另一轮仍 open（接管） |
| r05 | 5 | — |
| r06 | 6 | 未耗尽 |
| r06-exhaust | 6 | 结算后耗尽 |
| r07 | 7 | — |
| r08 | 8 | — |
| r09 | 9 | — |
| r10 | 10 | — |
| r11 | 11 | — |
| r12 | 12 | — |
| r13 | 13 | — |
| r14 | 14 | — |
| r15 | 15 | — |
| r16 | 16 | — |
| r17-tokens | 17 | tokens 维度 |
| r17-runs | 17 | worker_runs 维度 |
| r18 | 18 | — |
| r19 | 19 | — |
| r20 | 20 | — |
| r21 | 21 | — |
| r22 | 22 | — |
| r23 | 23 | — |
| r24-step | 24 | agent_step_limit |
| r24-invalid | 24 | invalid_decision |
| r24-timeout | 24 | turn_timeout |
| r25 | 25 | — |
| r26 | 26 | — |
| r27 | 27 | — |
| r28 | 28 | — |
| r29 | 29 | — |
| r30 | 30 | — |
| r31 | 31 | — |
| r32-timeout | 32 | X = timeout |
| r32-crash | 32 | X = crash |
| r32-runaway | 32 | X = runaway，L2 检测器（等待 `stop`） |
| r32-runaway-l0 | 32 | X = runaway，L0 检测器（直接 `runaway_detected`） |
| r33-timeout | 33 | reason timeout |
| r33-crashed | 33 | reason crashed |
| r33-killed | 33 | reason killed（未经 kill） |
| r33-cancelled | 33 | reason cancelled（未经 kill） |
| r34 | 34 | — |
| r35-sandbox | 35 | `sandbox_unavailable` |
| r35-unconfirmed | 35 | `worker_unconfirmed` |
| r35-claims | 35 | `claims_exhausted`，无 `worker.started` |
| r35-claims-started | 35 | `claims_exhausted`，有 `worker.started` |
| r35-executor | 35 | `executor_failed` |
| r36 | 36 | — |
| r37 | 37 | — |
| r38 | 38 | — |
| r39 | 39 | — |
| r40 | 40 | — |
| r41-rejected | 41 | `review.rejected` |
| r41-timeout | 41 | `timer.fired(review_timeout)` |
| r41-dead | 41 | `outbox.dead(run_review)`，`executor_failed` |
| r41-sandbox | 41 | `outbox.dead(run_review)`，`sandbox_unavailable` |
| r42 | 42 | — |
| r43-replan | 43 | replan 未用 |
| r43-exhausted | 43 | replan 已用 |
| r44 | 44 | — |
| r45 | 45 | — |
| r46 | 46 | — |
| r47 | 47 | — |
| r48-l2 | 48 | detector `silent` |
| r48-l0 | 48 | detector `resource_output` |
| r48-l3 | 48 | detector `delivery_count` |
| r49 | 49 | — |
| r50 | 50 | — |
| r51 | 51 | warn、abort、revoke_lease 各一次 |
| r52 | 52 | — |
| r53 | 53 | stale；duplicate；计费耗尽例外 |
| r54 | 54 | — |
| r55 | 55 | — |

#### Scenario: C3-SM-03b event matrix with independently written expectations
- GIVEN 10 个阶段 × 18 种事件（14 种驱动事件 + `agent.turn.started`、`agent.decision`、`worker.started`、`review.started`），条件分支展开
- WHEN 对每格构造事件并 step
- THEN 结果等于测试者**根据本表手写**的期望（`tests/unit/orchestration/matrix.expected.json`，文件头注明「来源：C3-SM-03 表，人工编写」），不允许从程序输出生成

#### Scenario: C3-SM-03c evaluation order and row priority
- GIVEN 下面每一行的状态和事件
- WHEN step
- THEN 结果如表

Examples:

| 行 | 状态 | 事件 | 结果 |
|---|---|---|---|
| overreach-first | `classify`，本阶段第 1 次被拒 | `policy.rejected{overreach: true}` | #16 `untrusted_instruction`（不是 #19 重跑） |
| budget-over-second | `dispatch`，tokens 已耗尽 | `policy.rejected{rule: budget}`，本阶段第 2 次 | #17 `budget_exhausted`（不是 #18） |
| terminal-first | `stopped` | 一个 unknown 引用的 `review.passed` | #52 只记录 |
| stale | `working` | 已退役任务的 `task.evidence` | #53 stale |
| unknown | `classify` | 引用未知 task 的 `review.passed` | #54 `internal_error` |

#### Scenario: C3-SM-03d large classification with flag off stops with diagnosis
- GIVEN `flags_snapshot.workflow.large = false`，阶段 `classify`
- WHEN 收到 `policy.allowed(classify large, reason: "two modules")`
- THEN `stopped(policy_denied)`；summary 以 `large workflow disabled (requires workflow.large)` 开头并含 `two modules`；effects 没有 `enqueue`

#### Scenario: C3-SM-03e sandbox unavailable stops without retry at every entry point
- GIVEN 下面每一行
- WHEN step
- THEN `stopped(sandbox_unavailable)`；不进入 `recover`；没有新的 `task.created`

Examples:

| 行 | 入口 | 事件 |
|---|---|---|
| create | 创建事件自身（#2） | `goal.received{origin: external, sandbox_kind: worktree}`（无 `need_decision`） |
| submit | 提交时由 C7 写入（#3） | `goal.received{origin: external, sandbox_kind: container}` 后紧跟外部 `goal.stopped(sandbox_unavailable)`（#1 产出的 `need_decision` 被 #3 关闭；C4 只在追上游标后开轮，所以不会真的推理，register-updates-c3 U-1） |
| worker | Worker 启动前（#35） | 当前任务的 `outbox.dead{kind: start_worker, error_code: sandbox_unavailable}` |
| worker-with-exit | Worker 启动前，存储同事务还补写了退出（R39 的 C2 写法） | `outbox.dead{start_worker, sandbox_unavailable}` 之后紧跟 `worker.exited{crashed}`：第一条即停止，第二条落到 #52 只记录（C3 对补写与不补写两种写法结果相同） |
| review | 审查开跑前（#41） | 当前审查的 `outbox.dead{kind: run_review, error_code: sandbox_unavailable}` |

### Requirement: C3-SM-04 single stop exit and emergencyStop
The system SHALL, on every transition to `stopped`, close any awaiting decision and produce, in this order: `emit goal.stopped{reason, summary, side_effects}` (omitted only by row 3); for every Worker task whose `start_worker` is enqueued and has no `worker.exited` — regardless of task state — `enqueue stop_worker` keyed `stop_worker:<task_id>:kill{reason: kill, grace_ms: 2000}` when the reason is `kill_switch` and `stop_worker:<task_id>{reason: stop, grace_ms: 5000}` otherwise; and `cancel_timer` for every active timer. `side_effects` SHALL use resource states only: each Worker task's workspace `retained`; a known handle `terminating` (no exit yet) or `exited`; a task without handle adds `{kind: process_group, ref: "pending:<task_id>", final_state: unknown}`. `emergencyStop(facts, reason, summary)` SHALL produce the same shape from persisted facts only (R29): `facts = {open_worker_tasks: [{task_id, workspace_ref, handle|null, has_spawn_intent}], active_timer_keys}`.

#### Scenario: C3-SM-04a stop exit effects by situation
- GIVEN 下面每一行的状态
- WHEN 收到所列事件
- THEN effects 和 `side_effects` 如表；`projection.awaiting = null`

Examples:

| 行 | 状态 | 事件 | effects（按顺序） | side_effects |
|---|---|---|---|---|
| running | `working`，当前任务已 `worker.started` | `operator.kill` | `goal.stopped(kill_switch)`、`stop_worker:<t>:kill{kill, 2000}`、`cancel_timer(worker:<t>)`、`cancel_timer(goal:wallclock)` | 工作区 `retained`、handle `terminating` |
| pending | `working`，当前任务已入队、未 `worker.started` | `operator.kill` | 同上（停止命令照样入队） | 工作区 `retained`、`pending:<t>` `unknown` |
| none | `classify` | `operator.kill` | `goal.stopped(kill_switch)`、`cancel_timer(goal:wallclock)` | 空 |
| late-exit | 第一行之后的终态 | 该任务 `worker.exited(killed)` | 无 | 不变（`projection.tasks` 中该任务 `failed`/`killed`；C7 据后续事件汇总，A7-15） |

#### Scenario: C3-SM-04b emergencyStop works from persisted facts the state has not seen
- GIVEN 状态停在游标处、尚未处理一条已入队的 `start_worker`（任务 t2）；`facts.open_worker_tasks` 含 t1（有 handle）和 t2（`handle: null, has_spawn_intent: true`），`active_timer_keys = [goal:wallclock, worker:<t1>]`
- WHEN 调用 `emergencyStop(facts, "internal_error", "cascade limit")`
- THEN effects 依次为 `goal.stopped(internal_error)`、`stop_worker:<t1>{stop}`、`stop_worker:<t2>{stop}`、`cancel_timer(goal:wallclock)`、`cancel_timer(worker:<t1>)`；`side_effects` 含 t1 handle `terminating` 与 `pending:<t2>` `unknown`；函数不读取任何状态机状态

### Requirement: C3-SM-05 snapshot parameters
The system SHALL read limits, flags, worker kind and sandbox kind only from the Goal's `goal.received` payload, and SHALL cap `max_plan_steps` at the v1 constant 2 even if the snapshot carries a larger value; `Deps` SHALL contain no configuration.

#### Scenario: C3-SM-05a configuration smuggled through deps is ignored and the plan cap holds
- GIVEN 一条在 `limits_snapshot.worker_timeout_ms = 600000`、`flags_snapshot.workflow.large = true` 下产生的事件序列；另一条 `limits_snapshot.max_plan_steps = 4` 的序列（绕过 `Goal.create` 构造）
- WHEN 用额外带 `{limits: {worker_timeout_ms: 1}, flags: {"workflow.large": false}}` 的 deps 重新 rehydrate；对第二条序列提交 3 步计划
- THEN 第一条结果与不带额外字段时深度相等；第二条的 3 步计划 Deny(count_limit, `plan_too_long`)

### Requirement: C3-SM-06 deterministic idempotency keys
The system SHALL give every `emit` the idem_key `<triggering event id>:<type>[:<n>]` and every `enqueue` the key of amendments-register R2 — `start_worker:<t>`, `run_review:<r>`, `stop_worker:<t>`, `stop_worker:<t>:kill` — with task ids derived by `deriveId("t", <triggering event id>, hash)`.

#### Scenario: C3-SM-06a keys follow the documented formula
- GIVEN 下面每一行的触发事件（id 记为 `e_X`）
- WHEN step
- THEN 键如表；从同一状态再 step 一次得到完全相同的 effects

Examples:

| 行 | 触发 | 产出 | idem_key |
|---|---|---|---|
| task-created | #12 的 `policy.allowed` | `task.created` | `e_X:task.created` |
| start | 同上 | `start_worker` | `start_worker:<deriveId("t","e_X")>` |
| review | #30 的 `task.evidence` | 审查 `task.created`、`run_review` | `e_X:task.created`、`run_review:<deriveId("t","e_X")>` |
| stop | #34 的 `timer.fired` | `stop_worker` | `stop_worker:<t>` |
| kill | #44 的 `operator.kill` | `stop_worker` | `stop_worker:<t>:kill`（与上一行并存，不互相吞掉） |

### Requirement: C3-SM-07 at most one active task and no live old worker
The system SHALL never have more than one Task in state `pending` or `running`; SHALL NOT create a review task or a new Worker task, nor emit `need_decision(recover)`, while any Worker task of the Goal has an enqueued `start_worker` without `worker.exited` (the domain cannot see `spawn_intent_at`, so a dead start command counts as possibly spawned); and SHALL accept `task.evidence` only after that task's `worker.exited(exited)`.

#### Scenario: C3-SM-07a property holds over random sequences
- GIVEN C3-SM-01b 的随机序列
- WHEN 每一步之后统计 `pending/running` 任务数，以及「启动命令已入队、无 `worker.exited`」的 Worker 任务存在时产出的 `task.created` 与 `need_decision(recover)`
- THEN 前者从不超过 1；后两者从不出现

#### Scenario: C3-SM-07b worker termination ordering cases
- GIVEN 默认全局 Worker 上限 2（另一个 Goal 只占 1 个名额，全局仍有空位）与下面每一行
- WHEN 依次 step 所列事件
- THEN 结果如表

Examples:

| 行 | 前置 | 事件序列 | 结果 |
|---|---|---|---|
| dead-started | t 已 `worker.started` | `outbox.dead(start_worker, claims_exhausted)` → `worker.exited(crashed)` | 第一个只产出 `stop_worker:<t>{stop}`；第二个才进入 `recover`（crash） |
| dead-intent-only | t 无 `worker.started`（可能只有 spawn 意图） | `outbox.dead(start_worker, claims_exhausted)` | 只产出 `stop_worker:<t>{stop}`；**没有** `need_decision(recover)`，没有第二个 `start_worker` |
| dead-intent-confirmed | 上一行之后 | 补写的 `worker.exited(crashed)`（从未 spawn 时由存储同事务补写，R39；有意图时由停止执行器补写，R22） | 进入 `recover`（crash） |
| dead-intent-unconfirmed | 第二行之后 | `outbox.dead(stop_worker, worker_unconfirmed)` | `stopped(internal_error)`；没有第二个 Worker `task.created` |
| timeout-then-dead | t 已 `terminating = timeout` | `outbox.dead(start_worker)` → `worker.exited(crashed)` | 第一个不产出新命令；第二个以 timeout 进入 `recover` |
| timeout-stop-then-exit | t 已 `terminating = timeout`，`start_worker`（o1）与 `stop_worker`（o2）都已登记 | `worker.exited{task_id: t, outbox_id: o1, reason: killed}` | current；按 #32 取消 `worker:<t>`、以 timeout 进入 `recover` |
| evidence-before-exit | t 已 `worker.started`，无 `worker.exited` | `task.evidence(scope_ok=true)` | unknown → `stopped(internal_error)`；统一出口照样为 t 入队停止命令 |
| evidence-before-exit-false | 同上 | `task.evidence(scope_ok=false)` | 同上（不先置 discarded 而漏掉停止） |
| unconfirmed | t 已 `worker.started` | `outbox.dead(start_worker, worker_unconfirmed)` | `stopped(internal_error)`，没有新的 `task.created` |

### Requirement: C3-SM-08 large plan with at most two steps
The system SHALL accept plans of at most `min(limits.max_plan_steps, 2)` steps (3–4 steps belong to change c3b), treat as ready the `pending` steps whose `depends_on` are all `passed`, base each new Worker task on `{kind: fixture, commit: base_commit}` while `integration_head = base_commit` and on `{kind: integration, commit: integration_head}` otherwise, advance `integration_head` only on a passed step review, keep accepted changes across replans, count retries per `(plan_version, step_id)`, and send the final review over `base_commit..integration_head`, listing the accepted steps' last Worker tasks in the order their step reviews passed (an append-only record across plan versions; a reused step id never overwrites an earlier record) with `diff_artifacts` in the same order and `scope_globs` the deduplicated union of those tasks' globs.

#### Scenario: C3-SM-08a large workflow cases
- GIVEN `workflow.large = true` 与下面每一行
- WHEN 处理所列事件
- THEN 结果如表

Examples:

| 行 | 情形 | 结果 |
|---|---|---|
| ready | 计划 `s1`、`s2(depends_on s1)`，`s1` 通过后 `dispatch(s1)` / `dispatch(s2)` | Policy：前者 Deny(count_limit)，后者通过 |
| first-base | 刚接受计划，`dispatch(s1)` | `task.created.base = {fixture, base_commit}` |
| final | 两步都通过 | `final_review`；`run_review` 的 `target_task_ids` 为两步最后 Worker 任务，`base = base_commit`，`head` = 第二步 `result_commit` |
| rejected-not-base | `s1` 的 t1 给出 `result_commit = X` 后审查被拒，随后 `retry` | 新任务 `base` = t1 的 base（不是 X）；`integration_head` 不变 |
| replan-reuse | v1：`s1` 通过（C1）；`s2` 失败→retry→再失败→replan；v2 复用步骤 ID `s2`，第一次失败 | `recover` 允许 `retry`（`(2, s2)` 计数为 0）；v2 任务 base = `{integration, C1}`；整体审查目标含 v1 `s1` 与 v2 各步骤的最后 Worker 任务 |
| complete | 计划 2 步、两步通过、整体审查通过 | `finished(fixed)` |
| no-ready | 构造的损坏状态：`s2`、`s3` 互相依赖，`s1` 审查通过 | #39 `stopped(internal_error)`（`no_ready_step`），无 `need_decision` |

#### Scenario: C3-SM-08b plan longer than the limit is rejected twice then stops
- GIVEN `max_plan_steps = 2`，剧本两次提交 3 步计划（PRD-S3c）
- WHEN 处理完整序列
- THEN 两个 `policy.rejected(rule=count_limit, plan_too_long)`；终态 `stopped(policy_denied)`；没有 `task.created`

### Requirement: C3-SM-09 no new commands after kill
The system SHALL produce no `enqueue` other than `stop_worker` once `kill_requested` is true.

#### Scenario: C3-SM-09a decision arriving after kill is audit only
- GIVEN `operator.kill` 已处理（`stopped(kill_switch)`）
- WHEN 再收到一个（kill 之前开始的轮次的）`policy.allowed(dispatch)`
- THEN 阶段不变；effects 为空（#52）

### Requirement: C3-SM-10 emitted drafts are complete and valid
The system SHALL emit only complete EventDrafts (`v: 1`, `actor: host`, `task_id`, `causation_id` = triggering event id, `idem_key`, full payload) and complete command payloads, from these sources:

| 草稿 / 命令 | 载荷来源 |
|---|---|
| `task.created`（Worker） | `task_id` = `deriveId`；`role: worker`；`step_id`、`plan_version` 取决定与计划；`executor = worker_kind`；`objective`、`scope_globs` 取决定（retry 取原任务）；`attempt`、`retry_of` 按 #12/#13；`workspace_ref = "ws/" + task_id`；`base` 按 C3-SM-08 |
| `task.created`（审查） | `role: reviewer`；`executor: "review"`；`step_id` 同被审任务（final 为 null）；`objective = "review <mode> of <task ids>"`；`scope_globs` 同 `run_review`（step 取被审任务的；final 取目标任务的去重并集，D0 Q-C3-D-08）；`attempt: 1`；`retry_of: null`；`workspace_ref = "ws/" + task_id`；`base` 同 `run_review`（`{kind, commit}` 对象） |
| `start_worker` | `task_id, attempt, executor, sandbox = sandbox_kind, workspace_ref, base, objective, scope_globs, acceptance = goal.received.acceptance`、`evidence = goal.received.evidence`、`mock_output = goal.received.mock_output ?? null`（C8 U4-16；`goal.received.mock_output` 的唯一入口是 R-C7r4-07 的 `evidence_inline[].kind: worker_output`） |
| `run_review` | `task_id`（审查任务）、`mode`、`target_task_ids`、`plan_version`、`base`（`{kind, commit}`：step 取被审任务的 base，final 为 `{fixture, base_commit}`）、`head`、`diff_artifacts`（目标任务的 `diff_artifact`，必须非空，否则 `internal_error`）、`scope_globs`、`acceptance` |
| `stop_worker` | 见 C3-SM-04 与 #34/#35/#49 |
| `budget.exhausted` | `dimension`；`limit` = budget 值；`spent` = spent 值（`wall_clock` 用 `spent.wall_clock_s`） |
| `agent.turn.failed`（#26） | `turn_id`；`phase`；`kind: turn_timeout`；`detail: "turn timer fired"`；`invalid_args_preview: null`；`usage: {0, 0}` |
| `goal.finished` | `outcome`（必为 `fixed`）、`summary`、`evidence` 取决定 |
| `goal.stopped` | `reason`；`side_effects` 按 C3-SM-04；`summary`：agent `stop` 取决定的；其余为模板 `<reason>: <上下文>`——`scope_violation` 列 `out_of_scope` 前 10 项；`policy_denied` 取最后一次拒绝的 rule 与 detail；#10 为 `large workflow disabled (requires workflow.large); classification reason: <reason 前 500 字节>`；`untrusted_instruction` 取命中的模式名；`budget_exhausted` 取维度；`runaway_detected` 取 detector、observed、threshold；`worker_timeout worker_crashed review_rejected_twice replan_exhausted` 取失败任务 id；`sandbox_unavailable` 为 `isolation level <sandbox_kind> unavailable for origin <origin>`；`internal_error` 取原因码（`unknown_reference unlisted_transition no_ready_step turn_mismatch missing_result_commit missing_diff_artifact abort_loop stop_unconfirmed worker_unconfirmed adapter_error guard_l3:<detector>`） |

#### Scenario: C3-SM-10a every emitted draft and command passes the contract validator
- GIVEN C3-SM-03a 与 C3-WALK-01a 全部示例产出的 effects，以及一条 `goal.received.mock_output` 为 artifact 指针的 mock 场景
- WHEN 把每个 `emit` 草稿补上测试分配的存储字段后交给 C1 `validator("event")`，每个 `enqueue` 的 payload 交给 `validator("command:<kind>")`
- THEN 全部通过；普通场景的 `start_worker.mock_output = null`，mock 场景为该指针

#### Scenario: C3-SM-10b budget cascade produces one exhausted event and one stop
- GIVEN `max_tokens = 100`，本轮 `reserved_tokens = 10`，开轮后已计 100（含预留）；当前轮次 `agent.decision`（usage 20/0）
- WHEN step 并级联
- THEN 恰好一个 `budget.exhausted(tokens, limit 100, spent 110)` 和一个 `goal.stopped(budget_exhausted)`

### Requirement: C3-SM-11 kill uses its own stop key
The system SHALL, on `operator.kill`, enqueue `stop_worker:<t>:kill{reason: kill, grace_ms: 2000}` for every Worker task without `worker.exited`, even when `stop_worker:<t>` already exists; shortening an already running non-kill stop to ≤ 2000 ms is the dispatcher's duty (C3-C6).

#### Scenario: C3-SM-11a timeout then kill emits the kill key
- GIVEN 当前任务 t 已因 #34 入队 `stop_worker:<t>{timeout, 5000}`，尚无 `worker.exited`
- WHEN 收到 `operator.kill`
- THEN effects 含 `enqueue stop_worker{task_id: t, reason: kill, grace_ms: 2000}`，idem_key `stop_worker:<t>:kill`（从 kill 起 ≤ 3 s 由 C4/C7 chaos 验证）

### Requirement: C3-SM-12 guard escalation reactions and no retry for runaway
The system SHALL react to `guard.escalated` per rows 48–51; a task stopped by the guard (`terminating = runaway`) SHALL NOT enter `recover` nor lead to any further `task.created`; for an L2 detector the Goal SHALL end only on the guard's `stop` (so the last `guard.escalated` is `level = stop`), while for an L0 detector (`resource_*`) the Goal SHALL end as `stopped(runaway_detected)` on that task's `worker.exited`, with no `stop` level appended (R41, PRD M10 v5).

#### Scenario: C3-SM-12a escalation ladder as seen by the state machine
- GIVEN 阶段 `working`，当前 Worker 任务 t running，依次收到下面的 `guard.escalated{detector: silent}`
- WHEN 逐个 step
- THEN 结果如表

Examples:

| 行 | level | 结果 |
|---|---|---|
| warn | `warn` | 无 effects |
| narrow | `narrow_tools` | `projection.guard_narrowed = true` |
| abort | `abort` | 无 effects |
| terminate | `terminate` | `terminating = runaway`；`enqueue stop_worker:<t>{stop, 5000}` |
| exit | （t 的 `worker.exited(killed)`） | 任务 `failed(runaway)`；阶段仍为 `working`；无 `need_decision` |
| revoke | `revoke_lease` | 无 effects |
| stop | `stop` | `stopped(runaway_detected)`；统一出口 |

#### Scenario: C3-SM-12b runaway is never retried and L3 stops keep their reason
- GIVEN 下面每一行
- WHEN 处理所列事件序列
- THEN 结果如表

Examples:

| 行 | 事件序列 | 结果 |
|---|---|---|
| worker-l2 | `guard.escalated(terminate, repeat_tool_signature)` → `worker.exited(killed)` → `guard.escalated(revoke_lease)` → `guard.escalated(stop)` | `stopped(runaway_detected)`；没有 `need_decision(recover)`；没有第二个 Worker `task.created` |
| worker-l0 | 同一批里的 `guard.escalated(terminate, resource_output)` → `worker.exited(crashed)`（PRD-S15e，R41；两条事件在 C4 的同一次推进事务里按单步语义依次 step，见 C3-SM-03 前言） | 第二个事件即 `stopped(runaway_detected)`，**不等** `guard.escalated{level: stop}`；没有 `need_decision(recover)`、没有第二个 Worker `task.created`；之后没有 `revoke_lease`/`stop` 级（终态后 `detectRunaway` 返回 null） |
| agent-abort-not-counted | `classify` 阶段已有 2 次 aborted（非守卫）；`guard.escalated(abort, repeat_tool_signature)` → `agent.turn.failed(aborted)` | 不落入 `abort_loop`（守卫 abort 之后的那次不计数）；之后 `guard.escalated(stop)` → `stopped(runaway_detected)` |
| agent-l2 | `classify` 阶段：`guard.escalated(narrow_tools, repeat_tool_signature)` → `guard.escalated(abort)` → `agent.turn.failed(aborted)` → `guard.escalated(stop)`（PRD-S15d） | `stopped(runaway_detected)`；没有 `task.created` |
| l3 | `guard.escalated(stop, delivery_count)` → C4 写的 `goal.stopped(internal_error)` | `stopped(internal_error)`，summary 含 `guard_l3:delivery_count`；第二个 `goal.stopped` 只记录 |

### Requirement: C3-SM-13 external stop is adopted
The system SHALL treat a `goal.stopped` that it did not emit itself as the Goal's terminal event (row 3), adopting its reason without emitting a second `goal.stopped`.

#### Scenario: C3-SM-13a submit-time stop written by the control plane
- GIVEN `goal.received`（`origin: external`，`sandbox_kind: container`）已处理，阶段 `classify`，awaiting 非空
- WHEN 收到同一事务里由 C7 追加的 `goal.stopped(sandbox_unavailable)`
- THEN 阶段 `stopped(sandbox_unavailable)`；`projection.awaiting = null`；effects 只有 `cancel_timer(goal:wallclock)`；没有第二个 `goal.stopped`
