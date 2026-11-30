# C7 control-audit（C7a）— tasks（r4b2）

本目录就是 C7a；C7b 已拆到 `changes/c7b-kill-chaos/`，有自己的任务清单。证据写进 `reports/<role>-<task>-<YYYYMMDD-HHMM>.md`。本 change 不涉及 LLM 行为，没有 E 任务（eval.md）。

合并顺序：C4、C5 → **C7a** → C6 → C7b → C8（amendments-register R16；C5 一项按 D0 裁决 Q-C7-D-08 补入）。开发任务编号以本表为准；派活卡编号与本表不同时，以本表为准。

## 共用

| # | ID | 角色 | 内容 | 验收标准 | 证据命令 |
|---|---|---|---|---|---|
| 1 | A0 | 审计者①② | 规格审计（绑定聚合哈希） | 两人都 MERGE | `changes/README.md` 的哈希命令 |
| 2 | A0b | Leo | 高风险批准 | DECISIONS.md 有记录 | — |

## C7a

| # | ID | 角色 | 内容 | 验收标准 | 证据命令 |
|---|---|---|---|---|---|
| 3 | T1a | 测试者 | 为 C7a 的每个 `#### Scenario:` 和每一行 `Examples` 写验收测试，放 `tests/acceptance/c7/`；测试名 `Scenario: <完整名> [<行>]`；只经 HTTP、CLI、`src/<context>/index.ts` 调用；装配只用 C2、C4（含 fake 执行器）、C5 scripted，不用 C6 | 测试数 ≥ C7a 场景行数（报告贴统计命令及输出） | `npx vitest list tests/acceptance/c7 --json` |
| 4 | T2a | 测试者 | 在基线（C4、C5 已合并，C7a 开始前的 main）上运行，贴原始输出 | 全部干净的红；「通过+失败+跳过+todo = 收集总数」 | `npx vitest run tests/acceptance/c7 --reporter=json` |
| 5 | D0a | 开发者 | 读规格，提 QUESTION；核对 `register-updates-c7.md` 的 R-C7-01..11 与 `register-updates-r4-c7.md` 的 R-C7r4-01..09 是否已被 owner 吸收 | 每条有推荐答案；契约/安全类标「停等」 | `ls reports/` |
| 6 | D1 | 开发者 | Fastify 版本钉死与 Node 26 小样（`requestTimeout`、`close()`）；`sandbox-exec`（macOS）/`bwrap`（Linux）写入限制层与自检小样 | 结论贴报告 | `npm view fastify version license` |
| 7 | D2 | 开发者 | HTTP 骨架：request_id 与 span、Host、鉴权（D-2）、RBAC（读 `x-min-role`）、错误映射、读写超时分界、优雅停机（C7-API-01..03、11、13）；单测 `rbac-no-store.test`（INV-CTL-2） | Canon TDD 证据（清单、每个新测试的红与绿） | `npx vitest run tests/unit/control/http*` |
| 8 | D3 | 开发者 | GoalService.submit 与 query（C7-API-04..08、10、12）；单测 `submit-residue.test`（INV-CTL-4）、`evidence-visible.test`（INV-CTL-5） | 同上 | `npx vitest run tests/unit/orchestration/goal-service*` |
| 9 | D4 | 开发者 | GoalService.kill、全局 kill、kill 报告的数据推导、审计行（C7-KILL-01..03、C7-AUD-01..02）；单测 `audit-tx.test`（INV-CTL-1）、`kill-no-start.test`（INV-CTL-3） | 同上 | 同上 |
| 10 | D5 | 开发者 | 轮询跟随与排空函数；`/stream` 返回 503（C7-API-09） | 同上 | `npx vitest run tests/unit/control/follow*` |
| 11 | D6 | 开发者 | Audit：render（四个章节）、verify（三种链头）、trace-service、trace 端点（C7-TRC-01..03）；单测 `verify-pure.test`（INV-AUD-1）、`render-deterministic.test`（INV-AUD-2） | 同上 | `npx vitest run tests/unit/audit` |
| 12 | D7 | 开发者 | CLI：子命令注册表、退出码表、`goal submit`/`show`、`monitor`、`kill` 报告、`trace`、`verify-trace`、`factories`、终端安全，`ApiClientFactory`（C7-CLI-01..05）；单测 `terminal-safe.test`（INV-CLI-1） | 同上 | `npx vitest run tests/unit/control/cli*` |
| 13 | D8 | 开发者 | fixture 仓库、`TRUSTED.lock`、`fixtures:lock`、`resetFixture`、local-ci 与 `CommandRunnerFactory`（C7-FIX-01..02、C7-INT-01..06）；单测 `pass-no-submit.test`（INV-INT-1）、`external-no-side-effect.test`（INV-INT-2）、`host-confinement.test`（INV-INT-3）、`reset-no-git-metadata.test`（INV-INT-4） | 同上 | `npx vitest run tests/unit/intake` |
| 14 | D9a | 开发者 | 自检：`make gate` 全绿（含 red-green、closed-surface）；全新子 Agent 对抗自审，Important 全部修完 | 回执完成标记 | `make gate` |
| 15 | A1a | 审计者①② | 代码审计（绑定 C7a 的 SHA），按「需求→场景→测试→代码」逐条打勾；随机抽 3 个新单测在实现前的提交上重跑须失败；做下列 C7a 变异检查 | 两人都 MERGE | 审计报告 |
| 16 | A2a | 开发者 | 合并（`03` §8.3），同一合并内归档 C7a 的需求（并入 `docs/specs/`；本目录移入 `docs/changes/archive/c7-control-audit/`） | 归档四项齐全 | `git merge --no-ff …` |
| 17 | A3a | 开发者 | 合并后在 main 上重跑 gate | 回执 | `make gate` |

