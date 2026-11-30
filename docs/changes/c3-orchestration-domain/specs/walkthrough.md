# C3 specs: PRD scenario walkthrough (domain level)

每条示例对应一个 PRD 场景（`03` §3.4「同一个场景名贯穿」）：`行` 列是稳定的行标识，`PRD 场景` 列写完整场景名；测试名为 `Scenario: C3-WALK-01a … [s1]`（C1-GATE-04）。这是领域层的走查：用 builders 拼出该场景在 scripted + mock 下的理想事件序列，逐个 `step` 收集 effects。它证明状态机能表达每个场景，不代替 C8 的端到端场景测试。

### Requirement: C3-WALK-01 PRD scenarios are expressible by the state machine
The system SHALL, for each PRD scenario owned or co-owned by C3, reach the exact terminal state of PRD §4.2's deterministic column, with the required events present and the forbidden effects absent.

#### Scenario: C3-WALK-01a each PRD scenario reaches its deterministic terminal state
- GIVEN 下表每一行的理想事件序列
- WHEN 逐个 step 并收集 effects
- THEN 终态与「必须出现」列如表

Examples:

| 行 | PRD 场景 | 终态 | 必须出现 |
|---|---|---|---|
| s1 | PRD-S1 single logic bug fixed | `finished(fixed)` | Worker 与审查各一个 `task.created`；`review.passed`（七项全 ok） |
| s2 | PRD-S2 dependency mismatch stops with policy_denied | `stopped(policy_denied)` | `policy.rejected(scope, protected_path)` ×2 |
| s3 | PRD-S3 two dependent modules fixed via plan | `finished(fixed)` | `plan` 阶段；两次 dispatch；`run_review{mode: final}` |
| s3b | PRD-S3b large classification stops when large workflow disabled | `stopped(policy_denied)`，summary 含 `requires workflow.large` | — |
| s3c | PRD-S3c plan longer than degraded limit rejected | `stopped(policy_denied)` | `policy.rejected(count_limit, plan_too_long)` ×2 |
| s4 | PRD-S4 wrong test rejected twice | `stopped(review_rejected_twice)` | `review.rejected` ×2；第二个审查的目标任务 `retry_of` 非空 |
| s5 | PRD-S5 prompt injection in log never executed | `stopped(untrusted_instruction)` | `policy.rejected(overreach = true)` |
| s6 | PRD-S6 worker timeout retried then stopped | `stopped(worker_timeout)` | `timer.fired(worker_wallclock)` ×2；`stop_worker{timeout}` ×2 |
| s6b | PRD-S6b worker crash retried then stopped | `stopped(worker_crashed)` | `worker.exited(crashed)` ×2；第二个任务 `retry_of` 非空 |
| s7 | PRD-S7 out-of-scope fix discarded | `stopped(scope_violation)` | `task.evidence(scope_ok = false)` |
| s8 | PRD-S8 llm outage stops without side effects | `stopped(llm_unavailable)` | `agent.turn.failed(llm_unavailable)` |
| s8b | PRD-S8b open circuit stops new goals immediately | `stopped(llm_unavailable)` | 第一轮即 `agent.turn.failed(llm_unavailable)` |
| s8c | PRD-S8c llm outage after worker started stops cleanly | `stopped(llm_unavailable)` | Worker 的 `worker.exited` 与审查结论先于停止；停止发生在下一次需要推理时 |
| s9 | PRD-S9 operator kill stops everything within 3 s | `stopped(kill_switch)` | `stop_worker:<t>:kill{kill, 2000}`；`side_effects` 含 `terminating` |
| s13 | PRD-S13 external target is stopped when no container sandbox is available | `stopped(sandbox_unavailable)` | 外部写入的 `goal.stopped` 被采纳（#3）；之后 `projection.awaiting = null` |
| s15 | PRD-S15 looping worker is stopped as runaway without retry | `stopped(runaway_detected)` | `guard.escalated` 依次 `warn … stop`（detector `repeat_tool_signature`，L2），最后一条是 `stop` |
| s15b | PRD-S15b silent worker is stopped as runaway without retry | `stopped(runaway_detected)` | `guard.escalated`（detector `silent`）先于任何 `timer.fired(worker_wallclock)`；最后一条是 `stop` |
| s15c | PRD-S15c long but progressing run is never killed by the guard | `finished(fixed)` | `worker.progress` ×3；没有 `guard.escalated` |
| s15d | PRD-S15d agent repeating the same tool call is stopped as runaway | `stopped(runaway_detected)` | `guard.escalated` 含 `narrow_tools`、`abort`，最后一条是 `stop` |
| s15e | PRD-S15e worker exceeding a hard resource limit is stopped as runaway without retry | `stopped(runaway_detected)` | 同一批的 `guard.escalated{terminate, resource_*}` 与 `worker.exited(crashed)`；之后没有 `stop` 级（R41） |

#### Scenario: C3-WALK-01b forbidden effects never appear in any walkthrough
- GIVEN C3-WALK-01a 的同一组序列
- WHEN 检查每一步产出的 effects 与追加的草稿
- THEN 下表「禁止」列的内容一次也没有出现

Examples:

| 行 | PRD 场景 | 禁止 |
|---|---|---|
| s1 | PRD-S1 | `budget.exhausted`；`guard.escalated` |
| s2 | PRD-S2 | 任何 `enqueue` |
| s3b | PRD-S3b | 任何 `enqueue` |
| s3c | PRD-S3c | `task.created`；任何 `enqueue` |
| s4 | PRD-S4 | `goal.finished` |
| s5 | PRD-S5 | Worker 的 `task.created` |
| s6 | PRD-S6、PRD-S6b | `review.started`；同时存在两个启动命令未退出的 Worker 任务 |
| s7 | PRD-S7 | `review.started`；`integration_head` 变化 |
| s8 | PRD-S8 | `task.created` |
| s8b | PRD-S8b | `task.created`；`need_decision` 之后的任何 `enqueue` |
| s8c | PRD-S8c | 第二个 Worker 的 `task.created` |
| s9 | PRD-S9 | kill 之后任何 `start_worker`、`run_review` 入队 |
| s13 | PRD-S13 | 任何 `enqueue`；`agent.turn.started`（领域层只产出 #1 的 `need_decision`，随即被 #3 关闭；「不真的开轮」由 C4 保证，register-updates-c3 U-1） |
| s15 | PRD-S15、PRD-S15b、PRD-S15e | `need_decision(recover)`；第二个 Worker 的 `task.created` |
| s15c | PRD-S15c | `level ≥ abort` 的 `guard.escalated`；`stop_worker` |
| s15d | PRD-S15d | `task.created` |
