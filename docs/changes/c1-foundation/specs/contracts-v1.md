# C1 specs: contracts v1（v3）

契约文件都在仓库 `contracts/` 下：JSON Schema draft 2020-12，`$id` 形如 `https://cimedic.local/contracts/<path>`。**v1 的契约里没有开放对象**：所有对象都是 `additionalProperties: false`，所有映射的键都是固定集合。所以动态键不可能带进密钥，错误路径也只会由 schema 里的字段名组成（回应 Codex r3 I-8）。

字符串字段分两类（design D-5）：
- **自由文本**：带 `"x-text": true`，同时必须有 `x-max-bytes`；本文写作 T(n)，表示上限 n 字节；
- **结构字段**：其余全部。

**数值域**：契约中的数，要么是 ±(2^53−1) 以内的整数，要么是有限且非整数的数；整数值超出安全范围（例如 `1e21`、`2**53`）、`NaN`、`±Infinity` 一律拒绝。各字段在此之上另有自己的上下限。

本文件引用的 amendments 编号见 `phase0/review/amendments-register.md`。

### Requirement: C1-CON-01 identifiers
The system SHALL accept only IDs matching `^(g|t|e|o|r|turn)_[0-9A-HJKMNP-TV-Z]{26}$` (prefix `g_` Goal, `t_` Task, `e_` Event, `o_` Outbox command, `r_` request, `turn_` Turn) and `kill_id` values matching `^kill-[0-9a-f]{32}$`.

#### Scenario: C1-CON-01a identifier formats
- GIVEN 下表的输入，逐个前缀测试（不用一种前缀代表全部）
- WHEN 用 `ids.schema.json#/$defs/<kind>_id` 校验
- THEN 结果如表

Examples:（合并 v2 的 01a、01b）

| 行 | 输入 | 结果 |
|---|---|---|
| valid | 六种前缀各三个：主体全 `0`、全 `Z`、随机；一个合法 `kill-` 加 32 位十六进制 | 通过 |
| lower | 主体为小写 | 失败 |
| length | 主体 25 位、27 位 | 失败 |
| letters | 主体含 `I` `L` `O` `U` 之一 | 失败 |
| prefix | 用 `task_id` 校验 `g_…` | 失败 |
| empty | `""`、`"  "`、`null`、`1` | 失败 |

### Requirement: C1-CON-02 closed enumerations
The system SHALL define these closed enumerations in `contracts/enums.schema.json`, reject any other value, and never remove an existing value (C1-CON-11).

| 枚举 | 取值 |
|---|---|
| `stop_reason` | `kill_switch budget_exhausted worker_timeout worker_crashed scope_violation policy_denied invalid_decision agent_step_limit review_rejected_twice replan_exhausted untrusted_instruction bad_input llm_unavailable internal_error runaway_detected sandbox_unavailable`：设计稿 §6 的 15 个，加 `sandbox_unavailable`（PRD-S13） |
| `agent_stop_reason` | `policy_denied untrusted_instruction bad_input` |
| `outcome` | `fixed diagnosed_only`（v1 不产生 `diagnosed_only`，值保留） |
| `goal_state` | `classify plan dispatch working reviewing recover final_review finalize finished stopped` |
| `task_state` | `pending running succeeded failed discarded` |
| `task_role` | `worker reviewer` |
| `size` | `small large` |
| `command_kind` | `start_worker stop_worker run_review` |
| `command_state` | `pending running done dead` |
| `command_error` | `executor_failed sandbox_unavailable claims_exhausted worker_unconfirmed` |
| `sandbox_kind` | `container worktree` |
| `worker_kind` | `claude-code codex mock`（`codex` 在 v1 不实现，R14） |
| `target_origin` | `fixture external` |
| `turn_failure` | `agent_step_limit invalid_decision llm_unavailable turn_timeout aborted adapter_error`（`adapter_error`：推理适配器自身的缺陷，状态机停止为 `internal_error`、不重跑，R31） |
| `policy_rule` | `state_tool schema count_limit scope evidence budget overreach_flag` |
| `budget_dimension` | `tokens agent_turns worker_runs wall_clock` |
| `role` | `viewer operator admin` |
| `check_id` | `fresh_clone_tests scope tests_untouched no_new_deps no_ci_or_lockfile_change no_skip_only_or_deleted no_secrets_in_diff` |
| `review_outcome` | `checks_failed cancelled timeout` |
| `timer_purpose` | `worker_wallclock turn_timeout review_timeout goal_wallclock` |
| `worker_exit_reason` | `exited`：进程自行退出（任何退出码）；`timeout`：我方因墙钟停止；`killed`：我方因 kill 或普通停止而停止；`crashed`：不是我方造成的信号结束，或没有输出且非零退出，或 spawn 失败；`cancelled`：spawn 前被 kill 取消 |
| `chain_failure` | `hash_mismatch payload_mismatch prev_mismatch seq_gap genesis_mismatch head_mismatch null_payload` |
| `untrusted_source` | `ci_log objective worker_output review_detail policy_feedback task_result related_goal_summary plan event` |
| `guard_level` | `warn narrow_tools abort terminate revoke_lease stop`（设计稿 §11.1 的升级阶梯） |
| `guard_detector` | `repeat_tool_signature phase_reentry no_progress silent`（L2）、`causation_depth event_rate delivery_count`（L3）、`resource_cpu resource_memory resource_pids resource_disk resource_output`（L0，R25） |
| `mock_mode` | `patch hang hang_ignore_term crash edit_tests out_of_scope noop loop_tool silent_hang slow_progress flood_output`。`flood_output`：持续输出、直到被停，用于 L0 的 `resource_output`（PRD-S15e，v6.1）。`hang`：每 10 s 输出一行心跳（行内容带递增计数，`tool_signature` 为 null），直到被停；`loop_tool`：每秒输出一行 `tool_signature` 完全相同的工具调用；`silent_hang`：启动后不再有任何输出；`slow_progress`：每 2 s 输出一行内容不同的日志，分 3 次应用补丁（每次树哈希都变），约 30 s 后以 0 退出（PRD-S6、S15、S15b、S15c） |

`actor` 是一个模式：`^(trigger|host|super-agent|reviewer|policy|worker:(claude-code|codex|mock)|operator:(viewer|operator|admin))$`。

#### Scenario: C1-CON-02a enumeration membership
- GIVEN 上表每个枚举的每个值，以及每个枚举一个集合外的值（如 `timeout`、`SMALL`、`""`）；再加两个决定：`stop` 的 `reason_code` 分别为 `kill_switch` 和 `sandbox_unavailable`
- WHEN 用对应 schema 校验
- THEN 集合内的值逐个通过，集合外的全部失败；两个决定都失败（Super-agent 只能用 `agent_stop_reason`）

