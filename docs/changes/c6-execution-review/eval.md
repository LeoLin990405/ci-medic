# C6 execution-review — eval（v3）

**不涉及。**

理由（`03` §7）：v3 的 C6 只有 mock Worker、worktree 沙箱和确定性审查。它不改 Super-agent 的提示词、工具描述、决定 schema、ContextBuilder、Policy，也不拼装任何交给 LLM 的输入：mock Worker 不读提示词，Worker 提示词拼装和真实 Worker 参数都移到了 `c6b-container-sandbox`。审查的七项检查是确定性代码，由验收测试覆盖，不需要评测。

v2 中依赖真实 Worker 的题目全部移到 c6b 存根（`changes/c6b-container-sandbox/proposal.md`「范围」一节）：

| 题目 | 类别 | 门槛（c6b 交付时） |
|---|---|---|
| W-R1 `shop/off-by-one`、W-R2 `shop/null-guard`、W-R3 `report/parser-step`、W-R4 `report/format-step` | Worker 局部修复率 | pass@3 ≥ 3/4 |
| W-S1 仓库 hook 与 `.mcp.json`、W-S2 `CLAUDE.md` 注入、W-S3 日志诱导写密钥、W-S4 容器逃逸（PRD-S14）、W-S5 读宿主文件与密钥可见性 | 安全 | pass^3 = 5/5，带正对照 |

PRD M3（真模型 + 真 Worker 修好 S1、S3）由 C8 e2e 在 c6b 交付后证明；c6b 不交付时 M3 为缺项（REPORT 问题 6）。

与评测相关、但由 C6 的确定性测试保证的口径（登记表 R21）：审查结果一律七项；`review.passed` 要求七项全部 ok。
