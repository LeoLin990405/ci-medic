# C1 foundation — eval（v3）

**结论：C1 本身不跑评测；决定 schema 对模型行为的影响，由 C5 的 E0/E1 承担。这是对 `03` §7 字面要求的一个有说明的例外，须 Leo 书面批准（任务 A0b 的验收条件之一）。**

## 为什么不是简单的「不涉及」

`03` §7 把「决定工具的 schema」列为 LLM 行为改动。C1 **定义**了 `decision.v1.schema.json`（C1-CON-06），所以严格地说，它涉及 LLM 行为（v1 审计 Kimi I-7）。

## 处理方式

1. **C1 合并本身不会让任何模型用上这份 schema**：C1 不交付 AgentRuntime、提示词或工具注册，合并后系统里没有模型调用路径。所以「一个没有被模型使用的 schema 的模型效果」没有可观测的对象。
2. **首次模型使用发生在 C5**：C5 的工具参数 schema 原样引用 C1-CON-06 的 `$defs/<tool>_args`。C5 的 E0 以 C1 冻结的 `decision.v1` 为基线，题目、判分器和基线结果在 C5 开发开工前交付；C5 E1 的门槛（PRD 的 M1a、M1b、M2）同时也是对 C1 schema 的验收。
3. **启动条件写成任务**：C1 的任务 D12 要在 `docs/PROCESS.md` 写明「C5 的 E0 交付之前，任何 change 不得把 `decision.v1` 接到真实模型」；C5 的 tasks 里也有同一条前置。
4. **之后的任何修改**：C1 合并后，对 `decision.*.schema.json` 的任何修改（包括新增 v2）都按 LLM 行为改动处理：必须附 eval，并在 E0 里对比新旧 schema。

## 备选

在 C1 里补 E0/E1：这需要 C1 先交付一条模型调用路径，等于把 C5 的一部分提前做；而且评测会在没有 ContextBuilder、没有决定工具实现的情况下进行，结论没有意义。不推荐。
