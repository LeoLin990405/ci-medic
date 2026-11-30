# C3 specs: L2 progress detection (design §11.1, amendments-register R8, R25, R35)

```
detectRunaway(state, limits, now_ts) → null
  | { detector, level: guard_level, observed, threshold, task_id|null, turn_id|null }
```

纯函数，签名按 R25 采纳的三参数；`now_ts` 是与事件信封 `ts` 同格式的 ISO-8601 UTC 字符串（`YYYY-MM-DDTHH:MM:SS.mmmZ`，取数据库时钟），函数内部换算毫秒差（D0 Q-C3-D-11）。C4 在每次推进后、以及持有租约期间每秒调用一次（传数据库时间 `now_ts`），按返回的 `level` 执行升级阶梯并追加 `guard.escalated`；状态机对 `guard.escalated` 的反应见 C3-SM-12。L0 的 `resource_*` 事件由 C6 写，L3 由 C4 写，它们只经状态机（#48、#49）与本函数的「阶梯锁定」发生关系。

**签名**（只用结构字段，R25）：Super-agent 工具调用 = `sha256(tool ‖ "\n" ‖ agent.tool.called.args_preview)`（C5 保证同样的调用得到逐字节相同的预览，被截断的预览带完整参数文本的哈希后缀，所以长参数不会因截断而被误判为重复，C5 U4-8）；Worker 工具调用 = `worker.output.tool_signature`（C6 计算；为 null 的行不是工具调用，例如 `hang` 的心跳）。**不解析自由文本**。

**「有进展」**（GLOSSARY Progress，R35）：阶段推进到一个不同的、非 `recover`/终态的阶段；当前 Worker 任务的 `worker.progress`（树哈希变化）；`review.passed`。仅有 `worker.output`（含心跳）不算。

### Requirement: C3-RUN-01 four L2 detectors
The system SHALL report, checking in the order `silent`, `repeat_tool_signature`, `no_progress`, `phase_reentry` and returning the first that fires:

| detector | 触发条件 | 阈值（`limits_snapshot`，默认） |
|---|---|---|
| `silent` | 当前 Worker 任务 running，且 `now_ts − max(worker.started.ts, 最后一条 worker.output.ts, 最后一条 worker.progress.ts) ≥ guard_silent_s × 1000`（心跳行算输出；改文件而无日志的 Worker 也不算静默，D0 Q-C3-D-03） | `guard_silent_s` 120 |
| `repeat_tool_signature` | Super-agent：按 `(detector, phase_entry_seq)` 计——当前阶段这次进入以来（跨该阶段内的多轮，换了 `turn_id` 也不归零，C8 U4-21），签名相同的 `agent.tool.called` 达到 N 次；Worker：当前任务最近 N 条 `tool_signature ≠ null` 的 `worker.output` 签名全部相同 | `guard_repeat_tool_n` **8**（一个阶段正常最多 5 轮——2 次 aborted、1 次拒绝、1 次失败、1 次成功——每轮开头各调一次 `get_goal` 也不会触发；register-updates-r4-c3 V-6） |
| `no_progress` | 自上次「有进展」以来的 `agent.turn.started` 数 ≥ M | `guard_no_progress_turns` 5 |
| `phase_reentry` | 当前阶段在本 Goal 内被进入（产出 `attempt = 1` 的 `need_decision`）的次数 ≥ N | `guard_phase_reentry_n` 6 |

and SHALL return null when none fires and the ladder is not latched (C3-RUN-02), or when the Goal is terminal. Once a `narrow_tools` level is recorded, `projection.guard_narrowed` stays true until the Goal is terminal (it is never cleared by later progress).

#### Scenario: C3-RUN-01a each detector fires on its pattern
- GIVEN 默认阈值与下面每一行的事件序列
- WHEN 调用 `detectRunaway`
- THEN 返回所列 detector，`observed ≥ threshold`

Examples:

| 行 | 事件序列 | detector |
|---|---|---|
| silent | Worker t running，`worker.started` 在 121 s 前，之后没有任何 `worker.output`（PRD-S15b `silent_hang`） | `silent`，`task_id: t` |
| worker-loop | Worker t 连续 8 条 `worker.output`，`tool_signature` 都是同一个值（PRD-S15 `loop_tool`） | `repeat_tool_signature`，`task_id: t` |
| agent-loop | `classify` 阶段 3 轮里共 8 次 `agent.tool.called(get_goal)`，`args_preview` 逐字节相同（PRD-S15d） | `repeat_tool_signature`，`turn_id` 为最后一次所在轮 |
| no-progress | 5 个 `agent.turn.started`，其间只有 `policy.rejected`、`agent.turn.failed(aborted)`，没有进展 | `no_progress` |
| reentry | `dispatch` 阶段被进入第 6 次（构造的长序列） | `phase_reentry` |

