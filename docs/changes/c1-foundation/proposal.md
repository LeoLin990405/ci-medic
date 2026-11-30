PRD: docs/prd/ci-medic.md
change-type: feature

# C1 foundation — 提案（v6.4）

**风险等级：高**。按 `03` §8.1 机械判定，触发条目有：
- 第 2 条：密钥与隔离（gate 隔离、Redactor）；
- 第 5 条：对外接口（contracts、OpenAPI、CLI 退出码）；
- 第 6 条：把宪章与流程规则落成 gate；
- 第 7 条：新增外部依赖与镜像。

规格审计 MERGE 后，须经 Leo 批准才能开工。

v6.3 → v6.4（H-18 接缝，最后一轮，之后冻结）：外部验收的签发改为只依据 runner 自己 `wait` 到的退出状态；写明录像如何交给验收进程；执行快照的权威复核放在 `execve` 紧前；local-ci 无论执行前后不符都退出 4。场景名不变。见 `reports/planner-response-seam-20261128-0030.md`。

v6.2 → v6.3：R39 的第二个例外改为不论错误码一律补写（登记表 R39 的口径统一）；场景名不变。见 `reports/planner-response-r4b3-20261127-2100.md`。

v6.1 → v6.2（H-12，r4b 复核之后的第二遍）：重定 R49（外部验收改在专用账号下执行，由 runner 签发）；`limits_snapshot` 改为 18 个键；R40 的两个 ID；C1-CON-07a 的结果批次样本；脱敏的重叠规则；gate 工具每次重新安装；快照的执行后复核。场景名不变，仍是 53 个。见 `reports/planner-response-r4b2-20261127-2052.md`。

v6 → v6.1（H-12，r4b，只修 Critical）：落实登记表分派来的 R39、R40、R41、R47、R48、R49，吸收 18 条登记项与 C6 的 U-r4b-4；场景名不变，仍是 53 个。见 `reports/planner-response-r4b-20261127-2040.md`。

v5 → v6（第 4 轮审计 r4 之后；仍然最小化）：关闭 r4 的三条 Critical（自检与正式 runner 的权限边界、执行快照只含已校验输入并在启动前复核、超长 userinfo 安全关闭），处理 Important；场景名一个没改，53 个。见 `reports/planner-response-r5-20261127-1517.md`。

v4 → v5（第 4 轮最小修订；开发者 Grok 与测试者 Claude 已按 v4 = `997a3de7…` 开工）：处理两份 Codex r3 审计的全部 Critical / Important 和 D0 的 12 条 QUESTION；场景数不变（53）。逐条与「v4 → v5 变更清单」见 `reports/planner-response-r4-20261127-1449.md`，D0 裁决见 `reports/planner-rulings-D0-20261127-1449.md`。

v3 → v4（H-07，只吸收 C2～C8 第 3 轮的契约增量，不送审计）：逐条见 `reports/planner-response-r4-*.md`，裁决见 amendments-register R22～R36。要点：
- R3 例外扩展到「只有 spawn 意图」；
- 停止键完成后可重新激活；
- token 先预留、再结算（`reserved_tokens`、`turn_token_reserve`）；
- 新增事件 `worker.progress`（共 25 种）、`worker.output.tool_signature`、L0 资源检测器、`adapter_error`；
- `TRUSTED.lock` 增加 `trusted_trees`；
- Trap schema 补字段；
- 场景数仍是 53。

v2 → v3 的变化，逐条对照见 `reports/planner-response-r3-*.md`：
- gate 改为**可信 runner 启动、驱动掌握判定方法、gate 面变更需要双审放行、合并时现场重跑**；
- 吸收设计稿 v2.1 的新内容：§11.1 防失控守卫（`runaway_detected`、`guard.escalated`）、§4.1 工厂装配，以及 `03` §5.6 工厂模式、§5.7 开闭原则（`closed-surface`、`core-touch`）；
- 跨 change 契约按 `phase0/review/amendments-register.md` 的 R1～R15 统一；
- 范围按 H-05 收窄，场景从 156 个合并为 53 个。合并后覆盖不减，对照表见 planner-response。

## 为什么做

后面七个 change 要并行开发、分别审计。没有一个先行的骨架，会出四类问题：

1. **边界靠自觉会烂掉**：设计稿 §4.4 有 7 个限界上下文；`03` §4 要求它们之间只经公开入口或领域事件交互；`03` §5.6 要求所有适配器都由工厂创建。
2. **契约各写各的**：阶段 0 已经实际发生过。C2～C8 共提出约 195 条契约增量，其中至少 15 处互相冲突（见 amendments-register R1～R15）。
3. **gate 后补等于没有**：而且 gate 会执行候选代码，必须先保证候选代码改不了判定方法、伪造不了回执、读不到宿主凭证。
4. **同一个概念两个名字**：GLOSSARY 和 `glossary` 检查要从第一天就在。