## 变异检查

**A1a 必做**
1. 鉴权在第一个匹配时提前返回 → C7-API-02a 必须失败。
2. 角色检查前先 `getGoal` → C7-API-03b 必须失败。
3. RBAC 在代码里硬编码 `POST /v1/kill` 为 operator → C7-API-03a 必须失败。
4. 先提交 Goal 再写 blob → C7-API-07a 必须失败。
5. 去掉快速容量检查 → C7-API-06a `fast-path` 必须失败。
6. kill 不经 `requestKill`，在 C7 里自己入队普通 `stop_worker:<t>` → C7-KILL-01a `normal-stop-pending` 必须失败。
6b. `put` 复用已有 blob 时不续租 → C7-API-07a `reuse-orphan` 必须失败。
7. 全局 kill 成员集排除终态 Goal → C7-KILL-02a 必须失败。
8. kill 报告只从 `goal.stopped.side_effects` 取 → C7-KILL-03b `offline` 必须失败。
9. 审计行改为动作提交之后单独写 → C7-AUD-01b `rollback` 必须失败。
9b. GoalService 遇 `artifact_missing` 不重试 → C7-API-07a `lease-expiry` 必须失败。
10. `verify-trace` 不比对数据库链头 → C7-TRC-03a `tail-db-head-kept` 必须失败。
11. local-ci 把 reset 放到信任判定之前 → C7-INT-01a `outside-root`（断言 `fixtures-work/` 没有新目录）必须失败。
11b. reset 先调用 git、之后才检查 `.git` 路径 → C7-FIX-02b `git-metadata` 必须失败；只按字面比较 `.git` → C7-FIX-01a `git-alias` 与（macOS 上）C7-FIX-02b `git-alias-macos` 必须失败。
11e. local-ci 用 `HEAD^{tree}` 代替 `snapshotWorkCopy` → C7-INT-02a `workcopy-drift` 必须失败。
11f. 锁文件生成器不计算 `expected` → C7-FIX-01a `expected` 必须失败。
11g. 锁文件生成器在 `--check` 漂移判定之前执行验收命令 → C7-FIX-01a `check-drift-no-exec`（断言探针文件未生成）必须失败；写模式执行未列入 `APPROVED-COMMANDS.json` 的命令 → C7-FIX-01a `unapproved` 必须失败。
11h. `applyFixturePatches` 把临时 `GIT_DIR` 放进 `dir`、或不校验 `base_tree`、或按文件名字典序而非 `k` 的数值顺序应用 → C7-FIX-01a `patch-contract` 必须失败。
11i. local-ci 在启动器复核快照失败时仍创建 Goal（或退出码不是 4）→ C7-INT-02a `swapped-before-exec` 必须失败。
11j. 执行后复核不符时退出 2 或仍提交 → C7-INT-02a `tamper-during-run` 必须失败；exec 次数按「已通知 exec」记录计（C6 区分两种记录时）→ `swapped-before-exec` 必须失败。
11c. 启动器不在 exec 前复核快照 → C7-INT-02a `swapped-before-exec` 必须失败。
11d. 没有写入限制层时照常运行 → C7-INT-02b 必须失败。
12. 从截断前的日志提取 TAP 计数 → C7-INT-04a `large` 必须失败。
13. CLI 打印事件文本前不剥离控制字符 → C7-CLI-04a 必须失败。
14. monitor 不从历史重建排空状态（重启后只看新事件）→ C7-API-09a `restart-after-terminal` 必须失败。

## 完成定义

满足 `03` §8.3 五条与 §8.4 四条；`register-updates-c7.md` 与 `register-updates-r4-c7.md` 中标「必须」的条目已被对应 owner 吸收，或有 Planner 书面裁决。
