# C4 scheduler-outbox — eval

**不涉及。**

理由：C4 不改提示词、工具描述、决定工具 schema、ContextBuilder 拼装规则，也不改 Policy 或工作流中由模型做决定的点（`03` §7）。它只负责「何时调用」AgentRuntime、「如何持久化」其结果、以及中止原因的映射；这些都是确定性行为，由 chaos、场景和验收测试按代码判分验证（C4-TURN、C4-CHAOS）。

需要注意的边界：C4-TURN-04 的中止映射决定了哪些失败会计入 C3 的「推理失败」计数，间接影响模型被重试的次数。这一点不需要 LLM 评测，因为映射是固定表格；它对评测结果的影响在 C5 的 E1 中可见（C5 的 F1「无效轮次率」指标按 `agent.turn.failed` 统计）。
