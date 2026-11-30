PRD: docs/prd/ci-medic.md

# C6 execution-review — 提案（v4b）

**风险等级：高**（`03` §8.1 第 2 条隔离与密钥；第 3 条 kill；第 5 条对外接口——执行器行为、fixture 信任绑定、契约增量；第 8 条同时改动 Execution、Review、shared-kernel 三个上下文）。规格获 Leo 批准后才能开工。

## 为什么做

C4 把「启动 Worker」「停止 Worker」「跑审查」变成了 outbox 命令，C6 负责真正执行它们，兑现设计稿 §0 的两件事：**宿主自己算 diff、自己跑测试，不采信 Worker 自报**（§5.5）；**独立审查者在干净副本里复跑测试**（§5.6）。另外两条硬指标也落在 C6：kill 后 3 s 内进程消失（M5、§9.4），以及同一个 Task 永远不会有两个 Worker（M8、§7.4）。C6 还负责 §11.1 防失控守卫的 L0 硬限制。

## 做什么（v3 只保留 A 级，H-05、登记表 R15）

- **Execution 上下文**（`src/execution/`）：TaskRun 聚合；`start_worker`、`stop_worker` 两个执行器，实现 C4 的执行器端口（`execute`、`recover`、`cleanup`），只通过 `ctx.beginSpawn`、`ctx.appendProgress`（= C2 `appendCommandEvents`）、`ctx.assertLive`、`ctx.onWake` 与存储交互（R1）；**启动器**（`src/execution/launcher.js`，本仓库代码）：按 C4 的两段式启动等待放行，放行后 fork Worker 到新进程组并留下做监督者，执行 L0 限制、记录进程生命周期、宿主死亡时 1 s 内结束 Worker；macOS 上用 `sandbox-exec` 把 Worker 的写入限制在工作区（纵深防御，实测见 `phase0/REPORT.md`「开发启动与权限实测」）；**mock Worker** 九种模式；**worktree 沙箱**（无 `.git` 的导出目录，只运行仓库自带、已登记的内容）；宿主侧快照、判定、`result_commit`、集成仓库；`runCommandInSandbox`（只支持 worktree）。
- **Review 上下文**（`src/review/`）：ReviewRun 聚合；`run_review` 执行器；七项确定性检查；**可信侧验收**：测试文件取自 `base`，按测试身份逐个核对结果（R19），并且本次运行的结果必须复现 `TRUSTED.lock` 里为该树预先登记的期望结果——通过与否以代码审查时确定的期望为准，不以被测进程这一次的输出为准。
- **工厂**（`03` §5.6、R9）：`WorkerRunnerFactory`（`mock`、`fake`）、`SandboxFactory`（`worktree`、`fake`）；持有资源的对象（启动器进程、工作区）返回 `dispose`，挂在每 Goal 作用域上（作用域本身由 C4 创建）。
- 开关：`worker.real`、`sandbox.container` 在 C6 中都没有实现：`worker.real` 打开时，工厂找不到 `claude-code` 这个 kind，启动失败（`factory_unknown_kind`，退出码 78）；`sandbox.container` 同理。

## 明确不做（移到后续 change `c6b-container-sandbox`，阶段 0 只有存根）

- 容器沙箱、出口代理预检、真实 Worker（Claude Code 适配器、Worker 提示词拼装、`--bare` 等参数、设置比对、付费验收）。理由：真实 Worker 只能在 container 里跑（v2 已定，审计 v1 两份 Critical：worktree 与宿主同 UID，没有操作系统边界），而容器沙箱在设计稿 §16.1 是 B 级。**后果**：c6b 不交付，A 级「一个真实 Worker」就是缺项，PRD-S14 和 M3 无法验收；按 REPORT 问题 6 如实报告（待 Leo 定）。
- Codex Worker（R14：设置 `CIMEDIC_WORKER_KIND=codex` 即启动失败 78）。
- LLM 审查（C 级）；「任务明确允许修改测试」（v1 不提供，`tests_untouched` 总是生效）。
- fixture 仓库、`fixtures/TRUSTED.lock`、`resetFixture`：归 C7a（R16）。C6 只读它们。

## 依赖

C1 v4（契约、写入管线、流式脱敏、工厂规则、fixture 清单与 `resolveTrustedTarget`/`verifyWorkCopy`）、C2（`beginSpawn`、`appendCommandEvents`、`completeCommand`、`findCommandByIdemKey`、artifact）、C3（`shared-kernel/scope`；状态机对结果事件、`guard.escalated` 的处理）、C4（执行器端口、每 Goal 作用域、Dispatcher 提交 Completion）、C7a（fixture 仓库、`TRUSTED.lock`（含 `trusted_trees` 与期望结果）、shared-kernel 中的 `requiredSandbox`）。合并顺序：C4 → C7a → C6 → C7b → C8（R16）。外部：`git`（宿主机）、Node 26（启动器与 mock）。

## 备选方案

- 用 `git worktree` 给 Worker：共享 `.git`，Worker 植入的 hooks/`core.fsmonitor` 会在宿主执行 git 时运行。改用导出目录（design D-2）。
- 不要启动器，执行器直接 spawn Worker：宿主崩溃后 Worker 成为孤儿，只能等恢复者扫描；启动器把「宿主死亡 → Worker 1 s 内结束」做成了生命周期上限（C4 design D-2 同一结论）。
- 审查信任候选输出的 TAP 汇总：候选源码可以伪造（审计 v2 C-2）。改为：worktree 只执行已登记的树，测试文件取自 base，按身份核对（design D-5）。

## 影响哪些契约

v3 提出的 U1～U4（`trusted_trees`、`tool_signature`、`resource_*` 检测器、`worker.progress`）已在 C1 v4 落地（R25、R26、R35）。v4 的新增见 `phase0/review/register-updates-r4-c6.md`：`TRUSTED.lock` 为每棵登记树记录期望结果；`requiredSandbox` 改由 C7a 在 shared-kernel 交付（解开 C7a ↔ C6 的合并环）；C4 文字里「启动器 exec Worker」与 `meta/` 路径的两处对齐；C4-DSP-06 的 `cancelled` 仍待 C4 改为 `killed`（U5）。
