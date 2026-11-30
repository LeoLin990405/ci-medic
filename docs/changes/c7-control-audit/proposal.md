PRD: docs/prd/ci-medic.md
change-type: feature

# C7 control-audit（C7a）— 提案（r4b）

版本坐标：C1 v6、PRD v5、amendments-register R1～R50。

**风险等级：高**（`03` §8.1 第 2 条鉴权/RBAC/密钥/隔离；第 3 条 kill 与审计链；第 5 条对外接口 API/CLI；第 8 条同时改动 4 个限界上下文：Control、Audit、Intake、Orchestration 的 application 层）。规格审计后须经 Leo 批准才能开工。

**本目录就是 C7a**（PRD §5 范围切分表、amendments-register R16）。依赖 C4 和 C5（scripted 运行时，D0 裁决 Q-C7-D-08）。合并顺序 C4、C5 → **C7a** → C6 → C7b → C8。kill 延迟与 spawn 交错的端到端 chaos（PRD-S9、S9b，M5）已按登记表 Q-C7-06 拆到独立的 change **`changes/c7b-kill-chaos/`**，单独计算哈希、单独审计、在 C6 之后合并。

**范围级别**：全部 A 级。B 级的 SSE 移到后续 change `c7c-sse`（R-C7r4-09，待 Leo 定）：v1 的 `GET /v1/goals/{id}/stream` 返回 503，monitor 只用轮询（C7-API-09）；轮询与将来的 SSE 共用同一个排空函数（design D-5）。

## 为什么做

1. **没有入口**：评委和演示都要「一条命令提交，之后不碰键盘」（设计稿 §3.1）。没有控制平面和 CLI，C8 的场景测试、Trap Pack、演示视频都无从谈起。
2. **没有刹车**：设计稿 §9.4 的紧急停止是 A 级要求。kill 必须能打断任何持有租约的宿主，并给出如实的副作用清单（PRD-S9、S9b，M5）。
3. **审计链只写不读**：C2 写下了哈希链，但没有导出、渲染和独立校验的工具；能改数据库的人可以重算整条链，所以导出时必须打印链头，供操作员在系统外保存（PRD M4）。
4. **触发器与 fixture 归属**：local-ci 触发器由 Planner 判给 C7（A8-4）。fixture 仓库原在 C8，但 C6 的评测需要它、C8 又依赖全部 change，形成合并环，所以 fixture 仓库、`fixtures/TRUSTED.lock`、`resetFixture` 移到 C7a（R16）。
5. **防失控守卫要能被看见**：设计稿 §11.1 的升级阶梯每一步都写 `guard.escalated`；操作员在 monitor 和 trace 里必须能看到守卫介入，以及 `runaway_detected` 的停止（R8）。

## 做什么

- **Control**：HTTP 控制平面，实现 C1-CON-12（`contracts/openapi/v1.yaml`），包括常数时间 token 比较、RBAC（从 `x-min-role` 读取）、`request_id`、Host 校验、读写超时分界、背压、幂等提交、提交时判定沙箱（PRD-S13、S13c）、事件分页与轮询跟随、`/healthz`、`/readyz`（含 `scheduler`、`sandbox`、`sandbox_topology` 检查）和优雅停机。CLI 提供 `local-ci`（及别名 `goal submit`）、`goal show`、`monitor`、`kill`、`trace`、`verify-trace`、`factories`，退出码表属于关闭面。两个装配入口（`src/main.ts`、`src/cli-main.ts`）的工厂（`ApiClientFactory`、`CommandRunnerFactory`）。
- **Orchestration application**：`GoalService`（submit、query、kill）。kill **只调用** C2 的 `requestKill(target, actor, kill_id, {audit})`（R4）。
- **Audit**：trace 导出（`trace.jsonl`、`trace.md`，含守卫介入一节）、`verify-trace`（区分事件末行、数据库链头、外部锚点三种链头）。
- **Intake**：local-ci 触发器，**在任何副作用之前**做信任判定（C1-CON-15 的 `resolveTrustedTarget` 和 `verifyWorkCopy`）；`--evidence-file`（A8-27）。fixture 仓库、`TRUSTED.lock` 与 `resetFixture`（R16）。
- kill 延迟的端到端 chaos 不在本 change（见 `c7b-kill-chaos`）。

## 明确不做

- `/metrics`（R13，c8b）；OTel 导出（c8b）。
- 容器沙箱与真实 Worker（c6b）。所以 v1 中，凡是需要容器的路径（外部目标、打开 `sandbox.container`），C7 一律按「容器不可用」处理：API 让 Goal 停在 `sandbox_unavailable`，local-ci 以退出码 4 拒绝。M5 的容器口径在 c6b 交付时补测（design D-3），本 change 只测进程组。
- `demo`、`trap`、`onboarding:check` 命令（C8）。
- 多租户鉴权、SSO、token 轮换；链头的自动外部上传。

## 依赖

C1 v6（契约、`resolveTrustedTarget`、`snapshotWorkCopy`、`verifyWorkCopy(…, role)`、纯函数 `requiredSandbox`、`killId`、`requestHash`、工厂辅助、`closed-surface`）；C2（`createGoal({…, artifacts: [{kind, sha256}]})`、`ArtifactStore.put`（带租约）、`requestKill`、`readSnapshot`、`recordOperatorAction`、`getArtifact`）；C3（`mergeBudget`、默认 Limits）；C5（`scripted` 运行时，C7a 的端到端验收用）；C4（Scheduler 处理 `operator.kill`、`resumeKill`、`beginSpawn` 与暂停钩子）；C7a 的生产路径和验收都不依赖 C6（`requiredSandbox` 改由 C1 交付，c6b 之前 container 恒不可用，C6 U-r4-4；design §3.1）。外部依赖：Fastify（MIT，版本开发时钉死，【待验证】）。

## 备选方案（整体）

- CLI 直连数据库、不做 HTTP：违反设计稿 §5.1，提交和 kill 绕过 RBAC。
- kill 只走状态机路径：延迟取决于有没有宿主醒着（design D-3）。
- trace 只在服务端校验：评委无法独立复核（D-6）。
- fixture 仍归 C8：合并环无法打破（R16）。

## 影响哪些契约

C7 只**消费** C1 v4 的契约；需要 C1/C2/C4/C6/C8 补的条目写在 `phase0/review/register-updates-c7.md`（r3）与 `register-updates-r4-c7.md`（r4）。CLI 参数和退出码是本 change 新建的**关闭面**（`03` §5.7）：发布后只增不改。
