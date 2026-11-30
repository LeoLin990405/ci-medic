# 变更规格目录（阶段 0）

写于 2026-11-26，按 `01-DESIGN.md` v2.1 和 `03-开发范式.md` v2 编写。每个 `<change-id>/` 是设计稿 §16.2 的一个 change。开赛后原样搬进参赛仓库 `docs/changes/`（届时译成英文；译文要重新审计，见 REPORT 待定问题）。

| change-id | 设计稿 §16.2 | 依赖 | 风险 | 评测 |
|---|---|---|---|---|
| `c1-foundation` | 骨架、gate（含 arch/glossary/scenario-map/red-green）、contracts v1、GLOSSARY、配置和开关、日志、Redactor | — | 高 | 不涉及 |
| `c2-event-store` | Store 端口、Postgres/SQLite 适配器、迁移、契约与并发测试 | C1 | 高 | 不涉及 |
| `c3-orchestration-domain` | Goal 聚合与不变量、状态机、Policy、Budget、值对象 | C1 | 高 | 不涉及（理由见其 eval.md） |
| `c4-scheduler-outbox` | Scheduler、租约 fencing、定时器、OutboxDispatcher、chaos | C2, C3 | 高 | 不涉及 |
| `c5-reasoning` | pi 适配器（ACL）、scripted 适配器、ContextBuilder、决定工具、隔离测试 | C3 | 高 | **要，E0 先行** |
| `c6-execution-review` | TaskRun、WorkerRunner（mock + 一个真实 CLI）、Sandbox、ReviewRun | C4 | 高 | 要（修复成功率） |
| `c7-control-audit` | HTTP API、RBAC、kill、monitor、trace/verify、operator_audit | C4 | 高 | 不涉及 |
| `c8-ship` | fixture 场景、Trap Pack、OTel/metrics、compose、文档、onboarding、视频 | 全部 | 高 | 要（Trap Pack、整体） |

## 每个 change 的文件（`03` §3.2）

```
<change-id>/
  proposal.md            第一行 PRD: docs/prd/ci-medic.md；为什么、做什么、不做什么、依赖、备选方案、风险等级
  design.md              §1 原则逐条对照；§5 工程实践逐条对照；涉及的每个端口的超时/重试/取消/降级；
                         重大选型五问；DDD：涉及的聚合和不变量
  specs/<capability>.md  ### Requirement: + The system SHALL + #### Scenario: (GIVEN/WHEN/THEN)
  eval.md                质量需求；不涉及就写「不涉及」并说明理由
  tasks.md               一张统一编号的清单：T（验收测试）、E（评测）、D（开发）、A（审计和归档）
  reports/               各角色报告、审计意见（不计入聚合哈希）
```

## 命名

- 需求：`### Requirement: <ID> <英文短名>`，ID 形如 `C2-SEQ-01`。下一行是一句 `The system SHALL …`。
- 场景：`#### Scenario: <ID><字母> <英文短名>`，例如 `#### Scenario: C2-SEQ-01a contiguous sequence after three transactions`。**场景名全仓库唯一**；验收测试的名字或 describe 里写 `Scenario: <完整场景名>`，gate 的 `scenario-map` 按行首 `#### Scenario:` 提取并逐个匹配（C1-GATE-04）。
- 失败路径和降级路径各自单独成为场景，场景名里带 `fails`/`degraded`/`rejects` 等词，便于审计统计。
- 统计需求和场景数时只匹配行首 `^### Requirement` 和 `^#### Scenario`（`03` §10）。

## 聚合哈希（审计绑定的版本）

对 `03` §3 的口径补充一处（REPORT 待定问题）：**`reports/` 不计入哈希**，否则写入审计报告本身就会改变哈希。

```
cd <change-id> && find . -type f -name '*.md' -not -path './reports/*' -print0 \
  | LC_ALL=C sort -z | xargs -0 cat | shasum -a 256
```

审计报告第二行写 `spec-hash: <64 位十六进制>`。规格任何一个字节改了，之前的审计结论作废，两个审计者都要重审。

## 评测结果放哪里

eval 的结果（E0、E1 的数字、题目版本、提交号、抽读的轨迹）写在 `reports/eval-E<n>-<YYYYMMDD-HHMM>.md`，**不计入聚合哈希**；`eval.md` 只写题目、判分器、门槛和「结果见 reports/eval-E*」的指引。否则把 E1 结果写进 `eval.md` 会让规格审计绑定的哈希失效。归档时 `reports/` 随 change 目录一起移动，视为满足 `03` §8.4 第 3 条「评测结果记在 eval.md 末尾」（REPORT 待定问题，A-C5-15）。

## 跨 change 约定

- **契约唯一来源是 C1 的 `contracts/`**（C1 `specs/contracts-v1.md`）。别的 change 引用写「C1-CON-xx」，不另起字段定义；需要新字段，在自己 proposal 的「影响哪些契约」里写明，并作为对 contracts 的增量提出（只增不改，`v` 递增）。阶段 0 中发现的增量先记进 `phase0/review/amendments.md`，由 Planner 合进 C1 后重审。
- **词汇以 `phase0/docs/GLOSSARY.md` 为准**。
- **时间一律取数据库时钟**；进程本地时钟只用于进程内超时兜底。
- **测试只写临时目录**（`03` §12）。
- npm script 名由 C1 定义（C1-GATE-01）；后续 change 只能新增，不能改已有脚本的语义。
