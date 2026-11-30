# C3 orchestration-domain — tasks

一张清单，按生命周期顺序（`03` §8.2）。「角色」列是该任务的唯一执行角色。证据写进 `reports/<role>-<task>-<YYYYMMDD-HHMM>.md`。依赖 C1 已合并；与 C2 并行。代码在 `src/orchestration/domain/`（含 `ids.ts`、`goal.ts`、`runaway.ts`）和 `src/shared-kernel/scope/`；单元测试在 `tests/unit/orchestration/`，验收测试在 `tests/acceptance/c3/`。

**公开入口**（验收测试只能经这两处调用）：`src/orchestration/index.ts` 导出 `Goal`（`create`、`rehydrate`）、`step`、`projection`、`allowedTools`、`emergencyStop`、`check`、`scanOverreach`、`detectRunaway`、`mergeBudget`、`deriveId`、`Budget`、`Spent`；`src/shared-kernel/scope/index.ts` 导出 `ScopeGlob`、`Scope`、`matches`。

**测试辅助**（测试者在 `tests/` 下自建）：事件 builders（`03` §5.6 的测试数据工厂：每种事件一个函数，默认值合法，自动填 id、seq、ts、causation、关联字段与 `outbox.enqueued` 登记）；测试用 sha256（`node:crypto`）；effects 收集器（逐个 `step`——`Goal.rehydrate` 不产出 effects，凡断言 effects 的测试都必须逐步 step）。

**证据命令的写法**：表格单元里的 `\|` 是 Markdown 转义，实际命令里是 `|`（D8 的 `-t "INV-GOAL|runaway"`）；含 `*` 的路径在 zsh 下要加单引号（例如 `'tests/unit/orchestration/goal*'`），否则无匹配时 zsh 会报 `no matches found`。

**带 `Examples:` 的场景**：每张示例表第一列 `行` 是稳定、表内唯一的行标识；每一行是一个独立的测试用例，测试名为 `Scenario: <场景名> [<行标识>]`（C1-GATE-04：场景名精确匹配，`[<row>]` 集合必须等于表的行标识集合）。

| ID | 角色 | 内容 | 验收标准 | 证据命令 |
|---|---|---|---|---|
| A0 | Leo | 高风险批准；裁决 Q-C3-01（eval 归属与顺序）、Q-C3-02（large 每步 retry）、Q-C3-03（不设金额预算） | DECISIONS.md 有记录 | — |
| T1 | 测试者 | 按每个 `#### Scenario:` 及其每一行示例写验收测试；矩阵期望表从 C3-SM-03 表**手写**并注明来源；凡涉及 effects 的用例把草稿和命令交给 C1 校验器（C3-SM-10a）；级联按 C3-SM-03 的单步语义由测试级联器喂回 | 可信 runner 的 `scenario-map` 步骤对 C3 的 58 个场景名逐一命中，且每张示例表的 `[<row>]` 集合完全相等（报告贴输出） | `node <runner>/gate/driver/index.mjs --repo . --sha "$(git rev-parse HEAD)"`（看 `scenario-map` 步） |
| T2 | 测试者 | 在基线（C1 已合并、C3 未开始）上运行，贴原始输出 | 全部 failed，失败原因是用例内的 `NotImplemented`（C1 的 `index.ts` 桩，C3-A9）或断言失败；没有收集或 import 错误；通过+失败+跳过+todo=收集总数 | `npx vitest run tests/acceptance/c3 --reporter=json` |
| D0 | 开发者 | 读规格，提 QUESTION | 每条有编号、问题、推荐答案；涉及 Policy/安全的标「停等」 | 报告贴 QUESTION 列表 |
| D1 | 开发者 | `Goal.create`/`Goal.rehydrate`、`projection`、`allowedTools`（含收窄） | Canon TDD 证据（测试清单 + 每个新测试的红、绿） | `npx vitest run tests/unit/orchestration/goal*` |
| D2 | 开发者 | `ScopeGlob`、`Scope.permits`、包含判定、保护表、`Spent`/`Scope` 值对象 | 同上 | `npx vitest run tests/unit/orchestration/scope*` |
| D3 | 开发者 | `Budget`、`mergeBudget`、token 预留与结算、`worker_runs` 计数点、上限表 | 同上 | `npx vitest run tests/unit/orchestration/budget*` |
| D4 | 开发者 | `deriveId` | 同上；固定向量由测试者提供 | `npx vitest run tests/unit/orchestration/ids*` |
| D5 | 开发者 | 关联分类、命令登记、审查预期 head、轮次所有权、持久化超时 | 同上 | `npx vitest run tests/unit/orchestration/correlation*` |
| D6 | 开发者 | Policy 规则表、越权模式表（C3-POL-08 的七个名字）、`scanOverreach`、优先级 | 同上；与 D2–D4 合为**提交段 1**，单独两审；最终一次合并（design §2） | `npx vitest run tests/unit/orchestration/policy` |
| D7 | 开发者 | `step`：转移表 55 行、统一出口、`emergencyStop(facts, …)`、草稿与命令载荷（含 `mock_output`）、idem_key、快照参数与 2 步上限、集成快照、kill 键、守卫反应 | 同上 | `npx vitest run tests/unit/orchestration/workflow` |
| D8 | 开发者 | `detectRunaway`：四个检测器（结构签名、`worker.progress`）、全 Goal 单调阶梯与锁定；INV-GOAL-1..7 各一条单元测试 | 同上；七条不变量测试名含 `INV-GOAL-n` | `npx vitest run tests/unit/orchestration -t "INV-GOAL\|runaway"` |
| D9 | 开发者 | 自检：可信 runner gate 全绿（含 red-green、closed-surface、core-touch）；开全新子 Agent 对抗自审，Important 全部修完；开发报告 | 回执末行为 PASS | `node <runner>/gate/driver/index.mjs --repo . --sha "$(git rev-parse HEAD)"` |
| A1 | 审计者①② | 代码审计（绑定 SHA）：逐条打勾「需求→场景→示例→测试→代码」；随机抽 3 个新单测在其实现前的提交上重跑须失败；做下面的变异检查 | 两人都 MERGE | 审计报告 |
| A2 | 开发者 → PM | 归档（`03` §8.4）放进被审计的同一个提交；PM 在可信 runner 上对该 SHA 跑 gate、满足 `03` §8.3 后合并，并在 main 上重跑 gate（流程同 C1 tasks A2–A4） | 两份回执都是 PASS；归档与代码同一个合并 | `node <runner>/gate/driver/index.mjs --repo . --sha <S>` |

