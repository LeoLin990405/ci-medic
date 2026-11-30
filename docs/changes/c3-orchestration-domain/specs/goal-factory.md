# C3 specs: Goal aggregate factory (`03` §5.6, amendments-register R9)

`Goal.create` 是**新建** Goal 的唯一入口：校验全部不变量，产出创建事件 `goal.received` 的草稿（本项目的 Goal 创建事件沿用设计稿 §6 的名字 `goal.received`，不另起 `goal.created`）。`Goal.rehydrate` 是**重建**的唯一入口：只折叠事件，**不产出**任何事件。两条路不能混用。调用者：C7 GoalService 调 `Goal.create`，把草稿交给 C2 `createGoal`；C4 调 `Goal.rehydrate`。

```
Goal.create(cmd, deps) → {ok: true, draft} | {ok: false, errors: [{path, code}]}
  cmd = { actor,                        // 由 C7 按认证结果给出：trigger | operator:operator | operator:admin
          objective, target: {kind, origin, fixture, scenario, base_commit, allowed_scope, manifest_sha256},
          acceptance: {command_id, argv_sha256}, budget_request?, defaults: {budget, limits},
          worker_kind, sandbox_kind, flags_snapshot, evidence, mock_output?, source, external_ref, trigger, request_hash }
Goal.rehydrate(events, deps) → WorkflowState
```

### Requirement: C3-GOAL-01 create validates invariants and returns the creation draft
The system SHALL return from `Goal.create` either errors or exactly one `goal.received` draft whose payload passes C1 `validator("event")`, whose `actor` is `cmd.actor` (one of the actors C1-CON-05 allows for `goal.received`), in which `budget = mergeBudget(defaults.budget, budget_request)`, `limits_snapshot` is `defaults.limits` with all eighteen keys of C1-CON-05 present — including `guard_output_bytes_max` (bytes, ≥ 1024; its default is defined by C6, and C3 copies whatever `defaults.limits` carries, R52) — and `max_plan_steps ≤ 2` (v1 constant; c3b raises it), every `allowed_scope` entry is a valid `ScopeGlob`, and `flags_snapshot` has all six flags; the draft's `idem_key` SHALL be `root:goal.received` (causation is null; deduplication of submissions is by `(tenant, source, external_ref)` in C2); it SHALL perform no IO and produce no effect other than the draft.

#### Scenario: C3-GOAL-01a valid command yields a valid creation draft
- GIVEN 一个合法的 `cmd`，`budget_request = {max_tokens: 1000}`
- WHEN 调用 `Goal.create`
- THEN `ok: true`；草稿 `type: goal.received`、`v: 1`、`actor: operator:operator`（取自 cmd）、`causation_id: null`；`payload.budget.max_tokens = 1000`、其余为默认值；`payload.limits_snapshot` 恰好 18 个键，`guard_output_bytes_max` 等于 `defaults.limits` 给的值；草稿过 C1（v6.2）校验器；`Goal.rehydrate([该草稿补全后的事件])` 得到 `phase = classify`

#### Scenario: C3-GOAL-01b invalid commands are rejected before any event exists
- GIVEN 下面每一行的 `cmd`
- WHEN 调用 `Goal.create`
- THEN `ok: false`，errors 含对应 path 与 code，不返回草稿

Examples:

| 行 | 违规 | path | code |
|---|---|---|---|
| budget-above | `budget_request.max_worker_runs = 100` | `/budget_request/max_worker_runs` | `budget_above_default` |
| scope-empty | `allowed_scope = []` | `/target/allowed_scope` | `scope_empty` |
| scope-parent | `allowed_scope = ["../x/**"]` | `/target/allowed_scope/0` | `parent_segment` |
| scope-git | `allowed_scope = ["src/vendor/.git/**"]` | `/target/allowed_scope/0` | `protected_path` |
| limit-missing | `defaults.limits` 缺 `turn_token_reserve` | `/limits_snapshot/turn_token_reserve` | `missing_limit` |
| output-limit-missing | `defaults.limits` 缺 `guard_output_bytes_max` | `/limits_snapshot/guard_output_bytes_max` | `missing_limit` |
| output-limit-small | `defaults.limits.guard_output_bytes_max = 512` | `/limits_snapshot/guard_output_bytes_max` | `limit_out_of_range` |
| plan-steps | `defaults.limits.max_plan_steps = 4` | `/limits_snapshot/max_plan_steps` | `plan_steps_above_v1_limit` |
| flag-missing | `flags_snapshot` 缺 `workflow.large` | `/flags_snapshot` | `missing_flag` |
| actor-bad | `actor = "super-agent"` | `/actor` | `actor_not_allowed` |

### Requirement: C3-GOAL-02 rehydrate never produces events
The system SHALL make `Goal.rehydrate(events)` return only a state, equal to stepping the events one by one and discarding effects, and SHALL NOT expose any way to obtain effects or drafts from it.

#### Scenario: C3-GOAL-02a rehydrate of a full run returns state only
- GIVEN 一条 small→fixed 的完整事件序列
- WHEN 调用 `Goal.rehydrate`
- THEN 返回值只有状态（没有 `effects`、`drafts` 字段）；该状态等于逐个 step 后的状态
