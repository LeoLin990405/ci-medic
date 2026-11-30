# C7 control-audit — eval

**不涉及。**

理由（`03` §7）：C7 不改提示词、工具描述、决定工具 schema、ContextBuilder 的拼装规则、Policy 中与模型输出有关的判断，也不改工作流里由模型决定的点。

- local-ci 的 `objective` 模板会进入 Super-agent 的上下文。它是固定模板，只插入 fixture 名、场景名和失败数（C7-INT-04）。**修改这份模板算 LLM 行为改动**，届时须附 eval；C5 的评测题以当前模板为基线。这一条写进 `docs/PROCESS.md`。
- fixture 仓库（C7-FIX-01）里的 `script.json`、日志内容是 C5、C8 评测题的输入。**修改已发布的 fixture 场景**会改变评测基线，按关闭面处理：只能新增场景，不能改已有场景（`03` §5.7），改了 `fixtures:lock --check` 会失败。
- kill 延迟、链校验是确定性质量指标，由验收测试与 chaos 测试判定（PRD M4、M5），不是评测。
