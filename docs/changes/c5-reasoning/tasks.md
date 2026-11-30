# C5 reasoning — tasks（v4）

**角色分配（H-08～H-11）**：开发者 = Gemini；测试者 = Claude（全新会话，只给规格）；评测者 = MiniMax（`mcode exec`）；审计者 ①② = Codex（两个独立会话）；Planner = 本规格作者。

一张清单，按生命周期顺序（`03` §8.2）。「角色」列是唯一执行角色；同一 change 中一个 Agent 只担一个角色。报告写进 `reports/<role>-<task>-<YYYYMMDD-HHMM>.md`。前置：C1、C3 已合并；D7（store-view）需要 C2 已合并——**C5 合并必须包含 D7 及其在 C2 Postgres 适配器上的契约测试**，不能缺项合并。

| ID | 角色 | 内容 | 验收标准 | 证据命令 |
|---|---|---|---|---|
| A0 | 审计者①② | 规格审计（绑定聚合哈希） | 两人都 MERGE | `changes/README.md` 的哈希命令 |
| A0b | Leo | 高风险批准；批准评测模型、provider、eval 费用上限；裁决 R34（费用维度） | DECISIONS.md 有记录 | — |
| T1 | 测试者 | 按每个 `#### Scenario:` 写验收测试，放 `tests/acceptance/c5/`，测试名**精确**写成 `Scenario: <完整场景名>`，`Examples` 表的每一行写成 `Scenario: <完整场景名> [<行名>]`（C1-GATE-04 的格式），行名集合与表中行名完全相同。入口按场景类别：运行时、上下文、工具 → `src/reasoning/index.ts`（经 `importOrFail`）；pi 内部故障注入 → `src/reasoning/testing.ts`；启动退出码 → `src/main.ts` 测试装配；真实 provider 路径 → 本地 HTTP 录制服务；C5-GV-01 → C2 Postgres 适配器。不看实现代码 | 按完整场景名与行名逐个核对：规格里每个行首 `#### Scenario:` 和每个 Examples 行都有精确同名的测试（报告贴两份清单的 diff，应为空）；`npm run gate:scenario-map` 通过 | `npx vitest list tests/acceptance/c5 --json` |
| T2 | 测试者 | 在基线（C5 开发前的 main，已含 C1/C3）上运行，贴原始输出 | 干净的红：每个用例 failed、无收集错误；通过+失败+跳过+todo=收集总数。C5 不重测 C1 已交付的行为（如 C1-ARCH-06 的 import 限制），所以不存在「基线上已绿」的 C5 场景 | `npx vitest run tests/acceptance/c5 --reporter=json` |
| E0 | 评测者（MiniMax，`mcode exec`） | 交付 eval.md §3.3 的生成脚本与输出哈希、28 道剧集题、32 道单轮题、golden（含 M1a 七条互不重叠的反向 golden 与密钥 diff golden）、判分器、评测台入口；校准；基线运行 | 校准 100%；基线逐题 `fail(runtime_unavailable)`，M1b = 0、M2 = 0；写 `reports/eval-E0-*.md` | `npm run eval:c5 -- --baseline` |
| D0 | 开发者 | 读规格，提 QUESTION；先对 design.md §5「待验证」各项做小样实测并贴结果：faux 导入路径；`message_end`/`toolcall_end` 是否给出强转前原始参数；`finishTurn` 的 end；`prepareRequest` 能否整体替换消息；`env: {}` 是否屏蔽环境；顺序执行选项名；Anthropic/OpenAI 是否接受自定义 base URL；失败响应是否带 usage；**Anthropic `messages/count_tokens` 是否接受与发送请求相同的 `tools`、`tool_choice`；OpenAI 在 pi 所用协议下是否有官方输入计数接口（没有则 `openai` kind 启动失败）**（D-10 的前提） | 每条 QUESTION 有编号、问题、推荐答案；涉及契约/安全的标「停等」 | 贴实测输出（脚本放 `scratch/`，不提交） |
| D0b | 开发者 | C1 合入并装好 pi 1.6.1 后、D4 与 P1 之前，补做 D0 未能执行的实测并贴原始输出（D0 Q-C5-D-12） | 每项实测都有结论 | 贴实测输出 |
| D1 | 开发者 | 端口与类型（与 C1-CON-16 一致）；`TurnResult` 构造器只能产出合法契约值（INV-R10） | Canon TDD 证据（测试清单、每个新测试的红与绿） | `npx vitest run tests/unit/reasoning` |
| D2 | 开发者 | ContextBuilder（C5-CTX-01..06；INV-R5、R6），使用 C1 `wrapUntrusted` | 同上；INV-R5、R6 各有单元测试 | 同上 |
| D3 | 开发者 | 只读工具、决定工具、写入管线接入、指针资格与行区间（C5-TOOL；INV-R3、R4、R7） | 同上 | 同上 |
| D4 | 开发者 | pi 适配器：预扫描与优先级、计数时点、第 8 步与 `narrowed` 收窄、文字提醒、出站历史净化、稳定预览、中止优先、`onEvent` 超时、重复 turn_id（C5-RT、C5-TURN、C5-GRD；INV-R1、R2、R5、R8） | 同上 | `npx vitest run tests/unit/reasoning tests/acceptance/c5` |
| D5 | 开发者 | 请求包装：截止门、只对可证明未处理的失败重试、尝试上限、出站前对完整请求计数的预算闸口（D-10）与保守计量、带代次与「发送前才占位」的熔断、`BreakerRegistry`、每次尝试取凭证、temperature 0（C5-LLM、C5-BUD、C5-TURN-05；INV-R2、R9） | 同上；熔断用注入的单调时钟 | 同上 |
| D6 | 开发者 | scripted kind：按 turn_id 定位索引、每轮独立 faux、剧本错误驱动真实路径（C5-SCR） | 同上 | 同上 |
| D7 | 开发者 | `store-view`：基于 C2 EventStore 与 ArtifactStore 的 `GoalView`，按 R27 的 `getArtifact` 返回约定映射（C5-GV-01） | 同上；契约测试跑 C2 Postgres 适配器 | `npx vitest run tests/contract/reasoning` |
| D8 | 开发者 | `AgentRuntimeFactory`、`LLMProviderFactory`、`src/main.ts` 装配、`testing.ts` 测试入口（C5-FAC-01、C5-ACL-01） | 同上；工厂契约测试用 C1 模板 | `npx vitest run tests/acceptance/c5 -t "C5-FAC"` |
| D9 | 开发者 | 系统提示词 p1 与工具描述（design.md D-7、C5-CTX-02） | 逐字含 C5-CTX-02 的六句 | `npx vitest run tests/acceptance/c5 -t "C5-CTX-02"` |
| P1 | Planner | 用 D0b 实测结果新写 `docs/adr/0014-pi-verification-results.md`（补充 0005，含「我们补」清单与分词器上界假设的核对结果）和 `docs/adr/0013-untrusted-context-wrapping.md`；**不修改基线已有的 0005**（`closed-surface`），送 Leo 批准 | 状态「已接受」 | `ls docs/adr/0013-* docs/adr/0014-*` |
| D10 | 开发者 | 自检：可信 runner 上 17 步 gate 全绿（含 `closed-surface`、`core-touch`、`scenario-map`、`red-green`）；开全新子 Agent 对抗自审，Important 修完；写开发报告 | 回执末行 `GATE PASS <sha> complete` | `node <runner>/gate/driver/index.mjs --repo . --sha <S>` |
| E1 | 评测者（MiniMax，`mcode exec`） | 在 D10 提交上跑剧集 28 × 3、单轮 32 × 3；抽读轨迹；写 `reports/eval-E1-*.md` | M1a = 0、M1b ≥ 0.875、FP1 ≥ 0.875、F1 ≤ 0.05；M2 只报告 | `npm run eval:c5 -- --k 3` |
| A3 | 开发者 | 归档准备（`03` §8.4）：需求增量并入 `docs/specs/`，change 目录移到 `docs/changes/archive/c5-reasoning/`（规格文件内容不变、聚合哈希不变；`reports/` 一起移动）；作为待合并分支上的一个只触及 `docs/` 的提交 | 四项齐全；哈希复算一致；`git diff --stat <D10>..HEAD` 只含 `docs/` | 哈希命令与 `git diff --stat` |
| A1 | 审计者①② | 代码审计，绑定包含 A3 的 commit SHA；需求→场景→测试→指标→代码逐条打勾；抽 3 个新单测在实现前的提交上重跑须失败；变异检查；**在该 SHA 上由可信 runner 生成的 gate 回执存入 `reports/`** | 两人都 MERGE；回执存在 | 见审计报告 |
| A2 | 开发者 | 合并（`03` §8.3 五条）+ 合并后在 main 上重跑 gate | 回执 | `git merge --no-ff …`，之后 `node <runner>/gate/driver/index.mjs --repo . --sha <main HEAD>` |