## 做什么（全部是 A 级）

- **仓库骨架**：设计稿 §13 的目录、两个装配入口、精确钉死的依赖、`.nvmrc`、strict tsconfig、MIT LICENSE、`.gitignore`、`.env.example`、`.agentware.toml`、`docs/GLOSSARY.md`、`docs/CHARTER.md`、`fixtures/TRUSTED.lock`（初始为空表）。
- **`arch` 规则与工厂**：上下文边界、层方向、pi 只能在 Reasoning 适配器里、具体适配器只能经工厂 import；工厂辅助和 C1 五个端口的工厂。
- **gate 17 步**：由 `gate/driver/` 驱动，可信 runner 启动；候选代码在一次性容器里执行；每次运行自建一次性 Postgres；回执脱敏并扫描；场景精确映射；红绿证明只看新增用例并记录原因；`closed-surface`、`core-touch`。
- **contracts v1**：ID、枚举、信封与 25 种事件、决定（7 种）、命令（3 种）、视图、OpenAPI、fixture 清单与可信绑定、剧本、AgentRuntime 端口、Trap 清单与运行记录、哈希链公式与测试向量、版本锁与兼容规则。
- **写入管线**：区分结构字段和自由文本字段。
- **配置与开关**：配置三层、zod、完整键表；开关用 OpenFeature，启动时求值并冻结。
- **日志与 Redactor**：结构化日志；批量与流式语义一致的 Redactor；`wrapUntrusted`；Telemetry 端口（console、none）；SecretProvider；Clock 端口；各端口的 fake。

## 明确不做

- 存储、调度、推理、执行、审查、控制平面、Intake 的实现（C2～C8）。C1 只交付它们共用的契约和 shared-kernel 纯函数。
- `verifyChain`（C2 交付）；`ScopeGlob`、`Scope`、保护路径表（C3 交付，C1 只放桩函数）。
- B 级（H-05，见 design D-13），契约形状保留，只是暂不打开实现：
  - SQLite 适配器 → `c2b-sqlite`；
  - 容器沙箱和真实 Worker → `c6b-container-sandbox`；
  - OTel 导出和 `/metrics` → `c8b-otel-metrics`；
  - large 计划的 3～4 步 → `c3b-large-plan-4-steps`。
- 保留策略：推迟，v1 的 payload 永不为空（design D-7）。

## 依赖

没有前置 change。外部依赖和镜像见 design.md §6。**gate 需要 Docker，以及按 digest 钉死的 Node、Postgres 两个镜像和 gitleaks；下载需 Leo 批准。**

## 备选方案（整体）

- gate 就地运行，或用候选里的入口：r1、r3 两轮审计都判为 Critical，见 design D-3。
- 用 Nx、Turborepo 管上下文边界：功能过剩；dependency-cruiser 加工厂规则就足够。
- 契约以 zod 为源：见 design D-2。
- 拆成 C1a、C1b：不拆，理由见 design §2 第 5.3 行。

## 影响哪些契约

C1 **创建** contracts v1，是全部契约的源头。之后对 contracts 的任何改动都是高风险的对外接口改动，并且是关闭面（`03` §5.7）：只能新增版本，不能修改。

| 契约 | 主要使用者 |
|---|---|
| `contracts/ids.schema.json`、`enums.schema.json` | 全部 |
| `contracts/decision.v1.schema.json` | C3、C5 |
| `contracts/commands/<kind>.v1.schema.json` | C4、C6 |
| `contracts/events/envelope.v1.schema.json`、`events/<type>.v1.schema.json`（25 种） | C2～C8 |
| `contracts/views/{goal,task,trace}.v1.schema.json` | C2、C7 |
| `contracts/openapi/v1.yaml` | C7、C8 |
| `contracts/fixture-manifest.v1.schema.json`、`fixtures/TRUSTED.lock` 格式 | C6、C7、C8 |
| `contracts/testing/script.v1.schema.json`、`contracts/ports/agent-runtime.v1.schema.json` | C3、C4、C5、C8 |
| `contracts/trap-manifest.v1.schema.json`、`contracts/testing/trap-run.v1.schema.json` | C8 |
| `contracts/hash-chain.md`、`contracts/testing/hash-vectors.v1.json` | C2、C7 |
| `contracts/LOCK.json` | gate |
| 配置键、开关（`.env.example`、`config.flags`） | 全部 |
