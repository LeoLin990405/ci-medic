# C2 event-store — tasks（v4）

一张清单，按生命周期顺序（`03` §8.2）。「角色」列是该任务的唯一执行角色。证据写进 `reports/<role>-<task>-<YYYYMMDD-HHMM>.md`。依赖 C1 已合并。**一次合并**（理由见 design §2「5.3」）。SQLite 不在本 change（c2b）。

测试辅助（测试者在 T1 中建立，开发者不写）：`tests/contract/helpers/` 提供「在 `GATE_DATABASE_URL` 上建一次性数据库 `cimedic_t_<随机>` + owner 迁移 + 测试专用 app 角色连接 + owner 连接」工厂，每个用例结束清理；owner 连接同时提供三种篡改辅助（改一行、删中间一行、截尾并改链头）与「一致重算」辅助，供 C2-CHAIN-03 与 C8-FIX-10a 复用（A8-20）；`describe.each([postgres, fake])`，fake 只跑 `@portable`；`importOrFail` 只经公共入口 `src/infra/store/index.ts`、`src/shared-kernel/index.ts` 取被测对象；`barrier()` 驱动存储钩子。

| ID | 角色 | 内容 | 验收标准 | 证据命令 |
|---|---|---|---|---|
| A0 | 审计者①② | 规格审计（绑定聚合哈希） | 两人都 MERGE | `changes/README.md` 的哈希命令 |
| A0b | Leo | 高风险批准 | DECISIONS.md 有记录 | — |
| T1 | 测试者 | 按每个 `#### Scenario:` 写测试（`Examples:` 表的每一行是一个用例，用例名含 `Scenario: <完整场景名> [<行名>]`）：`tests/contract/event-store/**`、`tests/contract/concurrency/**`、`tests/contract/factories/event-store*`、`tests/unit/shared-kernel/{jcs,hash-chain}*`；JCS 与哈希复算**独立实现**，并读取 C1 的 `contracts/testing/hash-vectors.v1.json`；portable 用例打 `@portable` | 报告给出三组**集合比对**（不是计数）：(1) 规格中行首 `#### Scenario:` 的完整场景名集合 ⊆ 测试收集清单中出现的场景名集合，且无多出；(2) 每个场景的 `Examples` 行名集合 = 该场景测试的行名集合；(3) `[postgres]` 展开数与 `[fake]` 展开数分别列出 | `npx vitest list tests/contract tests/unit/shared-kernel --json` |
| T2 | 测试者 | 在基线（C1 合并后的 main）上运行，贴原始输出 | 收集数 = T1 的展开总数；每个用例都失败（C1 已交付的 JCS 与哈希函数不在 C2 的测试范围内，C2 的用例只经存储入口或 `verifyChain` 使用它们，所以在基线上仍因存储入口缺失而失败）；失败原因只能是 (a) `importOrFail: entry missing`，或 (b) 入口存在但被测方法缺失或行为不符（断言失败）；**不得**是收集错误、语法错误；通过 + 失败 + 跳过 + todo = 收集数 | `npx vitest run tests/contract tests/unit/shared-kernel --reporter=json` |
| D0 | 开发者 | 读规格，提 QUESTION | 每条编号、推荐答案；契约/安全相关标「停等」 | 贴 QUESTION 列表 |
| D1 | 开发者 | 三个端口文件、错误类型、`EventStoreFactory`（工厂辅助来自 C1） | Canon TDD 证据（测试清单、每个新测试的红与绿）；C2-FACT-01 绿 | `npx vitest run tests/contract/factories` |
| D2 | 开发者 | shared-kernel：`hash-chain.ts` 中的 `verifyChain`（JCS 与哈希函数由 C1 交付，只调用不重写） | 同上；C2-CHAIN-02 绿 | `npx vitest run tests/unit/shared-kernel/hash-chain*` |
| D3 | 开发者 | `migrations/0001_init.sql`（proposal 增量第 1–8 项全部列，含 `kind` CHECK、`event_deliveries`、`dead_letters`）、逐表授权、迁移执行器、启动检查 | 同上；C2-MIG、C2-PRIV 绿 | `npx vitest run tests/contract/event-store -t "C2-MIG\|C2-PRIV"` |
| D4 | 开发者 | `infra/store/common`：prepare（写入管线、字段级数值、指纹、命令指纹）、入口矩阵（表驱动）、ULID、哈希 | 同上；C2-PORT-03、05、C2-CHAIN-01 stored 行绿 | `npx vitest run tests/contract/event-store -t "C2-PORT-0[35]\|C2-CHAIN-01"` |
| D5 | 开发者 | Postgres：`putBlob` 与未引用 blob 回收、createGoal（准入、引用已写好的 blob、提交即停止、审计）、withGoalTx、appendEvents、终态双向核对、游标、读取与快照、`goal_events` | 同上；C2-SEQ、TX、IDEM、ADM、TERM、PORT-01/02/04、CHAIN-02..04 的 `[postgres]` 绿 | `npx vitest run tests/contract/event-store -t "C2-(SEQ\|TX\|IDEM\|ADM\|TERM\|PORT-0[124]\|CHAIN-0[234])"`（按验收 ID 过滤；未过滤的全量命令到 D6 才应全绿，D0 Q-C2-D-09） |
| D6 | 开发者 | Postgres：租约、定时器、命令（有效领取、耗尽回收、意图之后不能 dead、尝试上限、名额、重新激活、`beginSpawn` 含预算核对、`appendCommandEvents`、按键查找、`commands_ready`）、artifact（`getArtifact` 返回约定）、kill（单 Goal 含终态仍有 Worker、全局登记取准入锁并对全部成员置 `kill_requested`、续做、`takeOverForKill`）、审计、L3（`noteDelivery`、`countRecentEvents`、`withEmergencyTx`、`revokeLease`）、心跳、blob 租约、无痕迹 dead 的 `worker.exited`、审查耗尽的停止命令、L0 批次 | 同上；C2-LEASE、TIMER、CMD、ART、KILL、AUD、GUARD、NOTIFY 的 `[postgres]` 绿；D6 结束时**不带过滤**的 `tests/contract/event-store` 全绿 | `npx vitest run tests/contract/event-store` |
| D7 | 开发者 | 并发测试全绿 | C2-CONC-01..03 每个重复 3 次全绿 | `npx vitest run tests/contract/concurrency` |
| D8 | 开发者 | 内存 fake `src/infra/store/fake/` | `[fake]` 的 portable 用例全绿；生产 profile 拒绝 fake（C2-FACT-01 fake-prod 行） | `npx vitest run tests/contract/event-store -t @portable --project fake` |
| D9 | 开发者 | `gate/required-suites.json` 加 `"contract"`；自检 `make gate` 全绿（含 `closed-surface`）；开全新子 Agent 对抗自审，Important 修完；开发报告按「shared-kernel / 端口与工厂 / Postgres / fake」分节给 diff 行数 | 回执 `GATE PASS <sha> complete` | `make gate` |
| A1 | 审计者①② | 代码审计（绑定 SHA），逐条打勾；随机抽 3 个新单测在实现前的提交上重跑须失败；做下面的变异检查 | 两人都 MERGE | 审计报告 |
| A2 | 开发者 | **同一个合并里**完成归档（`03` §8.4：需求增量并入 `docs/specs/`、目录移入 `docs/changes/archive/`），A1 审计的 SHA 即包含归档；合并后在 main 上重跑 gate | 回执；四项齐全 | `git merge --no-ff …; make gate; ls docs/changes/archive/c2-event-store` |

