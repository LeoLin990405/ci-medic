PRD: docs/prd/ci-medic.md
change-type: feature

# C8 ship — 提案（v4）

**风险等级：高**（`03` §8.1 第 2 条隔离：Trap Pack 不可信输入的执行边界；第 5 条对外接口：新 CLI 命令、`.env.example`；第 7 条新增外部依赖与费用：postgres 镜像、评测花费；第 8 条装配跨 3 个以上上下文）。规格须经两名审计（Codex ×2，H-08～H-11）和 Leo 批准才能开工。

## 为什么做

C1～C7 交付组件和不变量；评委看到的是「照 README 15 分钟跑起来、3 分钟无人值守视频、Trap Pack 每一项都说得清」。比赛硬规则（`00` §1）里这几条只能在装配层兑现。PRD v4 §5 把 M1a、M1b、M6、M7、M9、M10 和 PRD-S1～S8（含 S3b、S3c、S8b、S8c）、S11、S15～S15e 交给 C8。C8 没有自己的端口，不建工厂（R32）。

## 做什么（只保留 A 级，H-05）

- **fixture 场景的端到端测试**：`specs/scenarios.md`，scripted + mock Worker + 真调度，Postgres；防失控守卫四类场景（S15、S15b、S15d、S15e）加反例 S15c（M10）；`scenario:coverage` 逐条精确计数。fixture 仓库本身归 C7a（R16、R-C7-09），C8 只调用 C7a 的 `resetFixture`，并在 design 附录 A 给出每个场景对 fixture 的要求。
- **Trap Pack**：清单与收件对账、执行边界（文本类进入方式运行，`repo_files` 记 `blocked` 随 c6b）、可恢复的运行槽、运行证据、由记录生成并完整复核的 `RESULTS.md`。
- **compose 的 Postgres 主路径**：`postgres`、`migrate`、`host`、`postgres-test`；host 镜像；quickstart（Node 26 + Docker）；`setup`。
- **四份文档**：README、AGENT.md、SAFETY.md、THREAT-MODEL.md（另含 RUNBOOK 演练、`.env.example`）。
- **上手与演示**：`onboarding:check`、`demo`、录制证据。
- **评测**：eval.md（M1a、M1b、M9、M10、M7 门禁；M2、M6 参考；M3 随 c6b）；评测者由 `coord/DECISIONS.md` 指定（当前 StepFun）。
- **提交材料**：`release:check`、FORM-DRAFT.md（由 Leo 提交）。

## 明确不做（移出本 change）

| 内容 | 去向 | 理由 |
|---|---|---|
| OTel 导出、`/metrics` 监听器、遥测投影器 | **`c8b-otel-metrics`**（B 级，存根已建） | H-05：B 级移出；审计 v2 的 OTel/metrics 发现（Codex I-8/I-9、Kimi I-5/I-6）随之转入 c8b |
| 容器沙箱、出口代理与自检、Worker 镜像、本机 host + 容器路径、真实 Worker | **c6b**（R15） | 真实 Worker 只在 container 里跑 |
| 依赖 c6b 的场景与 e2e：PRD-S12、S14、M3（S1/S3 真 Worker 各 ≥ 1 次 fixed）、`repo_files` Trap 项的执行 | **随 c6b**：PRD-S12、S14 的场景写在 c6b 的规格里（U4-7）；C8 不用 worktree 冒充 PRD-S14（C6 U10）；M3 的评测任务在 tasks A5 | 同上 |
| SQLite、只装 Node 的 quickstart | c2b | R15 |
| fixture 仓库、`TRUSTED.lock`、`resetFixture`、local-ci | C7a / C7（R16、A7-9） | 打破合并环 |
| PRD-S9/S9b（kill，现在在 `c7b-kill-chaos`）、S10（篡改，C7）、S13 系列（C7）、S16（C6） | PRD §4.2 的 owner | 不重复测试；C8 规格不引用 C7b 的场景 |
| 副本接管演示（旧 C8-CMP-04） | 删除（C4 chaos 覆盖） | Kimi v2 I-11：45 s 场景证明不了 Worker 恢复 |
| 提交表单、公开仓库、截止后推送 | Leo | `00` §4 |

## 依赖

C1～C7 全部 A 级合并（合并顺序见 PRD §5：…→ C6 → C7b → C8）。C8 需要的他方增量写在 `phase0/review/register-updates-c8.md`，由 Planner 合进登记表。

## 备选方案

- **继续把 OTel、metrics、容器路径放在 C8**：范围过大，审计 v1/v2 的大部分发现都集中在这些 B 级内容上。不选（H-05）。
- **Trap `repo_files` 在 worktree 里跑**：违反 PRD v4 §4 前提。不选。
- **按四批合并**：违反 `03` §14。不选；单次合并。

## 体量与合并

去掉 B 级之后，C8 代码估计 600～800 行（不含文档和测试数据）。仍可能略超 `03` §5.3 的 600 行；不拆分的理由是各部分共用同一批端到端场景和同一个装配入口。单次合并、单一基线；代码审计按提交顺序分三段审（场景 → Trap → 部署/文档/上手/发布）。超 600 行的例外需 Leo 批准（REPORT 待定问题）。

## 影响哪些契约（都以增量提出，见 `register-updates-c8.md`）

| 类型 | 内容 |
|---|---|
| C1 契约 | 已在 C1 v4 落实：`equivalent_of`、trap-run 的 `status` 等字段、守卫阈值覆盖、`slow_progress`、`mock_output`；第 4 轮新增：trap-run 的 `error` 状态（U4-3）、`flood_output` 与 L0 输出上限覆盖（U4-5）、外部验收由可信 runner 的 `external` 子命令签发并计入 `scenario-map`（R49，C1-GATE-04） |
| C7 | local-ci 的预构建请求与 `goal submit --request-file`（U4-2）；`--objective-file`、`--worker-output-file`（U8-9、U8-4） |
| 配置 | 无新 `CIMEDIC_*` 键；compose 变量 `PG_OWNER_PASSWORD`、`PG_APP_PASSWORD`；`setup` 写入 `DATABASE_URL`、`MIGRATION_DATABASE_URL`（D-2）；`.env.example` 默认 provider `anthropic`（D-1），不列 `CIMEDIC_TEST_*`（D-5） |
| CLI / npm scripts（只新增） | `demo`、`trap run|report`、`setup`、`quickstart`（`--detach`、`--stop`）、`onboarding:check`、`scenario:coverage`、`trap:check [--m9]`、`docs:check`、`runbook:drill`、`release:check --code-sha`、`eval`；退出码一律用 C7-CLI-01 的表（R33） |
| 扩展点（`03` §5.7） | 全部是新增：新场景是 fixture 清单里的数据（C7a）；新 Trap 项是清单数据；新命令在 CLI 命令表里注册；不修改任何已有实现和 domain 文件（`core-touch` 应为 0） |