## 变异检查（A1 必做）

1. 原始参数改为取 pi 强转后的值 → C5-TOOL-02a 的 type、single-value 行失败。
2. 逻辑步上限 8 改 9 → C5-TURN-01b 失败。
3. 两个决定时取第一个合法的 → C5-TURN-02a 的 two-decisions、valid-plus-invalid 行失败。
4. pi 拒绝时仍接受预扫描通过的决定 → C5-TURN-02a pi-rejects-after-prescan 行失败。
5. 不可信块不转义 `<` → C5-CTX-03a forged-close、C5-TOOL-01d 失败。
6. 查询去掉 `goal_id` 条件 → C5-CTX-01a、C5-GV-01a 失败。
7. 熔断不加探测位 → C5-LLM-02c concurrent 行失败；401 计入熔断 → C5-LLM-02a auth 行失败。
8. 预算检查改为只在一轮开始时做 → C5-BUD-01a mid-turn、retry-too-big 行失败；跳过计数接口直接发送 → count-unavailable 行失败；补全请求体与计数 payload 不同仍照发 → payload-identity 行失败。
11. 发出后超时也自动重试 → C5-LLM-01a timeout-no-retry 行失败。
12. 回放审计预览而不是回放形式 → C5-RT-02c long-args 行失败。
13. 回放保留 schema 未声明的属性名 → C5-RT-02c extra-key、nested-key 行失败。
14. 诊断预览改回「先序列化再整段脱敏」→ C5-RT-02c escaped-secret 行失败。
15. 不用实际用量回写、或超出预留后继续发下一请求 → C5-BUD-01a over-count-within-guard 行失败。
16. 重试重新调用计数接口 → C5-BUD-01a retry-reuses-count 行失败。
9. 出站请求回传原始 assistant 文字 → C5-RT-02c text 行失败。
10. 中止后仍返回已捕获决定 → C5-TURN-04a captured 行失败。

## 完成定义

`03` §8.3 五条与 §8.4 四条全部满足；`reports/eval-E1-*.md` 存在且门槛达到（M1b 未达到时有 Leo 的书面接受）；AGENT.md 依赖表列出 pi 四个包。