**不属于 C3 验收的检查**（不计入 T2 的基线红，由 C1 回归或 gate 承担）：形状非法的 glob 在 C1 写入管线被拒（C1-CON-06/09）；orchestration 不重新定义 C1 的值对象（`gate:arch` + ESLint `no-restricted-syntax`，D2 附证据）。

## 变异检查（A1 必做，结果写进审计报告）

1. `max_rejections_per_phase` 的比较从「第 2 次」改成「第 3 次」→ C3-SM-03a `[r18]` 必须失败。
2. 越权命中时对 `dispatch` 只标记不拒绝 → C3-POL-08a 必须失败。
3. 删掉转移表第 29 行（`scope_ok = false`）→ C3-SM-03a `[r29]` 和 C3-SM-03b 对应格必须失败。
4. 在 `matches` 里让 `*` 跨越 `/` → C3-SCOPE-02a 必须失败。
5. 关联分类不比较 `outbox_id` 或审查 `head` → C3-COR-01b `[exit-wrong-command]`、`[review-wrong-head-step]` 必须失败。
6. `aborted` 清除 awaiting 或改用失败事件的 seq → C3-COR-02a `[aborted-keeps]` 必须失败。
7. 包含判定改成「G 的任一路径被 A 匹配即可」→ C3-SCOPE-03a `[outside]` 必须失败。
8. 审查超时后不让审查任务退役 → C3-COR-01a `[review-late-recover]` 必须失败。
9. `permits` 先规范化路径再匹配 → C3-SCOPE-02b `[non-canonical]` 必须失败。
10. 证据在 `worker.exited` 之前也被采纳 → C3-SM-07b `[evidence-before-exit]` 必须失败；`claims_exhausted` 死信直接进入 recover → `[dead-intent-only]` 必须失败。
11. `terminating = runaway` 的任务退出后进入 recover 或直接停止 → C3-SM-12a `[exit]`、C3-SM-12b `[worker-l2]` 必须失败。
12. 计费改成「每条结果都累加」或定时器失败退还预留 → C3-BUD-02a `[duplicate-same]`、`[timer-no-refund]` 必须失败。
13. `silent` 不把心跳算作输出 → C3-RUN-01b `[heartbeat]` 必须失败；阶梯不锁定 → C3-RUN-02a `[latched-after-exit]` 必须失败。

## 完成定义

`03` §8.3 五条与 §8.4 四条全部满足；INV-GOAL-1..7 都有测试；矩阵期望表注明人工编写；`register-updates-c3.md` 中标为「必须」的条目已由对应 change 合入。