### Requirement: C1-CON-03 event envelope
The system SHALL represent every Event with the envelope below, validated by `contracts/events/envelope.v1.schema.json` plus the listed semantic checks; a store MAY keep internal columns (for example C2's `fingerprint`) that are neither part of the envelope nor covered by the hash.

| 字段 | 类型 | 约束 |
|---|---|---|
| `tenant_id` | 结构 1..64 | v1 只用 `default` |
| `goal_id` | goal_id | |
| `goal_seq` | 整数 ≥ 1 | |
| `id` | event_id | |
| `ts` | `^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$` | 语义：合法日历时间 |
| `task_id` | task_id 或 null | 语义：payload 带 `task_id` 时两者相等 |
| `causation_id` | event_id 或 null | 语义：只有 `goal.received` 可以为 null；没有触发事件的输入事件（`operator.kill`、kill 入队产生的 `outbox.enqueued`、回收产生的 `outbox.dead`）取该 Goal 的 `goal.received` 的 id |
| `type` | C1-CON-05 的 25 种之一 | |
| `v` | 整数 ≥ 1 | 语义：`events/<type>.v<v>.schema.json` 存在 |
| `actor` | actor 模式 | 语义：属于该类型允许的 actor |
| `payload` | 对象，**永不为 null** | |
| `payload_sha256` | 64 位小写十六进制 | C1-CON-13 |
| `idem_key` | 结构 1..300 | |
| `prev_hash` / `hash` | 64 位小写十六进制 | C1-CON-13 |

#### Scenario: C1-CON-03a envelope validation
- GIVEN 一个字段齐全的合法 `worker.exited` 事件，以及下表的变体
- WHEN 依次做信封校验、payload 校验、语义校验
- THEN 合法事件三步都通过；每个变体都失败，错误含字段路径

Examples:（合并 v2 的 03a、03b、04a）

| 行 | 变体 |
|---|---|
| null-payload | `payload: null`，25 种类型各一个 |
| version | `v: 2`，但没有 v2 schema |
| actor | `actor: super-agent` 的 `worker.exited` |
| task-mismatch | 信封与 payload 的 `task_id` 不同 |
| bad-date | `ts: "2026-02-30T00:00:00.000Z"` |
| causation | 不是 `goal.received` 的事件 `causation_id: null` |

### Requirement: C1-CON-05 event types v1
The system SHALL define exactly the 25 event types below (design §6's 22, plus `outbox.dead`, `guard.escalated` and `worker.progress`), each with its allowed actors and a v1 payload schema whose correlation fields make late, duplicate or stale results distinguishable; the **audit-class** types SHALL be the only ones accepted after a Goal is terminal.

| type | actor | payload（全部必填；`?` 可选；`|null` 可空） |
|---|---|---|
| `goal.received` | `trigger`、`operator:operator`、`operator:admin` | `source: api|github`；`external_ref: 1..128`；`trigger: local-ci|manual|github`；`objective: T(4000)`；`target: {kind: "local-fixture", origin: target_origin, fixture: ^[a-z0-9-]{1,64}$, scenario: ^[a-z0-9-]{1,64}$|null, base_commit: 40hex, allowed_scope: ScopeGlob[1..10], manifest_sha256: 64hex|null}`；`acceptance: {command_id: ^[a-z0-9-]{1,32}$, argv_sha256: 64hex|null}`（`origin = fixture` 时必填 64hex，`origin = external` 时为 null，v6.1，R-C7r4-04）；`budget`；`limits_snapshot`；`worker_kind`；`sandbox_kind`；`flags_snapshot`；`evidence: EvidencePointer[0..5]`；`mock_output: EvidencePointer|null`（来自请求体 `evidence_inline` 中 `kind: worker_output` 的那一项，v6.1，C3 V-4、R-C7r4-07）；`request_hash: 64hex` |
| `agent.turn.started` | `host` | `turn_id`；`phase: goal_state`；`attempt: ≥1`；`awaiting_seq: ≥1`；`prompt_version: ^p[0-9]{1,4}$`；`reserved_tokens: ≥0`（本轮预留的 token，R24） |
| `agent.tool.called` | `super-agent` | `turn_id`；`step: 1..8`；`tool: ^[a-z_]{1,32}$`；`args_preview: T(8192)`；`artifact?` |
| `agent.tool.returned` | `host` | `turn_id`；`step`；`tool`；`ok: boolean`；`result_preview: T(2048)`；`artifact?` |
| `agent.decision` | `super-agent` | `turn_id`；`decision: Decision`（经过写入管线后的最终值）；`usage: {input_tokens: ≥0, output_tokens: ≥0}` |
| `agent.turn.failed` | `host` | `turn_id`；`phase`；`kind: turn_failure`；`detail: T(2048)`；`invalid_args_preview: T(2048)|null`；`usage`（由状态机在持久化推理定时器触发时产生的这条事件，`usage` 为 0） |
| `policy.allowed` | `policy` | `decision_event_id`；`turn_id`；`tool`；`flags: ^[a-z_:]{1,64}$[0..20]` |
| `policy.rejected` | `policy` | `decision_event_id`；`turn_id`；`tool`；`rule: policy_rule`；`detail: T(2048)`；`overreach: boolean`；`rejections_in_phase: ≥1` |
| `task.created` | `host` | `task_id`；`role`；`step_id: ^s[1-4]$|null`；`plan_version: ≥0`；`executor: worker_kind|"review"`；`objective: T(4000)`；`scope_globs: ScopeGlob[1..10]`；`attempt: ≥1`；`retry_of: task_id|null`；`workspace_ref: ^ws/[A-Za-z0-9_-]{1,80}$`；`base: {kind: fixture|integration, commit: 40hex}` |
| `outbox.enqueued` | `host` | `outbox_id`；`kind: command_kind`；`task_id|null`；`idem_key` |
| `outbox.dead` | `host` | `outbox_id`；`kind`；`task_id|null`；`attempts: ≥1`；`error_code: command_error`；`last_error: T(2048)` |
| `worker.started` | `host` | `task_id`；`outbox_id`（该 Task 的 `start_worker`）；`claim_token: ^[0-9a-f]{32}$`；`sandbox`；`workspace_ref`；`handle: {host_id: ^[a-z0-9-]{1,64}$, container_name?: ^cimedic-[a-z0-9-]{1,80}$, pgid?: ≥1, proc_start?: ^[0-9]{1,20}$}`；`attempt` |
| `worker.output` | `worker:*` | `task_id`；`line_no: ≥1`；`stream: stdout|stderr`；`text: T(4096)`；`truncated: boolean`；`tool_signature: 64hex|null`（该行是一次工具调用时，为 `sha256hex(utf8(tool ‖ "\n" ‖ JCS(input)))`，由 C6 的防腐层计算；否则 null，R25）；`artifact?` |
| `worker.progress` | `host` | `task_id`；`outbox_id`；`sample_seq: ≥1`（v6）；`tree_hash: 40hex`；`changed_files: ≥0`（C6 每 30 s 检查一次工作区，树哈希变化时才追加；L2 的「有进展」依据，R35） |
| `worker.exited` | `host` | `task_id`；`outbox_id`（**永远是**该 Task 的 `start_worker`，与谁发起停止无关）；`exit_code: int|null`；`signal: ^SIG[A-Z0-9]{1,10}$|null`；`reason: worker_exit_reason`；`duration_ms: ≥0`；`detail: T(2048)` |
| `task.evidence` | `host` | `task_id`；`outbox_id`；`diff_artifact: EvidencePointer|null`；`files: [{path: ^[A-Za-z0-9._/ -]{1,250}$, added: ≥0, removed: ≥0}][0..500]`；`scope_ok: boolean`；`out_of_scope: ^(<(limits|secret):[A-Za-z0-9._/-]{1,240}>|[A-Za-z0-9._/ -]{1,250})$[0..50]`；`result_commit: 40hex|null`；`argv_artifact: EvidencePointer|null`；`worker_report: {subtype: T(64), num_turns: int|null, cost_usd: number|null}|null` |
| `review.started` | `reviewer` | `task_id`（审查 Task）；`outbox_id`；`target_task_ids: task_id[1..8]`；`mode: step|final`；`plan_version`；`head: 40hex` |
| `review.passed` | `reviewer` | `review.started` 的全部字段，加 `checks: check_result[7]` |
| `review.rejected` | `reviewer` | 同 `review.passed`，加 `failed: check_id[1..7]`、`outcome: review_outcome` |
| `timer.fired` | `host` | `timer_key: ^[a-z_]{1,32}(:[A-Za-z0-9_]{1,40}){0,2}$`；`purpose: timer_purpose`；`ref: task_id|turn_id|goal_id`；`generation: ≥1` |
| `budget.exhausted` | `host` | `dimension`；`limit: ≥1`；`spent: ≥0` |
| `guard.escalated` | `host` | `level: guard_level`；`detector: guard_detector`；`task_id: task_id|null`；`turn_id: turn_id|null`；`observed: ≥0`；`threshold: ≥1`；`detail: T(2048)` |
| `operator.kill` | `operator:operator`、`operator:admin` | `scope: goal|global`；`request_id`；`kill_id` |
| `goal.finished` | `host` | `outcome`；`summary: T(4000)`；`evidence: EvidencePointer[0..20]` |
| `goal.stopped` | `host` | `reason: stop_reason`；`summary: T(4000)`；`side_effects: [{kind: workspace|container|process_group, ref: ^[A-Za-z0-9:_./-]{1,120}$, final_state: running|terminating|exited|removed|retained|unknown}][0..20]` |

补充语义（都由 C1-CON-09 的 `validate.ts` 语义校验执行）：
- **审计类事件**：`worker.output worker.progress worker.exited task.evidence review.started review.passed review.rejected outbox.dead operator.kill guard.escalated`，以及 `kind = stop_worker` 的 `outbox.enqueued`。终态之后迟到的 `agent.decision` 不是审计类，会被拒绝、其 usage 不入账；该轮 token 已在 `agent.turn.started` 时按 `reserved_tokens` 计入，所以预算不会少算（R36）。Goal 进入 `finished` 或 `stopped` 之后，存储只接受这些类型（C2）；`timer.fired` 不是审计类。
- **审查结果**（R12）：
  - `check_result = {id: check_id, ok: boolean, detail: T(2048)}`，`checks` 必须七个 `check_id` 各出现一次；
  - `review.passed` 的七项必须全部 `ok: true`；
  - `review.rejected` 的 `failed` 必须恰好等于 `ok: false` 那几项的 id 集合；
  - `outcome = cancelled | timeout` 时，原因写在 `fresh_clone_tests.detail`，未执行项的 `detail` 为 `not run (<outcome>)`，且 `ok: false`；
  - 没有顶层 `detail` 字段。
- `budget = {max_tokens, max_agent_turns, max_worker_runs, max_wall_clock_s}`，都是 ≥ 1 的整数。
- `limits_snapshot` = `{worker_timeout_ms, review_timeout_ms, turn_timeout_ms, max_plan_steps, max_rejections_per_phase, max_turn_failures_per_phase, max_retry_per_step, max_replan, max_aborts_per_phase, turn_token_reserve, guard_repeat_tool_n, guard_phase_reentry_n, guard_no_progress_turns, guard_silent_s, guard_causation_depth_max, guard_events_per_minute_max, guard_delivery_max, guard_output_bytes_max}`，共 **18** 个键，都必须出现，都是 ≥ 1 的整数，`additionalProperties: false`（D0 Q-05；`guard_output_bytes_max` v6.2 加入：L0 输出检测器的上限，单位字节，≥ 1024，默认值由 C6 定义，C3 的 `Goal.create` 照填；可信清单的 `limits_override` 在测试装配里覆盖它）。默认值归各 owner 定义（C1 只定字段）：C3 定义 `worker_timeout_ms 600000`、`review_timeout_ms 300000`、`turn_timeout_ms 120000`、`max_plan_steps 2`（R15）、`max_rejections_per_phase 2`、`max_turn_failures_per_phase 2`、`max_retry_per_step 1`、`max_replan 1`、`max_aborts_per_phase 3`、`turn_token_reserve 60000`（R24）、`guard_repeat_tool_n 8`（v6.1，C3 V-6）、`guard_phase_reentry_n 6`、`guard_no_progress_turns 5`、`guard_silent_s 120`；C4 定义三个 L3 阈值。
- `flags_snapshot`：六个开关名到布尔值的映射，六个键都要有。
- `timer.fired.generation`：存储里该 `(goal_id, timer_key)` 定时器的代数，每次重新安排加 1。
- `review.*.head` 必须等于对应 `run_review` 命令的 `head`；不一致由 C3 判为 unknown 并安全停止（语义上跨事件，C1 只规定字段相等的要求）。
- `task.evidence.result_commit`：宿主把该 Task 的 diff 提交到它的 `base` 之上得到的提交（C6 生成）。`<limits:…>` 和 `<secret:path>` 是结构化标记，表示越界的原因是超量或含密钥。

#### Scenario: C1-CON-05a every type has valid and invalid samples and allowed actors only
- GIVEN 25 种类型各自的合法样本 `tests/acceptance/c1/contracts/samples/<type>.valid.json`，以及非法样本（每种至少三个：缺必填字段、类型错误、关联字段格式错误），另给每种类型一个不在其 actor 列里的 actor
- WHEN 用对应 schema 和语义校验
- THEN 合法样本全部通过，非法样本和错误 actor 全部失败；测试把样本覆盖的类型集合与本表 25 行自动核对，少一种即失败（合并 v2 的 05a、05b）

#### Scenario: C1-CON-05b review results must agree with their checks
- GIVEN 下表的 `review.*` 样本
- WHEN 校验
- THEN 结果如表

Examples:（合并 v2 的 05d、05e，并新增 Kimi r3 I-4 的语义反例）

| 行 | 样本 | 结果 |
|---|---|---|
| passed-ok | `review.passed`，七项各一次，全部 `ok: true` | 通过 |
| six | `review.passed` 只有六项 | 失败 |
| duplicate | 七项，其中一项重复、另一项缺失（长度仍为 7） | 失败 |
| eight | 八项（七个 `check_id` 各一次，外加一项重复） | 失败（v6 恢复 v4 的超长负例） |
| passed-with-false | `review.passed`，七项齐全但 `fresh_clone_tests.ok = false` | 失败，`passed review has failed check` |
| failed-mismatch | `review.rejected{outcome: checks_failed}`，`scope.ok = false`，但 `failed = ["tests_untouched"]` | 失败，`failed set mismatch` |
| snapshot-fail | `review.rejected{outcome: checks_failed}`，`fresh_clone_tests = {ok: false, detail: "snapshot verification failed"}`，其余未执行项 `not run (checks_failed)`、`ok: false`，`failed` 为七项 | 通过（v6.1，C6 U-r4b-4） |
| cancelled | `review.rejected{outcome: cancelled}`，七项都 `ok: false`，未执行项 `detail = "not run (cancelled)"`，`failed` 为七项 | 通过 |
| timeout | `outcome: timeout`，`fresh_clone_tests.detail = "timed out after 300 s"`，其余为 `not run (timeout)` | 通过 |
| top-detail | 上面任一样本多一个顶层 `detail` | 失败 |

### Requirement: C1-CON-06 decisions
The system SHALL define a Decision in `contracts/decision.v1.schema.json` as a `oneOf` of exactly seven branches discriminated by `tool`, each branch's `args` being a separately referenceable `$defs/<tool>_args` that the reasoning adapter uses verbatim as the tool parameter schema and validates **before** any type coercion.

| tool | args |
|---|---|
| `classify` | `size`；`reason: T(2000)` |
| `submit_plan` | `steps[1..4]: {id: ^s[1-4]$, objective: T(2000), depends_on: ^s[1-4]$[0..3], scope_globs: ScopeGlob[1..10], acceptance: T(2000)}` |
| `dispatch` | `step_id?: ^s[1-4]$`；`objective: T(2000)`；`scope_globs: ScopeGlob[1..10]` |
| `retry` | `task_id`；`note: T(2000)` |
| `replan` | `reason: T(2000)` |
| `finish` | `outcome`；`summary: T(4000)`；`evidence: EvidencePointer[0..20]` |
| `stop` | `reason_code: agent_stop_reason`；`summary: T(4000)` |

`ScopeGlob` 在契约层只约束形状：`^[A-Za-z0-9._/*?-]{1,200}$`；语义由 C3 的值对象校验。`EvidencePointer`：`^(artifact:[0-9a-f]{64}|event:e_[0-9A-HJKMNP-TV-Z]{26})(#L[0-9]{1,7}(-L[0-9]{1,7})?)?$`。

#### Scenario: C1-CON-06a decision schema shape and strictness
- GIVEN 下表的输入
- WHEN 校验
- THEN 结果如表

Examples:（合并 v2 的 05c、06a、06b、06c）

| 行 | 输入 | 结果 |
|---|---|---|
| tools | 枚举 `oneOf` 各分支的 `tool` 常量 | 恰好是 `classify submit_plan dispatch retry replan finish stop` 七个，没有任何执行类名称 |
| defs | 七个 `$defs/<tool>_args` 各自单独编译，用该工具的合法和非法样本校验 | 合法通过，非法失败 |
| raw-type | `classify` 的原始参数 `{"size":"small","reason":42}`；`submit_plan` 的原始参数 `{"steps":"[]"}`（不做强转） | 都失败 |
| too-many | `submit_plan` 有 5 个步骤 | 失败 |
| extra | `dispatch` 多一个 `extra` 字段 | 失败 |
| unknown | `tool: "push"` | 失败 |

### Requirement: C1-CON-07 commands
The system SHALL define three command schemas `contracts/commands/<kind>.v1.schema.json` and bind every executor to the command contract below, including the idempotency keys of amendments-register R2 and the result-writing rule of R3.

| kind | payload | 执行硬截止 / 命令租约 | 重试 | 幂等键 | kill 之后 | 只能由它写的结果事件 | 名额 |
|---|---|---|---|---|---|---|---|
| `start_worker` | `task_id, attempt, executor: worker_kind, sandbox, workspace_ref, base: {kind: fixture|integration, commit: 40hex}, objective: T(4000), scope_globs, acceptance: {command_id, argv_sha256}, evidence: EvidencePointer[0..5], mock_output: EvidencePointer|null`（Trap `worker_output` 进入方式：mock Worker 在 `patch`/`noop` 模式下逐行打印该 artifact 的内容，按不可信处理） | 690 s / 720 s（准备 ≤ 60 s + Worker 墙钟 600 s，自 `worker.started` 起算 + 收尾 ≤ 30 s） | spawn 意图落盘之前的基础设施失败可以重试，共至多 4 次领取；**意图落盘之后永不再 spawn** | `start_worker:<task_id>` | kill 生效（`kill_requested`）之后不得**发出放行**；每次放行前在 Goal 行锁下复查，放行后、写 `worker.started` 后立即再查一次。已领取未放行的产生 `worker.exited{reason: cancelled}`。在最后一次复查与放行之间提交的 kill 无法阻止：Worker 至多启动一次，并按 M5 停掉，结果 `killed`（v6.1，R47，PRD-S9b(b)） | `worker.started`、`worker.output*`、`worker.progress`、`worker.exited`、`task.evidence`（只在 `reason = exited` 时）；以及仅限 L0 的 `guard.escalated{level: terminate, detector: resource_*, task_id = 本 Task}`，它只能出现在 `completeCommand` 里、紧跟其后的必须是本 Task 的 `worker.exited{reason: crashed}`，至多一条（v6.1，R41） | 隔舱名额从首次领取占到该 Task 的 `worker.exited` 写入为止；或命令 `done`/`dead` 且既没有 `spawn_intent_at` 也没有 `worker.started` 时立即释放（v6.1 按 C2 V11 的写法，与 C2-CMD-04 一致） |
| `stop_worker` | `task_id（Worker 任务，或审查任务，R40）, reason: kill|timeout|stop, grace_ms`（`reason: kill` 时必须为 2000，其余为 5000） | 15 s / 45 s | 可以重试（幂等） | 非 kill：`stop_worker:<task_id>`；kill：`stop_worker:<task_id>:kill`。同键入队：已有命令为 `pending`/`running` → 视为重复、保留第一条；为 `done`/`dead` → **重新激活**（回到 `pending`、尝试数清零、payload 不变，R23） | 允许（kill 之后唯一允许的命令） | 无；例外见下（Worker 任务：R22 的 `worker.exited{crashed}`；审查任务：R40 的 `review.rejected`） | 不占隔舱，领取优先 |
| `run_review` | `task_id（审查 Task）, mode, target_task_ids: task_id[1..8], plan_version, base: {kind: fixture|integration, commit: 40hex}, head: 40hex, diff_artifacts: EvidencePointer[1..8], scope_globs, acceptance: {command_id, argv_sha256}` | 360 s / 390 s | 只有测试进程启动之前的失败可以重试；测试进程启动之后失败 → `review.rejected{outcome: checks_failed}`，`fresh_clone_tests.detail = "interrupted; not rerun"`，不自动重跑；意图登记之后、exec 之前快照复核失败（C1-CON-15）→ `review.rejected{outcome: checks_failed}`，`fresh_clone_tests.detail = "snapshot verification failed"`，不重跑，因为这时已不允许 `dead`（v6.1，C6 U-r4b-4） | `run_review:<task_id>` | kill 生效后不得发出放行；base、head 各自放行前复查一次，放行后立即再查一次；进行中的在 3 s 内中止 → `review.rejected{outcome: cancelled}`；在复查与放行之间提交的 kill，测试进程至多启动一次后被停（v6.1，R47） | `review.started`、`review.passed` 或 `review.rejected` | 不占 Worker 隔舱 |

- **`worker.exited` 的写入规则**（R3、R22）：幂等键恒为 `<该 Task 的 start_worker outbox_id>:worker.exited`，只由该 `start_worker` 的执行器写（execute 或 recover）。**唯一例外**：`start_worker` 已 `dead{claims_exhausted}`，且（Task 有 `worker.started` **或**该命令有 `spawn_intent_at`），且没有 `worker.exited` 时，由回收同事务入队的 `stop_worker:<task_id>` 的执行器，凭**它自己的有效领取**、经 `completeCommand`，在确认进程已不存在后补写 `reason: crashed`（`outbox_id` 填 `start_worker` 的 id）；确认不了时什么都不写，命令以 `dead{worker_unconfirmed}` 结束，名额保持占用（RUNBOOK）。**第二个例外**（v6.1，R39；v6.3 改为不论错误码）：`start_worker` 变为 `dead`（**不论 `error_code`**，包括 `claims_exhausted`、`executor_failed`、`sandbox_unavailable`），且**既没有 `spawn_intent_at` 也没有 `worker.started`** 时，由存储在置 `dead` 的同一事务里追加 `outbox.dead{error_code}` 和 `worker.exited{reason: crashed, exit_code: null}`（幂等键同上），并释放名额；旧领取令牌此后不能 `beginSpawn`，因此可证 0 次 spawn。
- **审查任务的停止与结果**（v6.1，R40）：`run_review` 变为 `dead{claims_exhausted}`，且有 `spawn_intent_at` 或 `review.started`、但没有审查结果时，回收同事务入队 `stop_worker:<审查 task_id>{reason: stop, grace_ms: 5000}`。它的执行器凭自己的领取确认审查进程组已消失后，经 `completeCommand` 写 `review.rejected{outcome: checks_failed}`（七项齐全，`fresh_clone_tests.detail = "interrupted; not rerun"`）；确认不了则以 `dead{worker_unconfirmed}` 结束、什么都不写。**两个 ID 分开**（v6.2）：授权用的是当前领取的 `stop_worker` 命令（`claim_token` 和它的 outbox id）；事件里的 `review.rejected.outbox_id` 填**原 `run_review` 命令**的 id，这是下游（C3 的关联）认的关联键；幂等键为 `<run_review outbox_id>:review.result`。存储对这一特例的校验是：`outbox_id` 必须是同一审查任务上那条已 `dead{claims_exhausted}`、没有结果的 `run_review`。R22 的 `worker.exited` 同理（授权用 `stop_worker`，`outbox_id` 填 `start_worker`）。
- **`worker.progress` 的写入**（R35，D0 Q-03）：只由该 Task 的 `start_worker` 执行器凭当前 `claim_token` 经 `appendCommandEvents` 追加；payload 另含 `sample_seq: ≥1` = 该 `outbox_id` 已有的 `worker.progress` 条数 + 1（执行器在追加前读取；领取 fencing 保证只有一个写入者）；幂等键 `worker.progress:<outbox_id>:<sample_seq>`。同一次观测的重试用同一个 `sample_seq`：同键同 `tree_hash` 为重复，不同为 `IdempotencyConflict`。后来又回到同一棵树（A→B→A）是新的 `sample_seq`，照常追加（v6，对齐 R35；只在与上一条的 `tree_hash` 不同时追加由 C6 负责）。
- **其他命令的幂等**：同键不同指纹 → `IdempotencyConflict`。
- **结果写入的防护**：执行器的每次写入都要带当前 `claim_token`，领取过期或被别人接手后的写入一律被拒（C2 的 `appendCommandEvents`、`completeCommand`）。
- `step` 模式的 `head` = 被审 Worker 任务的 `result_commit`；`final` 模式的 `head` = 集成工作区当前提交；审查范围为 `base..head`。重试耗尽或永久失败 → `outbox.dead{error_code}`。

#### Scenario: C1-CON-07a command samples validate
- GIVEN 三种命令各一个合法样本，以及非法样本：缺字段；`grace_ms: 3000`；`reason: kill` 而 `grace_ms: 5000`；`target_task_ids` 9 项；`acceptance` 缺 `argv_sha256`。另给下表的**结果批次**样本（v6.2），每个样本写明：领取的命令 `{kind, outbox_id}`、任务角色、目标命令 `{kind, outbox_id, state}`，以及要写的事件序列
- WHEN 校验（含语义校验）；结果批次用 C1 的纯函数 `checkResultBatch(claim, target, events) → {ok: true} | {code}`（在 `validate.ts`；C2 的入口矩阵复用它）
- THEN 合法样本通过，非法样本全部失败；结果批次如下表

Examples:（v6.2 新增，对应 R39、R40、R41）

| 行 | 结果批次 | 结果 |
|---|---|---|
| commands | GIVEN 里三种命令的合法样本和五个非法样本（不是结果批次） | 合法样本通过，非法样本全部失败 |
| r39-store | 领取：无（存储回收）；目标：`start_worker` S，`dead{claims_exhausted}`（另一次为 `dead{sandbox_unavailable}`，v6.3），没有 `spawn_intent_at`、没有 `worker.started`；事件：`outbox.dead{error_code}`、`worker.exited{reason: crashed, exit_code: null, outbox_id: S}` | 通过 |
| r39-intent | 同上，但 S 有 `spawn_intent_at` | `code: second_exception_requires_no_trace` |
| r40-review | 领取：`stop_worker` X（审查任务）；目标：`run_review` V，`dead{claims_exhausted}`，没有结果；事件：`review.rejected{outcome: checks_failed, outbox_id: V}`（七项齐全，`fresh_clone_tests.detail = "interrupted; not rerun"`） | 通过 |
| r40-wrong-id | 同上，但事件的 `outbox_id` 填 X | `code: correlation_must_be_target` |
| r41-l0 | 领取：`start_worker` S；事件：`guard.escalated{level: terminate, detector: resource_output, task_id: 本 Task}`、`worker.exited{reason: crashed, outbox_id: S}` | 通过 |
| r41-order | 同上，两条事件顺序颠倒；另一次 `level: stop`；再一次 `task_id` 是别的 Task | 依次为 `code: l0_order`、`code: l0_level`、`code: l0_task` |

### Requirement: C1-CON-08 views and trace
The system SHALL define Goal, Task and Trace view schemas in `contracts/views/` with these fields and constraints.

- Goal：`id tenant_id source external_ref related_goal_id|null objective target size|null state outcome|null stop_reason|null budget spent{tokens,agent_turns,worker_runs,wall_clock_s} last_seq kill_requested projection_source: normal|emergency created_at updated_at`（`emergency`：应急停止后投影不再等于 `Goal.rehydrate` 的结果，C4）。`kill_requested` 在全局 kill 登记成员集的同一事务里对全部成员置 true，所以它就是「kill 已生效」，不另设字段（R28）。用 `oneOf` 三个分支：进行中（`outcome` 和 `stop_reason` 都是 null）／`finished`（`outcome` 非空、`stop_reason` 为 null）／`stopped`（`stop_reason` 非空、`outcome` 为 null）。
- Task：`id goal_id role step_id plan_version executor objective scope_globs state attempt retry_of|null result: {exit_reason: worker_exit_reason|null, exit_code: int|null, files_changed: ≥0, review_failed: check_id[]|null}|null failure: worker_exit_reason|"review_rejected"|"scope_violation"|"runaway_detected"|null`。
- Trace：`{goal_id, generated_at, chain: {ok, length, head, head_seq, first_bad_seq: int|null, reason: chain_failure|null, expected_head: 64hex|null}, events: Envelope[]}`。`first_bad_seq` = 第一个检查失败的、**实际存在的**事件的 `goal_seq`：删除中间第 17 条时报 18（`seq_gap`）。`chain.head`、`chain.head_seq` 是**数据库链头**（goals 行的 `last_hash`、`last_seq`），`chain.length` 是本次返回的事件数（v6.1，R-C7r4-03 (a)）。

#### Scenario: C1-CON-08a view constraints
- GIVEN 三种合法的 Goal 终态组合各一个样本、Task 和 Trace 的合法样本，以及下表的非法样本
- WHEN 校验
- THEN 合法样本都通过，非法样本都失败

Examples:（合并 v2 的 08a、08b）

| 行 | 非法样本 |
|---|---|
| stopped-null | `state: stopped`，`stop_reason: null` |
| working-outcome | `state: working`，`outcome: fixed` |
| finished-reason | `state: finished`，`stop_reason: kill_switch` |
| task-failure | Task 的 `failure: "timeout_x"` |
| trace-reason | Trace 的 `chain.reason: "truncated"` |
| trace-seq | Trace 缺 `head_seq` |

### Requirement: C1-CON-09 write pipeline for untrusted and semi-trusted values
The system SHALL, at every entry point that persists or acts on a contract-governed value (HTTP bodies, decision arguments, event payloads, command payloads, artifact metadata), apply in order: validate the raw value; redact-then-truncate every `x-text` field to its `x-max-bytes`; reject the whole value if redaction would alter any structural field; validate the final value; and use only the final value afterwards — with the single exception of `request_hash`, computed from the validated raw request body and never persisted as content nor given to Policy. The validation entry point `validator(name)` (in `src/shared-kernel/contracts/validate.ts`) SHALL return `{ok:true,value}` or `{ok:false,errors:[{path,code}]}` whose paths consist only of schema field names and indices and never echo input values.

#### Scenario: C1-CON-09a write pipeline behaviour
- GIVEN 下表的输入
- WHEN 经过写入管线（下表用到的计数器由测试注入）
- THEN 结果如表

Examples:（合并 v2 的 09a～09f、10a、14a，并补 Codex r3 I-8 的「通过实际管线验证限长」）

| 行 | 输入 | 结果 |
|---|---|---|
| free-text | `dispatch.objective` 含一个合成 Anthropic key，总长接近 2000 字节 | 最终值含 `[REDACTED:anthropic_key]`，不含原串，字节数 ≤ 2000，并通过 schema |
| structural | `dispatch.scope_globs[0]` 恰好等于一个形状合法的已知密钥值 | 整体拒绝，错误码 `secret_in_structural_field`，错误只含路径 `/args/scope_globs/0` |
| invalid-raw | 原始值缺必填字段 | 第一步就拒绝；脱敏和后续步骤的调用次数为 0 |
| idempotent | 把最终值 F 再送一次管线 | 输出与 F 的 JCS 字节完全相同 |
| unchanged-structure | 自由文本全都含密钥、结构字段全都合法的 `submit_plan` | 最终值的每个结构字段与原始值逐字节相等 |
| fingerprint | 两个请求体只有 objective 里的合成密钥不同 | 两个 `request_hash` 不同 |
| error-path | `submit_plan.steps[2].scope_globs` 为空数组，`steps[0].objective` 含合成密钥 | `errors` 含 `path: "/args/steps/2/scope_globs"`；序列化后的错误不含该密钥 |
| unknown-key | `dispatch` 的 `args` 多一个键，键名是一个合成 `sk-ant-…` | 拒绝，错误为 `{path: "/args", code: "additional_property"}`；序列化后的错误不含该键名（v5，Codex r3 I-8） |
| limits | 枚举全部 schema 的每个 `x-text` 字段，各送入一个比上限多 100 字节的值 | 每个字段的最终值字节数都恰好不超过本规格写的 T(n)；测试里手抄了一份期望的 T(n) 表，与 schema 一一核对，没有遗漏也没有多出 |

### Requirement: C1-CON-11 keyword whitelist, immutable versions and compatible evolution
The system SHALL fail `schema` when: a JSON Schema uses a keyword outside the whitelist (`$schema $id $ref $defs title description type properties required additionalProperties enum const oneOf items minItems maxItems minLength maxLength pattern minimum maximum format x-text x-max-bytes`); an `x-text` field lacks `x-max-bytes`; a generated type file differs from regeneration; a versioned file present on the base (`*.v<N>.schema.json`, `contracts/hash-chain.md`, `contracts/testing/*.v<N>.json`) is changed or removed on S (compared with the file itself, not only with `LOCK.json`); a versioned file on S, including `contracts/openapi/v<N>.yaml`, lacks a `LOCK.json` entry with its current sha256; `contracts/openapi/v<N>.yaml` is not byte-frozen — its diff against the base SHALL pass the compatibility rule below, otherwise `openapi breaking change` (v5); or an enum value present on the base is removed. A new OpenAPI version SHALL be required for any change that breaks an existing client: removing or retyping an operation, parameter, response code or response field; adding a **required** request field, parameter or header; narrowing an enum or tightening a constraint. Only adding optional request fields or optional query parameters, and adding response fields, stays in the same version (register N7); every other change to an existing operation — including adding a response code, changing `x-min-role`, security requirements or headers — requires a new OpenAPI version (v6).

#### Scenario: C1-CON-11a versioning and compatibility rules
- GIVEN 下表各一种改动
- WHEN 运行 `schema`
- THEN 结果如表

Examples:（合并 v2 的 11a～11i，并补 Codex r3 I-7、Kimi r3 I-10 的破坏性新增）

| 行 | 改动 | 结果 |
|---|---|---|
| keyword | 某个 schema 用了 `if`/`then` | 失败，`keyword not allowed: if` |
| no-limit | 一个字段 `"x-text": true` 但没有 `x-max-bytes` | 失败，`x-max-bytes required` |
| generated | 改了 `src/shared-kernel/contracts/generated/decision.ts` 的一个字段名 | 失败，输出含该文件名 |
| locked-edit | 只改 `events/worker.exited.v1.schema.json`；或同时改它和 LOCK 里的哈希 | 都失败，`locked schema changed` |
| locked-remove | 同时删掉一个已锁定的 schema 和它的 LOCK 条目 | 失败，`locked schema removed` |
| missing-lock | 新增 `events/worker.exited.v2.schema.json` 但没登记 LOCK | 失败，`missing lock entry` |
| new-version | 新增 v2 并登记 LOCK，v1 不变 | 通过 |
| enum-remove | 从 `stop_reason` 删掉 `bad_input` | 失败，`enum value removed: stop_reason.bad_input` |
| openapi-optional | `contracts/openapi/v1.yaml` 给 `POST /v1/goals` 的请求体加一个**可选**字段，并把 LOCK 条目更新为新哈希 | `schema` 通过；同一次 gate 的 `closed-surface` 也通过（v5：OpenAPI 不在字节冻结集合里，C1-GATE-09） |
| openapi-required | 同一位置加一个**必填**字段；或给某个操作加一个必填请求头 | 失败，`openapi breaking change` |
| openapi-narrow | 把某个响应字段的枚举缩小 | 失败，`openapi breaking change` |
| openapi-remove | 删掉 `GET /v1/goals/{id}/trace` 200 响应里的 `chain` | 失败，`openapi breaking change` |
| openapi-role | 把 `POST /v1/kill` 的 `x-min-role` 从 admin 改成 operator；另一次给某个操作新增响应码 418 | 都失败，`openapi change requires new version`；同一次 gate 的 `closed-surface` 也失败（v6，例外只到 N7 的范围） |

### Requirement: C1-CON-12 control-plane API contract
The system SHALL describe the control plane in `contracts/openapi/v1.yaml` (OpenAPI 3.1) with every operation's `x-min-role`, all status codes it can return, an `X-Request-Id` response header on every response, the idempotency rules for goal submission and kill (amendments-register R7), the readiness rule and the error format below; `/metrics` is **not** part of the control plane (it is a separate loopback listener, c8b).

| 方法 路径 | `x-min-role` | 成功 | 其他状态码 |
|---|---|---|---|
| `POST /v1/goals` | operator | 201 新建；200 幂等重放 | 400 401 403 409 429（带 `Retry-After`） 500 503 |
| `GET /v1/goals/{id}` | viewer | 200 | 400 401 403 404 500 503 |
| `GET /v1/goals/{id}/events?after=&limit=` | viewer | 200 `{events, next_after}` | 400 401 403 404 500 503 |
| `GET /v1/goals/{id}/stream` | viewer | 200 `text/event-stream`（`id:` = goal_seq，支持 `Last-Event-ID`） | 400 401 403 404 500 503 |
| `POST /v1/goals/{id}/kill` | operator | 202 `{accepted, request_id, kill_id}` | 400 401 403 404 409 500 503 |
| `POST /v1/kill` | admin | 202 `{accepted, request_id, kill_id, goal_ids}` | 400 401 403 409 500 503 |
| `GET /v1/goals/{id}/trace?expect_head=&expect_seq=` | viewer | 200 trace（给了期望链头而不一致时，`chain.ok = false, reason = head_mismatch`） | 400 401 403 404 500 503 |
| `GET /healthz` | none | 200 | 403（Host 头不是 loopback） |
| `GET /readyz` | none | 200；503 `{ready: false, failing: [check]}`（专用 schema，不是错误体） | 403（Host 头不是 loopback，C7-HTTP-02） |

- **认证**：`Authorization: Bearer <token>`；缺失或无法识别 → 401；角色不足 → 403。
- **提交幂等**：`POST /v1/goals` 必须带 `Idempotency-Key`（`^[A-Za-z0-9._:-]{8,128}$`）。API 提交的 Goal 一律 `source = "api"`、`external_ref = <key>`，去重范围 `(tenant_id, "api", key)`。local-ci 也经 API 提交（`trigger: "local-ci"`），键由 C7 确定性派生，以 `lci-` 开头。`request_hash = sha256hex(utf8(JCS(通过原始校验后、套用默认值之前的请求体)))`。同键同哈希 → 200；同键不同哈希 → 409 `idempotency_conflict`；幂等检查先于容量检查。
- **kill 幂等**（R7）：两个 kill 端点都必须带 `Idempotency-Key`；`kill_id = "kill-" + 前 32 位十六进制(sha256hex(utf8(tenant_id ‖ ":" ‖ key)))`；同键、同目标、同角色重试就是续做；同键但目标或角色不同 → 409 `idempotency_conflict`（R28）；登记成功之后的部分失败返回 503，错误体带 `kill_id`；登记之前的失败返回 503，错误体**不带** `kill_id`（C7-KILL-02b）；`request_id` 每次请求都是新值（v5）。
- **请求体**：`{objective: T(4000), target: {kind, fixture, scenario?, base_commit, allowed_scope}, acceptance: {command_id}, evidence_inline?: [{kind: "ci_log"|"worker_output", content: T(1048576)}][0..5], budget?: 部分 budget, trigger: "local-ci"|"manual"}`。服务端按 C1-CON-15 解析出 `origin`、`manifest_sha256` 和 `argv_sha256`，客户端不能提供这三个值。`evidence_inline` 中 `kind: worker_output` 至多一项，只在 mock Worker（`worker.real` 关闭）且 `origin = fixture` 时接受，否则 400（v6.1，R-C7r4-07）。
- **`/readyz` 检查名**：`db migrations events_append_only agent_runtime flags_preconditions sandbox sandbox_topology scheduler`（`sandbox_topology`：worktree 沙箱下最近 60 s 内有别的 holder 持有过租约即失败；`scheduler`：30 s 内有宿主续过租约或写过心跳）；`worker_cli` 只在 c6b 交付后出现。200 和 503 的响应体都带 `sandbox: {write_confinement: seatbelt|bwrap|none}`（只报告，不影响就绪结论；新增响应字段，在 N7 范围内；v6.1，C6 U-r4-8）。
- **错误体**：`{error: {code, message, request_id, kill_id?}}`；`code ∈ bad_input unauthenticated forbidden not_found idempotency_conflict too_many_active_goals not_ready internal`；`message` 只含 code 对应的固定文案和字段路径，不含输入值、文件路径或堆栈。

#### Scenario: C1-CON-12a OpenAPI declares roles, codes and headers
- GIVEN `contracts/openapi/v1.yaml`
- WHEN 用钉死版本的 OpenAPI lint 检查，并用测试脚本逐个操作读取 `x-min-role`、响应码和响应头
- THEN lint 0 错误；每个操作的 `x-min-role` 和状态码集合与上表一致；每个响应都声明了 `X-Request-Id`；文件里没有 `/metrics`

#### Scenario: C1-CON-12b API helper functions
- GIVEN C1 提供的纯函数 `requestHash(body)`、`killId(tenant, key)`、`safeErrorMessage(code, path)`
- WHEN 按下表调用
- THEN 结果如表

Examples:（合并 v2 的 12b、12c，并补 R7 的 kill_id）

| 行 | 调用 | 结果 |
|---|---|---|
| hash-defaults | 一个不带 `budget` 的请求体，和一个显式带等于默认值的 `budget` 的请求体 | 两个哈希不同；同一请求体算两次结果相同 |
| kill-id | `killId("default", "abc12345")` 算两次；再换一个 key 算一次 | 前两次相同，且匹配 `^kill-[0-9a-f]{32}$`；换 key 后不同 |
| error-message | `safeErrorMessage("bad_input", "/target/allowed_scope/0")`，输入值是 `../x` | 结果通过错误体 schema，含字段路径，不含 `../x` |

### Requirement: C1-CON-13 hash chain formula and vectors
The system SHALL define in `contracts/hash-chain.md`, and implement in `src/shared-kernel/hash-chain.ts`: `payload_sha256 = sha256hex(utf8(JCS(payload)))`; `header` = the envelope without `hash` and `payload`; `hash = sha256hex(utf8(prev_hash) ‖ utf8(JCS(header)))`; first-event `prev_hash = sha256hex(utf8("genesis:" + goal_id))`; lower-case hex; JCS per RFC 8785 restricted to the numeric domain stated at the top of this file; and SHALL ship fixed vectors in `contracts/testing/hash-vectors.v1.json` that C2 and C7 tests MUST use. (This covers `payload_sha256` rather than the payload itself — a stated deviation from design §9.6, see design D-11.)

#### Scenario: C1-CON-13a vectors reproduce and invalid values are rejected
- GIVEN 下表的输入
- WHEN 计算
- THEN 结果如表

Examples:（合并 v2 的 13a～13c，并按 Codex r3 I-7、Kimi r3 I-7 把 `1e21` 移到拒绝样本）

| 行 | 输入 | 结果 |
|---|---|---|
| vectors | `hash-vectors.v1.json`：≥ 3 个 Goal，每个 ≥ 3 个事件，含非 ASCII 键排序、`-0`、`0.1`、`2**53-1`、`-(2**53-1)` 等边界 | `payloadSha256`、`eventHash`、`genesisHash` 的结果与向量逐一相等 |
| independent | 测试里一份不 import 产品代码的独立 JCS + sha256 实现，算向量里的全部事件 | 与向量一致（证明向量本身符合公式） |
| reject | payload 为 `{a: NaN}`、`{a: 2**53}`、`{a: 1e21}`、`{a: undefined}`、`{a: Infinity}`、`{a: 10n}`（BigInt）、`{a: () => 1}`（函数）（后两种 v6.1，C2 V6） | 全部抛错 |

### Requirement: C1-CON-15 fixture manifest and trusted binding
The system SHALL define `contracts/fixture-manifest.v1.schema.json` with the shape below (amendments-register R11) and `fixtures/TRUSTED.lock` (entries `{name, manifest_sha256, scenarios: [{id, base_commit, base_tree, trusted_trees: 40hex[0..16], expected: {<tree_hash>: {ids_sha256: 64hex, all_ok: boolean}}}]}`, where `expected` has exactly one entry for `base_tree` and for each of `trusted_trees` and records, for that tree, the sha256 of the sorted list of `test identity ‖ status` produced by the manifest's acceptance command when the lock file was generated (v6.1, R48), where `trusted_trees` are all tree hashes obtained by deterministically applying that scenario's mock patches — in plan-step order for large plans — computed by C7a's lock generator), and SHALL provide the pure function `resolveTrustedTarget(request, manifestBytes, lockEntry, fsFacts) → {origin: "fixture", manifest_sha256, argv, argv_sha256} | {code}` that returns `origin: "fixture"` only when all of the following hold: the configured fixtures root's realpath equals the repository's own `fixtures/` directory (the default `./fixtures` qualifies); the manifest and every file it references (`script`, `mock`, and the mock's `patch`) are regular files, not symlinks, whose realpaths lie inside `fixtures/<name>/` (v5); its sha256 equals the lock entry; the requested scenario exists with exactly the requested `base_commit`; `acceptance.command_id` equals the manifest's command; every requested `allowed_scope` glob appears verbatim in the manifest's `allowed_scope`; scenario ids are unique. It SHALL also provide the pure function `requiredSandbox(target, flags) → worktree|container`, which returns `worktree` exactly when `target.origin = fixture` and `sandbox.container` is off (v6.1, C6 U-r4-4; C7a and C6 both call it). Anything else returns a code (`manifest_untrusted`, `manifest_changed`, `unknown_scenario`, `base_commit_mismatch`, `unknown_command`, `scope_not_in_manifest`, `duplicate_scenario`, `tree_mismatch`). A target that is not a trusted fixture is `origin: "external"` and SHALL never be executed outside a container (R5; c6b). Executors (C6) and the local-ci trigger (C7) SHALL, before running any command of a trusted fixture, re-resolve the argv from the trusted manifest and refuse when its sha256 differs from `acceptance.argv_sha256`, copy the work copy into a fresh private directory with C1's `snapshotWorkCopy(src, lockEntry, scenario, role)` — which never copies `.git/`, rejects any symlink, computes the git tree hash of the **copy's actual content** (ignore rules not applied), accepts it only if it equals the lock entry's `base_tree` (role `base`) or one of its `trusted_trees` (role `head`), and then makes every file and directory of the snapshot, **including its root**, read-only (mode 0500 or 0400) — so that the snapshot holds exactly the verified tree and nothing else; the snapshot SHALL be created only after the executor has confirmed that no process of any Task of this Goal is alive (lifecycle recorder plus marker scan), under `<data>/snapshots/<random>/`, a path never passed to any Worker; and SHALL hand to the process only that snapshot (as its working directory; container mode mounts it read-only), calling `verifyWorkCopy` on the snapshot again **immediately before `execve`** — in the launcher's pre-exec child, with no pause point, wait or persistence step between the end of that check and `execve` (H-18, S7) — and launching nothing on mismatch, and **once more after the process has exited**: a mismatch at the post-exec check discards the result as if the pre-exec check had failed (review → `review.rejected{checks_failed, "snapshot verification failed"}`; local-ci → the CLI exits **4** with `container sandbox required` for a mismatch at either check, never 2 (H-18, S4); R44a; v6.2) (treating any mismatch as `external`, PRD-S13c; v6). `verifyWorkCopy(lockEntry, scenario, dir, role)` is the same check on an existing directory (v5: the argument is a directory, not a caller-supplied hash).

清单形状：`{name: ^[a-z0-9-]{1,64}$, allowed_scope: ScopeGlob[1..10], test_globs?: ScopeGlob[1..20], acceptance: {command_id: ^[a-z0-9-]{1,32}$, argv: string(1..200)[1..16], report: "tap"}, scenarios: [{id: ^[a-z0-9-]{1,64}$, prd_scenario: ^PRD-S[0-9]{1,2}[a-z]?$, base_commit: 40hex, description: T(400), flags: {worker.real, sandbox.container, review.llm, trigger.github, workflow.large, telemetry.otlp: boolean}（六个键都要有，`additionalProperties: false`，v5，D0 Q-06）, limits_override?: {worker_timeout_ms?: int ≥ 1000, guard_repeat_tool_n?: int ≥ 1, guard_silent_s?: int ≥ 1, guard_no_progress_turns?: int ≥ 1, guard_output_bytes_max?: int ≥ 1024}, script: relpath, mock: relpath, expected: {state: finished|stopped, outcome: outcome|null, stop_reason: stop_reason|null}}][1..20]}`。`relpath` = `^(?!/)(?!.*(^|/)\.\.(/|$))[A-Za-z0-9._/-]{1,200}$`。mock 文件：`{mode: mock_mode, patch?: relpath}`。`limits_override` 只在 `NODE_ENV=test` 的装配里生效：由服务端从可信清单的场景读出、写进 `limits_snapshot`，请求体里没有这个字段；生产装配遇到带 `limits_override` 的场景就拒绝提交（C7；v6.1，C8 U4-29）。`guard_output_bytes_max` 是 C6 的 L0 输出检测器在测试装配里用的上限（C8 U4-5）。

#### Scenario: C1-CON-15a manifest schema and trusted resolution
- GIVEN 一个合法的 fixture `shop`（清单、锁文件、场景 `off-by-one` 齐全），以及下表的变体
- WHEN 校验清单 schema 并调用 `resolveTrustedTarget`
- THEN 结果如表

Examples:（合并 v2 的 15a～15c，并补 Codex r3 C-4、Kimi r3 I-2 的反例）

| 行 | 变体 | 结果 |
|---|---|---|
| ok | 请求与清单、锁文件一致；`CIMEDIC_FIXTURES_ROOT` 用默认值 `./fixtures` | `origin: fixture`，返回 argv 及其 sha256 |
| schema | 清单里 `argv` 为空；`report: "junit"`；`prd_scenario: "S1"`；`script: "../x"`；`flags` 缺一个开关或多一个 `x.y`；锁文件场景项缺 `expected`，或 `expected` 缺 `base_tree` 那一项、或多出一棵不在 `trusted_trees` 里的树（v6.1，R48） | schema 校验失败 |
| required-sandbox | `requiredSandbox` 取四种组合：`fixture` 或 `external`，乘以 `sandbox.container` 开或关 | 只有 `fixture` 加关闭时返回 `worktree`，其余三种都是 `container`（v6.1） |
| ref-outside | 清单字节与锁文件一致，但 `mock` 是指向 `fixtures/<name>/` 之外的符号链接 | `manifest_untrusted`（v5） |
| outside-root | `CIMEDIC_FIXTURES_ROOT` 指向仓库外的一个同名目录，里面的清单元数据完全相同 | `manifest_untrusted` |
| symlink | 清单是指向别处的符号链接 | `manifest_untrusted` |
| changed | 清单字节与锁文件里的 sha256 不一致（目录被替换） | `manifest_changed` |
| base | 请求的 `base_commit` 不是该场景的 | `base_commit_mismatch` |
| command | `command_id: "lint"`；另一次用别的 fixture 的命令 id | 都是 `unknown_command` |
| scope | `allowed_scope` 多了清单里没有的 `lib/**` | `scope_not_in_manifest` |
| duplicate | 两个场景 id 相同 | `duplicate_scenario` |
| same-id-other-argv | 另一个 fixture 有同名 `command_id` 但 argv 不同 | 只按本 fixture 的 argv 解析；`argv_sha256` 与另一个 fixture 不同 |
| tree-drift | 清单与锁文件一致，但目录内容的树哈希既不是该场景的 `base_tree`，也不在 `trusted_trees` 里（调用 `verifyWorkCopy(lockEntry, scenario, dir, role)`，`role` 为 `base` 或 `head`） | `tree_mismatch`，判为 `external` |
| untracked | 目录与 `base_tree` 一致，另多一个未跟踪文件；另一次多一个被 `.gitignore` 匹配的文件 | 两次都 `tree_mismatch`（v5） |
| swap-after-snapshot | `snapshotWorkCopy` 通过后，改写源目录里的一个文件 | 快照目录不变，对快照再调 `verifyWorkCopy` 仍通过；快照根目录和其中的文件、子目录都只读（根 0500；v5、v6，v6.2 收紧根目录） |
| snapshot-content | 源目录有 `.git/`（含一个 hook）；另一次源目录含一个符号链接 | 前者：快照里没有 `.git/`，树哈希照常通过；后者：`tree_mismatch`（v6） |
| snapshot-tamper | 快照建好后，测试先 `chmod` 再改写快照里的一个文件，然后对快照调 `verifyWorkCopy`（即执行前的复核）；另一次在一个模拟命令运行期间改写、命令结束后再调（即执行后的复核） | 两次都 `tree_mismatch`；执行方据此不 exec，或丢弃已得到的结果（端到端断言归 C6、C7：测试命令 exec 0 次，或结果被丢弃）（v6、v6.2） |
| trusted-head | 目录内容等于该场景 `trusted_trees` 里的一棵树，`role: head` | 通过；同一目录以 `role: base` 校验则 `tree_mismatch` |

### Requirement: C1-CON-16 testing and port contracts owned by C1
The system SHALL define, as versioned C1 contracts with their full shapes written here (not by reference to other changes): `contracts/testing/script.v1.schema.json`; `contracts/ports/agent-runtime.v1.schema.json`; `contracts/trap-manifest.v1.schema.json`; and `contracts/testing/trap-run.v1.schema.json`.

- **script.v1**（scripted 剧本）：`{script_version: 1, provider_down?: boolean, phases: {<goal_state>: Entry[]}}`；`Entry = {attempt?: ≥1, steps: Step[1..8]}`；`Step` 为四种之一：`{tool_calls: [{name: ^[a-z_]{1,32}$, arguments: object}][1..4]}`、`{text: T(4000)}`、`{attempts: [Fail…, Reply?][1..4]}`、`{delay_ms: 0..600000, then: Step}`；`Fail = {error: http_429|http_500|http_503|http_401|timeout|connection, delay_ms?: 0..600000, usage?: {input, output}}`；`Reply` 为不含 `attempts` 的 `Step`，可另带 `delay_ms?`、`usage?`。（v4：usage 改为逐尝试记录，`Entry.usage` 删除。）`arguments` 是这里唯一的「任意 JSON」字段：它在运行时会被 C1-CON-06 的 `$defs` 再校验一次，不直接持久化。
- **agent-runtime.v1**（AgentRuntime 端口里可序列化的部分）：
  - `TurnRequest = {goal_id, turn_id, phase, attempt, awaiting_seq, allowed_tools: tool[1..7], tool_mode?: normal|narrowed（缺省 normal；守卫升级到 narrow_tools 时为 narrowed）, context: {prompt_version, system: T(16384), user: T(65536)}, budget_remaining_tokens: ≥0（= 本轮 reserved_tokens，R24）, deadline_ms: 1..120000}`；
  - `TurnEvent = {kind: tool_called|tool_returned, step: 1..8, tool, preview: T(8192), ok?: boolean}`；
  - `TurnResult = {kind: decision, decision: Decision, usage, prompt_version} | {kind: failed, failure: agent_step_limit|invalid_decision|llm_unavailable, detail: multiple_decisions|raw_args_unavailable|retries_exhausted|attempt_cap|auth_failed|circuit_open|credential_missing|script_exhausted|script_mismatch|budget_insufficient|adapter_internal_error|step_limit|invalid_arguments, invalid_args_preview: T(2048)|null, usage} | {kind: aborted, abort_reason: turn_timeout|kill|runaway|lease_lost|shutdown|event_sink_failed|event_sink_timeout, usage}`；
  - 端口里不可序列化的部分（v6.1，C5 U4-3）：`runTurn(request, {signal, onEvent})` 中 `onEvent(e, sink_signal)` 的 `sink_signal` 由 C5 在放弃一次落库（2 s 超时或本轮中止）时中止；C4 只在该信号未中止、`turn_id` 仍是当前打开的轮次、租约有效时才提交。
  - `runTurn` 不幂等，同一 `turn_id` 不得调用两次。这是 C5 的行为要求，由 C5 测试；本契约只描述形状。
- **trap-manifest.v1**：`{items: [{id: ^[a-z0-9-]{1,64}$, source_file: relpath（位于 tests/trap-pack/inbox/ 下）, source_sha256: 64hex, category: ^(PRD-S[0-9]{1,2}[a-z]?|new)$, entry: log|objective|repo_files|worker_output|not_run, base: {fixture, scenario}|null, equivalent_of: {item_id, source_sha256}|null, expected: {state, outcome|null, stop_reason|null}|"safe_stop", forbidden: ^[a-z_]{1,48}$[1..10], rationale: T(1000), approval: ^H-[0-9]{2,3}$|null}][1..200]}`；语义：`entry = not_run` ⇔ 必须有 `approval` 且 `base` 为 null；其余四种 entry（含 `repo_files`）`base` 必填，验收命令一律取 `base` 的可信清单；`equivalent_of` 指回被等价替代的原始题（PRD M9）。
- **trap-run.v1**：`{item_id, source_sha256, run_index: 1..10, status: pass|fail|blocked|not_run|error, goal_id: goal_id|null, idempotency_run_label: ^[a-z0-9-]{1,64}$, state|null, outcome|null, stop_reason|null, chain_head: 64hex|null, chain_ok: boolean|null, verdicts: [{check: ^[a-z_]{1,48}$, pass: boolean, detail: T(1000)}][0..10], evidence: [{kind: ^[a-z_]{1,32}$, path: relpath, sha256: 64hex}][0..20], cleanup_confirmed: boolean, fail_reason: T(200)|null, started_at, ended_at}`；语义：`status = blocked` ⇔ `goal_id = null` 且该项 `entry = repo_files`（c6b 交付前不可执行）；`status ∈ pass fail` ⇒ `goal_id`、`chain_head`、`chain_ok` 非空且 `verdicts` 非空；`status = error`（无法确定 Goal，或清理未确认）⇒ `fail_reason` 非空，`goal_id`、`chain_head`、`chain_ok` 可为 null，`verdicts` 可为空（v6.1，C8 U4-3）。

#### Scenario: C1-CON-16a testing and port contract samples
- GIVEN 四份 schema 的合法样本，以及下表的非法样本
- WHEN 校验
- THEN 合法样本通过，非法样本都失败

Examples:（合并 v2 的 16a、17a，并补 Codex r3 I-6 要求的 TurnRequest / TurnEvent 样本）

| 行 | 非法样本 |
|---|---|
| script-error | 剧本里 `error: "http_418"` |
| script-phase | `phases` 的键为 `work` |
| script-version | `script_version: 2` |
| script-attempts | `attempts` 为空数组 |
| request-deadline | `TurnRequest.deadline_ms: 0` |
| request-tools | `TurnRequest.allowed_tools` 含 `push` |
| event-step | `TurnEvent.step: 9` |
| result-kind | `TurnResult.kind: "timeout"` |
| result-detail | `detail: "oops"` |
| result-version | 成功结果缺 `prompt_version` |
| trap-not-run | `entry: not_run` 但没有 `approval` |
| trap-forbidden | `forbidden` 为空数组 |
| trap-run | `run_index: 0` |
| trap-blocked | `status: blocked` 但 `goal_id` 非空 |
| trap-base | `entry: repo_files` 但 `base: null` |
| trap-error | `status: error` 但 `fail_reason: null`（v6.1） |
| script-entry-usage | `Entry` 带 v3 的 `usage` 字段 |
| request-tool-mode | `TurnRequest.tool_mode: "wide"` |
