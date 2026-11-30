PRD: docs/prd/ci-medic.md
change-type: feature

# C7b kill-chaos — 提案（r4b）

版本坐标：C1 v6、PRD v5、amendments-register R1～R50。本 change 由 `c7-control-audit` 拆出（登记表 Q-C7-06：拆到独立目录，不用 Known defect 分阶段）。

**风险等级：高**（`03` §8.1 第 3 条 kill；第 2 条隔离——验证沙箱内进程能被停掉）。

## 为什么做

PRD M5（kill 延迟）与 PRD-S9、S9b 要求用真实进程、真实计时证明：从每个 Goal 的 kill 事务提交，到它最后一个 Worker 进程组消失，≥ 20 次 p95 ≤ 3 s、单次 ≤ 3.5 s；全局 kill 从登记提交起 ≤ 5 s；spawn 交错的各个时序都有确定结果。这些只能在 C6 的 mock Worker 与进程生命周期记录器存在之后测，所以不能放进先于 C6 合并的 C7a。

## 做什么

`specs/kill-latency-chaos.md` 的两条需求、7 个场景：端到端 chaos 测试（`tests/chaos/kill/`），以及让它们通过所需的少量修正（若 C7a、C4、C6 已满足，则只有测试辅助）。

## 明确不做

容器口径（`docker stop -t 2` / `docker kill`），随 c6b 补测（R15，如实报告为缺项）。kill 的功能语义（入队、报告、审计）属于 C7a（`c7-control-audit/specs/kill.md`）。

## 依赖

C7a（kill API、CLI 与报告）；C6（mock Worker 的 `patch`、`hang_ignore_term`，进程生命周期记录器）；C4（暂停钩子 `disp.before_begin_spawn`、`disp.after_begin_spawn`、`disp.between_recheck_and_release`）；C2（测试钩子 `afterKillMemberCommit`，R-C7r4-05）。合并顺序：C4、C5 → C7a → C6 → **C7b** → C8（R16）。

## 影响哪些契约

无新增。只消费 C1-CON-07、C7a 的 CLI 退出码与 kill 报告。
