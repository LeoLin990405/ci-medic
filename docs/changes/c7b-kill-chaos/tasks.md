# C7b kill-chaos — tasks（r4b2）

| # | ID | 角色 | 内容 | 验收标准 | 证据命令 |
|---|---|---|---|---|---|
| 1 | A0 | 审计者①② | 规格审计（绑定本目录聚合哈希） | 两人都 MERGE | `changes/README.md` 的哈希命令 |
| 2 | A0b | Leo | 高风险批准 | DECISIONS.md 有记录 | — |
| 3 | T1 | 测试者 | 为 7 个场景写 chaos 测试，`tests/chaos/kill/`；使用 C6 记录器、C4 暂停钩子、C2 `afterKillMemberCommit` | 测试数 ≥ 7 | `npx vitest list tests/chaos/kill --json` |
| 4 | T2 | 测试者 | 在基线（C6 已合并、C7b 开始前的 main）上运行，贴原始输出 | 应为干净的红；**若基线已全绿**，按 Q-C7-05（待 Leo）处理，不得自行跳过红绿证明 | `npx vitest run tests/chaos/kill --reporter=json` |
| 5 | D0 | 开发者 | 读规格，提 QUESTION | 每条有推荐答案 | `ls reports/` |
| 6 | D1 | 开发者 | 让 chaos 通过所需的修正；04a 的 20 个、04b 的 5×7 个、04c 的 5 个、05a/05b/05d 各 20 个、05c 的 5 个测量值写进报告 | p95 ≤ 3.0 s、单次 ≤ 3.5 s、全局 ≤ 5 s | `npx vitest run tests/chaos/kill` |
| 7 | D2 | 开发者 | 自检：`make gate` 全绿；对抗自审 | 回执 | `make gate` |
| 8 | A1 | 审计者①② | 代码审计（绑定 SHA）；做下列变异检查 | 两人都 MERGE | 审计报告 |
| 9 | A2 | 开发者 | 合并，同一合并内归档 | 四项齐全 | `git merge --no-ff …` |
| 10 | A3 | 开发者 | 合并后重跑 gate | 回执 | `make gate` |

## 变异检查（A1 必做）

1. 计时改从收到 202 起算 → C7-KILL-04c 必须失败。
2. kill 宽限改回 5 s → C7-KILL-04a 的 `hang_ignore_term` 组与 C7-KILL-05c 必须失败。
3. `beginSpawn` 不检查 `kill_requested`（C4 测试副本）→ C7-KILL-05a 必须失败。
4. 放行前不复查 kill（C4 测试副本）→ C7-KILL-05b 必须失败。
5. 放行后不立即 `assertLive()`（C4 测试副本）→ C7-KILL-05d 必须失败（Worker 跑到自然结束）。
7. 计时把零启动样本判为失败、或把「无放行记录也无 `cancelled`」判为成功 → C7-KILL-05a 或 05d 必须失败；05d 把「已通知 exec」记录当作 exec 计数（C6 区分两种记录时）→ 05d 必须失败。
6. 起点改用全局请求返回时刻 → C7-KILL-04b 中先处理的成员的断言必须失败。

## 完成定义

`03` §8.3 五条与 §8.4 四条；全部测量值在开发报告里。