## 变异检查（A1 必做，结果写进审计报告）

1. 序号分配去掉 Goal 行锁 → C2-CONC-01b 必须失败。
2. fencing 用 `now()` 代替 `clock_timestamp()` → C2-LEASE-02a `expires-in-tx` 行必须失败。
3. 幂等改成 `ON CONFLICT DO NOTHING` 且不回退序号 → C2-IDEM-01a `across-tx` 行必须失败。
4. 指纹不含 `actor` / `causation_id` → C2-IDEM-01a 对应行必须失败。
5. 哈希 header 漏掉 `actor` → C2-CHAIN-02a `header` 行必须失败。
6. 有效领取不检查 `claim_expires_at` → C2-CMD-02a `expired` 行与 C2-CMD-10a `expired` 行必须失败。
7. `pending` 领取不检查 `attempts` → C2-CMD-05a `explicit-cap` 行必须失败。
8. 隔舱计数不取锁 → C2-CMD-04a 必须失败。
9. `dead` 且有 `spawn_intent_at` 时释放名额 → C2-CMD-04b `dead-intent` 行必须失败。
10. 停止键在 `done` 时视为重复（不重新激活）→ C2-CMD-05a `stop-after-dead` 行必须失败。
11. `beginSpawn` 不检查全局 kill 成员资格 → C2-CMD-09a `member` 行与 C2-KILL-02b 必须失败。
12. 命令入口不按种类限定事件类型 → C2-PORT-05a `stop-writes-exit`、`review-writes-exit` 行必须失败。
13. 终态只做单向核对 → C2-PORT-04a `event-only` 行必须失败。
14. 写入管线一刀切拒绝小数 → C2-PORT-03a `float-allowed` 行必须失败。
15. `noteDelivery` 放进处理事务 → C2-GUARD-01a `increments` 行必须失败。
16. 把耗尽命令交还领取者 → C2-CMD-05b 必须失败（某个 holder 拿到了它）。
17. 允许意图之后 `failCommand(dead)` → C2-CMD-05a `dead-after-intent` 行必须失败。
18. 全局 kill 登记不置 `kill_requested` → C2-KILL-02b 与 C2-CMD-09b `global-first` 行必须失败。
19. `beginSpawn` 不核对 worker_runs → C2-CMD-09a `budget` 行必须失败。
20. `worker.output` 要求 `outbox_id` → C2-PORT-05a `output-ok` 行必须失败。
21. 全局登记不取准入锁 → C2-KILL-02a `create-first` 行必须失败（屏障下创建在登记扫描后提交）。
22. 开头的 fence 检查对租约行加锁 → C2-LEASE-03a `revoked` 行必须失败（吊销要等）。
23. 无痕迹 dead 不补写 `worker.exited` → C2-CMD-05a `executor` 行与 `sandbox` 行必须失败。
24. 耗尽的 `run_review` 不入队停止命令 → C2-CMD-05b `review` 行必须失败。
25. 允许 L0 批次跨 Task → C2-PORT-05a `l0-other-task` 行必须失败。
26. `withEmergencyTx` 分两次提交 → C2-GUARD-01a `emergency-rollback` 行必须失败。
27. 回收不取 per-sha 锁 → C2-ART-03a `gc-vs-create` 行必须失败。
28. 接管按缓存的后端 id 而不是 `pg_blocking_pids` 与会话标记选终止对象 → C2-LEASE-03a `pid-reused` 行必须失败。
29. 首次 kill 的登记与 Goal 行锁放在同一事务 → C2-LEASE-03a `kill-takeover` 行必须失败（接管前提不成立）。
30. `listGoalsToAdvance` 选入有到期定时器的终态 Goal → C2-LEASE-05a `terminal-timer` 行必须失败。
31. `listKillPending` 排除他人持有租约的 Goal → C2-LEASE-05a `kill-pending-leased` 行必须失败。
32. 把阻塞者的查询与终止拆成两条语句（中间可暂停）→ C2-LEASE-03a `reuse-after-check` 行必须失败。
33. 终止条件不限定 `application_name` 为本 Goal → C2-LEASE-03a `pid-reused` 行必须失败；去掉 1 s 事务年龄条件 → C2-LEASE-03a `late-blocker` 行必须失败。
34. K1 之后同参数重放视为无操作 → C2-KILL-02c `after-k1-terminal-live` 行必须失败。
35. 全局 kill 在一个事务里先等成员行锁再提交成员集 → C2-KILL-02a `member-takeover` 行必须失败。

## 完成定义

`03` §8.3 五条与 §8.4 四条全部满足；`[postgres]` 全量与 `[fake]` portable 子集在同一提交上全绿；`gate/required-suites.json` 含 `contract`；AGENT.md 依赖表列出 `pg` 与 Postgres 镜像 digest。