#### Scenario: C3-RUN-01b progressing or quiet-but-legitimate runs never fire
- GIVEN 默认阈值与下面每一行
- WHEN 在序列的每一步之后调用 `detectRunaway`
- THEN 每一步都返回 null（强杀次数 = 0 的前提，PRD-S15c、M10 反例）

Examples:

| 行 | 事件序列 |
|---|---|
| heartbeat | Worker 运行 9 分钟，每 10 s 一条心跳 `worker.output`（`tool_signature: null`，`hang` 模式，C8 U8-13） |
| slow-progress | Worker 运行接近墙钟上限，每 2 s 输出不同的日志，期间有 3 条 `worker.progress`（树哈希每次都变，`slow_progress` 模式，PRD-S15c） |
| small | small→fixed 完整序列（3 轮，classify、dispatch、finalize 各进入一次） |
| large | large 两步 + 一次 replan 的完整序列 |
| reviewing | Worker 已退出、正在 `reviewing`（没有 running Worker，`silent` 不适用），审查耗时 4 分钟 |
| text-lookalike | Worker 连续 8 条 `worker.output` 的**文本**相同但 `tool_signature` 都为 null |
| agent-normal-reads | `classify` 阶段 5 轮（2 次 aborted、1 次拒绝、1 次失败、1 次成功），每轮开头各调一次 `get_goal` |

### Requirement: C3-RUN-02 escalation level progression is monotonic and latched
The system SHALL track a Super-agent-side episode by `(detector, phase_entry_seq)` and a Worker-side episode by `(detector, task_id)` (C8 U4-21), and SHALL return as `level` the next level after the **highest** `guard.escalated` level already recorded in the Goal by an L2 or L3 detector (L3 written by C4; R25: never lower than a recorded level, so a new episode continues from that level rather than restarting), in the order `warn → narrow_tools → abort → terminate → revoke_lease → stop`, starting at `warn`, so the returned level is never lower than any recorded L2 or L3 level; **L0 (`resource_*`) events written by C6 never take part in the ladder**: they are not counted as recorded levels and never latch it, and while any Worker task has `terminating = runaway` set by an L0 detector without its `worker.exited` folded yet, the function SHALL return null — the paired `worker.exited` is already persisted in the same batch (R41) and ends the Goal when folded, even if a scheduler batch boundary or a restart falls between the two events; once a level ≥ `abort` has been recorded by an L2 detector the ladder is **latched**: the function keeps returning the next level (with the detector of that latched episode) even if no detector fires any more, until `stop` is recorded, after which the Goal is terminal and the function returns null.

#### Scenario: C3-RUN-02a ladder advances one level per recorded escalation and finishes once latched
- GIVEN 下面每一行
- WHEN 每追加一条 C4（或 C6）写入的 `guard.escalated` 后调用 `detectRunaway`
- THEN 结果如表

Examples:

| 行 | 情形 | 返回的 level 序列 |
|---|---|---|
| full | Worker t 一直处于 `silent` 条件 | `warn`、`narrow_tools`、`abort`、`terminate`、`revoke_lease`、`stop`，`stop` 记录之后为 null |
| latched-after-exit | 已记录 `terminate`，随后 t 的 `worker.exited(killed)`（`silent` 不再成立） | 仍返回 `revoke_lease`，再返回 `stop`（M10：最后一条是 `stop`） |
| cross-detector | 已记录 `narrow_tools`（detector `repeat_tool_signature`），随后另一检测器 `no_progress` 触发 | 返回 `abort`（不从 `warn` 重来） |
| resource | C6 在同一批里写入 `guard.escalated{terminate, resource_output}` 与 `worker.exited{crashed}`（PRD-S15e，R41），两条都已折叠 | Goal 已 `stopped(runaway_detected)`，返回 null（L0 不追加 `stop`） |
| l0-cross-batch | 同上，但调度批次切在两条之间：只折叠了 `guard.escalated{terminate, resource_output}`，`worker.exited` 还没折叠 | 返回 null（不返回 `revoke_lease`；L0 不参与阶梯） |
| l0-restart | 同上的切点上宿主崩溃，新宿主 `Goal.rehydrate` 到游标后调用 | 返回 null；随后折叠 `worker.exited{crashed}` → `stopped(runaway_detected)`，全程只有那一条 `guard.escalated` |
| clears-before-abort | 记录 `warn` 后，Worker 恢复输出、`silent` 不再成立 | 返回 null（未锁定，不继续升级） |
